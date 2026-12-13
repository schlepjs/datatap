import { Clock, Effect, Stream } from "effect";

import type { SchemaChange } from "../destination.ts";
import { DataError, DescribedError, DestinationError, TableTakenOver } from "../errors.ts";
import { describeCause } from "../failure.ts";
import type { ResourceResult } from "../outcomes.ts";
import { positionOf } from "../position.ts";
import type { Resource } from "../resource.ts";
import { evolveTable } from "../schema/evolve.ts";
import type { Evolution } from "../schema/evolve.ts";
import type { StoredState, TableSchema } from "../schema/types.ts";
import { whenCancelled } from "../abort.ts";
import { DestinationClient } from "./client.ts";
import type { TransactionClient } from "./client.ts";
import { admitBatch, extractItems } from "./extract.ts";
import { makeCursorTracker } from "./incremental.ts";
import type { CursorTracker } from "./incremental.ts";
import { itemReader } from "./item-reader.ts";
import type { ItemReader } from "./item-reader.ts";
import { keyOf, lastOperationPerKey } from "./operations.ts";
import { Progress } from "./progress.ts";
import { applicable, changedUnderneath, reconcile } from "./reconcile.ts";
import { decodeState, EMPTY_STATE, sameProgress, serializeState } from "./stored.ts";
import type { StoredProgress } from "./stored.ts";

export interface LoadContext {
  readonly loadId: string;
  readonly batchSize: number;
  readonly fullRefresh: boolean;
  readonly restart: boolean;
  readonly deadlineAt: number | undefined;
  readonly signal: AbortSignal;
}

interface Written {
  readonly rowCount: number;
  readonly deletedCount: number;
  readonly schemaChanges: ReadonlyArray<SchemaChange>;
}

interface Carry extends Written {
  readonly progress: StoredProgress | undefined;
  readonly tracker: CursorTracker | undefined;
}

interface Claim {
  readonly state: StoredState;
  readonly table: TableSchema | undefined;
  readonly tracker: CursorTracker | undefined;
}

type Closed = Written & { readonly tracker: CursorTracker | undefined } & (
    | { readonly end: "complete"; readonly progress: undefined }
    | { readonly end: "checkpoint"; readonly progress: StoredProgress }
  );

type Transaction = Closed | { readonly end: "taken-over" };

const TAKEN_OVER: Transaction = { end: "taken-over" };

const carryAfter = (carry: Carry, closed: Closed): Carry => ({
  progress: closed.progress,
  tracker: closed.tracker,
  rowCount: carry.rowCount + closed.rowCount,
  deletedCount: carry.deletedCount + closed.deletedCount,
  schemaChanges: [...carry.schemaChanges, ...closed.schemaChanges],
});

export const pastDeadline = ({ deadlineAt }: LoadContext) =>
  deadlineAt === undefined
    ? Effect.succeed(false)
    : Effect.map(Clock.currentTimeMillis, (now) => now >= deadlineAt);

export const loadResource = Effect.fn("loadResource")(function* (
  context: LoadContext,
  resource: Resource,
) {
  yield* Effect.annotateCurrentSpan({ resource: resource.name, table: resource.table });

  const client = yield* DestinationClient;
  const progress = yield* Progress;
  const storedCursor = (current: StoredState) => (context.fullRefresh ? undefined : current.cursor);
  const emptiesTable = resource.write === "replace" || context.fullRefresh;
  let estimatedTotal: number | undefined;

  const setEstimatedTotal = (count: number) => {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new TypeError(`setEstimatedTotal needs a non-negative integer, got ${String(count)}.`);
    }

    estimatedTotal = count;
  };

  yield* progress.report({ kind: "resource-started", resource: resource.name });

  const failure = (plan: { readonly message: string; readonly hint: string }) =>
    new DataError({ resource: resource.name, message: plan.message, hint: plan.hint });

  const tableChanged = (message: string) =>
    new DestinationError({
      destination: client.destination,
      operation: "claim a table",
      message,
      kind: "transient",
      hint: "Run again. The next run starts from the table as it is now.",
      cause: new DescribedError({ message }),
    });

  const recorded = yield* client.readState(resource.table).pipe(
    Effect.raceFirst(whenCancelled(context.signal)),
    Effect.flatMap((stored) => decodeState(resource.table, stored)),
  );
  const recordedSchema = recorded.schema;
  const hintPlan =
    recordedSchema === undefined
      ? undefined
      : reconcile({
          table: resource.table,
          stored: recordedSchema,
          observed: yield* client
            .observe(recordedSchema)
            .pipe(Effect.raceFirst(whenCancelled(context.signal))),
          hasRows: false,
          emptiesTable,
        });

  if (hintPlan?.kind === "fail") {
    return yield* failure(hintPlan);
  }

  const hint = hintPlan?.kind === "recreate" ? EMPTY_STATE : recorded;
  const resumed = context.restart || emptiesTable ? undefined : hint.progress;
  const startedFrom =
    resumed === undefined
      ? makeCursorTracker(resource, storedCursor(hint))?.lastValue
      : resumed.startedFrom;
  const startsFromState =
    resumed !== undefined ||
    (resource.cursor !== undefined && storedCursor(hint)?.field === resource.cursor.field);
  const nothingStored: TableSchema = {
    name: resource.table,
    writeDisposition: resource.write,
    columns: [],
  };

  const loadTransaction = Effect.fnUntraced(function* <E>(
    transaction: TransactionClient,
    items: ItemReader<E>,
    carry: Carry,
    continuing: boolean,
  ) {
    let claimed: Claim | undefined;
    let pending: Array<unknown> = [];
    let pulled = 0;
    let written: Written = { rowCount: 0, deletedCount: 0, schemaChanges: [] };

    if (resource.deleted !== undefined && transaction.delete === undefined) {
      return yield* new DataError({
        resource: resource.name,
        message: `Resource "${resource.name}" marks records as deleted, but destination "${client.destination}" does not support deletes.`,
        hint: "Remove the deleted option, or load into a destination that supports deletes.",
      });
    }

    const remove = transaction.delete;

    const markDeleted = (records: ReadonlyArray<object>) => {
      const { deleted } = resource;

      return deleted === undefined
        ? Effect.succeed<ReadonlyArray<boolean>>([])
        : Effect.try({
            try: () =>
              records.map((record) => {
                const verdict: unknown = deleted(record);

                if (typeof verdict !== "boolean") {
                  throw new TypeError(`it returned ${String(verdict)}, not a boolean`);
                }

                return verdict;
              }),
            catch: (cause) =>
              new DataError({
                resource: resource.name,
                message: `The deleted function of resource "${resource.name}" failed: ${describeCause(cause)}`,
              }),
          });
    };

    const claimTable = Effect.fnUntraced(function* () {
      const stored = yield* decodeState(resource.table, yield* transaction.claim(resource.table));

      if (!sameProgress(stored.progress, carry.progress)) {
        return yield* new TableTakenOver({ table: resource.table });
      }

      const observed = yield* transaction.observe(stored.schema ?? nothingStored);
      const hasRows =
        stored.schema === undefined &&
        observed.kind === "present" &&
        (yield* transaction.hasRows(resource.table));
      const plan = reconcile({
        table: resource.table,
        stored: stored.schema,
        observed,
        hasRows,
        emptiesTable,
      });

      if (plan.kind === "fail") {
        return yield* failure(plan);
      }

      if (
        changedUnderneath(plan, {
          dependsOnState: continuing || startsFromState,
          vouched: recordedSchema !== undefined || stored.schema !== undefined,
        })
      ) {
        return yield* tableChanged(
          `Table "${resource.table}" is no longer the table that resource "${resource.name}" started from, so datatap stopped before it wrote anything.`,
        );
      }

      const current = plan.kind === "recreate" ? EMPTY_STATE : stored;

      if (current.schema !== undefined) {
        if (plan.kind === "sync" && plan.addBack.length > 0) {
          const addBack = new Set(plan.addBack);
          const restored: SchemaChange = {
            kind: "add-columns",
            table: current.schema,
            columns: current.schema.columns.filter(({ name }) => addBack.has(name)),
          };

          yield* transaction.applySchemaChanges([restored]);
          written = { ...written, schemaChanges: [...written.schemaChanges, restored] };
        }

        if (emptiesTable) {
          yield* transaction.truncate(current.schema);
        }
      }

      const claim: Claim = {
        state: current,
        table: current.schema,
        tracker: carry.tracker ?? makeCursorTracker(resource, storedCursor(current), resumed),
      };

      claimed = claim;

      return claim;
    });

    const claim = Effect.suspend(() =>
      claimed === undefined ? claimTable() : Effect.succeed(claimed),
    );

    const applyChanges = Effect.fnUntraced(function* (evolution: Evolution) {
      if (evolution.changes.length === 0) {
        return evolution.changes;
      }

      const verdict = applicable(
        resource.table,
        evolution.changes,
        yield* transaction.observe(evolution.table),
      );

      if (verdict.kind === "fail") {
        return yield* failure(verdict);
      }

      if (verdict.kind === "vanished") {
        return yield* tableChanged(
          `Table "${resource.table}" disappeared while resource "${resource.name}" was loading it, so datatap stopped before it wrote anything more.`,
        );
      }

      if (verdict.changes.length > 0) {
        yield* transaction.applySchemaChanges(verdict.changes);
      }

      return verdict.changes;
    });

    const flush = Effect.fnUntraced(function* () {
      const batch = pending;

      pending = [];

      const open = yield* claim;
      const records = yield* admitBatch(resource, open.tracker, batch);

      if (records.length === 0) {
        return open;
      }

      const evolution = yield* evolveTable(open.table, resource, records, context.loadId);

      const changes = yield* applyChanges(evolution);
      const flags = yield* markDeleted(records);
      const deletedCount = flags.filter(Boolean).length;
      const liveCount = evolution.rows.length - deletedCount;

      if (resource.write === "merge") {
        const survivors = lastOperationPerKey(
          evolution.rows.map((row, index) => ({ row, deleted: flags[index] === true })),
          evolution.table,
        );
        const live = survivors.filter(({ deleted }) => !deleted).map(({ row }) => row);
        const gone = survivors
          .filter(({ deleted }) => deleted)
          .map(({ row }) => keyOf(evolution.table, row));

        if (live.length > 0) {
          yield* transaction.upsert(evolution.table, live);
        }

        if (gone.length > 0 && remove !== undefined) {
          yield* remove(evolution.table, gone);
        }
      } else {
        yield* transaction.insert(evolution.table, evolution.rows);
      }

      const updated: Claim = { ...open, table: evolution.table };

      claimed = updated;
      written = {
        rowCount: written.rowCount + liveCount,
        deletedCount: written.deletedCount + deletedCount,
        schemaChanges: [...written.schemaChanges, ...changes],
      };

      yield* progress.report({
        kind: "batch-loaded",
        resource: resource.name,
        rows: liveCount,
        totalRows: carry.rowCount + written.rowCount,
        estimatedTotal,
      });

      return updated;
    });

    const writeState = Effect.fnUntraced(function* (
      open: Claim,
      state: Pick<StoredState, "cursor" | "progress">,
    ) {
      yield* transaction.writeState(
        resource.table,
        yield* serializeState(resource.table, { version: 2, schema: open.table, ...state }),
      );
    });

    const checkpoint = Effect.fnUntraced(function* (position: string) {
      const open = yield* flush();
      const reached: StoredProgress = {
        loadId: context.loadId,
        position,
        startedFrom,
        high: open.tracker?.state(),
      };

      yield* writeState(open, { cursor: open.state.cursor, progress: reached });

      const closed: Closed = {
        end: "checkpoint",
        progress: reached,
        tracker: open.tracker,
        ...written,
      };

      return closed;
    });

    for (;;) {
      const chunk = yield* items.next;

      if (chunk === undefined) {
        const open = yield* flush();

        yield* writeState(open, { cursor: open.tracker?.state() });

        const closed: Closed = {
          end: "complete",
          progress: undefined,
          tracker: open.tracker,
          ...written,
        };

        return closed;
      }

      for (const [index, item] of chunk.entries()) {
        const position = positionOf(item);

        if (position === undefined) {
          pending.push(item);
          pulled += 1;

          if (pending.length >= context.batchSize) {
            yield* flush();
          }

          continue;
        }

        if (emptiesTable) {
          continue;
        }

        if (pulled >= context.batchSize || (yield* pastDeadline(context))) {
          items.unread(chunk.slice(index + 1));

          return yield* checkpoint(position);
        }
      }
    }
  });

  const result = (status: "loaded" | "partial", committed: Written): ResourceResult => ({
    status,
    resource: resource.name,
    table: resource.table,
    rowCount: committed.rowCount,
    deletedCount: committed.deletedCount,
    schemaChanges: committed.schemaChanges,
  });

  const loadInTransactions = Effect.fnUntraced(function* () {
    const items = itemReader(
      yield* Stream.toPull(
        extractItems(resource, {
          lastValue: startedFrom,
          resumeFrom: resumed?.position,
          setEstimatedTotal,
        }),
      ),
    );
    let carry: Carry = {
      progress: recorded.progress,
      tracker: undefined,
      rowCount: 0,
      deletedCount: 0,
      schemaChanges: [],
    };

    let continuing = false;

    for (;;) {
      const ended = yield* client
        .transaction(context.signal, (transaction) =>
          loadTransaction(transaction, items, carry, continuing),
        )
        .pipe(Effect.catchTag("TableTakenOver", () => Effect.succeed(TAKEN_OVER)));

      if (ended.end === "taken-over") {
        return result("partial", carry);
      }

      carry = carryAfter(carry, ended);
      continuing = true;

      if (ended.end === "complete") {
        return result("loaded", carry);
      }

      yield* progress.report({
        kind: "resource-checkpointed",
        resource: resource.name,
        totalRows: carry.rowCount,
      });

      if (context.signal.aborted) {
        return yield* whenCancelled(context.signal);
      }

      if (yield* pastDeadline(context)) {
        return result("partial", carry);
      }
    }
  });

  const load = yield* Effect.scoped(loadInTransactions());

  yield* progress.report({
    kind: load.status === "loaded" ? "resource-finished" : "resource-partial",
    resource: resource.name,
    totalRows: load.rowCount,
  });

  return load;
});

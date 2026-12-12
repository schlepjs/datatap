import { Schema } from "effect";

import type { Destination, DestinationTransaction, Row, SchemaChange } from "./destination.ts";
import type { MemoryDestination } from "./memory.ts";
import type { ObservedTable } from "./observed.ts";
import { RunError } from "./run-error.ts";
import type { TableSchema } from "./schema/types.ts";
import { StateJson } from "./state.ts";

export const failureOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error_: unknown) => error_,
  );

  if (!(error instanceof RunError)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return error;
};

export const seed = async (
  destination: MemoryDestination,
  table: TableSchema,
  stored: TableSchema | undefined,
) => {
  const connection = await destination.connect();
  const transaction = await connection.begin();

  await transaction.applySchemaChanges([{ kind: "create-table", table }]);

  if (stored !== undefined) {
    await transaction.writeState(
      table.name,
      Schema.encodeSync(StateJson)({ version: 2, schema: stored }),
    );
  }

  await transaction.commit(new AbortController().signal);
  await connection.close();
};

export const storedState = async (destination: Destination, table: string) => {
  const connection = await destination.connect();
  const raw = await connection.readState(table, new AbortController().signal);

  await connection.close();

  return raw === undefined ? undefined : Schema.decodeSync(StateJson)(raw);
};

export const observing = (
  inner: Destination,
  answer: (
    observed: ObservedTable,
    expected: TableSchema,
    where: "hint" | "claim",
  ) => ObservedTable,
): Destination => ({
  name: inner.name,
  classify: inner.classify,
  connect: async () => {
    const connection = await inner.connect();

    return {
      ...connection,
      observe: async (expected, signal) =>
        answer(await connection.observe(expected, signal), expected, "hint"),
      begin: async (): Promise<DestinationTransaction> => {
        const transaction = await connection.begin();

        return {
          ...transaction,
          observe: async (expected) =>
            answer(await transaction.observe(expected), expected, "claim"),
        };
      },
    };
  },
});

export interface LookCounts {
  connectionObserves: number;
  transactionObserves: number;
  hasRows: number;
}

export const countingLooks = (inner: Destination, counts: LookCounts): Destination => ({
  name: inner.name,
  classify: inner.classify,
  connect: async () => {
    const connection = await inner.connect();

    return {
      ...connection,
      observe: async (expected, signal) => {
        counts.connectionObserves += 1;

        return connection.observe(expected, signal);
      },
      begin: async (): Promise<DestinationTransaction> => {
        const transaction = await connection.begin();

        return {
          ...transaction,
          observe: async (expected) => {
            counts.transactionObserves += 1;

            return transaction.observe(expected);
          },
          hasRows: async (table) => {
            counts.hasRows += 1;

            return transaction.hasRows(table);
          },
        };
      },
    };
  },
});

export const recordingChanges = (
  inner: Destination,
  applied: Array<SchemaChange>,
): Destination => ({
  name: inner.name,
  classify: inner.classify,
  connect: async () => {
    const connection = await inner.connect();

    return {
      ...connection,
      begin: async (): Promise<DestinationTransaction> => {
        const transaction = await connection.begin();

        return {
          ...transaction,
          applySchemaChanges: async (changes) => {
            applied.push(...changes);
            await transaction.applySchemaChanges(changes);
          },
        };
      },
    };
  },
});

export const tableRows = (destination: MemoryDestination, table: string): ReadonlyArray<Row> =>
  destination
    .rows(table)
    .map(({ _datatap_load_id: _loadId, ...row }) => row)
    .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));

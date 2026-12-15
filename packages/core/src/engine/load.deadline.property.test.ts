import { describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  Items,
  Shape,
  positional,
  recordsOf,
  shapedResource,
  stored,
} from "../checkpoint.test-utils.ts";
import type { Item } from "../checkpoint.test-utils.ts";
import { datatap } from "../datatap.ts";
import type { Destination } from "../destination.ts";
import { memory } from "../memory.ts";
import { RunError } from "../index.ts";
import { position } from "../position.ts";
import { intBetween } from "../property.test-utils.ts";
import { resource } from "../resource.ts";
import type { Resource } from "../resource.ts";
import { DestinationClient } from "./client.ts";
import { Progress } from "./progress.ts";
import type { ProgressEvent } from "./progress.ts";
import { runResources } from "./run.ts";

const runWithin = Effect.fnUntraced(function* (
  destination: Destination,
  resources: ReadonlyArray<Resource>,
  options: {
    readonly batchSize: number;
    readonly deadline: number | undefined;
    readonly loadId: string;
    readonly events?: Array<ProgressEvent>;
  },
) {
  const startedAt = yield* Clock.currentTimeMillis;

  return yield* runResources(
    {
      loadId: options.loadId,
      batchSize: options.batchSize,
      fullRefresh: false,
      restart: false,
      deadlineAt: options.deadline === undefined ? undefined : startedAt + options.deadline,
      signal: yield* Effect.abortSignal,
    },
    resources,
  ).pipe(
    Effect.provide([
      DestinationClient.layer(destination),
      Progress.layer((event) => {
        options.events?.push(event);
      }),
    ]),
  );
});

const other = resource("other", { write: "merge", primaryKey: "id", load: () => [{ id: 1 }] });

const firstLatePosition = (items: ReadonlyArray<Item>, deadline: number) =>
  items.findIndex((item, index) => item === "position" && index + 1 >= deadline);

describe("a run with a deadline", () => {
  it.effect.prop(
    "stops partial at the first position at or past the deadline, skips the resources after it, and converges over reruns",
    [Schema.Struct({ shape: Shape, items: Items, deadline: intBetween(1, 16) })],
    ([{ shape, items, deadline }]) =>
      Effect.gen(function* () {
        const clock = yield* TestClock.testClockWith(Effect.succeed);
        const services = yield* Effect.context();
        const tick = () => Effect.runPromiseWith(services)(clock.adjust(1));
        const ticking = shapedResource(shape, positional(items, { beforeItem: tick }));
        const destination = memory();
        const reference = memory();
        const late = firstLatePosition(items, deadline);

        const events: Array<ProgressEvent> = [];
        const first = yield* runWithin(destination, [ticking, other], {
          batchSize: shape.batchSize,
          deadline,
          loadId: "first",
          events,
        });
        const afterFirst = yield* Effect.promise(() => stored(destination));

        const statuses = [first.resources[0]?.status];

        for (
          let attempt = 0;
          attempt <= items.length && statuses.at(-1) !== "loaded";
          attempt += 1
        ) {
          const rerun = yield* runWithin(destination, [ticking], {
            batchSize: shape.batchSize,
            deadline,
            loadId: `rerun-${attempt}`,
          });

          statuses.push(rerun.resources[0]?.status);
        }

        yield* runWithin(reference, [shapedResource(shape, positional(items))], {
          batchSize: shape.batchSize,
          deadline: undefined,
          loadId: "reference",
        });

        const loadedRows =
          late === -1 ? recordsOf(items).length : recordsOf(items.slice(0, late)).length;
        const otherLoads = late === -1 && items.length < deadline;

        expect(
          first.resources.map(({ status, rowCount, schemaChanges }) => ({
            status,
            rowCount,
            schemaChanges: schemaChanges.length,
          })),
        ).toStrictEqual([
          {
            status: late === -1 ? "loaded" : "partial",
            rowCount: loadedRows,
            schemaChanges: loadedRows > 0 ? 1 : 0,
          },
          otherLoads
            ? { status: "loaded", rowCount: 1, schemaChanges: 1 }
            : { status: "skipped", rowCount: 0, schemaChanges: 0 },
        ]);
        expect(events.filter(({ resource }) => resource === "items").at(-1)).toStrictEqual({
          kind: late === -1 ? "resource-finished" : "resource-partial",
          resource: "items",
          totalRows: loadedRows,
        });
        expect(afterFirst.state?.progress?.position).toBe(
          late === -1 ? undefined : String(late + 1),
        );
        expect(statuses.at(-1)).toBe("loaded");
        expect(yield* Effect.promise(() => stored(destination))).toStrictEqual(
          yield* Effect.promise(() => stored(reference)),
        );
      }),
    { arbitrary: { runs: 150 } },
  );

  it.effect(
    "stops partial without pulling the next page when committing a checkpoint pushes the clock past the deadline",
    () =>
      Effect.gen(function* () {
        const clock = yield* TestClock.testClockWith(Effect.succeed);
        const services = yield* Effect.context();
        const inner = memory();
        let page2Fetched = false;

        const slowCommit: Destination = {
          ...inner,
          connect: async () => {
            const connection = await inner.connect();

            return {
              ...connection,
              begin: async () => {
                const transaction = await connection.begin();

                return {
                  ...transaction,
                  commit: async (signal) => {
                    await transaction.commit(signal);
                    await Effect.runPromiseWith(services)(clock.adjust(60));
                  },
                };
              },
            };
          },
        };

        const paged = resource("items", {
          write: "merge",
          primaryKey: "id",
          async *load() {
            yield [{ id: 1 }];
            yield position("p1");
            page2Fetched = true;
            yield [{ id: 2 }];
          },
        });

        const outcome = yield* runWithin(slowCommit, [paged], {
          batchSize: 1,
          deadline: 50,
          loadId: "slow-commit",
        });

        expect({
          status: outcome.resources[0]?.status,
          rowCount: outcome.resources[0]?.rowCount,
          page2Fetched,
          stored: yield* Effect.promise(() => stored(inner)),
        }).toStrictEqual({
          status: "partial",
          rowCount: 1,
          page2Fetched: false,
          stored: {
            rows: [{ id: 1 }],
            state: {
              version: 2,
              schema: {
                name: "items",
                writeDisposition: "merge",
                columns: [
                  { name: "_datatap_load_id", type: "text", primaryKey: false },
                  { name: "id", type: "bigint", primaryKey: true },
                ],
              },
              progress: { loadId: "slow-commit", position: "p1" },
            },
          },
        });
      }),
  );

  it("fails with CancelledError without opening a second transaction when signal aborts after a checkpoint commit", async () => {
    const inner = memory();
    const controller = new AbortController();
    let begins = 0;
    let page2Pulled = false;

    const guarded: Destination = {
      ...inner,
      connect: async () => {
        const connection = await inner.connect();

        return {
          ...connection,
          begin: async () => {
            begins += 1;

            if (begins > 1) {
              throw new Error("begin should not be called after cancellation");
            }

            return connection.begin();
          },
        };
      },
    };

    const paged = resource("items", {
      write: "merge",
      primaryKey: "id",
      async *load() {
        yield [{ id: 1 }];
        yield position("p1");
        page2Pulled = true;
        yield [{ id: 2 }];
      },
    });

    const failure = await datatap({ destination: guarded, batchSize: 1 })
      .run(paged, {
        signal: controller.signal,
        onProgress: (event) => {
          if (event.kind === "resource-checkpointed") {
            controller.abort();
          }
        },
      })
      .then(
        () => undefined,
        (error: unknown) => (error instanceof RunError ? error.kind : String(error)),
      );

    expect({
      kind: failure,
      begins,
      page2Pulled,
      rows: inner.rows("items").map((row) => row["id"]),
    }).toStrictEqual({
      kind: "cancelled",
      begins: 1,
      page2Pulled: false,
      rows: [1],
    });
  });

  it.effect(
    "aborts the resource signal before running its finally block when a deadline stops it early",
    () =>
      Effect.gen(function* () {
        const clock = yield* TestClock.testClockWith(Effect.succeed);
        const services = yield* Effect.context();
        const destination = memory();
        let abortedInFinally = false;

        const paged = resource("items", {
          write: "merge",
          primaryKey: "id",
          async *load({ signal }) {
            try {
              yield [{ id: 1 }];
              await Effect.runPromiseWith(services)(clock.adjust(60));
              yield position("p1");
              yield [{ id: 2 }];
            } finally {
              abortedInFinally = signal.aborted;
            }
          },
        });

        const outcome = yield* runWithin(destination, [paged], {
          batchSize: 10,
          deadline: 50,
          loadId: "deadline-finally",
        });

        expect({
          status: outcome.resources[0]?.status,
          rowCount: outcome.resources[0]?.rowCount,
          abortedInFinally,
        }).toStrictEqual({
          status: "partial",
          rowCount: 1,
          abortedInFinally: true,
        });
      }),
  );
});

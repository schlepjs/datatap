import { describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Layer, Schema } from "effect";

import { Items, Shape, positional, shapedResource, stored } from "../checkpoint.test-utils.ts";
import { memory } from "../memory.ts";
import type { MemoryDestination } from "../memory.ts";
import { intBetween } from "../property.test-utils.ts";
import { StateJson } from "../state.ts";
import { DestinationClient } from "./client.ts";
import { Progress } from "./progress.ts";
import { runResources } from "./run.ts";

const Takeover = Schema.Struct({
  shape: Schema.Struct({ ...Shape.fields, write: Schema.Literal("append") }),
  items: Items,
  at: intBetween(0, 16),
  mode: Schema.Literals(["drop", "other-loadId", "other-position"]),
});

type Mode = (typeof Takeover.Type)["mode"];

const decodeState = Schema.decodeUnknownSync(StateJson);
const encodeState = Schema.encodeSync(StateJson);

const takeOver = (destination: MemoryDestination, mode: Mode) =>
  Effect.promise(async () => {
    const connection = await destination.connect();
    const transaction = await connection.begin();
    const signal = new AbortController().signal;
    const raw = await transaction.claim("items", signal);
    const current = raw === undefined ? { version: 2 as const } : decodeState(raw);
    const held = current.progress;
    const next = encodeState({
      ...current,
      progress:
        mode === "drop"
          ? undefined
          : {
              loadId: mode === "other-loadId" ? "someone-else" : (held?.loadId ?? "someone-else"),
              position: mode === "other-position" ? "elsewhere" : (held?.position ?? "0"),
            },
    });

    await transaction.writeState("items", next);
    await transaction.commit(signal);
    await connection.close();

    return next;
  });

const overtaken = (destination: MemoryDestination, at: number, mode: Mode) => {
  const written: Array<string> = [];
  const layer = Layer.effect(
    DestinationClient,
    Effect.gen(function* () {
      const real = yield* DestinationClient;
      let transactions = 0;

      return DestinationClient.of({
        destination: real.destination,
        readState: real.readState,
        observe: real.observe,
        transaction: (signal, work) =>
          Effect.suspend(() => {
            transactions += 1;

            return transactions === at
              ? Effect.flatMap(takeOver(destination, mode), (next) => {
                  written.push(next);

                  return real.transaction(signal, work);
                })
              : real.transaction(signal, work);
          }),
      });
    }),
  ).pipe(Layer.provide(DestinationClient.layer(destination)));

  return { written, layer };
};

const context = Effect.fnUntraced(function* (batchSize: number) {
  yield* Clock.currentTimeMillis;

  return {
    loadId: "mine",
    batchSize,
    fullRefresh: false,
    restart: false,
    deadlineAt: undefined,
    signal: yield* Effect.abortSignal,
  };
});

describe("a run that no longer owns its table", () => {
  it.effect.prop(
    "stops partial with the rows it already committed, and writes nothing after another run changed the stored progress",
    [Takeover],
    ([{ shape, items, at, mode }]) =>
      Effect.gen(function* () {
        const source = shapedResource(shape, positional(items, { pageSize: shape.pageSize }));
        const reference = memory();
        const totals: Array<number> = [];
        const counting = Layer.mergeAll(
          DestinationClient.layer(reference),
          Layer.succeed(Progress)(
            Progress.of({
              report: (event) =>
                Effect.sync(() => {
                  if (event.kind === "resource-checkpointed") {
                    totals.push(event.totalRows);
                  }
                }),
            }),
          ),
        );

        const uninterrupted = yield* runResources(yield* context(shape.batchSize), [source]).pipe(
          Effect.provide(counting),
        );

        const transactionNumber = 1 + (at % (totals.length + 1));
        const destination = memory();
        const { written, layer } = overtaken(destination, transactionNumber, mode);
        const run = yield* runResources(yield* context(shape.batchSize), [source]).pipe(
          Effect.provide(Layer.mergeAll(layer, Progress.layer(undefined))),
        );
        const stillOwned = transactionNumber === 1 && mode === "drop";
        const committed = transactionNumber === 1 ? 0 : (totals[transactionNumber - 2] ?? 0);
        const after = yield* Effect.promise(() => stored(destination));
        const expected = yield* Effect.promise(() => stored(reference));
        const rawState = yield* Effect.promise(async () => {
          const connection = await destination.connect();
          const raw = await connection.readState("items", new AbortController().signal);

          await connection.close();

          return raw;
        });

        expect({
          status: run.resources[0]?.status,
          rowCount: run.resources[0]?.rowCount,
          rows: after.rows.length,
          state: rawState,
        }).toStrictEqual(
          stillOwned
            ? {
                status: "loaded",
                rowCount: uninterrupted.resources[0]?.rowCount,
                rows: expected.rows.length,
                state: encodeState(expected.state ?? { version: 2 }),
              }
            : { status: "partial", rowCount: committed, rows: committed, state: written[0] },
        );
      }),
    { arbitrary: { runs: 200 } },
  );
});

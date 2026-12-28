import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { datatap } from "../datatap.ts";
import type { Destination } from "../destination.ts";
import { failureOf, storedState, tableRows } from "../drift.test-utils.ts";
import { memory } from "../memory.ts";
import type { MemoryDestination } from "../memory.ts";
import { position } from "../position.ts";
import { intBetween } from "../property.test-utils.ts";
import { resource } from "../resource.ts";
import type { ResourceContext } from "../resource.ts";
import { cursorMark } from "./incremental.ts";
import type { LoadResult } from "./run.ts";

const Write = Schema.Struct({
  kind: Schema.Literal("write"),
  id: intBetween(1, 5),
  gone: Schema.Boolean,
});

const Follow = Schema.Struct({
  kind: Schema.Literal("follow"),
  mode: Schema.Literals(["plain", "restart", "fullRefresh"]),
  crashAfter: Schema.NullOr(intBetween(0, 3)),
});

const Scenario = Schema.Struct({
  first: Schema.Array(intBetween(1, 5)).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
  steps: Schema.Array(
    Schema.Union([
      Follow,
      Write,
      Schema.Struct({ kind: Schema.Literal("load without following") }),
      Schema.Struct({ kind: Schema.Literal("drop the copy") }),
    ]),
  ).check(Schema.isMinLength(3), Schema.isMaxLength(9)),
  batchSize: intBetween(1, 3),
});

const orders = (ids: ReadonlyArray<number>) => {
  const table = new Map(ids.map((id) => [id, 0]));
  const log: Array<number> = [];
  const gone = new WeakSet<object>();

  const copy = function* (resumeFrom: string | undefined) {
    const [at = log.length, after = 0] = resumeFrom?.split(":").map(Number) ?? [];

    yield cursorMark(undefined, at);

    for (const [id, version] of [...table].toSorted(([left], [right]) => left - right)) {
      if (id > after) {
        yield { id, version, at: at - 0.5 };
        yield position(`${at}:${id}`);
      }
    }
  };

  const changesSince = function* (cursor: number) {
    yield cursorMark(cursor, log.length);

    for (const id of new Set(log.slice(cursor))) {
      const record = { id, version: table.get(id) ?? -1, at: log.length };

      if (!table.has(id)) {
        gone.add(record);
      }

      yield record;
    }
  };

  return {
    write: ({ id, gone: deleted }: typeof Write.Type) => {
      log.push(id);

      if (deleted) {
        table.delete(id);
      } else {
        table.set(id, log.length);
      }
    },
    rows: () =>
      [...table]
        .map(([id, version]) => ({ id, version }))
        .toSorted((left, right) => left.id - right.id),
    loaded: resource("orders", {
      write: "merge",
      primaryKey: "id",
      load: () => [...table].map(([id, version]) => ({ id, version })),
    }),
    following: (crashAfter: number | null = null) =>
      resource<Iterable<object>, { readonly id: number; readonly at: number }>("orders", {
        write: "merge",
        primaryKey: "id",
        cursor: { field: "at" },
        deleted: (record) => gone.has(record),
        *load({ lastValue, resumeFrom }: ResourceContext) {
          let rows = 0;

          for (const item of lastValue === undefined
            ? copy(resumeFrom)
            : changesSince(Number(lastValue))) {
            if ("id" in item) {
              if (rows === crashAfter) {
                throw new Error("The source crashed.");
              }

              rows += 1;
            }

            yield item;
          }
        },
      }),
  };
};

const holdsTable = (destination: MemoryDestination) => destination.tables().length > 0;

const copied = (destination: MemoryDestination) =>
  (holdsTable(destination) ? tableRows(destination, "orders") : [])
    .map(({ id, version }) => ({ id, version }))
    .toSorted((left, right) => Number(left.id) - Number(right.id));

const REFUSED = {
  kind: "data",
  message: expect.stringContaining("already holds rows"),
  hint: expect.stringContaining("fullRefresh: true"),
};

const beforeItsTransaction = (
  inner: MemoryDestination,
  work: () => Promise<LoadResult>,
): Destination => ({
  ...inner,
  connect: async () => {
    const connection = await inner.connect();

    return {
      ...connection,
      begin: async () => {
        await work();

        return connection.begin();
      },
    };
  },
});

describe("a copy that a cursor mark starts", () => {
  it.effect.prop(
    "ends equal to the source, or is refused exactly when the table holds rows of another load",
    [Scenario],
    ([{ first, steps, batchSize }]) =>
      Effect.promise(async () => {
        const source = orders(first);
        const destination = memory();
        const tap = datatap({ destination, batchSize });

        const follow = async ({ mode, crashAfter }: Omit<typeof Follow.Type, "kind">) => {
          const state = await storedState(destination, "orders");
          const before = copied(destination);
          const mixes =
            state?.schema !== undefined &&
            holdsTable(destination) &&
            state.cursor === undefined &&
            mode !== "fullRefresh" &&
            (mode === "restart" || state.progress === undefined);
          const run = tap.run(source.following(crashAfter), { [mode]: true });
          const error = await run.then(
            () => undefined,
            () => failureOf(run),
          );
          const crashed = error?.message.includes("The source crashed.") === true;
          const wanted = mixes ? expect.objectContaining(REFUSED) : undefined;

          expect(error).toEqual(crashed ? error : wanted);
          expect(mixes ? copied(destination) : before).toStrictEqual(before);

          return mixes;
        };

        for (const step of steps) {
          if (step.kind === "write") {
            source.write(step);
          } else if (step.kind === "follow") {
            await follow(step);
          } else if (step.kind === "load without following") {
            await tap.run(source.loaded);
          } else if (holdsTable(destination)) {
            destination.dropTable("orders");
          }
        }

        if (await follow({ mode: "plain", crashAfter: null })) {
          await follow({ mode: "fullRefresh", crashAfter: null });
        }

        await follow({ mode: "restart", crashAfter: null });

        expect(copied(destination)).toStrictEqual(source.rows());
      }),
    { arbitrary: { runs: 300 } },
  );

  it("is refused over the rows of an unfinished copy that restart: true sets aside", async () => {
    const source = orders([1, 2, 3]);
    const destination = memory();
    const tap = datatap({ destination, batchSize: 1 });

    await failureOf(tap.run(source.following(2)));
    source.write({ kind: "write", id: 1, gone: true });

    const refused = await failureOf(tap.run(source.following(), { restart: true }));

    expect(refused).toMatchObject({ ...REFUSED, retryable: false });
    expect(refused.cause).toMatchObject({ _tag: "DataError", resource: "orders" });
    expect(copied(destination).map(({ id }) => id)).toStrictEqual([1, 2]);

    await tap.run(source.following());
    await tap.run(source.following());

    expect(copied(destination)).toStrictEqual(source.rows());
  });

  it("stops partial when another first run finished before its transaction", async () => {
    const source = orders([1, 2, 3]);
    const destination = memory();
    const overtaken = datatap({
      destination: beforeItsTransaction(destination, () =>
        datatap({ destination }).run(source.following()),
      ),
    });

    expect((await overtaken.run(source.following())).resources).toMatchObject([
      { status: "partial", rowCount: 0 },
    ]);
    expect(copied(destination)).toStrictEqual(source.rows());
  });
});

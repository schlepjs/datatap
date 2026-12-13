import { datatap, resource, RunError } from "@datatap/core";
import type { ResourceContext } from "@datatap/core";
import { expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { withHarness } from "./harness.ts";
import type { DestinationContract, DestinationHarness } from "./harness.ts";

type Write = "append" | "replace" | "merge";

const Scenario = Schema.Struct({
  write: Schema.Literals(["append", "replace", "merge"]),
  incremental: Schema.Boolean,
  ids: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 9 }))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(5),
  ),
});

type Scenario = typeof Scenario.Type;

interface Source {
  readonly rows: ReadonlyArray<{ readonly id: number; readonly v: number }>;
  readonly before?: () => Promise<void>;
}

const rowsOf = (ids: ReadonlyArray<number>) =>
  [...new Set(ids)].toSorted((left, right) => left - right).map((id) => ({ id, v: id * 10 }));

const itemsResource = (write: Write, incremental: boolean, key: "id" | "v", source: Source) => {
  const options = {
    cursor: incremental && write !== "replace" ? { field: "id" as const } : undefined,
    async *load({ lastValue }: ResourceContext) {
      await source.before?.();

      for (const row of source.rows) {
        if (lastValue === undefined || row.id >= Number(lastValue)) {
          yield { ...row };
        }
      }
    },
  };

  switch (write) {
    case "merge":
      return resource("items", { ...options, write, primaryKey: key });
    case "replace":
      return resource("items", { ...options, write });
    case "append":
      return resource("items", { ...options, write });
  }
};

const stored = async (harness: DestinationHarness) =>
  (await harness.readRows("items"))
    .map((row) => ({ id: Number(row["id"]), v: Number(row["v"]) }))
    .toSorted((left, right) => left.id - right.id);

const failureOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error_: unknown) => error_,
  );

  if (!(error instanceof RunError)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return error;
};

const hooksOf = (harness: DestinationHarness) => {
  const { dropTable, dropState } = harness;

  if (dropTable === undefined || dropState === undefined) {
    throw new Error(
      "A destination that supports drift must give its harness dropTable and dropState.",
    );
  }

  return { dropTable, dropState };
};

const editHooksOf = (harness: DestinationHarness) => {
  const { createTable, dropColumn } = harness;

  if (createTable === undefined || dropColumn === undefined) {
    throw new Error(
      "A destination that supports hand edits must give its harness createTable and dropColumn.",
    );
  }

  return { createTable, dropColumn };
};

export const describeDriftCases = (contract: DestinationContract, runs: number) => {
  const writeOf = (scenario: Scenario): Write =>
    scenario.write === "merge" && !contract.supportsMerge ? "append" : scenario.write;
  const cursorWriteOf = (scenario: Scenario): Write =>
    writeOf(scenario) === "replace" ? "append" : writeOf(scenario);

  it.effect.prop(
    "loads everything again from the beginning after the table was dropped, and lets a merge table change its primary key",
    [Scenario],
    ([scenario]) =>
      withHarness(contract.create, async (harness) => {
        const { dropTable } = hooksOf(harness);
        const write = writeOf(scenario);
        const rows = rowsOf(scenario.ids);
        const tap = datatap({ destination: harness.destination });

        await tap.run(itemsResource(write, scenario.incremental, "id", { rows }));
        await dropTable("items");
        await tap.run(itemsResource(write, scenario.incremental, "v", { rows }));

        expect(await stored(harness)).toStrictEqual(rows);
      }),
    { arbitrary: { runs } },
  );

  it.effect.prop(
    "refuses to write over rows it holds no state for",
    [Scenario],
    ([scenario]) =>
      withHarness(contract.create, async (harness) => {
        const { dropState } = hooksOf(harness);
        const write = writeOf(scenario);
        const rows = rowsOf(scenario.ids);
        const tap = datatap({ destination: harness.destination });
        const items = itemsResource(write, scenario.incremental, "id", { rows });

        await tap.run(items);
        await dropState("items");

        const error = await failureOf(tap.run(items));

        expect(error.cause).toMatchObject({ _tag: "DataError", resource: "items" });
        expect(error.retryable).toBe(false);
        expect(await stored(harness)).toStrictEqual(rows);
      }),
    { arbitrary: { runs } },
  );

  it.effect.prop(
    "adopts an existing empty table that has no state",
    [Scenario],
    ([scenario]) =>
      withHarness(contract.create, async (harness) => {
        const { dropState } = hooksOf(harness);
        const write = writeOf(scenario) === "replace" ? "replace" : "append";
        const rows = rowsOf(scenario.ids);
        const tap = datatap({ destination: harness.destination });

        await tap.run(itemsResource("replace", false, "id", { rows }));
        await tap.run(itemsResource("replace", false, "id", { rows: [] }));
        await dropState("items");
        await tap.run(itemsResource(write, false, "id", { rows }));

        expect(await stored(harness)).toStrictEqual(rows);
      }),
    { arbitrary: { runs } },
  );

  it.effect.prop(
    "stops with a retryable error and writes nothing when the table vanishes between the hint and the claim of a run that resumes from its cursor",
    [Scenario],
    ([scenario]) =>
      withHarness(contract.create, async (harness) => {
        const { dropTable } = hooksOf(harness);
        const write = cursorWriteOf(scenario);
        const rows = rowsOf(scenario.ids);
        const tap = datatap({ destination: harness.destination });
        const plain = itemsResource(write, true, "id", { rows });

        await tap.run(plain);

        const error = await failureOf(
          tap.run(
            itemsResource(write, true, "id", {
              rows,
              before: async () => {
                await dropTable("items");
              },
            }),
          ),
        );

        expect(error.retryable).toBe(true);
        expect(error.kind).toBe("transient");
        expect(await harness.readRows("items").catch(() => [])).toStrictEqual([]);

        await tap.run(plain);

        expect(await stored(harness)).toStrictEqual(rows);
      }),
    { arbitrary: { runs } },
  );

  it.effect(
    "sees in a transaction the table and columns that same transaction created, and none after a rollback",
    () =>
      withHarness(contract.create, async (harness) => {
        const signal = new AbortController().signal;
        const id = { name: "id", type: "bigint", primaryKey: false } as const;
        const v = { name: "v", type: "bigint", primaryKey: false } as const;
        const narrow = { name: "items", writeDisposition: "append", columns: [id] } as const;
        const wide = { name: "items", writeDisposition: "append", columns: [id, v] } as const;
        const connection = await harness.destination.connect();

        try {
          expect(await connection.observe(wide, signal)).toStrictEqual({ kind: "absent" });

          const transaction = await connection.begin();

          await transaction.claim("items", signal);
          expect(await transaction.observe(wide)).toStrictEqual({ kind: "absent" });

          await transaction.applySchemaChanges([{ kind: "create-table", table: narrow }]);
          expect(await transaction.observe(narrow)).toStrictEqual({ kind: "present", drift: [] });
          expect(await transaction.observe(wide)).toStrictEqual({
            kind: "present",
            drift: [{ kind: "missing", column: "v" }],
          });

          await transaction.applySchemaChanges([
            { kind: "add-columns", table: wide, columns: [v] },
          ]);
          expect(await transaction.observe(wide)).toStrictEqual({ kind: "present", drift: [] });

          await transaction.rollback();
          expect(await connection.observe(wide, signal)).toStrictEqual({ kind: "absent" });
        } finally {
          await connection.close();
        }
      }),
  );

  if (contract.supportsMerge) {
    it.effect("lets a merge resource change its primary key once the table is dropped (#81)", () =>
      withHarness(contract.create, async (harness) => {
        const { dropTable } = hooksOf(harness);
        const rows = rowsOf([1, 2, 3]);
        const tap = datatap({ destination: harness.destination });

        await tap.run(itemsResource("merge", false, "id", { rows }));

        const refused = await failureOf(tap.run(itemsResource("merge", false, "v", { rows })));

        expect(refused.retryable).toBe(false);

        await dropTable("items");
        await tap.run(itemsResource("merge", false, "v", { rows }));

        expect(await stored(harness)).toStrictEqual(rows);
      }),
    );
  }

  it.effect("stops a replace resource that finds rows but no state, and leaves them (#82)", () =>
    withHarness(contract.create, async (harness) => {
      const { dropState } = hooksOf(harness);
      const rows = rowsOf([1, 2, 3]);
      const tap = datatap({ destination: harness.destination });
      const items = itemsResource("replace", false, "id", { rows });

      await tap.run(items);
      await dropState("items");

      const error = await failureOf(tap.run(items));

      expect(error.cause).toMatchObject({ _tag: "DataError", resource: "items" });
      expect(await stored(harness)).toStrictEqual(rows);
    }),
  );

  if (contract.supportsHandEdits !== true) {
    return;
  }

  it.effect.prop(
    "adopts a table made by hand, empty and with no state, and adds the columns it lacks",
    [Scenario],
    ([scenario]) =>
      withHarness(contract.create, async (harness) => {
        const { createTable } = editHooksOf(harness);
        const write = writeOf(scenario);
        const rows = rowsOf(scenario.ids);

        await createTable("items", ["id"], write === "merge" ? ["id"] : []);
        await datatap({ destination: harness.destination }).run(
          itemsResource(write, false, "id", { rows }),
        );

        expect(await stored(harness)).toStrictEqual(rows);
      }),
    { arbitrary: { runs } },
  );

  it.effect.prop(
    "refuses a run after a column was dropped by hand, naming it, and adds it back on a fullRefresh run",
    [Scenario],
    ([scenario]) =>
      withHarness(contract.create, async (harness) => {
        const { dropColumn } = editHooksOf(harness);
        const write = writeOf(scenario) === "replace" ? "append" : writeOf(scenario);
        const rows = rowsOf(scenario.ids);
        const tap = datatap({ destination: harness.destination });
        const items = itemsResource(write, scenario.incremental, "id", { rows });

        await tap.run(items);
        await dropColumn("items", "v");

        const error = await failureOf(tap.run(items));

        expect(error.cause).toMatchObject({ _tag: "DataError", resource: "items" });
        expect(String(error.cause)).toContain('"v"');
        expect(error.retryable).toBe(false);

        await tap.run(items, { fullRefresh: true });

        expect(await stored(harness)).toStrictEqual(rows);
      }),
    { arbitrary: { runs } },
  );
};

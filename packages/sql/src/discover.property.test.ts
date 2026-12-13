import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { discover, editDistance } from "./discover.ts";
import type { DiscoveredTable } from "./discover.ts";

const NAMES = ["id", "tenant", "updated_at", "label", "created", "email"];

const Name = Schema.Literals(NAMES);

const TableSpec = Schema.Struct({
  columns: Schema.Array(Schema.Struct({ name: Name, nullable: Schema.Boolean })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(6),
  ),
  keyLength: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  keyReversed: Schema.Boolean,
});

const Tables = Schema.Array(TableSpec).check(Schema.isMaxLength(5));

const tablesOf = (specs: ReadonlyArray<typeof TableSpec.Type>): ReadonlyArray<DiscoveredTable> =>
  specs.map((spec, index) => {
    const columns = [...new Map(spec.columns.map((column) => [column.name, column])).values()];
    const key = columns.slice(0, spec.keyLength).map(({ name }) => name);

    return {
      name: `table_${index}`,
      primaryKey: spec.keyReversed ? key.toReversed() : key,
      columns,
    };
  });

const loaded = (result: ReturnType<typeof discover>) =>
  result.kind === "tables" ? result.tables : [];

describe("discover", () => {
  it.prop(
    "builds one resource per table, merging on a found key and replacing without one",
    [Tables],
    ([specs]) => {
      const found = tablesOf(specs);

      expect(loaded(discover(found, undefined))).toStrictEqual(
        found.map((table) => ({
          name: table.name,
          options:
            table.primaryKey.length > 0
              ? { primaryKey: table.primaryKey, write: "merge" }
              : { write: "replace" },
        })),
      );
    },
  );

  it.prop(
    "skips each table configure answers false for and keeps the rest in order",
    [Tables, Schema.Array(Schema.Boolean)],
    ([specs, skips]) => {
      const found = tablesOf(specs);
      const skipped = new Set(found.filter((_, index) => skips[index] === true));

      expect(
        loaded(discover(found, (table) => (skipped.has(table) ? false : {}))).map(
          ({ name }) => name,
        ),
      ).toStrictEqual(found.filter((table) => !skipped.has(table)).map(({ name }) => name));
    },
  );

  it.prop(
    "spreads what configure returns over the defaults",
    [Tables, Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))],
    ([specs, pageSize]) => {
      const found = tablesOf(specs);
      const kept = loaded(discover(found, () => ({ pageSize })));
      const replaced = loaded(discover(found, () => ({ write: "append" })));

      expect(kept).toStrictEqual(
        loaded(discover(found, undefined)).map(({ name, options }) => ({
          name,
          options: { ...options, pageSize },
        })),
      );
      expect(replaced.every(({ options }) => options.write === "append")).toBe(true);
    },
  );

  it.prop(
    "appends to a table without a key once configure gives it a cursor",
    [Tables],
    ([specs]) => {
      const found = tablesOf(specs).map((table) => ({
        ...table,
        columns: table.columns.map(({ name }) => ({ name, nullable: false })),
      }));

      expect(
        loaded(
          discover(found, (table) => ({ cursor: { field: table.columns[0]?.name ?? "" } })),
        ).map(({ options }) => options.write),
      ).toStrictEqual(found.map((table) => (table.primaryKey.length > 0 ? "merge" : "append")));
    },
  );

  it.prop("keeps the options configure gives for a merge as they are", [Tables], ([specs]) => {
    const own = { write: "merge", primaryKey: ["x"], deleted: () => true } as const;

    expect(
      loaded(discover(tablesOf(specs), () => own)).map(({ options }) => options),
    ).toStrictEqual(tablesOf(specs).map(() => own));
  });

  it.prop("accepts a cursor only on a NOT NULL column of the same table", [Tables], ([specs]) => {
    const found = tablesOf(specs);

    for (const table of found) {
      for (const column of table.columns) {
        const result = discover([table], () => ({ cursor: { field: column.name } }));

        expect(result).toMatchObject(
          column.nullable
            ? {
                kind: "invalid",
                table: table.name,
                message: expect.stringContaining(column.name),
                hint: expect.stringContaining("NOT NULL"),
              }
            : { kind: "tables" },
        );
      }
    }
  });

  it.prop(
    "rejects a cursor on a missing column and suggests the nearest real column",
    [TableSpec, Name],
    ([spec, typo]) => {
      const [table] = tablesOf([spec]);

      if (table === undefined) {
        return;
      }

      const field = `${typo}x`;
      const result = discover([table], () => ({ cursor: { field } }));
      const best = Math.min(...table.columns.map(({ name }) => editDistance(field, name)));

      const nearestNames = table.columns
        .map(({ name }) => name)
        .filter((name) => editDistance(field, name) === best);

      expect(result).toMatchObject({
        kind: "invalid",
        table: table.name,
        message: expect.stringContaining(field),
      });
      expect(
        nearestNames.some((name) =>
          (result.kind === "invalid" ? result.hint : "").includes(`"${name}"`),
        ),
      ).toBe(true);
    },
  );

  it.prop(
    "reports the first invalid table, naming it, before any later table",
    [Tables],
    ([specs]) => {
      const found = tablesOf(specs);
      const result = discover(found, () => ({ cursor: { field: "nope" } }));

      expect(result.kind === "invalid" ? result.table : undefined).toBe(found[0]?.name);
    },
  );

  it.prop("skipped tables are never checked", [Tables], ([specs]) => {
    expect(discover(tablesOf(specs), () => false)).toStrictEqual({ kind: "tables", tables: [] });
  });
});

describe("editDistance", () => {
  it.prop("is zero only for equal text and symmetric", [Schema.String, Schema.String], ([a, b]) => {
    expect(editDistance(a, b)).toBe(editDistance(b, a));
    expect(editDistance(a, b) === 0).toBe(a === b);
  });

  it.prop(
    "counts one edit for one inserted character",
    [Schema.String, Schema.Literals(["a", "b", "é"])],
    ([a, c]) => {
      expect(editDistance(a, `${a}${c}`)).toBe(1);
    },
  );

  it("counts the substitutions, insertions and deletions between kitten and sitting", () => {
    expect(editDistance("kitten", "sitting")).toBe(3);
  });

  it.prop(
    "counts one edit for one substituted character",
    [Schema.String, Schema.Literals(["a", "b"]), Schema.String],
    ([before, replaced, after]) => {
      expect(editDistance(`${before}${replaced}${after}`, `${before}z${after}`)).toBe(1);
    },
  );
});

describe("discover without columns", () => {
  it("says the table has no columns when a cursor names one", () => {
    expect(
      discover([{ name: "empty", primaryKey: [], columns: [] }], () => ({
        cursor: { field: "id" },
      })),
    ).toMatchObject({
      kind: "invalid",
      table: "empty",
      hint: expect.stringContaining("no columns"),
    });
  });
});

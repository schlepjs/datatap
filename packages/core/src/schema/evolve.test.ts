import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { resource } from "../resource.ts";
import { evolveTable } from "./evolve.ts";
import type { TableSchema } from "./types.ts";

const records = <Fields extends object>(...items: ReadonlyArray<Fields>) => items;

const issues = resource("issues", { primaryKey: "id", load: () => [] });

const merged = resource("issues", {
  write: "merge",
  primaryKey: "id",
  load: () => [],
});

describe("evolveTable", () => {
  it.effect("creates a table from the first batch", () =>
    Effect.gen(function* () {
      const evolution = yield* evolveTable(
        undefined,
        issues,
        records<object>({ id: 1, title: "a" }, { id: 2, labels: ["x"] }),
        "load-1",
      );

      expect(evolution.table).toStrictEqual({
        name: "issues",
        writeDisposition: "append",
        columns: [
          { name: "_datatap_load_id", type: "text", primaryKey: false },
          { name: "id", type: "bigint", primaryKey: true },
          { name: "title", type: "text", primaryKey: false },
          { name: "labels", type: "json", primaryKey: false },
        ],
      });
      expect(evolution.changes).toStrictEqual([{ kind: "create-table", table: evolution.table }]);
      expect(evolution.rows).toStrictEqual([
        { _datatap_load_id: "load-1", id: 1, title: "a" },
        { _datatap_load_id: "load-1", id: 2, labels: '["x"]' },
      ]);
    }),
  );

  it.effect("adds columns for new fields and reports them", () =>
    Effect.gen(function* () {
      const first = yield* evolveTable(undefined, issues, records({ id: 1 }), "l");
      const second = yield* evolveTable(
        first.table,
        issues,
        records({ id: 2, state: "open" }),
        "l",
      );

      expect(second.changes).toStrictEqual([
        {
          kind: "add-columns",
          table: second.table,
          columns: [{ name: "state", type: "text", primaryKey: false }],
        },
      ]);
    }),
  );

  it.effect("fails when a record is missing its primary key", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        evolveTable(undefined, issues, records({ title: "a" }), "l"),
      );

      expect(error).toMatchObject({
        _tag: "DataError",
        resource: "issues",
        message: 'A record is missing its primary key field "id".',
      });
    }),
  );

  it.effect("fails when a primary key value changes type", () =>
    Effect.gen(function* () {
      const first = yield* evolveTable(undefined, issues, records({ id: 1 }), "l");
      const error = yield* Effect.flip(evolveTable(first.table, issues, records({ id: "x" }), "l"));

      expect(error.message).toBe(
        'Primary key column "id" holds bigint values, but a record has a text value.',
      );
    }),
  );

  it.effect("fails on values it cannot store", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        evolveTable(undefined, issues, records({ id: 1, run: () => 1 }), "l"),
      );

      expect(error.message).toBe('Field "run" holds a value of type function.');
    }),
  );

  it.effect("refuses to switch an existing table to or from merge", () =>
    Effect.gen(function* () {
      const table: TableSchema = {
        name: "issues",
        writeDisposition: "append",
        columns: [{ name: "id", type: "bigint", primaryKey: true }],
      };
      const error = yield* Effect.flip(evolveTable(table, merged, records({ id: 1 }), "l"));

      expect(error.message).toContain('cannot switch to "merge"');
    }),
  );

  it.effect("refuses two fields that map to the same column", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        evolveTable(undefined, issues, records({ id: 1, fooBar: 1, foo_bar: 2 }), "l"),
      );

      expect(error.message).toBe(
        'Fields "fooBar" and "foo_bar" both map to column "foo_bar". Rename one of them in the resource\'s load function.',
      );
    }),
  );

  it.effect("names nested fields by their path when they collide", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        evolveTable(
          undefined,
          issues,
          records<object>({ id: 1, author: { name: "a", Name: "b" } }),
          "l",
        ),
      );

      expect(error.message).toContain(
        'Fields "author.name" and "author.Name" both map to column "author__name".',
      );
    }),
  );

  it.effect("refuses a field that maps to a column datatap reserves", () =>
    Effect.gen(function* () {
      const reserved = [
        "_datatap_load_id",
        "_datatap_deleted",
        "_datatap_version",
        "_datatap_stage_row",
      ];
      const messages = yield* Effect.forEach(
        reserved,
        (column) =>
          Effect.flip(evolveTable(undefined, issues, records({ id: 1, [column]: "x" }), "l")).pipe(
            Effect.map(({ message }) => message),
          ),
        { concurrency: 1 },
      );

      expect(messages).toStrictEqual(
        reserved.map(
          (column) =>
            `Field "${column}" maps to column "${column}", which datatap reserves for its own use. Rename it in the resource's load function.`,
        ),
      );
    }),
  );

  it.effect("refuses to change the primary key of a merge table", () =>
    Effect.gen(function* () {
      const first = yield* evolveTable(undefined, merged, records({ id: 1, org: "a" }), "l");
      const byIdAndOrg = resource("issues", {
        write: "merge",
        primaryKey: ["id", "org"],
        load: () => [],
      });
      const error = yield* Effect.flip(
        evolveTable(first.table, byIdAndOrg, records({ id: 1, org: "b" }), "l"),
      );

      expect(error.message).toBe(
        'Table "issues" merges by primary key (id) and cannot change to (id, org). Drop the table to change the primary key of a "merge" table.',
      );
    }),
  );

  it.effect("keeps merging when the primary key is only spelled differently", () =>
    Effect.gen(function* () {
      const first = yield* evolveTable(undefined, merged, records({ id: 1 }), "l");
      const spelled = resource("issues", {
        write: "merge",
        primaryKey: "ID",
        load: () => [],
      });
      const second = yield* evolveTable(first.table, spelled, records({ ID: 2 }), "l");

      expect(second.rows).toStrictEqual([{ _datatap_load_id: "l", id: 2 }]);
    }),
  );

  const variantCases: ReadonlyArray<{
    readonly what: string;
    readonly first: string | number | Date;
    readonly second: string | number | Date;
    readonly variants: ReadonlyArray<string>;
  }> = [
    { what: "a whole number into a double column", first: 1.5, second: 2, variants: [] },
    { what: "a fraction into a bigint column", first: 1, second: 1.5, variants: ["x__v_double"] },
    { what: "a date into a text column", first: "abc", second: new Date(0), variants: [] },
    {
      what: "text into a timestamp column",
      first: new Date(0),
      second: "abc",
      variants: ["x__v_text"],
    },
    {
      what: "a whole number into a text column",
      first: "abc",
      second: 1,
      variants: ["x__v_bigint"],
    },
    {
      what: "a date into a bigint column",
      first: 1,
      second: new Date(0),
      variants: ["x__v_timestamp"],
    },
    { what: "text into a double column", first: 1.5, second: "abc", variants: ["x__v_text"] },
  ];

  for (const { what, first, second, variants } of variantCases) {
    it.effect(`handles ${what}`, () =>
      Effect.gen(function* () {
        const created = yield* evolveTable(undefined, issues, records({ id: 1, x: first }), "l");
        const next = yield* evolveTable(created.table, issues, records({ id: 2, x: second }), "l");
        const added = next.changes.flatMap((change) =>
          change.kind === "add-columns" ? change.columns.map(({ name }) => name) : [],
        );

        expect(added).toStrictEqual(variants);
      }),
    );
  }
});

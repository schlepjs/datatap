import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import type { SchemaChange } from "../destination.ts";
import { intBetween } from "../property.test-utils.ts";
import { Table } from "../state.ts";
import { applicable, changedUnderneath, reconcile } from "./reconcile.ts";

const ColumnName = Schema.Literals(["id", "name", "email", "age", "total"]);

const ColumnType = Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"]);

const Drift = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("missing"), column: ColumnName }),
  Schema.Struct({
    kind: Schema.Literal("wrong-type"),
    column: ColumnName,
    found: Schema.Literals(["varchar", "int", "datetime"]),
    needed: ColumnType,
  }),
]);

const Present = Schema.Struct({
  kind: Schema.Literal("present"),
  drift: Schema.Array(Drift).check(Schema.isMaxLength(4)),
});

const Observed = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("absent") }),
  Schema.Struct({ kind: Schema.Literal("in-state") }),
  Present,
]);

const Facts = Schema.Struct({
  table: Schema.Literal("items"),
  stored: Schema.UndefinedOr(Table),
  observed: Observed,
  hasRows: Schema.Boolean,
  emptiesTable: Schema.Boolean,
});

const MissingOnly = Schema.Struct({
  kind: Schema.Literal("present"),
  drift: Schema.Array(Schema.Struct({ kind: Schema.Literal("missing"), column: ColumnName })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(4),
  ),
});

const Stored = Table;

const Column = Schema.Struct({ name: ColumnName, type: ColumnType, primaryKey: Schema.Boolean });

const Created = Schema.Struct({
  name: Schema.Literal("items"),
  writeDisposition: Schema.Literals(["append", "replace", "merge"]),
  columns: Schema.Array(Column).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
});

const Change = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("create-table"), table: Created }),
  Schema.Struct({
    kind: Schema.Literal("add-columns"),
    table: Created,
    columns: Schema.Array(Column).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  }),
]);

const namesOf = (columns: ReadonlyArray<{ readonly name: string }>) =>
  columns.map(({ name }) => name);

const introducedNames = (change: SchemaChange) =>
  namesOf(change.kind === "create-table" ? change.table.columns : change.columns);

describe("reconcile", () => {
  it.prop(
    "never syncs and never fails when the table is absent: it creates without a stored schema and recreates with one",
    [Facts],
    ([facts]) => {
      const plan = reconcile({ ...facts, observed: { kind: "absent" } });

      expect(plan.kind).toBe(facts.stored === undefined ? "create" : "recreate");
    },
  );

  it.prop(
    "without a stored schema, a present table with rows is the only case that fails",
    [Facts],
    ([facts]) => {
      const plan = reconcile({ ...facts, stored: undefined });

      expect(plan.kind === "fail").toBe(facts.observed.kind === "present" && facts.hasRows);
    },
  );

  it.prop(
    "without a stored schema, a present empty table is adopted whatever its columns",
    [Facts, Present],
    ([facts, observed]) => {
      expect(reconcile({ ...facts, stored: undefined, observed, hasRows: false }).kind).toBe(
        "adopt",
      );
    },
  );

  it.prop(
    "explains a table that has rows and no state: names the table, says datatap did not create it, and offers a way out",
    [Facts, Present],
    ([facts, observed]) => {
      const plan = reconcile({ ...facts, stored: undefined, observed, hasRows: true });

      expect(plan).toMatchObject({
        kind: "fail",
        message: expect.stringContaining(`"${facts.table}"`),
        hint: expect.stringContaining("Drop the table"),
      });
      expect(plan.kind === "fail" ? plan.message : "").toContain("did not create it");
    },
  );

  it.prop(
    "treats a destination that keeps its table in the state as today: sync with nothing to add back",
    [Facts],
    ([facts]) => {
      expect(reconcile({ ...facts, observed: { kind: "in-state" } })).toStrictEqual({
        kind: "sync",
        addBack: [],
      });
    },
  );

  it.prop("ignores hasRows when there is a stored schema", [Facts, Stored], ([facts, stored]) => {
    expect(reconcile({ ...facts, stored, hasRows: true })).toStrictEqual(
      reconcile({ ...facts, stored, hasRows: false }),
    );
  });

  it.prop(
    "ignores hasRows when the table is absent or kept in the state",
    [
      Facts,
      Schema.Union([
        Schema.Struct({ kind: Schema.Literal("absent") }),
        Schema.Struct({ kind: Schema.Literal("in-state") }),
      ]),
    ],
    ([facts, observed]) => {
      expect(reconcile({ ...facts, observed, hasRows: true })).toStrictEqual(
        reconcile({ ...facts, observed, hasRows: false }),
      );
    },
  );

  it.prop(
    "syncs a present table with no drift, whether or not the run empties it",
    [Facts, Stored],
    ([facts, stored]) => {
      expect(
        reconcile({ ...facts, stored, observed: { kind: "present", drift: [] } }),
      ).toStrictEqual({ kind: "sync", addBack: [] });
    },
  );

  it.prop(
    "adds back exactly the missing columns, in order, when the run empties the table",
    [Facts, Stored, MissingOnly],
    ([facts, stored, observed]) => {
      expect(reconcile({ ...facts, stored, observed, emptiesTable: true })).toStrictEqual({
        kind: "sync",
        addBack: observed.drift.map(({ column }) => column),
      });
    },
  );

  it.prop(
    "fails on missing columns when the run keeps the table's rows, and names every column",
    [Facts, Stored, MissingOnly],
    ([facts, stored, observed]) => {
      const plan = reconcile({ ...facts, stored, observed, emptiesTable: false });

      expect(plan.kind).toBe("fail");

      for (const { column } of observed.drift) {
        expect(plan.kind === "fail" ? plan.message : "").toContain(`"${column}"`);
      }

      expect(plan.kind === "fail" ? plan.hint : "").toContain("fullRefresh");
      expect(plan.kind === "fail" ? plan.hint : "").toContain("drop the table");
    },
  );

  it.prop(
    "says column for one lost column and columns for several, then lists them in order",
    [Facts, Stored, MissingOnly],
    ([facts, stored, observed]) => {
      const plan = reconcile({ ...facts, stored, observed, emptiesTable: false });
      const names = observed.drift.map(({ column }) => `"${column}"`).join(", ");
      const noun = observed.drift.length === 1 ? "column" : "columns";

      expect(plan.kind === "fail" ? plan.message : "").toContain(`lost the ${noun} ${names} that`);
    },
  );

  it.prop(
    "fails on a wrong type however the run writes, and names the column, the type found and the type needed",
    [Facts, Stored, Present],
    ([facts, stored, observed]) => {
      const wrong = observed.drift.flatMap((entry) => (entry.kind === "wrong-type" ? [entry] : []));
      const plan = reconcile({ ...facts, stored, observed, emptiesTable: true });

      expect(plan.kind === "fail").toBe(wrong.length > 0);

      for (const { column, found, needed } of wrong) {
        const message = plan.kind === "fail" ? plan.message : "";

        expect(message).toContain(`"${column}"`);
        expect(message).toContain(found);
        expect(message).toContain(needed);
      }
    },
  );
});

describe("changedUnderneath", () => {
  it.prop(
    "stops a run only when its source depends on a vouched table and the claim is not a sync",
    [Facts, Schema.Boolean, Schema.Boolean],
    ([facts, dependsOnState, vouched]) => {
      const plan = reconcile(facts);

      expect(changedUnderneath(plan, { dependsOnState, vouched })).toBe(
        dependsOnState && vouched && plan.kind !== "sync",
      );
    },
  );
});

describe("applicable", () => {
  it.prop(
    "applies the changes as they are when the destination keeps its table in the state",
    [Schema.Array(Change)],
    ([changes]) => {
      expect(applicable("items", changes, { kind: "in-state" })).toStrictEqual({
        kind: "apply",
        changes,
      });
    },
  );

  it.prop(
    "creates a table that is absent, and reports an add-columns for a table that vanished",
    [Schema.Array(Change)],
    ([changes]) => {
      const verdict = applicable("items", changes, { kind: "absent" });

      expect(verdict.kind).toBe(
        changes.every(({ kind }) => kind === "create-table") ? "apply" : "vanished",
      );
    },
  );

  it.prop(
    "adds only the introduced columns that the present table lacks, and nothing for the others",
    [Change, Schema.Array(ColumnName).check(Schema.isMaxLength(5))],
    ([change, lacking]) => {
      const verdict = applicable("items", [change], {
        kind: "present",
        drift: lacking.map((column) => ({ kind: "missing", column })),
      });
      const missing = introducedNames(change).filter((name) => lacking.some((l) => l === name));

      expect(verdict.kind).toBe("apply");
      expect(
        verdict.kind === "apply" ? verdict.changes.flatMap(introducedNames) : [],
      ).toStrictEqual(missing);

      for (const applied of verdict.kind === "apply" ? verdict.changes : []) {
        expect(applied.kind).toBe("add-columns");
        expect(applied.table).toStrictEqual(change.table);
      }
    },
  );

  it.prop(
    "fails on a wrong type in an introduced column, naming it and the type found",
    [Change, intBetween(0, 99), Schema.Literals(["varchar", "int"])],
    ([change, index, found]) => {
      const names = introducedNames(change);
      const column = names[index % names.length] ?? "";
      const verdict = applicable("items", [change], {
        kind: "present",
        drift: [{ kind: "wrong-type", column, found, needed: "text" }],
      });

      expect(verdict).toMatchObject({
        kind: "fail",
        message: expect.stringContaining(`"${column}"`),
      });
      expect(JSON.stringify(verdict)).toContain(found);
    },
  );

  it.prop(
    "ignores a wrong type in a column the change does not introduce",
    [Change, Schema.Literals(["varchar", "int"])],
    ([change, found]) => {
      const verdict = applicable("items", [change], {
        kind: "present",
        drift: [{ kind: "wrong-type", column: "outside", found, needed: "text" }],
      });

      expect(verdict).toStrictEqual({ kind: "apply", changes: [] });
    },
  );
});

import type { ColumnDrift, ColumnSchema, SchemaChange, TableSchema } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { storedKeyTypes, storedTypes } from "./dialect.ts";
import { identifier } from "./identifiers.ts";
import { observation } from "./observation.ts";

const LONG = "c".repeat(70);

const NAMES = ["id", "name", "score", `${LONG}a`, `${LONG}b`, "title"] as const;

const ColumnType = Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"]);

const Fate = Schema.Struct({
  included: Schema.Boolean,
  type: ColumnType,
  primaryKey: Schema.Boolean,
  state: Schema.Literals(["real", "retyped", "absent"]),
  found: Schema.Literals(["blob", "decimal"]),
  staged: Schema.Boolean,
});

const Scenario = Schema.Struct({
  write: Schema.Literals(["append", "merge"]),
  fates: Schema.Array(Fate).check(
    Schema.isMinLength(NAMES.length),
    Schema.isMaxLength(NAMES.length),
  ),
  extras: Schema.Array(Schema.Literals(["x1", "x2", LONG])).check(Schema.isMaxLength(3)),
  staging: Schema.Literals(["create-table", "add-columns"]),
  foreign: Schema.Boolean,
});

type Scenario = typeof Scenario.Type;

const neededOf = (write: Scenario["write"], column: ColumnSchema) =>
  write === "merge" && column.primaryKey ? storedKeyTypes[column.type] : storedTypes[column.type];

const describeScenario = (scenario: Scenario) => {
  const entries = scenario.fates.flatMap((fate, index) => {
    const name = NAMES[index];

    return fate.included && name !== undefined
      ? [{ column: { name, type: fate.type, primaryKey: fate.primaryKey }, fate }]
      : [];
  });
  const columns = entries.map(({ column }) => column);
  const expected: TableSchema = { name: "items", writeDisposition: scenario.write, columns };
  const real = [
    ...entries.flatMap(({ column, fate }) =>
      fate.state === "absent"
        ? []
        : [
            {
              name: identifier(column.name),
              type: fate.state === "real" ? neededOf(scenario.write, column) : fate.found,
            },
          ],
    ),
    ...scenario.extras.map((name) => ({ name: identifier(name), type: "longtext" })),
  ];
  const stagedColumns = entries.flatMap(({ column, fate }) =>
    fate.state === "absent" && fate.staged ? [column] : [],
  );
  const own: ReadonlyArray<SchemaChange> =
    stagedColumns.length === 0
      ? []
      : scenario.staging === "create-table"
        ? [{ kind: "create-table", table: { ...expected, columns: stagedColumns } }]
        : [{ kind: "add-columns", table: expected, columns: stagedColumns }];
  const foreign: ReadonlyArray<SchemaChange> = scenario.foreign
    ? [{ kind: "create-table", table: { ...expected, name: "other" } }]
    : [];
  const drift = entries.flatMap(({ column, fate }): ReadonlyArray<ColumnDrift> => {
    if (fate.state === "retyped") {
      return [
        {
          kind: "wrong-type",
          column: column.name,
          found: fate.found,
          needed: neededOf(scenario.write, column),
        },
      ];
    }

    return fate.state === "absent" && !fate.staged
      ? [{ kind: "missing", column: column.name }]
      : [];
  });
  const exists =
    real.length > 0 || (scenario.staging === "create-table" && stagedColumns.length > 0);

  return { expected, real, changes: [...foreign, ...own], drift, exists };
};

describe("what the MySQL destination makes of the columns it reads", () => {
  it.prop(
    "reports a table absent only when nothing is stored and no create-table is staged, and otherwise the expected columns that are missing or retyped, in the names asked about",
    [Scenario],
    ([scenario]) => {
      const { expected, real, changes, drift, exists } = describeScenario(scenario);

      expect(observation(expected, real, changes)).toStrictEqual(
        exists ? { kind: "present", drift } : { kind: "absent" },
      );
    },
    { arbitrary: { runs: 300 } },
  );
});

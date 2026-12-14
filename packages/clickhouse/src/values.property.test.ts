import type { TableSchema } from "@datatap/core";
import { formatUtcTimestampMicros } from "@datatap/core/internal";
import { AdversarialText, describeEdgeMoment, EdgeMoment } from "@datatap/testing/generators";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { encodeRows, encodeValue } from "./values.ts";

const ColumnType = Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"]);

describe("encodeValue", () => {
  it.prop(
    "turns a missing value into null for every column type",
    [ColumnType, Schema.Union([Schema.Null, Schema.Undefined])],
    ([type, value]) => {
      expect(encodeValue(type, value)).toBeNull();
    },
  );

  it.prop(
    "writes a bigint as its decimal text for every column type",
    [ColumnType, Schema.BigInt],
    ([type, value]) => {
      expect(encodeValue(type, value)).toBe(value.toString());
    },
  );

  it.prop(
    "passes values through, writes a double column as text, and changes a timestamp only in a timestamp column",
    [ColumnType, EdgeMoment, Schema.Finite, Schema.Boolean, AdversarialText],
    ([type, moment, number, flag, text]) => {
      const info = describeEdgeMoment(moment);
      const written = <A>(value: A) => (type === "double" ? String(value) : value);

      expect([
        encodeValue(type, number),
        encodeValue(type, flag),
        encodeValue(type, text),
        info.isTimestamp ? encodeValue(type, info.text) : undefined,
      ]).toStrictEqual([
        written(number),
        written(flag),
        written(text),
        info.isTimestamp
          ? type === "timestamp"
            ? formatUtcTimestampMicros(BigInt(info.epochMicros))
            : info.text
          : undefined,
      ]);
    },
  );
});

describe("encodeRows", () => {
  it.prop(
    "writes every column of the table in order, with null for what a row lacks, and nothing else",
    [
      Schema.Array(Schema.Literals(["a", "b", "c", "d"])).check(Schema.isMaxLength(4)),
      AdversarialText,
    ],
    ([picked, text]) => {
      const names = [...new Set(picked)];
      const table: TableSchema = {
        name: "t",
        writeDisposition: "append",
        columns: names.map((name) => ({ name, type: "text", primaryKey: false })),
      };
      const [row] = encodeRows(table, [{ a: text, z: "unknown" }]);

      expect(Object.entries(row ?? {})).toStrictEqual(
        names.map((name) => [name, name === "a" ? text : null]),
      );
    },
  );
});

import { describe, expect, it } from "@effect/vitest";
import { addColumn } from "@datatap/sql";
import { Schema } from "effect";

import { datetimeOf, mysqlDialect } from "./dialect.ts";
import { quote } from "./identifiers.ts";

const NATIVE_TYPE = {
  text: "LONGTEXT CHARACTER SET utf8mb4",
  bigint: "BIGINT",
  double: "DOUBLE",
  bool: "BOOLEAN",
  timestamp: "DATETIME(6)",
  json: "JSON",
} as const;

const ColumnType = Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"]);

const tickets = { name: "tickets", writeDisposition: "append", columns: [] } as const;

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const SECONDS_PER_DAY = 86_400;

const LARGEST_OFFSET_MINUTES = 15 * 60 + 59;

const twoDigits = (value: number) => String(value).padStart(2, "0");

const clockOf = (seconds: number) =>
  [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(twoDigits)
    .join(":");

describe("the MySQL dialect", () => {
  it.prop(
    "adds a column under its quoted name with the native type of its column type, in the table's database",
    [Schema.String, Schema.String, ColumnType],
    ([database, name, type]) => {
      expect(
        addColumn(mysqlDialect(database), tickets, { name, type, primaryKey: false }),
      ).toStrictEqual({
        sql: `ALTER TABLE ${quote(database)}.\`tickets\` ADD COLUMN ${quote(name)} ${NATIVE_TYPE[type]}`,
        values: [],
      });
    },
  );

  it.prop(
    "stores the first day of year 1 as the UTC DATETIME(6) of its instant, and leaves the text as it is when the offset puts that instant in year 0",
    [
      intBetween(0, SECONDS_PER_DAY - 1),
      intBetween(0, LARGEST_OFFSET_MINUTES),
      intBetween(0, 999_999),
    ],
    ([second, offsetMinutes, micros]) => {
      const utcSecond = second - offsetMinutes * 60;
      const fraction = String(micros).padStart(6, "0");
      const zone = `+${twoDigits(Math.floor(offsetMinutes / 60))}:${twoDigits(offsetMinutes % 60)}`;

      const text = `0001-01-01T${clockOf(second)}.${fraction}${zone}`;

      expect(datetimeOf(text)).toBe(
        utcSecond >= 0 ? `0001-01-01 ${clockOf(utcSecond)}.${fraction}` : text,
      );
    },
  );
});

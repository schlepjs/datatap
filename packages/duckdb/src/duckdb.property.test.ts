import type { Row } from "@datatap/core";
import { createTable } from "@datatap/sql";
import { describeDestinationContract } from "@datatap/testing";
import { DuckDBInstance } from "@duckdb/node-api";
import type { DuckDBConnection } from "@duckdb/node-api";
import { Predicate, Schema } from "effect";

import { duckdbDialect } from "./dialect.ts";
import { duckdb } from "./duckdb.ts";
import { select } from "./duckdb.test-utils.ts";

const CellValue = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.BigInt,
  Schema.Boolean,
  Schema.Null,
]);

const RawRow = Schema.Record(Schema.String, CellValue);

const readDuckDbRows = async (
  connection: DuckDBConnection,
  table: string,
): Promise<ReadonlyArray<Row>> => {
  const columns = await select(
    connection,
    `SELECT column_name FROM information_schema.columns WHERE table_name = '${table}'`,
  );

  if (columns.length === 0) {
    return [];
  }

  const rows = (await connection.runAndReadAll(`SELECT * FROM "${table}"`)).getRowObjects();

  return rows.map((raw): Row =>
    Schema.decodeUnknownSync(RawRow)(
      Object.fromEntries(
        Object.entries(raw).map(([key, value]) => [
          key,
          Predicate.isObject(value) ? String(value) : value,
        ]),
      ),
    ),
  );
};

const decodeNullableString = Schema.decodeUnknownSync(Schema.NullOr(Schema.String));

const decodeString = Schema.decodeUnknownSync(Schema.String);

const readDuckDbTimestampColumn = async (
  connection: DuckDBConnection,
  table: string,
  column: string,
) => {
  const columns = await select(
    connection,
    `SELECT data_type FROM information_schema.columns WHERE table_name = '${table}' AND column_name = '${column}'`,
  );
  const isTimestamp = columns[0]?.["data_type"] === "TIMESTAMP WITH TIME ZONE";
  const expr = isTimestamp ? `CAST(epoch_us("${column}") AS VARCHAR)` : `"${column}"`;
  const byId = await select(connection, `SELECT ${expr} AS value FROM "${table}" ORDER BY id`);
  const ordered = await select(
    connection,
    `SELECT ${expr} AS value FROM "${table}" ORDER BY "${column}" NULLS LAST`,
  );

  return {
    isTimestamp,
    values: byId.map((row) => decodeNullableString(row["value"] ?? null)),
    orderedValues: ordered.map((row) => decodeNullableString(row["value"] ?? null)),
  };
};

const handMade = (
  table: string,
  columns: ReadonlyArray<string>,
  primaryKey: ReadonlyArray<string>,
) =>
  createTable(duckdbDialect, {
    name: table,
    writeDisposition: primaryKey.length > 0 ? "merge" : "append",
    columns: columns.map((name) => ({
      name,
      type: "bigint",
      primaryKey: primaryKey.includes(name),
    })),
  }).sql;

describeDestinationContract({
  name: "duckdb",
  supportsMerge: true,
  supportsDelete: true,
  supportsDrift: true,
  supportsHandEdits: true,
  runs: { differential: 20, text: 35, int64: 16, timestamp: 33, drift: 15 },
  create: async () => {
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();

    return {
      destination: duckdb({ instance }),
      readRows: (table) => readDuckDbRows(connection, table),
      readStateTables: async () =>
        (await select(connection, "SELECT table_name FROM _datatap_state ORDER BY table_name")).map(
          (row) => decodeString(row["table_name"]),
        ),
      readTimestampColumn: (table, column) => readDuckDbTimestampColumn(connection, table, column),
      dropTable: async (table) => {
        await connection.run(`DROP TABLE "${table}"`);
      },
      dropState: async (table) => {
        await connection.run("DELETE FROM _datatap_state WHERE table_name = ?", [table]);
      },
      createTable: async (table, columns, primaryKey) => {
        await connection.run(handMade(table, columns, primaryKey));
      },
      dropColumn: async (table, column) => {
        await connection.run(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
      },
      close: async () => {
        connection.closeSync();
        instance.closeSync();
      },
    };
  },
});

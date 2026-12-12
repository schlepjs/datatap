import type { Row } from "@datatap/core";
import { Schema } from "effect";
import { createPool } from "mysql2/promise";
import type { Pool, RowDataPacket, TypeCast } from "mysql2/promise";

export const freshName = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;

export const quoted = (name: string) => `\`${name.replaceAll("`", "``")}\``;

const READBACK: TypeCast = (field, next) => {
  if (field.type === "JSON") {
    return field.string();
  }

  if (field.type === "LONGLONG") {
    const digits = field.string();

    return digits === null ? null : BigInt(digits);
  }

  if (field.type === "TINY" && field.length === 1) {
    const digit = field.string();

    return digit === null ? null : digit === "1";
  }

  if (field.type === "DATETIME" || field.type === "TIMESTAMP" || field.type === "DATE") {
    return field.string();
  }

  return next();
};

export const readbackPool = (uri: string) => createPool({ uri, connectionLimit: 4 });

export const withPool = async <A>(uri: string, work: (pool: Pool) => Promise<A>) => {
  const pool = readbackPool(uri);

  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
};

const CellValue = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.BigInt,
  Schema.Boolean,
  Schema.Null,
]);

const RawRow = Schema.Record(Schema.String, CellValue);

export const select = async (pool: Pool, sql: string, values: ReadonlyArray<string> = []) => {
  const [rows] = await pool.query<Array<RowDataPacket>>({
    sql,
    values: [...values],
    typeCast: READBACK,
  });

  return Schema.decodeSync(Schema.Array(RawRow))(rows);
};

const hasTable = async (pool: Pool, database: string, table: string) =>
  (
    await select(
      pool,
      "SELECT 1 FROM information_schema.tables WHERE table_schema = ? AND table_name = ?",
      [database, table],
    )
  ).length > 0;

export const readTableRows = async (
  pool: Pool,
  database: string,
  table: string,
): Promise<ReadonlyArray<Row>> =>
  await select(pool, `SELECT * FROM ${quoted(database)}.${quoted(table)}`);

export const readMysqlRows = async (
  pool: Pool,
  database: string,
  table: string,
): Promise<ReadonlyArray<Row>> =>
  (await hasTable(pool, database, table)) ? await readTableRows(pool, database, table) : [];

export const readStateTables = async (pool: Pool, database: string) =>
  (
    await select(
      pool,
      `SELECT table_name AS name FROM ${quoted(database)}.\`_datatap_state\` ORDER BY table_name`,
    )
  ).map((row) => String(row["name"]));

const valueOf = (row: typeof RawRow.Type) => (row["value"] === null ? null : String(row["value"]));

export const readTimestampColumn = async (
  pool: Pool,
  database: string,
  table: string,
  column: string,
) => {
  const [info] = await select(
    pool,
    "SELECT data_type AS type FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?",
    [database, table, column],
  );
  const isTimestamp = info?.["type"] === "datetime";
  const name = quoted(column);
  const expression = isTimestamp
    ? `CAST(TIMESTAMPDIFF(MICROSECOND, '1970-01-01 00:00:00', ${name}) AS CHAR)`
    : name;
  const from = `${quoted(database)}.${quoted(table)}`;
  const byId = await select(pool, `SELECT ${expression} AS value FROM ${from} ORDER BY id`);
  const ordered = await select(
    pool,
    `SELECT ${expression} AS value FROM ${from} ORDER BY ${name} IS NULL, ${name}`,
  );
  return { isTimestamp, values: byId.map(valueOf), orderedValues: ordered.map(valueOf) };
};

import type { Row } from "@datatap/core";
import { describeDestinationContract } from "@datatap/testing";
import { Schema } from "effect";

import { closeDatabase, openDatabase, select } from "./clickhouse.test-utils.ts";
import type { TestDatabase } from "./clickhouse.test-utils.ts";
import { MarkerJson } from "./marker.ts";
import { createTable } from "./statements.ts";
import { DELETED_COLUMN, VERSION_COLUMN } from "@datatap/core/internal";

const MARKER_TABLE = /^_datatap_state__(.+)__v[1-9]\d*$/;

const CANONICAL_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;

const canonicalUtcToMicros = (value: string) => {
  const match = CANONICAL_UTC.exec(value);

  if (match === null) {
    return value;
  }

  const instant = new Date(0);
  instant.setUTCFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  instant.setUTCHours(Number(match[4]), Number(match[5]), Number(match[6]), 0);

  return String(BigInt(instant.getTime()) * 1000n + BigInt(match[7] ?? "0"));
};

const StoredState = Schema.fromJsonString(
  Schema.Struct({
    schema: Schema.optional(
      Schema.Struct({
        columns: Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String })),
      }),
    ),
  }),
);

const Cell = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]);

const Raw = Schema.Record(Schema.String, Cell);

const decodeRaw = Schema.decodeUnknownSync(Raw);

const decodeMarker = Schema.decodeUnknownSync(MarkerJson);

const decodeStored = Schema.decodeUnknownSync(StoredState);

const decodeNullableString = Schema.decodeUnknownSync(Schema.NullOr(Schema.String));

const stateColumns = async (opened: TestDatabase, table: string) => {
  const rows = await select(
    opened.client,
    `SELECT comment FROM system.tables WHERE database = currentDatabase() AND startsWith(name, '_datatap_state__${table}__v') ORDER BY length(name) DESC, name DESC LIMIT 1`,
  );
  const comment = rows[0]?.["comment"];

  if (typeof comment !== "string") {
    return [];
  }

  return decodeStored(decodeMarker(comment).state).schema?.columns ?? [];
};

const readClickhouseRows = async (
  opened: TestDatabase,
  table: string,
): Promise<ReadonlyArray<Row>> => {
  const engines = await select(
    opened.client,
    `SELECT engine FROM system.tables WHERE database = currentDatabase() AND name = '${table}'`,
  );

  if (engines.length === 0) {
    throw new Error(`The table ${table} does not exist.`);
  }

  const columns = await stateColumns(opened, table);
  const bigints = new Set(columns.filter(({ type }) => type === "bigint").map(({ name }) => name));
  const merges = engines[0]?.["engine"] === "ReplacingMergeTree";
  const hidden = merges ? ` EXCEPT (\`${VERSION_COLUMN}\`, \`${DELETED_COLUMN}\`)` : "";
  const rows = await select(
    opened.client,
    `SELECT *${hidden} FROM \`${table}\`${merges ? " FINAL" : ""}`,
  );

  return rows.map((raw): Row => {
    const decoded = decodeRaw(raw);

    return Object.fromEntries(
      Object.entries(decoded).map(([name, value]) => [
        name,
        bigints.has(name) && typeof value === "string" ? BigInt(value) : value,
      ]),
    );
  });
};

const dropClickhouseTable = async (opened: TestDatabase, table: string) => {
  await opened.client.command({ query: `DROP TABLE IF EXISTS \`${table}\` SYNC` });
};

const dropClickhouseState = async (opened: TestDatabase, table: string) => {
  const markers = await select(
    opened.client,
    `SELECT name FROM system.tables WHERE database = currentDatabase() AND startsWith(name, '_datatap_state__${table}__v')`,
  );

  for (const marker of markers) {
    await opened.client.command({ query: `DROP TABLE \`${String(marker["name"])}\` SYNC` });
  }
};

const readClickhouseTimestampColumn = async (
  opened: TestDatabase,
  table: string,
  column: string,
) => {
  const columnType = (await stateColumns(opened, table)).find(({ name }) => name === column)?.type;
  const isTimestamp = columnType === "timestamp";
  const format = (value: unknown) => {
    const text = decodeNullableString(value ?? null);

    return text !== null && isTimestamp ? canonicalUtcToMicros(text) : text;
  };
  const byId = await select(
    opened.client,
    `SELECT toString(\`${column}\`) AS value FROM \`${table}\` ORDER BY id`,
  );
  const ordered = await select(
    opened.client,
    `SELECT toString(\`${column}\`) AS value FROM \`${table}\` ORDER BY \`${column}\` ASC NULLS LAST`,
  );

  return {
    isTimestamp,
    values: byId.map((row) => format(row["value"])),
    orderedValues: ordered.map((row) => format(row["value"])),
  };
};

describeDestinationContract({
  name: "clickhouse",
  supportsMerge: true,
  supportsDelete: true,
  supportsDrift: true,
  supportsHandEdits: true,
  runs: { differential: 6, text: 12, int64: 6, timestamp: 12, drift: 6 },
  create: async () => {
    const opened = await openDatabase();

    return {
      destination: opened.destination(),
      readRows: (table) => readClickhouseRows(opened, table),
      readStateTables: async () => [
        ...new Set(
          (
            await select(
              opened.client,
              "SELECT name FROM system.tables WHERE database = currentDatabase() AND startsWith(name, '_datatap_state__')",
            )
          ).flatMap((row) => {
            const table = MARKER_TABLE.exec(String(row["name"]))?.[1];

            return table === undefined ? [] : [table];
          }),
        ),
      ],
      readTimestampColumn: (table, column) => readClickhouseTimestampColumn(opened, table, column),
      dropTable: (table) => dropClickhouseTable(opened, table),
      dropState: (table) => dropClickhouseState(opened, table),
      createTable: async (table, columns, primaryKey) => {
        await opened.client.command({
          query: createTable(table, {
            name: table,
            writeDisposition: primaryKey.length > 0 ? "merge" : "append",
            columns: columns.map((name) => ({
              name,
              type: "bigint",
              primaryKey: primaryKey.includes(name),
            })),
          }),
        });
      },
      dropColumn: async (table, column) => {
        await opened.client.command({
          query: `ALTER TABLE \`${table}\` DROP COLUMN \`${column}\``,
        });
      },
      close: () => closeDatabase(opened),
    };
  },
});

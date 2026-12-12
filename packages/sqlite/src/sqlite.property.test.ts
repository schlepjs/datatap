import { datatap, resource } from "@datatap/core";
import type { Row } from "@datatap/core";
import { createTable } from "@datatap/sql";
import { describeDestinationContract } from "@datatap/testing";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { sqliteDialect } from "./dialect.ts";
import { sqlite } from "./sqlite.ts";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const StoredColumn = Schema.Struct({
  name: Schema.String,
  type: Schema.String,
});

const StoredTableState = Schema.fromJsonString(
  Schema.Struct({
    schema: Schema.optional(
      Schema.Struct({
        columns: Schema.Array(StoredColumn),
      }),
    ),
  }),
);

const CellValue = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.BigInt,
  Schema.Boolean,
  Schema.Null,
]);

const RawRow = Schema.Record(Schema.String, CellValue);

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

const readSchemaColumns = (database: DatabaseSync, table: string) => {
  const hasState = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_datatap_state'")
    .get();

  if (hasState === undefined) {
    return [];
  }

  const row = database.prepare("SELECT state FROM _datatap_state WHERE table_name = ?").get(table);
  const raw = row?.["state"];

  if (typeof raw !== "string") {
    return [];
  }

  return Schema.decodeSync(StoredTableState)(raw).schema?.columns ?? [];
};

const readSqliteRows = (database: DatabaseSync, table: string): ReadonlyArray<Row> => {
  const exists = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);

  if (exists === undefined) {
    return [];
  }

  const boolColumns = new Set(
    readSchemaColumns(database, table)
      .filter(({ type }) => type === "bool")
      .map(({ name }) => name),
  );
  const statement = database.prepare(`SELECT * FROM "${table}"`);
  statement.setReadBigInts(true);

  return statement.all().map((raw): Row => {
    const decoded = Schema.decodeUnknownSync(RawRow)({ ...raw });

    return Object.fromEntries(
      Object.entries(decoded).map(([name, value]) => [
        name,
        boolColumns.has(name) && typeof value === "bigint" ? value !== 0n : value,
      ]),
    );
  });
};

const decodeNullableString = Schema.decodeUnknownSync(Schema.NullOr(Schema.String));

const readSqliteTimestampColumn = (database: DatabaseSync, table: string, column: string) => {
  const columnType = readSchemaColumns(database, table).find(({ name }) => name === column)?.type;
  const isTimestamp = columnType === "timestamp";
  const format = (value: unknown) => {
    const text = decodeNullableString(value ?? null);

    if (text === null) {
      return null;
    }

    return isTimestamp ? canonicalUtcToMicros(text) : text;
  };
  const values = database
    .prepare(`SELECT "${column}" AS value FROM "${table}" ORDER BY id`)
    .all()
    .map((row) => format(row["value"]));
  const orderedValues = database
    .prepare(`SELECT "${column}" AS value FROM "${table}" ORDER BY "${column}" NULLS LAST`)
    .all()
    .map((row) => format(row["value"]));

  return { isTimestamp, values, orderedValues };
};

const handMade = (
  table: string,
  columns: ReadonlyArray<string>,
  primaryKey: ReadonlyArray<string>,
) =>
  createTable(sqliteDialect, {
    name: table,
    writeDisposition: primaryKey.length > 0 ? "merge" : "append",
    columns: columns.map((name) => ({
      name,
      type: "bigint",
      primaryKey: primaryKey.includes(name),
    })),
  }).sql;

describeDestinationContract({
  name: "sqlite",
  supportsMerge: true,
  supportsDelete: true,
  supportsDrift: true,
  supportsHandEdits: true,
  runs: { differential: 40, text: 60, int64: 100, timestamp: 150, drift: 20 },
  create: async () => {
    const database = new DatabaseSync(":memory:");

    return {
      destination: sqlite({ database }),
      readRows: async (table) => readSqliteRows(database, table),
      readStateTables: async () =>
        database
          .prepare("SELECT table_name FROM _datatap_state ORDER BY table_name")
          .all()
          .map((row) => String(row["table_name"])),
      readTimestampColumn: async (table, column) =>
        readSqliteTimestampColumn(database, table, column),
      dropTable: async (table) => {
        database.exec(`DROP TABLE "${table}"`);
      },
      dropState: async (table) => {
        database.prepare("DELETE FROM _datatap_state WHERE table_name = ?").run(table);
      },
      createTable: async (table, columns, primaryKey) => {
        database.exec(handMade(table, columns, primaryKey));
      },
      dropColumn: async (table, column) => {
        database.exec(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
      },
      close: async () => {
        database.close();
      },
    };
  },
});

const Moment = Schema.Struct({
  seconds: intBetween(-2_000_000_000, 4_000_000_000),
  micros: intBetween(0, 999_999),
  offsetMinutes: Schema.Literals([0, 60, -300, 330, 345, -720, 840]),
  digits: intBetween(0, 9),
  separator: Schema.Literals(["T", " "]),
});

interface Spelling {
  readonly seconds: number;
  readonly micros: number;
  readonly offsetMinutes: number;
  readonly digits: number;
  readonly separator: "T" | " ";
}

const twoDigits = (value: number) => String(value).padStart(2, "0");

const truncatedMicros = ({ micros, digits }: Spelling) =>
  digits >= 6 ? micros : micros - (micros % 10 ** (6 - digits));

const spell = (moment: Spelling) => {
  const local = new Date((moment.seconds + moment.offsetMinutes * 60) * 1000)
    .toISOString()
    .slice(0, 19)
    .replace("T", moment.separator);
  const fraction = String(moment.micros).padStart(6, "0").padEnd(9, "0").slice(0, moment.digits);
  const minutes = Math.abs(moment.offsetMinutes);
  const zone =
    moment.offsetMinutes === 0
      ? "Z"
      : `${moment.offsetMinutes < 0 ? "-" : "+"}${twoDigits(Math.floor(minutes / 60))}:${twoDigits(minutes % 60)}`;

  return `${local}${fraction === "" ? "" : `.${fraction}`}${zone}`;
};

const canonical = (moment: Spelling) =>
  `${new Date(moment.seconds * 1000).toISOString().slice(0, 19)}.${String(truncatedMicros(moment)).padStart(6, "0")}Z`;

describe("sqlite timestamps", () => {
  it.effect.prop(
    "are stored as canonical UTC text, so sorting the text sorts the instants",
    [Schema.Array(Moment).check(Schema.isMinLength(1), Schema.isMaxLength(6))],
    ([moments]) =>
      Effect.promise(async () => {
        const database = new DatabaseSync(":memory:");

        await datatap({ destination: sqlite({ database }) }).run(
          resource("events", { load: () => moments.map((moment) => ({ at: spell(moment) })) }),
        );

        const stored = database
          .prepare("SELECT at FROM events ORDER BY at")
          .all()
          .map((row) => row["at"]);

        database.close();

        expect(stored).toStrictEqual(
          moments
            .toSorted(
              (left, right) =>
                left.seconds - right.seconds || truncatedMicros(left) - truncatedMicros(right),
            )
            .map(canonical),
        );
      }),
    { arbitrary: { runs: 200, size: 30 } },
  );
});

const Holder = Schema.Literals(["nothing", "a read transaction", "a write transaction"]);

const Existing = Schema.Literals(["no file", "an empty file", "datatap state", "other tables"]);

const tablesOf = (path: string) => {
  const database = new DatabaseSync(path);
  const names = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row["name"]);

  database.close();

  return names;
};

const prepare = (path: string, existing: typeof Existing.Type) => {
  if (existing === "no file") {
    return;
  }

  const database = new DatabaseSync(path);

  if (existing === "datatap state") {
    database.exec(
      "CREATE TABLE _datatap_state (table_name TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL)",
    );
    database.exec(`INSERT INTO _datatap_state VALUES ('rows', '{"version":2}', 'now')`);
  } else if (existing === "other tables") {
    database.exec("CREATE TABLE other (id INTEGER)");
  }

  database.close();
};

const hold = (path: string, holder: typeof Holder.Type) => {
  const database = new DatabaseSync(path);

  if (holder === "a read transaction") {
    database.exec("BEGIN");
    database.prepare("SELECT count(*) FROM sqlite_master").get();
  } else if (holder === "a write transaction") {
    database.exec("BEGIN IMMEDIATE");
    database.exec("CREATE TABLE held (id INTEGER)");
  }

  return database;
};

describe("connecting to sqlite", () => {
  it.effect.prop(
    "never waits for a lock or writes to the file, whatever another connection holds",
    [Existing, Holder],
    ([existing, holder]) =>
      Effect.promise(async () => {
        const directory = mkdtempSync(join(tmpdir(), "datatap-sqlite-connect-"));
        const path = join(directory, "data.db");

        prepare(path, existing);

        const before = existing === "no file" ? [] : tablesOf(path);
        const holding = hold(path, holder);

        try {
          const connection = await sqlite({ path, busyTimeoutMs: 0 }).connect();
          const state = await connection.readState("rows", new AbortController().signal);

          await connection.close();

          if (holding.isTransaction) {
            holding.exec("ROLLBACK");
          }

          expect({ state, tables: tablesOf(path) }).toStrictEqual({
            state: existing === "datatap state" ? '{"version":2}' : undefined,
            tables: before,
          });
        } finally {
          holding.close();
          rmSync(directory, { recursive: true, force: true });
        }
      }),
    { arbitrary: { runs: 40 } },
  );
});

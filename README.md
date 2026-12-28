<img src="https://raw.githubusercontent.com/schlepjs/datatap/main/assets/icon.svg" width="64" height="64" alt="">

# datatap

Tap into any data source from TypeScript. datatap pulls data from APIs, databases and files into your own database, with incremental sync, schema inference and typed tables.

[![npm](https://img.shields.io/npm/v/datatap)](https://www.npmjs.com/package/datatap) [![license](https://img.shields.io/npm/l/datatap)](https://github.com/schlepjs/datatap/blob/main/LICENSE)

**[Documentation](https://datatap.mintlify.site/)** · **[npm](https://www.npmjs.com/package/datatap)** · **[GitHub](https://github.com/schlepjs/datatap)**

## Quick start

```sh
npm install datatap
```

`datatap` brings the core, `datatap/rest`, `datatap/graphql` and `datatap/sqlite`, none of which need another package. `datatap/postgres` runs on the `pg` driver, `datatap/mysql` on `mysql2`, `datatap/duckdb` on `@duckdb/node-api` and `datatap/clickhouse` on `@clickhouse/client`. `datatap/redis` takes a Redis client that you create. Install the one you load into:

```sh
npm install datatap pg
npm install -D @types/pg   # TypeScript, when you pass your own Pool
npm install datatap mysql2   # for MySQL
npm install datatap @duckdb/node-api   # for DuckDB
npm install datatap @clickhouse/client   # for ClickHouse
npm install datatap redis   # for Redis
```

```ts
import { datatap, resource } from "datatap";
import { sqlite } from "datatap/sqlite";

interface Issue {
  readonly id: number;
  readonly title: string;
  readonly updated_at: string;
}

const issues = resource("issues", {
  write: "merge",
  primaryKey: "id",
  cursor: { field: "updated_at", start: "2026-01-01T00:00:00Z" },
  async *load({ lastValue, signal }) {
    const response = await fetch(`https://api.example.com/issues?since=${lastValue}`, { signal });
    const page: ReadonlyArray<Issue> = JSON.parse(await response.text());

    yield page;
  },
});

const tap = datatap({ destination: sqlite({ path: "data.db" }) });
const result = await tap.run(issues);
```

`datatap()` takes an options object: the `destination` and an optional `batchSize`. `run` takes one resource or an array of them, and loads them in order. TypeScript checks `primaryKey` and `cursor.field` against the records that `load` yields, so a misspelled field does not compile.

`sqlite()` also takes `busyTimeoutMs`, how long a run waits for another run's write lock on the same file (5000 by default).

Or describe a REST API and let `datatap/rest` handle pagination, auth, retries and the cursor parameter:

```ts
import { datatap } from "datatap";
import { postgres } from "datatap/postgres";
import { bearer, rest } from "datatap/rest";
import { Pool } from "pg";

const github = rest({
  baseUrl: "https://api.github.com/repos/schlepjs/datatap",
  auth: bearer(process.env.GITHUB_TOKEN),
  paginate: "link-header",
});

const issues = github.resource("issues", {
  params: { state: "all", per_page: 100 },
  write: "merge",
  primaryKey: "id",
  cursor: { field: "updated_at", param: "since", start: "2026-01-01T00:00:00Z" },
});
const pulls = github.resource("pulls");

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const tap = datatap({ destination: postgres({ pool }) });

await tap.run([issues, pulls], {
  onProgress: (event) => console.log(event),
});
```

The first run creates an `issues` table with columns inferred from the data. Each later run fetches only records whose `updated_at` is newer than the last one loaded, upserts them by `id`, and adds columns for any new fields. Rows, schema and the cursor value are committed together, so a failed run changes nothing. Pass `{ fullRefresh: true }` to `run` to reload everything from `start`.

`bearer(token)` sends no `Authorization` header when the token is `undefined` or empty, so the same program runs with and without credentials. `basic(username, password)`, `apiKey(name, value, location)` and `oauth2ClientCredentials(options)` build the other kinds of auth.

| Option on a resource           | Meaning                                                                                                                            |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `write: "append"` (default)    | Insert every record.                                                                                                               |
| `write: "replace"`             | Empty the table, then load.                                                                                                        |
| `write: "merge"`               | Insert new records and update existing ones by `primaryKey`.                                                                       |
| `deleted: (record) => boolean` | With `write: "merge"`, remove the row of a record the source marks as deleted. A destination without delete support fails the run. |
| `cursor: { field, start }`     | Load only records whose `field` grew since the last run, beginning at `start`.                                                     |
| `table`                        | Store in this table instead of one named after the resource.                                                                       |

### OAuth2 client credentials

For an API that hands out short-lived access tokens, pass `oauth2ClientCredentials` as the `auth`. datatap fetches a token, sends it as `Authorization: Bearer ...`, keeps it, and fetches a new one when it is about to expire or the API rejects it:

```ts
import { oauth2ClientCredentials, rest } from "datatap/rest";

const { CLIENT_ID, CLIENT_SECRET } = process.env;

if (CLIENT_ID === undefined || CLIENT_SECRET === undefined) {
  throw new Error("Set CLIENT_ID and CLIENT_SECRET.");
}

const api = rest({
  baseUrl: "https://api.example.com/v2",
  auth: oauth2ClientCredentials({
    tokenUrl: "https://auth.example.com/oauth/token",
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    scope: "read:orders",
    params: { audience: "https://api.example.com/" },
  }),
});
```

- The token request is a `POST` to `tokenUrl` with `content-type: application/x-www-form-urlencoded` and a form of `grant_type=client_credentials`, plus `scope` when you set it and every entry of `params` (such as Auth0's `audience`). `params` cannot set `grant_type`, `scope`, `client_id` or `client_secret`.
- `credentials: "basic"` (the default, RFC 6749 section 2.3.1) sends `Authorization: Basic ...` with the form-encoded client ID and secret. `credentials: "body"` puts `client_id` and `client_secret` in the form instead, which some providers require.
- The response must be JSON with an `access_token` of visible ASCII characters and, optionally, an `expires_in` in seconds, as a number or a numeric string. Anything else fails the run with a `data` error. Error messages never contain the client secret or a token: where an API or token endpoint echoes either back in its status text or error body, the message shows `[redacted]` instead, and an error body from the token endpoint is not quoted.
- One `rest()` client keeps one token for all its resources and all its runs. Concurrent requests share one fetch and its outcome: when it fails, every request that waited for it fails with the same error, then retries on its own schedule. When the run that started the fetch is cancelled, the requests of other runs that waited for it start a new one. A token counts as expired a minute before `expires_in` runs out, or halfway through a shorter lifetime. Without `expires_in` the token is kept until the API answers 401.
- When the API answers 401 to a request that carried the token, datatap drops that token, fetches a new one and sends the request once more. A second 401 fails the run as an `auth` error. This resend does not count toward `retry.maxRetries`.
- The token goes only to requests to the `baseUrl` origin. A redirect or next link to another origin never carries it, and a 401 from another origin does not touch the token.
- A token endpoint that answers 400 or 401 fails the run as an `auth` error that names `clientId`, `clientSecret` and `scope`. A 429, 408 or 5xx answer or a network failure is retried like an API request, and a redirect is an error. Token requests are not counted against `requestsPerSecond`, and an API request takes its slot only once its token is ready, so requests that waited for a slow token fetch still start at that pace.
- `rest()` throws a `TypeError` when `tokenUrl` is not an `http` or `https` URL without a user name or password, when `clientId` or `clientSecret` is empty, when `credentials` is not `"basic"` or `"body"`, or when `params` sets a reserved field.

### Typed records

A REST resource takes an optional `schema`: any [Standard Schema](https://standardschema.dev), such as Zod, Valibot or ArkType. datatap validates each record with it and stores what the schema returns, so a schema can rename, drop or compute fields. TypeScript checks `primaryKey`, `cursor.field`, `include` and path placeholders against the schema's output type. A record that fails validation fails the run with a `data` error that names the resource, the URL and the problem. Without a schema, records are typed as `JsonObject`.

```ts
import { z } from "zod";

const Issue = z
  .object({ id: z.number(), title: z.string(), user: z.object({ login: z.string() }) })
  .transform(({ user, ...issue }) => ({ ...issue, author: user.login }));

const issues = github.resource("issues", { schema: Issue, write: "merge", primaryKey: "id" });
```

`filter: (record) => boolean` keeps only the records it returns `true` for. It receives the schema's output.

### DuckDB

`datatap/duckdb` loads into a DuckDB database file, or into an instance you already hold, so you can query what you load with DuckDB's analytical SQL. It needs `@duckdb/node-api`, which you install only if you load into DuckDB.

```ts
import { datatap } from "datatap";
import { duckdb } from "datatap/duckdb";

const tap = datatap({ destination: duckdb({ path: "orders.duckdb" }) });
```

Pass `{ instance }` instead of `{ path }` to write to a `DuckDBInstance` you own, in memory or on disk. Tables get native types (`BIGINT`, `DOUBLE`, `BOOLEAN`, `TIMESTAMPTZ`, `JSON`), `merge` upserts by `primaryKey`, and the sync state is queryable `JSON` in `_datatap_state`. DuckDB lets one process write a file at a time, so a run in a second process on the same file fails with a `transient` error until the first process closes it. `duckdb({ path })` closes the file once no run in your process uses it, so another process can open it after `run()` resolves. To read the file in the same process while datatap runs, open one `DuckDBInstance` yourself and pass it with `{ instance }`. datatap never closes an instance you pass, and a second `DuckDBInstance.create` on the same file opens a separate database that does not see datatap's writes. Runs of one table in one process wait for each other, and runs of different tables do not. [examples/products-duckdb.ts](https://github.com/schlepjs/datatap/blob/main/examples/products-duckdb.ts) loads DummyJSON into a file and queries it.

### MySQL

```ts
import { datatap } from "datatap";
import { mysql } from "datatap/mysql";

const tap = datatap({
  destination: mysql({ uri: process.env.DATABASE_URL, database: "github" }),
});
```

`mysql()` takes a `uri` (`mysql://user:password@host:3306`) or a `mysql2/promise` `pool` that you own, and a `database`. datatap creates the database when it does not exist. Without `database`, it uses the database in the uri, which must exist. It needs MySQL 8.0.19 or later and is tested on 8.4. Tables get native types (`BIGINT`, `DOUBLE`, `BOOLEAN`, `DATETIME(6)`, `JSON` and `LONGTEXT`), `merge` upserts by `primaryKey`, and the sync state is JSON text in `_datatap_state`. Timestamps are stored in UTC, and datatap sets the session's `time_zone` to `+00:00`.

MySQL commits on its own before and after every `CREATE TABLE` and `ALTER TABLE`, so datatap does not write into your table while a resource loads. It stages the rows in a temporary table that belongs to the connection, then the commit adds the columns the table lacks and moves the rows and the state in one transaction. A run that fails or is cancelled before its commit leaves your table, its columns and its state as they were. A run that is killed after the columns are added and before the move leaves the new columns, which the next run finds and reuses.

A run holds a session lock (`GET_LOCK`) on its table from its first write until its commit, so another run of the same table waits for it, and runs of different tables do not wait for each other. A connection that dies releases its lock. When a column already exists with a different type than datatap writes, the run fails with a message that names the column, and stores no row or state. A `text` primary key is a `VARCHAR(255)` with a binary collation, so keys compare exactly and cannot be longer than 255 characters. Names are limited to 64 characters, and datatap shortens a longer name with a hash of it. MariaDB is not supported.

### Databases as sources

`sqliteSource`, `postgresSource`, `mysqlSource` and `duckdbSource` read tables out of a database, so you can copy your app's Postgres or MySQL into DuckDB for analytics, or a SQLite file into Postgres. Each takes the same options as the destination of its package and returns a source whose `table(name, options)` is a resource:

```ts
import { datatap } from "datatap";
import { duckdb } from "datatap/duckdb";
import { postgresSource } from "datatap/postgres";

const app = postgresSource({ connectionString: process.env.DATABASE_URL, schema: "public" });

const orders = app.table("orders", {
  primaryKey: "id",
  cursor: { field: "updated_at" },
  write: "merge",
});

await datatap({ destination: duckdb({ path: "analytics.duckdb" }) }).run([
  app.table("customers", { primaryKey: "id", write: "replace" }),
  orders,
]);
```

- `name` is the table to read and the resource's name. `table` renames the table it is stored in. `primaryKey` and `cursor.field` are column names as the database spells them.
- With a `cursor`, a run asks the database only for rows at or after the last loaded value (`WHERE updated_at >= ...`), and the engine drops the rows it already has at exactly that value.
- With a `primaryKey`, the table is read in pages of `pageSize` rows (1,000 by default), ordered by the cursor and the key. Each page is one query and no transaction stays open on the source between pages. After each full page the run can checkpoint, so a run that fails or hits its `deadline` continues after the last stored row. `primaryKey` must be unique in the source table.
- Without a `primaryKey`, the table is read in one query and held in memory, so give large tables one.
- A source only runs `SELECT`. It creates no table and takes no lock in the database it reads, so a read-only user is enough. Each load opens its own connection and closes it when the load ends, fails or is cancelled.
- Values keep their precision: 64-bit integers past 2^53 stay exact, `timestamptz` keeps its microseconds and becomes a `timestamp` column, and `numeric` becomes a number when it has at most 15 significant digits and stays exact text when it is wider (in a `<column>__v_text` column when the column already holds numbers). JSON objects are flattened into columns and arrays are stored as JSON, like records from an API. Dates and timestamps without a time zone are stored as the text the database prints.
- A row whose cursor column is `NULL` has no place in the order. A first load without `cursor.start` fails on it with a `data` error. A load bounded by a cursor value does not see it.

[examples/sqlite-to-duckdb.ts](https://github.com/schlepjs/datatap/blob/main/examples/sqlite-to-duckdb.ts) copies a SQLite table into DuckDB and loads only the changed rows on the second run.

### Following changes in Postgres

A table read with `table()` never sees a deleted row, and an update that leaves `updated_at` alone is missed. `postgresSource(...).changes(name, options)` reads the table once, then follows its changes in Postgres's change log (logical decoding), so inserts, updates and deletes all reach the destination:

```ts
const app = postgresSource({ connectionString: process.env.DATABASE_URL });

await datatap({ destination: duckdb({ path: "analytics.duckdb" }) }).run(
  app.changes("orders", { primaryKey: "id", publication: "datatap_orders" }),
);
```

Set it up once on the server:

1. Set `wal_level = logical` in `postgresql.conf` and restart Postgres.
2. Create a publication that holds the table: `CREATE PUBLICATION datatap_orders FOR TABLE orders`.
3. Create a role for datatap with the `REPLICATION` attribute and `SELECT` on the table (`CREATE ROLE datatap_reader LOGIN REPLICATION PASSWORD '...'`), and connect `postgresSource` as that role. `REPLICATION` lets a role read every change of the database, so do not give it to the role your app serves requests with.

- The first run creates a replication slot named `datatap_<name>` (`slot` renames it), then reads the whole table like `table()` does, in pages of `pageSize`. A run that stops continues from its position on the same slot. `fullRefresh: true` loads the table again and keeps the slot. No run drops a slot, and a run moves a slot only to a position that the destination has committed.
- Slot names are shared by every database of a server. A run fails when its slot name belongs to another database, so pass `slot` when two databases of one server follow tables of the same name. Give each destination its own slot too. Two destinations that follow one table through one slot would each skip changes the other has read, so a run fails when it finds the slot ahead of the position its destination stored. Pass `slot` with a name of its own for each destination, then run with `fullRefresh: true`.
- Every later run reads the changes since the last committed run and applies them as a `merge`: an insert or update upserts the row, a delete removes it, and a change of the primary key removes the old row and inserts the new one. An update needs no timestamp column.
- When two runs of one destination overlap, the one that commits second writes nothing and ends as `partial` if the first one moved the cursor. The next run reads the changes.
- A run reads at most `maxChanges` changes (10,000 by default). A larger backlog takes several runs. A run reads whole transactions, so it can read more than `maxChanges`.
- Each row has an `_lsn` column, the position of its change in the log, and the resource's `cursor` is that column. Do not use `_lsn` as a business value.
- With the default `REPLICA IDENTITY`, Postgres does not send a large (TOASTed) column that an update left alone. A run that meets one fails with a hint. Run `ALTER TABLE ... REPLICA IDENTITY FULL` on the table, then run with `fullRefresh: true`.
- `primaryKey` must be the columns of the table's primary key or of its `REPLICA IDENTITY` index, and `publication` must hold the table.
- A `TRUNCATE` cannot become row deletes. The run fails and its hint says to run with `fullRefresh: true`.

[examples/postgres-changes.ts](https://github.com/schlepjs/datatap/blob/main/examples/postgres-changes.ts) follows a Postgres table into SQLite and shows a delete and an update without a timestamp.

### Following changes in MySQL

`mysqlSource(...).changes(name, options)` does the same for MySQL 8.4 and later, from the binary log:

```ts
const app = mysqlSource({ uri: process.env.DATABASE_URL });

await datatap({ destination: duckdb({ path: "analytics.duckdb" }) }).run(
  app.changes("orders", { primaryKey: "id" }),
);
```

Set it up once on the server. datatap checks each setting and never changes one:

1. Turn on GTIDs, one step at a time: `SET PERSIST enforce_gtid_consistency = ON`, then `SET PERSIST gtid_mode = OFF_PERMISSIVE`, `ON_PERMISSIVE` and `ON`.
2. Put column names in the log: `SET PERSIST binlog_row_metadata = FULL`. The log itself (`log_bin`) and `binlog_format = ROW` are on by default.
3. Create a user for datatap: `CREATE USER 'datatap'@'%' IDENTIFIED BY '...'`, `GRANT SELECT ON shop.* TO 'datatap'@'%'` and `GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO 'datatap'@'%'`. `REPLICATION SLAVE` lets a user read every change on the server, so do not give it to the user your app serves requests with.
4. Keep the log longer than the longest time between two runs (`binlog_expire_logs_seconds`, 30 days by default).

- A run takes no lock and writes nothing. It reads the changed keys from the log, then the current rows of those keys, so a row that changed three times is loaded once, as it is now.
- The position is a set of GTIDs, so you can point the source at another server of the same replication topology that has those transactions.
- `primaryKey` must be the table's whole primary key. Its columns can be `tinyint` (not `tinyint(1)`), `smallint`, `mediumint`, `int`, `bigint`, `char`, `varchar` (utf8mb4, utf8mb3 or ascii), `binary`, `varbinary`, `date`, `datetime` or `timestamp`. A run refuses other types with an error that names the column. A `timestamp` key of `0000-00-00 00:00:00` that appears after the first copy also stops the run: give that row a real time, then run with `fullRefresh: true`.
- `maxChanges`, `_lsn` and overlapping runs work as they do for Postgres.
- The stored position names its database and table. Pointing the source at another one fails until you run with `fullRefresh: true`.
- With `mysqlSource({ pool })`, `changes()` takes the settings of the pool and opens connections of its own, one at a time, so nothing that the app left on a pooled connection can hide a change. They do not count against the pool's `connectionLimit`.
- An address that leads to several servers, such as a reader endpoint, is safe but can fail: a run stops as `transient` when a connection reaches a server that lags behind the others. Point the source at one server.

A run that cannot be sure stops and says so. Run with `fullRefresh: true` after one of these:

- a `TRUNCATE`, a partition change, or an `ALTER TABLE` that can change stored rows, such as a new column with a default. Adding a nullable column or an index, a new comment, and any change to another table are fine.
- a write logged as a statement (`binlog_format = STATEMENT` in one session), on any table of the server, because a trigger or function can change your table from there. One old client is enough.
- an XA transaction that wrote the table, or one that was prepared before the copy.
- a log that MySQL already deleted, or a server that was reset or restored from a backup.
- an insert that a session with `binlog_row_image = MINIMAL` logged without one of the key columns, because the statement left it to its default. Set `binlog_row_image = FULL` on the server and reconnect those sessions first, or the next such insert stops the run again.

It does not follow a table whose foreign key has `CASCADE`, `SET NULL` or `SET DEFAULT`, because InnoDB can change those rows without logging them, nor a table that is not InnoDB or has a column named `_lsn`, nor a server with `binlog-do-db`, `binlog-ignore-db` or a `binlog_error_action` other than `ABORT_SERVER`. It fails when its user may not read every column of the table. **Some writes are invisible to it,** because MySQL leaves no trace of them: those of a session that runs `SET sql_log_bin = 0`, and those made while the server ran with its log off (`skip-log-bin`) or filtered (`binlog-do-db`, `binlog-ignore-db`). A run stops while the log is off or filtered, but no later run can tell that it was. After such writes, run with `fullRefresh: true`.

[examples/mysql-changes.ts](https://github.com/schlepjs/datatap/blob/main/examples/mysql-changes.ts) follows a MySQL table into SQLite.

### Following changes in DuckLake

`duckdbSource(...).changes(name, options)` follows a table of a [DuckLake](https://ducklake.select) lake through DuckLake's own change feed. Open the lake by its path:

```ts
const lake = duckdbSource({ path: "ducklake:warehouse.ducklake" });

await datatap({ destination: sqlite({ path: "app.db" }) }).run(
  lake.changes("orders", { primaryKey: "id" }),
);
```

- There is nothing to set up. A run reads inside a read-only transaction. DuckDB downloads its `ducklake` extension the first time you use a lake on a machine.
- When the lake's catalog is a DuckDB file, one process at a time can open it. A run that finds it open in another process fails as `transient`. A catalog in Postgres or SQLite works too (`ducklake:postgres:...`, `ducklake:sqlite:...`).
- **Put a SQLite catalog in WAL mode,** or a commit of yours fails when a run reads for more than about five seconds. Attach the lake once with `ATTACH 'ducklake:sqlite:meta.sqlite' AS lake (META_JOURNAL_MODE 'WAL')`. The file keeps the mode. datatap does not set it, because it never changes your lake.
- **A process that already has the lake open must pass that `{ instance }`.** With `{ path }`, datatap opens a second one, which can read old data and report no changes until yours closes. Open your instance on the lake itself, as in `DuckDBInstance.create("ducklake:warehouse.ducklake")`. datatap's connection does not see a lake that you `ATTACH` and `USE`, nor a table outside schema `main`.
- DuckLake does not enforce keys. `primaryKey` must name one row, and a run stops when a row has a `NULL` key or two rows have one key. Key columns can be integers up to `BIGINT`, `UHUGEINT`, `VARCHAR`, `BOOLEAN`, `DATE`, timestamps, `UUID` or a `DECIMAL` of at most 15 digits.
- **Every snapshot since the last run must still exist,** and so must the one that run read, which can be old when the lake was quiet. When one is missing, the run stops with a hint to use `fullRefresh: true`. So call `ducklake_expire_snapshots` right after a run.
- `TRUNCATE`, `MERGE` and compaction need nothing special. A column that was dropped, renamed, retyped or added with a default, a field that was added inside a list, a map or a struct more than five levels deep, a table that was made again, and a lake restored from a backup stop the run with a hint to use `fullRefresh: true`. A table with a column named `_lsn` is refused.

[examples/ducklake-changes.ts](https://github.com/schlepjs/datatap/blob/main/examples/ducklake-changes.ts) follows a DuckLake table into SQLite.

### Deletes from SQLite and regular DuckDB tables

SQLite and regular DuckDB tables keep no history of their changes. Recording one needs triggers in the database you read, and a source never writes there. `changes()` does not exist on `sqliteSource`, and on a regular DuckDB table it fails with a hint. Load the table with `write: "replace"` instead:

```ts
await datatap({ destination: postgres({ connectionString }) }).run(
  sqliteSource({ path: "app.db" }).table("orders", { primaryKey: "id", write: "replace" }),
);
```

Each run empties the table in the destination and loads every row again in one transaction, so deleted rows are gone, changed rows are right without a timestamp column, and readers of a SQL destination see the old rows until the commit. The cost is the size of the table, not of the change: every run reads and writes all rows, even when nothing changed, and an interrupted run starts from the first row. When that is too slow, load new and changed rows often with `write: "merge"` and a `cursor`, and run with `fullRefresh: true` once a day to drop the deleted ones.

### Files as sources

`filesystemSource` reads a folder of CSV, JSON Lines, Parquet or Avro files, on a local directory or in S3, so a folder of exports becomes a table in one call. It takes the same `localDirectory()` and `s3()` storage as the filesystem destination, and `files(name, options)` returns a resource:

```ts
import { datatap } from "datatap";
import { filesystemSource, localDirectory } from "datatap/filesystem";
import { sqlite } from "datatap/sqlite";

const exports = filesystemSource({ storage: localDirectory("exports") });

const orders = exports.files("orders", {
  prefix: "orders/",
  write: "merge",
  primaryKey: "order_id",
  csv: { numbers: ["total"] },
});

await datatap({ destination: sqlite({ database }) }).run(orders);
```

- `prefix` is passed to the storage's `list`. Each file is read in the format of its extension (`.csv`, `.jsonl`, `.ndjson`, `.parquet`, `.avro`), and other files are skipped, so a `_SUCCESS` file does no harm. Give `format` to read every file under the prefix as one format.
- A CSV file follows RFC 4180: quoted cells, `""` for a quote, line breaks inside quotes, a byte order mark and a last line without a newline. The first record is the header, or give `csv.header`. An empty cell is `null` and every other cell is text, except the columns in `csv.numbers`, which become numbers (a `bigint` when an integer does not fit in a number). `csv.delimiter` sets another one-character delimiter. A header that names a column twice, a record with more cells than the header, or a quote that never closes, fails the run with an error that names the file and the record.
- An Avro file is an object container file (not a single message from Kafka or a schema registry) with the `null`, `deflate` or `snappy` codec, and its schema must be a record. A row holds each field as a plain value. `int` and `long` become numbers (a `bigint` when a `long` does not fit in a number), `float` and `double` numbers, `bytes` and `fixed` base64 text, an enum its symbol, and a union the value of the branch that was written. Arrays, maps and nested records become arrays and objects. `timestamp-millis`, `timestamp-micros` and `timestamp-nanos` become UTC text with six fraction digits, `date` becomes `YYYY-MM-DD`, and `decimal` becomes exact text such as `-48.89`. Every other logical type (`uuid`, `time-*`, `local-timestamp-*`, `duration`) is read as its underlying type. A file that is cut short, a block that is damaged, a schema that is not valid, or another codec (such as zstandard) fails the run with an error that names the file. The CRC that follows each snappy block is not checked, and a block of records that hold no bytes (an empty record, or an array of nulls longer than the rest of its block) is rejected.
- Files are read in chunks, a Parquet file one row group at a time and an Avro file one block at a time, so a file does not have to fit in memory.
- Every row gets a `_datatap_file_row` column that holds its file's modified time, its key and its row number. Later runs load only the files that are newer than the last one loaded, and a run that fails or hits its `deadline` continues inside the file it stopped in.
- A file that arrives with a modified time older than the newest file already loaded is not loaded. S3 times have one-second precision, so this includes a file that arrives in the same second as the newest one with a lower key.
- A file that is overwritten is loaded again in full, so `append` writes its rows twice. Use `merge` with a `primaryKey` for files that are rewritten.
- With `write: "replace"` every run reads every file.

[examples/csv-orders.ts](https://github.com/schlepjs/datatap/blob/main/examples/csv-orders.ts) loads a CSV file into SQLite and loads nothing on the second run.

### ClickHouse

`datatap/clickhouse` loads into a ClickHouse server. It needs `@clickhouse/client`, which you install only if you load into ClickHouse.

```ts
import { datatap } from "datatap";
import { clickhouse } from "datatap/clickhouse";

const tap = datatap({
  destination: clickhouse({ url: "http://default:secret@localhost:8123/analytics" }),
});
```

Pass `{ client }` instead of `{ url }` to use a `ClickHouseClient` you own; datatap never closes it. The database in the url must exist. ClickHouse has no transactions, so a run writes to a staging table and publishes it with one atomic partition move when it commits: a run that dies leaves no visible row, and the next run finishes or discards what it left. Tables use `MergeTree`, or `ReplacingMergeTree(_datatap_version, _datatap_deleted) ORDER BY` the `primaryKey` for `merge`, so read a `merge` table with `FINAL` to see one row per key and none of the keys a `deleted` function removed (a deleted key stays in the table as a hidden row, which ClickHouse recommends for tables where fewer than about 10% of the rows are deleted; to remove the hidden rows, run `ALTER TABLE t MODIFY SETTING allow_experimental_replacing_merge_with_cleanup = 1` once and then `OPTIMIZE TABLE t FINAL CLEANUP` while no run is loading the table; a `merge` table created by an earlier version cannot take a delete until you run it once with `fullRefresh: true`, which reloads it into a rebuilt table). Every column except a key is `Nullable`, and timestamps are UTC text (`YYYY-MM-DDTHH:MM:SS.ffffffZ`) because `DateTime64` cannot hold years 1 to 9999. The sync state lives in the comment of a `_datatap_state__<table>__v<n>` table. To load a table again from the beginning, for example to change a `merge` resource's `primaryKey`, drop only the table: the marker tables can stay, because datatap sees that the table is gone and ignores the state they hold. A table that holds rows but has no marker tables fails the run with a `DataError` and keeps its rows, and an empty table you made by hand is adopted. A column whose type is not the one datatap creates fails the run and names the type, except that a `LowCardinality(...)` wrapper is accepted, because ClickHouse stores `NULL` or a changed value for a value that does not fit. Two runs of one table at the same time do not wait for each other: the second to commit fails with a `transient` error and a rerun loads it. [examples/orders-clickhouse.ts](https://github.com/schlepjs/datatap/blob/main/examples/orders-clickhouse.ts) loads a Parquet file and queries the result.

### Redis

`datatap/redis` caches rows in Redis: save to your database, then run a second pipeline that reads the database and writes each row to its own Redis key. It imports no Redis SDK. Pass a client with `sendCommand(args)`, which a [node-redis](https://github.com/redis/node-redis) client has, and wrap any other client in one function.

```ts
// cache.ts: shared by the loader and the app
import { entry, redis } from "datatap/redis";
import { createClient } from "redis";

export const customers = entry({
  key: (row) => ["customer", row.id],
  ttlMs: 60 * 60 * 1000,
});

export const orders = entry({
  key: (row) => ["customer", row.customer_id, "order", row.id],
});

const client = await createClient({ url: process.env.REDIS_URL }).connect();

export const cache = redis({ client, keyPrefix: "shop", entries: { customers, orders } });
```

```ts
// load.ts: save to the database, then cache
import { datatap } from "datatap";
import { postgres, postgresSource } from "datatap/postgres";

import { cache } from "./cache.ts";

await datatap({ destination: postgres({ connectionString }) }).run(shopApi);

const db = postgresSource({ connectionString });

await datatap({ destination: cache }).run([
  db.table("customers", { primaryKey: "id", cursor: { field: "updated_at" }, write: "merge" }),
  db.table("orders", { primaryKey: "id", write: "replace" }),
]);
```

```ts
// app.ts: read with the same entries
import { cache, customers, orders } from "./cache.ts";

cache.keyOf(customers, { id: 42 }); // "shop:customer:42"
await cache.get(customers, { id: 42 }); // the row as JSON, or undefined
await cache.get(orders, { customer_id: 42, id: 7 });
```

- **Keys.** An `entry()` holds the key function of one table, and the loader and the app use the same object, so the app cannot build a different key. The key is `keyPrefix` and the parts, joined with `:`. A `:` or `%` inside a string part is escaped, and `42` and `42n` give the same text. A part that is `null` or `undefined`, or a first part `_datatap`, fails the run with a `data` error. A table without an entry gets `[table, ...primaryKey values]`, with a timestamp value in its UTC text form (`YYYY-MM-DDTHH:MM:SS.ffffffZ`) so that every spelling of one instant is one key, and a table without an entry and without a `primaryKey` fails. On a table with a `deleted` function, a key function must give each primary key its own Redis key and must not depend on how a timestamp is spelled: one that merges keys, such as by lowercasing a string, or that uses a timestamp's raw text, can delete a live row or miss a delete.
- **Values.** Each row is one string key that holds the row as JSON, so any client reads it with `GET` and `JSON.parse`. A 64-bit integer past 2^53 is stored as its decimal text, a timestamp as UTC text (`YYYY-MM-DDTHH:MM:SS.ffffffZ`), and arrays as JSON arrays. `cache.get` returns that JSON or `undefined`. Validate it with your own schema if you need a type.
- **One key holds one row.** `append` and `merge` both overwrite the key. `replace` also removes the keys of the table that the run did not write. `ttlMs` puts an expiry on each key at the commit, and a table without `ttlMs` does not expire.
- **Commit.** Rows are staged in a hidden hash and one Lua script makes them visible together with the new state, so a run that fails or is killed leaves no visible row. Two runs of one table do not wait for each other: the second to commit fails with a `transient` error and a rerun loads it. If Redis does not confirm a commit, the run fails as `transient` with `CommitOutcomeUnknown`: the commit landed in full or not at all, and the next run continues from the stored state.
- **Limits.** The commit script blocks Redis for about 2 ms for each 1,000 rows of one transaction (250 ms for 100,000 small rows on a laptop), and staged rows are stored twice until the commit. A SQL source with a `primaryKey` commits each page, which keeps commits small. Use the `noeviction` or a `volatile-*` eviction policy: datatap's own keys (`<keyPrefix>:_datatap:*`) have no expiry, so those policies never remove them. On Redis Cluster the prefix needs a hash tag (`keyPrefix: "{shop}"`), and Cluster is not tested. Two entries must not produce the same key, so start each key with the entity name.

[examples/sqlite-to-redis.ts](https://github.com/schlepjs/datatap/blob/main/examples/sqlite-to-redis.ts) saves two tables to SQLite, caches them in Redis and reads rows back.

### Files and S3

`datatap/filesystem` writes JSON Lines or Parquet files instead of database rows, to a local directory or to any S3-compatible object storage:

```ts
import { datatap } from "datatap";
import { filesystem, localDirectory } from "datatap/filesystem";
import { s3 } from "datatap/filesystem/s3";
import { S3Client } from "@aws-sdk/client-s3";

const local = filesystem({ storage: localDirectory("lake"), format: "parquet" });

const lake = filesystem({
  storage: s3({ bucket: "my-lake", prefix: "raw", client: new S3Client({ region: "eu-west-1" }) }),
  format: "parquet",
});

const tap = datatap({ destination: lake });
```

`s3()` needs `@aws-sdk/client-s3` 3.700.0 or later (the first version with conditional writes), which you install only if you write to S3. Credentials, region and endpoint come from the `S3Client` you pass, or from the AWS SDK's default chain (environment, profile, SSO, IAM role) when you pass none. Set `endpoint` and `forcePathStyle` on the client for Cloudflare R2, MinIO and other S3-compatible services.

Each run writes `<table>/<loadId>-<random>.parquet` files and updates the table's state object, `_datatap/<table>.json`, which lists the table's committed files. `committedFiles(storage, table)` returns that list with the path or `s3://` URL of each file, so a reader opens exactly the committed data:

```ts
import { committedFiles } from "datatap/filesystem";

const files = (await committedFiles(localDirectory("lake"), "issues")) ?? [];
// SELECT * FROM read_parquet([...files.map((file) => file.location)])
```

`write: "merge"` keeps one row per `primaryKey`. Files are never changed in place: a run copies each older file that holds a key it loaded again, without those rows, and lists the copy instead of the original. Parquet files carry a bloom filter and min/max statistics on the primary-key columns, so a merge reads only the parts of an older file that can hold a key. Pass `bloomFilter: false` to leave the bloom filters out. After each commit, the run deletes files in the table's folder that follow datatap's naming, are not in the state object and are older than an hour, the leftovers of failed runs. The age protects the files of runs that are still loading, so keep it longer than your longest run. Pass `orphanCleanup: { minAgeMs }` to change the age, or `orphanCleanup: false` to keep them. Pick `datatap/sqlite`, `datatap/postgres` or `datatap/duckdb` instead when you want to query tables with SQL directly.

### Dependent resources

Some endpoints need a field of another record, such as the comments of each issue. Pass that other resource as the `parent` and put the field in the path:

```ts
const github = rest({ baseUrl: "https://api.github.com/repos/schlepjs/datatap" });
const issues = github.resource("issues", { params: { state: "all" } });
const comments = github.resource("comments", {
  path: "issues/{number}/comments",
  parent: issues,
  include: ["id"],
});

await tap.run([issues, comments]);
```

`comments` fetches `issues/<number>/comments` once for each issue, in the order of the `issues` endpoint, and pages through each answer with its own paginator. It has its own table, transaction and `cursor` like any other resource. Each comment row gets `_issues_id`, the `id` of its issue.

- If the parent's `filter` drops a record, its children are neither fetched nor stored, so every child row has its parent in the parent's table. The parent's `schema` and `filter` run once for the parent and once more for each child that fetches it, so keep `filter` free of side effects.
- `{number}` and `{user.login}` read the parent record as the parent's `schema` returned it, which is the row the parent stores. A string, number or boolean fills the placeholder and is URL-encoded, so one value is always one path segment. A missing, `null`, object or array value, an empty string, or a value that is `.` or `..`, fails the run with a `data` error that names the resource, the placeholder and the URL of the parent's page. So does an integer beyond `Number.MAX_SAFE_INTEGER`, because parsing the JSON response already rounded it and the child would fetch another record's URL. Use a field the API sends as a string for such IDs.
- `include` lists parent fields (`id`, `user.login`). Each one is added to every child record as `_<parent resource>_<field>`, after the child's `schema`. A field the parent lacks becomes `null`. If the child record already has that key, the run fails instead of overwriting it.
- A parent can have a parent. Because `parent` is the resource itself, an unknown parent or a cycle cannot be written. TypeScript rejects a placeholder that is not a field of the parent's records, a placeholder in a resource with no `parent`, and a `parent` with no placeholder in the path. When the path is a plain `string`, `resource()` throws a `TypeError` for the same mistakes when it runs, and also for a `parent` that `rest().resource()` did not create.
- The child fetches the parent's endpoint again, with the parent's `params`, `dataPath` and paginator but without the parent's cursor parameter. This costs one more pass over the parent's endpoint, and it lets every resource keep its own transaction and cursor. All requests of one `rest()` share one `requestsPerSecond` budget.
- `rest({ concurrency: 8 })` fetches the children of up to 8 parents at once, which matters when each request waits on the network. Rows are still stored in parent order, so datatap holds the children of each parent in memory until the parents before it are done. The default is 1, which streams one parent's children at a time.
- `tap.run(comments)` loads the child alone. The parent's endpoint is still fetched for the placeholders, and nothing is written to the parent's table.
- A dependent resource reports no `estimatedTotal`, because the total of one parent's children is not the total of the resource.

### POST endpoints

Some APIs read through a POST, such as Notion's `POST /databases/{id}/query`, HubSpot's `POST /crm/v3/objects/contacts/search` and Elasticsearch's `_search`. Set `method: "POST"` and put the query in `body`:

```ts
const notion = rest({
  baseUrl: "https://api.notion.com/v1",
  auth: bearer(process.env.NOTION_TOKEN),
  headers: { "notion-version": "2022-06-28" },
});

const pages = notion.resource("pages", {
  path: `databases/${databaseId}/query`,
  method: "POST",
  body: { filter: { property: "Status", status: { equals: "Done" } } },
  paginate: { type: "cursor", path: "next_cursor", param: "start_cursor" },
  dataPath: "results",
});
```

- `body` is a JSON object, sent as `JSON.stringify(body)` with `content-type: application/json`, which replaces any `content-type` in `headers`. Without a `body`, a POST sends `{}`. `resource()` copies the body, so changing your object later changes nothing.
- On a POST resource, the paginator's parameters go into the body as top-level keys: `param` of a `cursor` or `page-number` paginator, and `offsetParam` and `limitParam` of an `offset` paginator. So does the `cursor.param` of an incremental resource, with the stored value as it is: a number stays a number and a string stays a string, unless `toParam` turns it into text. In a GET query string it is always text. `params` always stays in the query string. A cursor from the response keeps its type, so a numeric cursor is sent as a number, and `page` and `offset` are numbers.
- A number, or a numeric string, that you put in `body` under an offset or page-number parameter is where paging starts, as it is for a query parameter on a GET.
- `next-url`, `link-header` and `auto` send the next request as a POST of the same body to the new URL. After a redirect, the next page builds on the request the redirect led to: after a 301, 302 or 303 it is a GET without a body, and a relative link resolves against the redirected URL.
- A redirect follows `fetch`: 301, 302 and 303 turn a POST into a GET with no body and no `content-type`, and 307 and 308 send the method and body again.
- A POST body never leaves the origin it was sent to. A next link, or a 307 or 308 redirect, that would send the POST to another origin fails the run with a `data` error that names both URLs, and nothing is sent there. A 301, 302 or 303 redirect drops the body, so it can lead to another origin.
- A POST is retried like a GET, because these are read queries. Do not use `method: "POST"` for an endpoint that changes data.
- A paginator that asks for the same method, URL and body twice fails the run with a `data` error, so a cursor that only changes inside the body is not mistaken for a loop, and a body that repeats is.
- `resource()` throws a `TypeError` for a `method` other than `"GET"` and `"POST"`, for a `body` without `method: "POST"`, and for a `body` that is not a plain object of JSON values (an array, a `Map`, a `Date`, `undefined` or `NaN` anywhere inside it, a circular reference, a getter that throws). TypeScript rejects the same mistakes.
- Error messages name the method of the request: `POST https://... returned 500 ...`.

### Resuming a long REST sync

A resource without a `parent` yields a position after each page, so a run that fails, is cancelled or is killed keeps the pages it committed, and the next run starts at the page after the last one (see [Long runs](#long-runs-checkpoints-and-deadlines)). It works with every `paginate` style and with POST resources. Nothing to configure: `batchSize` decides how often datatap commits.

- The position holds the method, the URL (including query parameters from `params`) and, for a POST, the request `body`. It strips `auth` credentials and never stores `headers` or OAuth tokens: an `api-key` in the query is removed from the stored URL, and the client adds it again on resume. Pass API secrets through `auth`, not in `params` or `body`, so they are not written to stored state.
- A page whose records `filter` drops, or that is empty, still moves the position forward.
- If the API no longer accepts a stored position, or it was written by another resource, the run fails with a `data` error that tells you to run with `restart: true`.
- A dependent resource (one with a `parent`) yields no positions. It stays all or nothing: a failed run rolls it back and the next run loads it from its last completed cursor.

### Fast backfills: parallel time windows

A backfill that pages one request after another is bound by response latency, not by the API's rate limit. Give a resource a `window` and a run without a stored cursor splits `[start, end)` into windows of `size`, fetches up to `concurrency` windows at once (each window pages sequentially with the resource's paginator), and feeds every record into one stream. `requestsPerSecond` still caps the total.

```ts
const stripe = rest({
  baseUrl: "https://api.stripe.com",
  auth: bearer(process.env.STRIPE_KEY),
  paginate: { type: "cursor", path: "next", param: "starting_after" },
  concurrency: 8,
  requestsPerSecond: 90,
});

const charges = stripe.resource("charges", {
  path: "/v1/charges",
  dataPath: "data",
  cursor: { field: "created", param: "created[gte]" },
  window: {
    from: "created[gte]",
    to: "created[lt]",
    start: "2015-01-01T00:00:00Z",
    size: { days: 30 },
    toParam: (instant) => String(Math.floor(instant.getTime() / 1000)),
  },
});
```

- `window.from` and `window.to` name the parameters that receive the start (inclusive) and the end (exclusive) of each window, as ISO timestamps unless `toParam` formats them. On a POST resource they go in the body, like the other parameters. `start` is the oldest data (a `Date` or an ISO timestamp) and `size` is `{ days, hours }`, at least one hour. Windows cover `[start, end)` with no gap and no overlap, and `end` is the time the run starts.
- A window applies only to a run that has no cursor value: the first sync, `fullRefresh`, or a resource without a `cursor`. A run with a stored cursor, or a `cursor.start`, fetches as before: one sequential stream with the cursor parameter, because an incremental run is small. Records created after a run started are picked up by the next incremental run.
- Records arrive from several windows interleaved, so a windowed resource should have a `primaryKey` and its `cursor` field, which datatap tracks as a high-water mark.
- A windowed resource also yields positions, one after each page, storing a `doneBefore` watermark for every completed prefix window plus entries only for started windows at or after `doneBefore` (their next request or `"done"`). A crash resumes every unfinished window where it was and skips every finished one. The end time is stored too, so a resumed run uses the same windows. As with a single stream, `auth` credentials are stripped from the stored URLs (pass secrets through `auth`, not `params` or `body`). If you change `start` or `size` while a run is unfinished, it fails with a `data` error that says to run with `restart: true`.
- Pages in flight when a run fails were not committed, so a resumed run fetches them again.
- `window` with `parent` throws a `TypeError`, and TypeScript rejects it.

### GraphQL sources

`datatap/graphql` reads a Relay connection through one POST endpoint and shares the REST client's auth, retries, rate limiting and resume:

```ts
import { datatap } from "datatap";
import { bearer, graphql } from "datatap/graphql";
import { sqlite } from "datatap/sqlite";

const github = graphql({
  url: "https://api.github.com/graphql",
  auth: bearer(process.env.GITHUB_TOKEN),
});

const issues = github.resource("issues", {
  query: `query ($owner: String!, $name: String!, $after: String, $since: DateTime) {
    repository(owner: $owner, name: $name) {
      issues(first: 100, after: $after, filterBy: { since: $since }) {
        nodes { id number title state updatedAt }
        pageInfo { hasNextPage endCursor }
      }
    }
  }`,
  variables: { owner: "schlepjs", name: "datatap" },
  dataPath: "repository.issues",
  write: "merge",
  primaryKey: "id",
  cursor: { field: "updatedAt", variable: "since", start: "2026-01-01T00:00:00Z" },
});

await datatap({ destination: sqlite({ path: "app.db" }) }).run(issues);
```

- Every request is a POST of `{ query, variables }` to `url`. `variables` is sent as written, and `cursor.variable` carries the last loaded value of `cursor.field` (`toVariable` converts it).
- `dataPath` names the connection under `data` and defaults to the resource name. The connection can return `nodes` or `edges { node }`. Select `pageInfo { hasNextPage endCursor }`, or paging stops with a `data` error that says what is missing.
- The page variable is `after`. Declare `($after: String)` in the query and pass `after: $after` to the connection. `cursor.variable` cannot be `after`.
- A response whose `errors` list is not empty fails the page, even when `data` came with it, and the page's records are not stored. Codes `THROTTLED`, `RATELIMITED` and `RATE_LIMITED`, and rate-limit headers, are `rate-limit` errors and are retried. `INTERNAL_SERVER_ERROR` is `transient` and is retried. `ACCESS_DENIED` is `auth`. Everything else is `data`.
- A run that fails or stops keeps its committed pages, and the next run continues with the stored request. An edited `query` or `variables` takes effect on the run after that.
- Not supported: dependent resources, `window`, backward pagination, a page variable with another name, and storing partial data.

## Long runs: checkpoints and deadlines

A `load` function can yield `position(value)` between records or pages. A position means "every record I yielded before this is delivered; if the run resumes from here, give me `value` and I continue with the records after it". At the first position after `batchSize` records, datatap commits the rows, the schema and the position together, and continues in a new transaction. If the run then fails, is cancelled or is killed, the next run hands `load` the last committed position as `resumeFrom`, and every record is stored exactly once:

```ts
import { datatap, position, resource } from "datatap";

const events = resource("events", {
  async *load({ resumeFrom, signal }) {
    let page = resumeFrom === undefined ? 1 : Number(resumeFrom);

    for (;;) {
      const response = await fetch(`https://api.example.com/events?page=${page}`, { signal });
      const records: ReadonlyArray<{ id: number }> = JSON.parse(await response.text());

      if (records.length === 0) return;

      page += 1;
      yield records;
      yield position(String(page));
    }
  },
});

const result = await tap.run(events, { deadline: 50_000 });

if (result.resources.some(({ status }) => status !== "loaded")) {
  scheduleAnotherRun();
}
```

- `deadline` is a time budget in milliseconds from the start of the run. At the first position after it passes, datatap commits and stops the resource, which is then `partial`. Resources after it are `skipped`. Call `run` again to continue. A resource whose `load` yields no positions cannot stop early: it still loads in one transaction.
- On a resumed run, `lastValue` is the value the interrupted run started from, so the source asks the API for the same records.
- `restart: true` drops an unfinished run's position and starts again from the last completed cursor, for a position the API no longer accepts. It does not delete rows that earlier checkpoints already committed: on `write: "merge"` those rows upsert in place, while on `write: "append"` they are inserted again (use `fullRefresh: true` to truncate and reload cleanly). An unfinished first copy of `changes()` cannot be started over this way, so that run fails and asks for `fullRefresh: true`.
- `fullRefresh: true` and `write: "replace"` ignore positions and load the whole table in one transaction.
- `onProgress` receives `{ kind: "resource-checkpointed", resource, totalRows }` after each checkpoint commits, and `{ kind: "resource-partial", resource, totalRows }` when a resource stops early.
- Every entry of `result.resources` has a `status` (`loaded`, `partial` or `skipped`), a `rowCount` and the `schemaChanges` this run committed.
- Before each transaction writes, it checks that the table's stored position is still the one this run expects. If another run took over, for example a second run that resumed the same position, the first run stops and reports `partial`, so the two runs never load the same records twice.

## When a run fails

`run` rejects with a `RunError`. It says what went wrong, whether a later run can succeed, and what already loaded:

```ts
import { RunError } from "datatap";

try {
  await tap.run([issues, pulls], {
    onProgress: (event) => {
      if (event.kind === "batch-loaded" && event.estimatedTotal !== undefined) {
        console.log(`${event.resource}: ${event.totalRows} of ~${event.estimatedTotal}`);
      }
    },
  });
} catch (error) {
  if (!(error instanceof RunError)) throw error;

  for (const resource of error.resources) {
    console.log(resource.resource, resource.status);
  }

  if (error.retryable) {
    scheduleRetry();
  } else {
    alertSomeone(error.message, error.hint);
  }
}
```

`error.resources` lists every resource in the run, in order. `loaded` resources are committed and stay loaded, with their row counts and the run's `loadId`. `partial` resources stopped at a checkpoint, and the next run continues them. The `failed` resource was rolled back to its last checkpoint, or to its start if it had none. `skipped` resources did not start. `error.cause` is the underlying `ExtractError`, `DataError`, `DestinationError`, `StateError` or `CancelledError`, and each of those carries the same `kind`, `retryable` and `hint`. Aborting the run's `signal` also rejects with a `RunError`: the resource in progress is `failed` and rolled back, and the resources after it are `skipped`. A cancel does not interrupt a commit. If the destination was already committing the resource in progress and the commit completes, that resource is `loaded`, so the list always matches what your database holds. If every resource committed, `run` resolves instead.

| `kind`       | Meaning                                                                                                                                                                                                                                                                                                                                                                                  | `retryable` |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `auth`       | The API rejected the credentials (401, or 403 without rate-limit headers), or the database did: a wrong Postgres or MySQL user or password, a missing Postgres or MySQL privilege, a SQLite or DuckDB file or directory that cannot be written, a wrong ClickHouse password or a read-only ClickHouse user.                                                                              | `false`     |
| `rate-limit` | The API kept answering 429, or 403 with `Retry-After` or `X-RateLimit-Remaining: 0` (as GitHub does), after every retry.                                                                                                                                                                                                                                                                 | `true`      |
| `transient`  | An API network failure, timeout or 5xx that lasted through every retry in `datatap/rest`, or the database was unavailable: a refused or dropped Postgres or MySQL connection, a SQLite write lock still held after `busyTimeoutMs`, a DuckDB file that another process holds, a refused ClickHouse connection or a ClickHouse run that lost the commit to another run of the same table. | `true`      |
| `cancelled`  | The run's `signal` was aborted.                                                                                                                                                                                                                                                                                                                                                          | `true`      |
| `data`       | The data or the request is wrong: an invalid record, malformed JSON, broken pagination, other 4xx, or a value the database rejects (a constraint, a type, a size).                                                                                                                                                                                                                       | `false`     |
| `unknown`    | Your `load` function threw an unclassified error, or the destination failed in a way datatap does not recognize, such as a SQLite path that cannot be opened.                                                                                                                                                                                                                            | `false`     |

`retryable` means a later run can succeed without a change on your side. `datatap/rest` has already retried inside the run. A custom `load` function can classify its own errors by throwing an error with a `kind` and an optional `hint`, and can report a total with `setEstimatedTotal(count)` from its context. `datatap/rest` reports one when an `offset` paginator has a `totalPath`.

`onProgress` also receives `{ kind: "resource-failed", resource, error }` before `run` rejects.

## Guarantees and limits

- **All or nothing per checkpoint.** A resource whose `load` yields no positions commits its rows, schema changes and cursor value in one transaction. If a run fails, or is cancelled before the resource's commit, that resource's changes are rolled back and the next run starts from the last committed value. A resource that yields positions commits at checkpoints instead: a failure rolls back only the records after the last checkpoint, and the next run resumes there. The cursor value changes only when a resource completes, so a resumed run filters records exactly as the interrupted one did. Resources that finished earlier in the run stay committed.
- **No duplicates, no gaps** for records whose cursor `field` only grows, across normal and resumed runs. Records that sit exactly on the last loaded value are remembered, so an API that resends them on the next run (an inclusive `since=`) does not create duplicates. Explicit `restart: true` on an `append` table re-inserts rows from checkpoints committed before the restart; use `write: "merge"` or `fullRefresh: true` when restarting must not leave duplicate rows.
- **Bounded memory.** Records are pulled from `load` one batch at a time (`batchSize`, 1,000 by default), so a large source does not have to fit in memory.
- **Long transactions.** A resource's transaction stays open while its data is extracted, up to its next checkpoint when its `load` yields positions. On SQLite the transaction takes the file's write lock when the first batch is written, and holds it until the commit. A second run on the same file waits for the lock for up to `busyTimeoutMs` (5000 by default, set with `sqlite({ path, busyTimeoutMs })`), then fails with a `transient` error. `0` fails at once. The wait does not block your app's event loop. On Postgres it is one long transaction. On MySQL the rows wait in a temporary table, and the commit moves them in one short transaction. On DuckDB a run takes an in-process lock for its table when the first batch is written and holds it until the commit, so another run of the same table in the process waits for it, and a run in another process cannot open the file.
- **The table is checked against its state.** On `memory()`, SQLite, Postgres, DuckDB, MySQL and ClickHouse, a run looks at the real table before it writes. A table you dropped is created again and loaded from the beginning, which is how you change a `merge` resource's `primaryKey`. A table that holds rows but has no state fails the run with a `DataError` and keeps its rows, so a `replace` resource never writes over rows it did not create. An empty table you made by hand is adopted, and the run adds the columns it lacks. A column you dropped fails the run with a message that names it, unless the run empties the table (`replace`, or `fullRefresh: true`), which adds it back. The filesystem, S3 and Redis destinations have no table of their own and are not checked. Each run of a table with a stored schema costs two more catalog queries on SQL destinations: one before the source starts and one at the claim.
- **State per table.** Each table keeps its own row in `_datatap_state`, and a run locks that row from its first write until its commit. Two runs that load different tables never touch each other's cursor. On Postgres, MySQL and DuckDB they also never wait for each other. On SQLite the file's single write lock still makes the second writer wait.
- **Only marked deletes are applied.** A `merge` resource with `deleted` removes the row of a record the source still returns marked as deleted, such as a soft-deleted row or a tombstone event. A record the source stops returning stays in your table with `append` and `merge`. Use `write: "replace"` or `fullRefresh` for sources that delete without a marker.
- **Pages of a SQL source are separate queries.** A row that changes while a table is being read can be read in its old or its new state, and a row inserted behind the page being read waits for the next run. With a `cursor` that only grows, no row is lost.
- **Postgres changes cost a slot per table.** `changes()` keeps one replication slot for each table. `max_replication_slots` is 10 by default, so raise it for more tables. Postgres keeps the log of a slot until the slot is read, so a table whose runs stop pins disk on the server. Drop its slot with `SELECT pg_drop_replication_slot('datatap_orders')` when you retire the table. Each run commits the end of the log it read as the cursor, even when it loaded nothing, and the next run moves the slot there, so a table that rarely changes does not pin the log that the rest of the database writes.
- **Postgres changes need a full refresh after a TRUNCATE, a lost slot or a new `REPLICA IDENTITY`.** The `_lsn` column holds the log position of each row and is stored in your table.
- **A new Postgres slot and schema changes in other sessions.** In a stress test, reads from a slot that was just created failed with a Postgres catalog error (`pg_attribute catalog is missing ... attribute(s)`, `could not map filenumber ... to relation OID`) while other sessions created and dropped tables in the same database. A slot that already existed read through the same load without an error. The run fails and writes nothing. Run again. A slot that Postgres invalidated (`max_slot_wal_keep_size`) fails every run: drop it with `pg_drop_replication_slot`, then run with `fullRefresh: true`. After you drop a slot, run with `fullRefresh: true`. Until a full refresh finishes, a plain run fails, because the new slot is ahead of the position the destination stored.
- **A copy starts on an empty table.** The first run of `changes()` copies the table, and a copy cannot remove rows it does not know. A table that `table()` loaded before, or an unfinished copy started over with `restart: true`, fails the run with a hint to use `fullRefresh: true`.
- **One resource at a time.** Resources in a run load one after another.
- **Nested arrays stay JSON.** They are stored as `json` or `jsonb` columns, not as child tables.
- **Redis is a cache of rows, not a table.** `datatap/redis` applies no schema, keeps one row per key, and a `merge` load removes a row only for a record marked by `deleted`: for a source that deletes without a marker, use `write: "replace"` or `ttlMs`. A run with checkpoints commits each checkpoint, so a later failure leaves the earlier pages visible, as on every destination.
- **ClickHouse keeps its own state.** `datatap/clickhouse` has no `_datatap_state` table. Each table's state is the comment of its newest `_datatap_state__<table>__v<n>` table, and a run that dies after recording its commit is finished by the next run of that table.
- **SQLite timestamps are UTC text.** SQLite has no timestamp type, so `datatap/sqlite`, `datatap/clickhouse` and `datatap/redis` store timestamps as `YYYY-MM-DDTHH:MM:SS.ffffffZ`. They sort in time order. Postgres and DuckDB use `timestamptz`, and MySQL uses `DATETIME(6)` in UTC. All of them keep microseconds and drop any digits past them.
- **Timestamps run from year 1 to 9999.** A string or `Date` is a timestamp only if it names an instant from year 1 up to the year 10000 in UTC, with a year from 1 and a UTC offset up to ±15:59, the most Postgres accepts. Anything outside that range, such as `0000-01-01T00:00:00Z`, is stored unchanged as text, so no destination refuses it.
- **Large integers on SQLite.** Integers above 2^53 are stored exactly. To read them exactly, turn on BigInt reads: `statement.setReadBigInts(true)` with `node:sqlite`, or `statement.safeIntegers()` with `better-sqlite3`. Otherwise the read throws or loses precision.
- **Files on the filesystem destination.** The data files are written first and the state object last, with a conditional write, so two overlapping runs that load the same table cannot both commit: the later one fails as `transient` and removes its files. Runs that load different tables both commit. A reader that follows the `files` list in a table's state object, or `committedFiles()`, sees exactly the committed data. A reader that globs a table's folder can see the files of a run that failed while writing state, and the originals that a `replace` or a `merge` replaced until they are deleted, so it can see duplicates (never gaps); `_datatap_load_id` tells loads apart.
- **Merge on the filesystem destination.** A run keeps every primary key it loads in memory, so the keys of one run must fit in memory. It reads every older JSON Lines file of the table, and the parts of older Parquet files whose statistics or bloom filters can hold one of its keys. Use Parquet for large merge tables.
- **Orphan cleanup on S3** lists the table's folder, so the credentials need `s3:ListBucket` on the bucket. Without it, the cleanup logs a warning and the run still commits.
- **Interrupted uploads on the filesystem destination.** A run that is killed leaves its unfinished upload behind, outside the table folders: an incomplete multipart upload on S3, a file in `_datatap/tmp/` on a local directory. Neither is visible to readers. On S3, add a lifecycle rule that aborts incomplete multipart uploads after a day, because S3 bills for their parts. On a local directory, the orphan cleanup deletes the files in `_datatap/tmp/` that are older than its minimum age.
- **Names before this release.** Earlier development builds dropped non-ASCII letters from table, column and primary key names (`café` became `caf`) and keyed cursors by resource name. Those names now keep their letters and cursors are keyed by table name, so data stored under an old name stays where it is, an old cursor is not read, and a `merge` table whose old key name changes fails until you drop it.
- **State before this release.** Earlier development builds kept one `_datatap_state` row per pipeline, keyed by `pipeline_name`. This release keys it by `table_name` and cannot read the old table. Drop `_datatap_state` before the first run. Each resource then loads again from its `start`, so `append` tables get those records a second time.

See [examples/](https://github.com/schlepjs/datatap/tree/main/examples) for runnable programs against GitHub (into SQLite, Postgres and MySQL), PokéAPI, DummyJSON (into SQLite and DuckDB) a local CSV file (into SQLite and Parquet files), a local Parquet file (into ClickHouse) and a SQLite database (into DuckDB and Redis), and [docs/architecture.md](https://github.com/schlepjs/datatap/blob/main/docs/architecture.md) for how it works and what comes next.

## Development

Requirements: Node.js 26 (see `.node-version`) and the [Vite+](https://viteplus.dev/guide/) CLI (`vp`). Without the global CLI, prefix commands with `pnpm exec`.

```sh
vp install         # install dependencies, git hooks and the Effect lint patch
vp check           # format, lint and type check
vp test            # run tests
vp run knip        # find unused files, exports and dependencies
vp run mutate --mutate <file>  # list code changes no test notices (Stryker)
vp run -r build    # build packages and validate them with publint and attw
vp run changeset   # record a user-facing change
```

The commit hook runs `vp check --fix` on staged files. CI runs the same checks on every pull request.

See [CLAUDE.md](https://github.com/schlepjs/datatap/blob/main/CLAUDE.md) for project conventions. It is written for coding agents and humans alike.

## License

MIT

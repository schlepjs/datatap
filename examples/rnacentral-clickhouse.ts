import { createClient } from "@clickhouse/client";
import { datatap } from "datatap";
import { clickhouse } from "datatap/clickhouse";
import { postgresSource } from "datatap/postgres";
import { Pool } from "pg";

const url = process.env["CLICKHOUSE_URL"] ?? "http://localhost:8123/rnacentral";
const budgetMegabytes = Number(process.argv[2] ?? 5000);
const concurrentTables = 8;
const rowsTooBigForStatementTimeout = ["rnc_database_json_stats"];
const bytesReadableInOneStatement = 16_000_000;

const rnacentral = new Pool({
  connectionString: "postgres://reader:NWDMCE5xdipIjRrp@hh-pgsql-public.ebi.ac.uk:5432/pfmegrnargs",
  max: concurrentTables + 1,
});

type Table = {
  name: string;
  unique_key: Array<string> | null;
  rows: number;
  bytes: number;
  data_bytes: number;
};

const rowsWithin = (byteBudget: number, table: Table, least: number, most: number) =>
  Math.min(most, Math.max(least, Math.floor(byteBudget / (table.bytes / table.rows))));

const { rows: selected } = await rnacentral.query<Table>(
  `SELECT name, unique_key, rows::int AS rows, bytes::int AS bytes, data_bytes::int AS data_bytes FROM (
     SELECT c.relname AS name, c.reltuples AS rows,
            pg_total_relation_size(c.oid) AS bytes,
            pg_table_size(c.oid) AS data_bytes,
            sum(pg_total_relation_size(c.oid)) OVER (ORDER BY pg_total_relation_size(c.oid), c.relname) AS running,
            (SELECT array_agg(a.attname::text ORDER BY k.position)
               FROM unnest((
                 SELECT i.indkey FROM pg_index i
                  WHERE i.indrelid = c.oid AND i.indisunique AND i.indpred IS NULL AND 0 <> ALL(i.indkey)
                  ORDER BY i.indisprimary DESC, i.indnatts LIMIT 1
               )) WITH ORDINALITY AS k(attnum, position)
               JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum) AS unique_key
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'rnacen' AND c.relkind = 'r' AND c.reltuples > 0
        AND c.relname <> ALL($2)
   ) tables
   WHERE running <= $1::bigint * 1048576
   ORDER BY running`,
  [budgetMegabytes, rowsTooBigForStatementTimeout],
);

const readable = (table: Table) =>
  table.unique_key !== null || table.data_bytes <= bytesReadableInOneStatement;
const tables = selected.filter(readable);
const unreadable = selected.filter((table) => !readable(table)).map(({ name }) => name);
const megabytes = (bytes: number) => Math.round(bytes / 1_048_576);
const sum = (key: "rows" | "data_bytes") => tables.reduce((total, table) => total + table[key], 0);

console.log(
  `Loading ${tables.length} RNAcentral tables, about ${sum("rows").toLocaleString()} rows and ${megabytes(sum("data_bytes"))} MB of table data on the source, into ${url}`,
);

if (unreadable.length > 0) {
  console.log(
    `Skipping tables with no unique key and too big for one read: ${unreadable.join(", ")}`,
  );
}

const stop = new AbortController();
process.once("SIGINT", () => stop.abort());

const startedAt = Date.now();
const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(0)}s`;
const source = postgresSource({ pool: rnacentral, schema: "rnacen" });
const destination = clickhouse({ url });
const queue = tables.toSorted((left, right) => right.bytes - left.bytes);
const loadedRows: Array<number> = [];
const failures: Array<string> = [];

const resourceOf = (table: Table) =>
  table.unique_key === null
    ? source.table(table.name, { write: "replace" })
    : source.table(table.name, {
        primaryKey: table.unique_key,
        write: "merge",
        pageSize: rowsWithin(4_000_000, table, 100, 10_000),
      });

const loadTable = async (table: Table) => {
  const result = await datatap({
    destination,
    batchSize: rowsWithin(64_000_000, table, 1000, 50_000),
  }).run(resourceOf(table), {
    signal: stop.signal,
    onProgress: (event) => {
      if (event.kind === "resource-checkpointed") {
        console.log(
          `${elapsed()}    ${event.resource}: ${event.totalRows.toLocaleString()} rows so far`,
        );
      }

      if (event.kind === "resource-finished") {
        console.log(`${elapsed()}  ${event.resource}: ${event.totalRows.toLocaleString()} rows`);
      }
    },
  });

  loadedRows.push(result.resources[0]?.rowCount ?? 0);
};

const worker = async () => {
  for (let table = queue.shift(); table !== undefined; table = queue.shift()) {
    const { name } = table;

    await loadTable(table).catch((error: unknown) => {
      if (stop.signal.aborted) {
        throw error;
      }

      failures.push(name);
      console.log(`${elapsed()}  FAILED ${name}: ${String(error).slice(0, 300)}`);
    });
  }
};

await Promise.all(Array.from({ length: concurrentTables }, worker));

const loaded = loadedRows.reduce((total, rows) => total + rows, 0);

console.log(
  `${loaded.toLocaleString()} rows in ${loadedRows.length} tables, ${failures.length} failed, ${elapsed()}`,
);

const client = createClient({ url });
const read = async (query: string) => (await client.query({ query, format: "JSONEachRow" })).json();
const parts =
  "FROM system.parts WHERE active AND database = currentDatabase() AND NOT startsWith(table, '_datatap')";

console.table(
  await read(
    `SELECT table, sum(rows) AS rows, formatReadableSize(sum(data_compressed_bytes)) AS on_disk ${parts} GROUP BY table ORDER BY sum(data_compressed_bytes) DESC LIMIT 10`,
  ),
);
console.table(
  await read(
    `SELECT uniqExact(table) AS tables, sum(rows) AS rows, formatReadableSize(sum(data_compressed_bytes)) AS on_disk, formatReadableSize(sum(data_uncompressed_bytes)) AS uncompressed ${parts}`,
  ),
);
await Promise.all([rnacentral.end(), client.close()]);

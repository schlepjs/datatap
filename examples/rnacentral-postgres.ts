import { datatap } from "datatap";
import { postgres, postgresSource } from "datatap/postgres";
import { Pool } from "pg";

const connectionString = process.env["DATABASE_URL"];
const budgetMegabytes = Number(process.argv[2] ?? 300);

if (connectionString === undefined) {
  console.error(
    "Set DATABASE_URL to a Postgres connection string, for example from Supabase or Neon.",
  );
  process.exit(1);
}

const rnacentral = new Pool({
  connectionString: "postgres://reader:NWDMCE5xdipIjRrp@hh-pgsql-public.ebi.ac.uk:5432/pfmegrnargs",
});
const destination = new Pool({ connectionString });

const rowsTooBigForStatementTimeout = ["rnc_database_json_stats"];
const concurrentTables = 4;

type Table = { name: string; primary_key: Array<string>; rows: number; bytes: number };

const rowsWithin = (byteBudget: number, table: Table, least: number, most: number) =>
  Math.min(most, Math.max(least, Math.floor(byteBudget / (table.bytes / table.rows))));

const { rows: tables } = await rnacentral.query<Table>(
  `SELECT name, primary_key, rows::int AS rows, bytes::int AS bytes FROM (
     SELECT c.relname AS name, c.reltuples AS rows,
            pg_total_relation_size(c.oid) AS bytes,
            sum(pg_total_relation_size(c.oid)) OVER (ORDER BY pg_total_relation_size(c.oid), c.relname) AS running,
            (SELECT array_agg(a.attname::text ORDER BY k.position)
               FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, position)
               JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum) AS primary_key
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
      WHERE n.nspname = 'rnacen' AND c.relkind = 'r' AND c.reltuples > 0
        AND c.relname <> ALL($2)
   ) tables
   WHERE running <= $1::bigint * 1048576
   ORDER BY running`,
  [budgetMegabytes, rowsTooBigForStatementTimeout],
);

const source = postgresSource({ pool: rnacentral, schema: "rnacen" });
const loadOrder = tables.toSorted((left, right) => right.bytes - left.bytes);
const sum = (key: "rows" | "bytes") => tables.reduce((total, table) => total + table[key], 0);

console.log(
  `Loading ${tables.length} RNAcentral tables, about ${sum("rows").toLocaleString()} rows and ${Math.round(sum("bytes") / 1_048_576)} MB on the source, into the "rnacentral" schema`,
);

const stop = new AbortController();
process.once("SIGINT", () => stop.abort());

const startedAt = Date.now();
const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(0)}s`;
const rnacentralDestination = postgres({ pool: destination, schema: "rnacentral" });
const queue = [...loadOrder];
const loadedRows: Array<number> = [];

const loadTable = async (table: Table) => {
  const result = await datatap({
    destination: rnacentralDestination,
    batchSize: rowsWithin(32_000_000, table, 1000, 20_000),
  }).run(
    source.table(table.name, {
      primaryKey: table.primary_key,
      write: "merge",
      pageSize: rowsWithin(4_000_000, table, 100, 10_000),
    }),
    {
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
    },
  );
  loadedRows.push(result.resources[0]?.rowCount ?? 0);
};

const worker = async () => {
  for (let table = queue.shift(); table !== undefined; table = queue.shift()) {
    await loadTable(table);
  }
};

await Promise.all(
  Array.from({ length: concurrentTables }, () =>
    worker().catch((error: unknown) => {
      stop.abort();
      throw error;
    }),
  ),
);

const loaded = loadedRows.reduce((total, rows) => total + rows, 0);

console.log(`${loaded.toLocaleString()} rows in ${loadedRows.length} tables, ${elapsed()}`);

const biggest = await destination.query(
  `SELECT relname AS table, n_live_tup AS approx_rows, pg_size_pretty(pg_total_relation_size(relid)) AS size
     FROM pg_stat_user_tables WHERE schemaname = 'rnacentral'
    ORDER BY pg_total_relation_size(relid) DESC LIMIT 10`,
);
const total = await destination.query(
  `SELECT pg_size_pretty(sum(pg_total_relation_size(relid))) AS schema_size
     FROM pg_stat_user_tables WHERE schemaname = 'rnacentral'`,
);
const releases = await destination.query(
  `SELECT d.display_name AS database, count(*) AS releases, max(r.release_date) AS latest
     FROM rnacentral.rnc_release r JOIN rnacentral.rnc_database d ON d.id = r.dbid
    GROUP BY d.display_name ORDER BY releases DESC LIMIT 5`,
);

console.table(biggest.rows);
console.table(total.rows);
console.table(releases.rows);
await Promise.all([rnacentral.end(), destination.end()]);

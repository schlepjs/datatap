import { DuckDBInstance } from "@duckdb/node-api";
import { datatap } from "datatap";
import { duckdb } from "datatap/duckdb";
import { sqliteSource } from "datatap/sqlite";
import { DatabaseSync } from "node:sqlite";

const sourcePath = process.argv[2] ?? "shop.db";
const path = process.argv[3] ?? "shop.duckdb";

const shop = new DatabaseSync(sourcePath);

shop.exec(
  "CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY, customer TEXT NOT NULL, total REAL NOT NULL, updated_at TEXT NOT NULL)",
);

const save = shop.prepare(
  "INSERT INTO orders (id, customer, total, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET total = excluded.total, updated_at = excluded.updated_at",
);
const minuteOf2026 = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

Array.from({ length: 2500 }, (_unused, index) => index + 1).forEach((id) => {
  save.run(id, `customer-${id % 40}`, id * 1.5, minuteOf2026(id));
});

const tables = await sqliteSource({ path: sourcePath }).tables({
  configure: (table) =>
    table.name === "orders" ? { cursor: { field: "updated_at" }, pageSize: 500 } : {},
});
const tap = datatap({ destination: duckdb({ path }) });

const first = await tap.run(tables);

console.log(`Loaded ${first.resources[0]?.rowCount ?? 0} orders from ${sourcePath} into ${path}`);

save.run(7, "customer-7", 99.5, minuteOf2026(2501));
save.run(2501, "customer-21", 12, minuteOf2026(2502));
shop.close();

const second = await tap.run(tables);

console.log(`After one changed and one new order, loaded ${second.resources[0]?.rowCount ?? 0}`);

const instance = await DuckDBInstance.fromCache(path);
const connection = await instance.connect();

console.table(
  (
    await connection.runAndReadAll(
      "SELECT count(*) AS orders, max(updated_at) AS newest, round(sum(total), 2) AS revenue FROM orders",
    )
  ).getRowObjectsJson(),
);
console.table(
  (
    await connection.runAndReadAll(
      "SELECT id, customer, total, updated_at FROM orders WHERE id IN (7, 2501) ORDER BY id",
    )
  ).getRowObjectsJson(),
);
connection.closeSync();

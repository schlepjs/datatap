import { DuckDBInstance } from "@duckdb/node-api";
import { datatap } from "datatap";
import { duckdbSource } from "datatap/duckdb";
import { sqlite } from "datatap/sqlite";

const instance = await DuckDBInstance.create("ducklake:orders-lake.db");
const owner = await instance.connect();

for (const statement of [
  "CREATE TABLE IF NOT EXISTS orders (id BIGINT, status VARCHAR)",
  "INSERT INTO orders SELECT * FROM (VALUES (1, 'new'), (2, 'new')) AS seed(id, status) WHERE id NOT IN (SELECT id FROM orders)",
]) {
  await owner.run(statement);
}

const orders = duckdbSource({ instance }).changes("orders", { primaryKey: "id" });
const tap = datatap({ destination: sqlite({ path: "orders-changes-ducklake.db" }) });

const copy = await tap.run(orders);
console.log(`${copy.resources[0]?.rowCount ?? 0} rows loaded before the edits`);

await owner.run("UPDATE orders SET status = 'paid' WHERE id = 1");
await owner.run("DELETE FROM orders WHERE id = 2");

const result = await tap.run(orders);

console.log(
  `${result.resources[0]?.rowCount ?? 0} rows updated and ${result.resources[0]?.deletedCount ?? 0} rows deleted, without a timestamp column`,
);
owner.closeSync();
instance.closeSync();

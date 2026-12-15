import { datatap } from "datatap";
import { sqlite } from "datatap/sqlite";
import { postgresSource } from "datatap/postgres";
import { Pool } from "pg";

const connectionString = process.env["DATABASE_URL"];

if (connectionString === undefined) {
  console.error(
    "Set DATABASE_URL to a Postgres server that runs with wal_level = logical, and run: CREATE TABLE orders (id bigint PRIMARY KEY, status text NOT NULL); CREATE PUBLICATION datatap_orders FOR TABLE orders;",
  );
  process.exit(1);
}

const pool = new Pool({ connectionString });
const app = postgresSource({ pool });
const orders = app.changes("orders", { primaryKey: "id", publication: "datatap_orders" });
const tap = datatap({ destination: sqlite({ path: "orders-changes.db" }) });

await pool.query("INSERT INTO orders VALUES (1, 'new'), (2, 'new') ON CONFLICT DO NOTHING");
await tap.run(orders);

await pool.query("UPDATE orders SET status = 'paid' WHERE id = 1");
await pool.query("DELETE FROM orders WHERE id = 2");

const result = await tap.run(orders);

console.log(
  `${result.resources[0]?.deletedCount ?? 0} row deleted, update applied without a timestamp`,
);
await pool.end();

import { datatap } from "datatap";
import { mysqlSource } from "datatap/mysql";
import { sqlite } from "datatap/sqlite";
import { createPool } from "mysql2/promise";
import type { RowDataPacket } from "mysql2/promise";

const ownerUrl = process.env["DATABASE_URL"];

if (ownerUrl === undefined) {
  console.error(
    "Start MySQL with: docker run -d --name datatap-mysql -e MYSQL_ROOT_PASSWORD=secret -p 3306:3306 mysql:8.4 --gtid-mode=ON --enforce-gtid-consistency=ON --binlog-row-metadata=FULL\nThen set DATABASE_URL to the owner, for example mysql://root:secret@localhost:3306?allowPublicKeyRetrieval=true",
  );
  process.exit(1);
}

const owner = createPool({ uri: ownerUrl });

const [found] = await owner.query<Array<RowDataPacket>>(
  "SELECT 1 FROM information_schema.tables WHERE table_schema = 'shop' AND table_name = 'orders'",
);

if (found.length === 0) {
  await owner.query("CREATE DATABASE IF NOT EXISTS shop");
  await owner.query(
    "CREATE TABLE shop.orders (id bigint PRIMARY KEY, status varchar(20) NOT NULL)",
  );
}

for (const statement of [
  "CREATE USER IF NOT EXISTS 'datatap'@'%' IDENTIFIED BY 'datatap-secret'",
  "GRANT SELECT ON shop.* TO 'datatap'@'%'",
  "GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO 'datatap'@'%'",
  "INSERT IGNORE INTO shop.orders VALUES (1, 'new'), (2, 'new')",
]) {
  await owner.query(statement);
}

const readerUrl = new URL(ownerUrl);
readerUrl.username = "datatap";
readerUrl.password = "datatap-secret";

const app = mysqlSource({ uri: readerUrl.href, database: "shop" });
const orders = app.changes("orders", { primaryKey: "id" });
const tap = datatap({ destination: sqlite({ path: "orders-changes-mysql.db" }) });

const copy = await tap.run(orders);
console.log(`${copy.resources[0]?.rowCount ?? 0} rows loaded before the edits`);

await owner.query("UPDATE shop.orders SET status = 'paid' WHERE id = 1");
await owner.query("DELETE FROM shop.orders WHERE id = 2");

const result = await tap.run(orders);

console.log(
  `${result.resources[0]?.rowCount ?? 0} rows updated and ${result.resources[0]?.deletedCount ?? 0} rows deleted, without a timestamp column`,
);
await owner.end();

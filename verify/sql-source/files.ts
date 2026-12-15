import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { customers, order } from "../shop.fixture.ts";

const ORDER_COLUMNS = "id,customer_id,status,total_cents,items,updated_at";

const FIRST_FILE = Date.parse("2026-01-01T00:00:00Z");

const GROWN_FILE = Date.parse("2026-09-01T00:00:00Z");

const HOUR = 3_600_000;

const ORDERS_PER_FILE = 50;

export const EVENT_ROWS = 40;

const EVENTS_FIXTURE = fileURLToPath(new URL("./fixtures/events.avro", import.meta.url));

const cell = (value: string | number) =>
  /[",\n]/.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : String(value);

const put = (directory: string, name: string, lines: ReadonlyArray<string>, modified: number) => {
  const path = join(directory, name);

  writeFileSync(path, `${lines.join("\n")}\n`);
  utimesSync(path, new Date(modified), new Date(modified));
};

const orderLine = (id: number, updatedAt?: string) => {
  const row = order(id, 0, 0);

  return [
    row.id,
    row.customer_id,
    row.status,
    row.total_cents,
    JSON.stringify(row.items),
    updatedAt ?? row.updated_at,
  ]
    .map(cell)
    .join(",");
};

const ordersFiles = (directory: string) =>
  readdirSync(directory).filter((name) => /^orders-\d+\.csv$/.test(name));

const dataLines = (directory: string, name: string) =>
  readFileSync(join(directory, name), "utf8")
    .split("\n")
    .slice(1)
    .filter((line) => line !== "");

export const fileRowCounts = (directory: string) => ({
  customers: dataLines(directory, "customers.csv").length,
  events: readFileSync(join(directory, "events.avro")).equals(readFileSync(EVENTS_FIXTURE))
    ? EVENT_ROWS
    : -1,
  orders: ordersFiles(directory).reduce(
    (total, name) => total + dataLines(directory, name).length,
    0,
  ),
});

export const seedFiles = (directory: string, total: number, touched: number, grown: number) => {
  if (touched !== 0) {
    console.error("--touch is not supported for --source-files: a rewritten file is read in full");
    process.exit(2);
  }

  if (!existsSync(directory)) {
    mkdirSync(directory, { recursive: true });
    put(
      directory,
      "customers.csv",
      [
        "id,name,address_city,address_zip",
        ...customers.map((customer) =>
          [customer.id, customer.name, customer.address.city, customer.address.zip]
            .map(cell)
            .join(","),
        ),
      ],
      FIRST_FILE,
    );
    copyFileSync(EVENTS_FIXTURE, join(directory, "events.avro"));
    utimesSync(join(directory, "events.avro"), new Date(FIRST_FILE), new Date(FIRST_FILE));

    for (let file = 1; file * ORDERS_PER_FILE - ORDERS_PER_FILE < total; file += 1) {
      const first = (file - 1) * ORDERS_PER_FILE + 1;
      const last = Math.min(file * ORDERS_PER_FILE, total);

      put(
        directory,
        `orders-${file}.csv`,
        [
          ORDER_COLUMNS,
          ...Array.from({ length: last - first + 1 }, (_, index) => orderLine(first + index)),
        ],
        FIRST_FILE + file * HOUR,
      );
    }

    return;
  }

  const existing = fileRowCounts(directory).orders;

  put(
    directory,
    `orders-${ordersFiles(directory).length + 1}.csv`,
    [
      ORDER_COLUMNS,
      ...Array.from({ length: grown }, (_, index) =>
        orderLine(existing + index + 1, new Date(GROWN_FILE + (index + 1) * 60_000).toISOString()),
      ),
    ],
    GROWN_FILE,
  );
};

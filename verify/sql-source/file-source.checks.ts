import type { Checker } from "../checker.ts";
import { EVENT_ROWS } from "./files.ts";

type Step = (check: Checker) => void;

const ORDERS = 250;
const GROWN = 2;
const FILES = 5;

const cursorAt = (value: string, boundary: ReadonlyArray<string>) => ({
  field: "_datatap_file_row",
  value,
  boundary,
});

const LOADED_CURSOR = cursorAt("2026-01-01T05:00:00.000Z|orders-5.csv|000000000050", ["[250]"]);

const EVENTS_CURSOR = cursorAt(
  `2026-01-01T00:00:00.000Z|events.avro|${String(EVENT_ROWS).padStart(12, "0")}`,
  [`[${EVENT_ROWS}]`],
);

const GROWN_CURSOR = cursorAt("2026-09-01T00:00:00.000Z|orders-6.csv|000000000002", ["[252]"]);

const EVENT_COLUMNS = [
  "_datatap_load_id:text",
  "id:bigint:pk",
  "name:text",
  "score:double",
  "active:bool",
  "note:text",
  "kind:text",
  "big:bigint",
  "at:timestamp",
  "day:text",
  "price:text",
  "_datatap_file_row:text",
];

const untouchedSource = (check: Checker, orders: number) => {
  check.equal("source-rows", check.evidence.sourceTables, {
    customers: 5,
    events: EVENT_ROWS,
    orders,
  });
};

const endState = (check: Checker, orders: number, cursor: typeof LOADED_CURSOR) => {
  check.rows("customers", 5);
  check.rows("orders", orders);
  check.rows("events", EVENT_ROWS);
  check.progress("orders", "none");
  check.progress("customers", "none");
  check.equal(
    "orders-state-cursor",
    check.state === "missing" ? "missing" : check.state["orders"]?.cursor,
    cursor,
  );
  check.equal(
    "events-state-cursor",
    check.state === "missing" ? "missing" : check.state["events"]?.cursor,
    EVENTS_CURSOR,
  );
  check.stateTables(["customers", "events", "orders"]);
  untouchedSource(check, orders);
};

const loaded: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, [
    "customers:loaded:5",
    `orders:loaded:${ORDERS}`,
    `events:loaded:${EVENT_ROWS}`,
  ]);
  check.equal(
    "orders-checkpoints",
    run.progress.filter((event) => event === "resource-checkpointed:orders").length,
    FILES,
  );
  check.loadIds("customers", [run.loadId]);
  check.loadIds("orders", [run.loadId]);
  check.loadIds("events", [run.loadId]);
  check.equal(
    "events-stored-columns",
    check.state === "missing" ? "missing" : check.state["events"]?.columns,
    EVENT_COLUMNS,
  );
  endState(check, ORDERS, LOADED_CURSOR);
};

const grown: Step = (check) => {
  const run = check.run("run");
  const first = check.run("load.run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, [
    "customers:loaded:5",
    `orders:loaded:${GROWN}`,
    "events:loaded:0",
  ]);
  check.loadIds("customers", [run.loadId]);
  check.loadIds("orders", [first.loadId, run.loadId]);
  check.loadIds("events", [first.loadId]);
  check.loadRows("orders", {
    [first.loadId ?? "missing"]: ORDERS,
    [run.loadId ?? "missing"]: GROWN,
  });
  endState(check, ORDERS + GROWN, GROWN_CURSOR);
};

const repeated: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, [
    "customers:loaded:5",
    "orders:loaded:0",
    "events:loaded:0",
  ]);
  check.loadIds("customers", [run.loadId]);
  check.loadIds("orders", [check.run("load.run").loadId, check.run("grow.run").loadId]);
  check.loadIds("events", [check.run("load.run").loadId]);
  endState(check, ORDERS + GROWN, GROWN_CURSOR);
};

export const fileSourceSteps: ReadonlyArray<readonly [string, Step]> = [
  ["file-source/load", loaded],
  ["file-source/grow", grown],
  ["file-source/repeat", repeated],
];

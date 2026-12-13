import type { Checker } from "../checker.ts";
import type { CursorState } from "../report.ts";

type Step = (check: Checker) => void;

const ORDERS = 250;
const TOUCHED = 3;
const GROWN = 2;
const BATCH_ROWS = 50;
const MAXIMUM_RESUME_RUNS = 80;

const KINDS = ["sqlite", "duckdb", "postgres", "mysql"] as const;

const LOADED_CURSOR: CursorState = {
  field: "updated_at",
  value: "2026-01-01T02:04:00.000Z",
  boundary: ["[249]", "[250]"],
};

const GROWN_CURSOR: CursorState = {
  field: "updated_at",
  value: "2026-09-01T00:02:00.000Z",
  boundary: [`[${ORDERS + GROWN}]`],
};

const untouchedSource = (check: Checker, orders: number) => {
  const tables = check.evidence.sourceTables ?? {};

  check.holds(
    "source-has-no-datatap-state",
    !("_datatap_state" in tables),
    "no _datatap_state table in the source database",
    Object.keys(tables).toSorted(),
  );
  check.equal("source-tables", Object.keys(tables).toSorted(), ["customers", "orders"]);
  check.equal("source-rows", tables, { customers: 5, orders });
};

const checkpoints = (progress: ReadonlyArray<string>) =>
  progress.filter((event) => event === "resource-checkpointed:orders").length;

const loaded: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", `orders:loaded:${ORDERS}`]);
  check.equal("orders-checkpoints", checkpoints(run.progress), ORDERS / BATCH_ROWS);
  check.rows("customers", 5);
  check.loadIds("customers", [run.loadId]);
  check.rows("orders", ORDERS);
  check.loadIds("orders", [run.loadId]);
  check.progress("orders", "none");
  check.progress("customers", "none");
  check.instantCursor(LOADED_CURSOR);
  check.stateTables(["customers", "orders"]);

  if (check.evidence.destination === "sqlite") {
    check.sqliteTimestamps();
  }

  untouchedSource(check, ORDERS);
};

const TOUCHED_ROW = /^(\d+) refunded 2026-06-01[T ]00:0(\d):00/;

const changedRows = (sample: ReadonlyArray<string>) =>
  sample.map((line) => {
    const [, id, minute] = TOUCHED_ROW.exec(line) ?? [];

    return id !== undefined && id === minute ? Number(id) : line;
  });

const endState = (check: Checker) => {
  check.rows("customers", 5);
  check.rows("orders", ORDERS + GROWN);
  check.progress("orders", "none");
  check.progress("customers", "none");
  check.instantCursor(GROWN_CURSOR);
  check.stateTables(["customers", "orders"]);
  check.equal("refunded-ids", check.evidence.snapshot.refunded, [1, 2, 3]);
  check.equal(
    "changed-rows-stored",
    changedRows(check.evidence.snapshot.sample),
    Array.from({ length: TOUCHED }, (_, index) => index + 1),
  );
  untouchedSource(check, ORDERS + GROWN);
};

const touched: Step = (check) => {
  const run = check.run("run");
  const seed = check.run("load.run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", `orders:loaded:${TOUCHED + GROWN}`]);
  endState(check);
  check.loadIds("customers", [run.loadId]);
  check.loadIds("orders", [seed.loadId, run.loadId]);
  check.loadRows("orders", {
    [seed.loadId ?? "missing"]: ORDERS - TOUCHED,
    [run.loadId ?? "missing"]: TOUCHED + GROWN,
  });
};

const repeated: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:0"]);
  endState(check);
  check.loadIds("customers", [run.loadId]);
  check.loadIds("orders", [check.run("load.run").loadId, check.run("touch.run").loadId]);
};

const resumed: Step = (check) => {
  const runs = Array.from({ length: MAXIMUM_RESUME_RUNS }, (_, index) => `resume-${index + 1}.run`)
    .filter((name) => check.evidence.log(name).length > 0)
    .map((name) => check.run(name));
  const last = runs.at(-1);
  const statuses = runs.map((run) => run.outcomes[1]?.split(":")[1]);
  const writers = runs.filter((run) => (run.rowCounts["orders"] ?? 0) > 0);

  check.holds("more-than-one-run", runs.length > 1, "at least two runs", runs.length);
  check.equal(
    "exits",
    runs.map((run) => run.exit),
    runs.map(() => 0),
  );
  check.holds(
    "a-run-ended-partial",
    statuses.includes("partial"),
    "at least one run with orders partial",
    statuses,
  );
  check.equal("the-last-run-loaded", statuses.at(-1), "loaded");
  check.holds(
    "no-run-failed-or-cancelled",
    statuses.every((status) => status === "skipped" || status === "partial" || status === "loaded"),
    "every orders outcome is skipped, partial or loaded",
    statuses,
  );
  check.equal(
    "orders-rows-loaded-across-runs",
    runs.reduce((total, run) => total + (run.rowCounts["orders"] ?? 0), 0),
    ORDERS + GROWN,
  );
  check.holds(
    "more-than-one-load-wrote-rows",
    writers.length > 1,
    "rows written by at least two runs",
    writers.length,
  );
  check.loadIds(
    "orders",
    writers.map((run) => run.loadId),
  );
  endState(check);
  check.loadIds("customers", [last?.loadId]);
};

const discovered = (check: Checker, orders: number) => {
  check.rows("customers", 5);
  check.rows("orders", orders);
  check.progress("orders", "none");
  check.progress("customers", "none");
  check.equal(
    "orders-state-cursor",
    check.state === "missing" ? "missing" : check.state["orders"]?.cursor,
    undefined,
  );
  check.stateTables(["customers", "orders"]);
  untouchedSource(check, orders);
};

const discoveredLoaded: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", `orders:loaded:${ORDERS}`]);
  discovered(check, ORDERS);
  check.loadIds("customers", [run.loadId]);
  check.loadIds("orders", [run.loadId]);
};

const discoveredTouched: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", `orders:loaded:${ORDERS + GROWN}`]);
  discovered(check, ORDERS + GROWN);
  check.equal("refunded-ids", check.evidence.snapshot.refunded, [1, 2, 3]);
  check.loadIds("orders", [run.loadId]);
};

const databaseSteps: ReadonlyArray<readonly [string, Step]> = KINDS.flatMap((kind) => [
  [`sql-source-${kind}/load`, loaded],
  [`sql-source-${kind}/touch`, touched],
  [`sql-source-${kind}/repeat`, repeated],
  [`sql-source-${kind}/resume`, resumed],
]);

export const sqlSourceSteps: ReadonlyArray<readonly [string, Step]> = [
  ...databaseSteps,
  ["sql-source-tables/load", discoveredLoaded],
  ["sql-source-tables/touch", discoveredTouched],
];

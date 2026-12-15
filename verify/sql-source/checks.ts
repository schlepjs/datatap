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

const FOLLOWED = 250;

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

const LOG_POSITION = /^\d+\.\d{12}$/;

const followedCursor = (check: Checker) => {
  const cursor = check.state === "missing" ? undefined : check.state["orders"]?.cursor;

  check.equal("orders-cursor-field", cursor?.field, "_lsn");
  check.holds(
    "orders-cursor-is-a-log-position",
    typeof cursor?.value === "string" && LOG_POSITION.test(cursor.value),
    "a log position and a sequence",
    cursor?.value,
  );
};

const followedBase = (check: Checker, ids: ReadonlyArray<number>) => {
  check.equal("orders-ids", check.evidence.snapshot.orderIds, ids);
  check.rows("orders", ids.length);
  check.rows("customers", 5);
  check.progress("orders", "none");
  check.stateTables(["customers", "orders"]);
  followedCursor(check);
};

const followedLoad: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", `orders:loaded:${FOLLOWED}`]);
  check.equal("deleted-counts", run.deletedCounts, { customers: 0, orders: 0 });
  followedBase(check, range(1, FOLLOWED));
  check.loadIds("orders", [run.loadId]);
  check.equal("refunded-ids", check.evidence.snapshot.refunded, []);
  untouchedSource(check, FOLLOWED);
};

const followedChange: Step = (check) => {
  const run = check.run("run");
  const seed = check.run("load.run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:2"]);
  check.equal("deleted-counts", run.deletedCounts, { customers: 0, orders: 1 });
  followedBase(check, [1, ...range(3, FOLLOWED + 1)]);
  check.equal("refunded-ids", check.evidence.snapshot.refunded, [1]);
  check.holds(
    "update-kept-its-old-timestamp",
    /^1 refunded 2026-01-01/.test(check.evidence.snapshot.sample[0] ?? ""),
    "order 1 refunded and still stamped 2026-01-01",
    check.evidence.snapshot.sample[0],
  );
  check.loadRows("orders", {
    [seed.loadId ?? "missing"]: FOLLOWED - 2,
    [run.loadId ?? "missing"]: 2,
  });
};

const followedRepeat: Step = (check) => {
  const run = check.run("run");
  const seed = check.run("load.run");
  const change = check.run("change.run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:0"]);
  check.equal("deleted-counts", run.deletedCounts, { customers: 0, orders: 0 });
  followedBase(check, [1, ...range(3, FOLLOWED + 1)]);
  check.loadRows("orders", {
    [seed.loadId ?? "missing"]: FOLLOWED - 2,
    [change.loadId ?? "missing"]: 2,
  });
};

const databaseSteps: ReadonlyArray<readonly [string, Step]> = KINDS.flatMap((kind) => [
  [`sql-source-${kind}/load`, loaded],
  [`sql-source-${kind}/touch`, touched],
  [`sql-source-${kind}/repeat`, repeated],
  [`sql-source-${kind}/resume`, resumed],
]);

export const sqlSourceSteps: ReadonlyArray<readonly [string, Step]> = [
  ...databaseSteps,
  ["sql-source-changes/load", followedLoad],
  ["sql-source-changes/change", followedChange],
  ["sql-source-changes/repeat", followedRepeat],
  ["sql-source-tables/load", discoveredLoaded],
  ["sql-source-tables/touch", discoveredTouched],
];

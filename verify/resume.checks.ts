import type { Checker } from "./checker.ts";
import { FIRST_CURSOR, START } from "./cursors.ts";

type Step = (check: Checker) => void;

const PAGES = 10;
const PAGE_ROWS = 25;
const ORDERS = PAGES * PAGE_ROWS;
const FAILING_URL = /GET http:\/\/127\.0\.0\.1:\d+\/orders\?\S*page=3 /;
const MAXIMUM_DEADLINE_RUNS = 20;

export const servedOrders = (lines: ReadonlyArray<string>) =>
  lines.flatMap((line) =>
    line.startsWith("served /orders ") ? [line.slice("served /orders ".length)] : [],
  );

const committedUpTo = (check: Checker, page: number, loadId: string | undefined) => {
  const stored = check.state === "missing" ? undefined : check.state["orders"]?.progress;
  const owner = loadId ?? stored?.loadId ?? "missing";

  check.rows("customers", 5);
  check.rows("orders", (page - 1) * PAGE_ROWS);
  check.progress("orders", { page, loadId: owner });
  check.loadIds("orders", [owner]);
  check.equal(
    "orders-state-cursor",
    check.state === "missing" ? "missing" : check.state["orders"]?.cursor,
    null,
  );
  check.stateTables(["customers", "orders"]);
};

const resumedFrom =
  (interrupted: string, page: number): Step =>
  (check) => {
    const run = check.run("run");
    const served = servedOrders(check.server("server"));
    const keptRows = (page - 1) * PAGE_ROWS;
    const [firstLoadId] = check.evidence.previousLoadIds(interrupted, "orders");

    check.exit("run", run, 0);
    check.equal("orders-requests", served.length, PAGES - page + 1);
    check.equal("orders-first-request", served[0], `page=${page} since=${START} rows=${PAGE_ROWS}`);
    check.equal("outcomes", run.outcomes, [
      "customers:loaded:5",
      `orders:loaded:${ORDERS - keptRows}`,
    ]);
    check.healthyOrders(FIRST_CURSOR);
    check.loadIds("orders", [firstLoadId, run.loadId]);
    check.loadRows("orders", {
      [firstLoadId ?? "missing"]: keptRows,
      [run.loadId ?? "missing"]: ORDERS - keptRows,
    });
    check.rows("customers", 5);
    check.loadIds("customers", [run.loadId]);
  };

const killedAt =
  (page: number): Step =>
  (check) => {
    const run = check.run("run");

    check.exit("run", run, 137);
    check.equal(
      "killed-while-a-page-hangs",
      check
        .server("server")
        .findLast((line) => line.startsWith("hanging "))
        ?.split(" since=")[0],
      `hanging /orders page=${page + 1}`,
    );
    check.equal("checkpointed-before-kill", run.progress.at(-1), "resource-checkpointed:orders");
    committedUpTo(check, page, undefined);
  };

const failureFail: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 1);
  check.equal(
    "server-failed-page-3",
    check.server("server").some((line) => line.startsWith("failing /orders page=3 ")),
    true,
  );
  check.equal(
    "checkpointed-before-failure",
    run.progress.includes("resource-checkpointed:orders"),
    true,
  );
  check.equal("kind", run.kind, "transient");
  check.equal("retryable", run.retryable, true);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:failed"]);
  check.holds(
    "message-names-503",
    (run.message ?? "").includes("returned 503 Service Unavailable"),
    "a message containing: returned 503 Service Unavailable",
    run.message,
  );
  check.holds(
    "message-names-url",
    FAILING_URL.test(run.message ?? ""),
    `a message matching ${String(FAILING_URL)}`,
    run.message,
  );
  committedUpTo(check, 3, run.loadId);
};

const cancelAbort: Step = (check) => {
  const run = check.run("run");

  check.cancelled("run", run, ["customers:loaded:5", "orders:failed"]);
  check.stoppedBeforeRelease("run");
  check.equal(
    "checkpointed-before-cancel",
    run.progress.includes("resource-checkpointed:orders"),
    true,
  );
  committedUpTo(check, 3, run.loadId);
};

const deadlineFinish: Step = (check) => {
  const runs = Array.from({ length: MAXIMUM_DEADLINE_RUNS }, (_, index) => `${index + 1}.run`)
    .filter((name) => check.evidence.log(name).length > 0)
    .map((name) => check.run(name));
  const last = runs.at(-1);
  const reached = runs.filter((run) => run.outcomes[1]?.split(":")[1] !== "skipped");

  check.holds("more-than-one-run", reached.length > 1, "at least two runs", reached.length);
  check.equal(
    "exits",
    runs.map((run) => run.exit),
    runs.map(() => 0),
  );
  check.equal(
    "orders-partial-until-the-last",
    reached.map((run) => run.outcomes[1]?.split(":")[1]),
    reached.map((_run, index) => (index === reached.length - 1 ? "loaded" : "partial")),
  );
  check.equal(
    "customers-loaded-every-run",
    reached.map((run) => run.outcomes[0]),
    reached.map(() => "customers:loaded:5"),
  );
  check.equal(
    "orders-rows-loaded-across-runs",
    runs.reduce((total, run) => total + (run.rowCounts["orders"] ?? 0), 0),
    ORDERS,
  );
  check.equal(
    "every-page-requested-once-in-order",
    servedOrders(check.server("server")).map((line) => line.split(" ")[0]),
    Array.from({ length: PAGES }, (_, index) => `page=${index + 1}`),
  );
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds(
    "orders",
    reached.map((run) => run.loadId),
  );
  check.rows("customers", 5);
  check.loadIds("customers", [last?.loadId]);
};

export const resumeSteps: ReadonlyArray<readonly [string, Step]> = [
  ["crash/kill", killedAt(3)],
  ["crash/rerun", resumedFrom("crash/kill", 3)],
  ["resume/kill", killedAt(5)],
  ["resume/rerun", resumedFrom("resume/kill", 5)],
  ["failure/fail", failureFail],
  ["failure/recover", resumedFrom("failure/fail", 3)],
  ["cancel/abort", cancelAbort],
  ["cancel/rerun", resumedFrom("cancel/abort", 3)],
  ["deadline/finish", deadlineFinish],
];

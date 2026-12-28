import type { Checker } from "../checker.ts";
import { FIRST_CURSOR, START } from "../cursors.ts";
import { concurrentRaceStep } from "../filesystem.checks.ts";
import { servedOrders } from "../resume.checks.ts";

type Step = (check: Checker) => void;

const ORDERS = 250;
const ORDERS_PER_COMMIT = 50;
const LOST_COMMIT_HINT = "The rows this run staged were dropped";
const LOST_STAGE_HINT = "dropped by another run of the same table";
const ENDS_INSIDE_A_COMMIT = new Set(["cancel-commit/race"]);
const ROWS_LEFT_WITHOUT_MARKERS = new Map([["drift/no-state", ["rows-without-state:customers:5"]]]);
const MOVE_ORDERS = /^ALTER TABLE `_datatap_stage__orders__v\d+__[0-9a-f]+` MOVE PARTITION/;

const stagesOf = (check: Checker) =>
  check.evidence.snapshot.strays.filter((stray) => stray.startsWith("stage:"));

const pendingOf = (check: Checker) =>
  check.evidence.snapshot.strays.filter((stray) => stray.startsWith("pending:"));

const unaccountedOf = (check: Checker) =>
  check.evidence.snapshot.strays.filter(
    (stray) =>
      stray.startsWith("rows-ahead-of-state:") ||
      stray.startsWith("rows-without-state:") ||
      stray.startsWith("unknown:"),
  );

const physicalOrders = (check: Checker) => {
  const stats = check.table("orders");

  check.equal("orders-physical-rows", stats === "missing" ? "missing" : stats.physicalRows, ORDERS);
};

const losingRun = (check: Checker) => {
  const winner = check.run("run-a");
  const loser = check.run("run-b");

  check.exit("winning-run", winner, 0);
  check.equal("winning-outcomes", winner.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.failed("losing-run", loser, {
    kind: "transient",
    retryable: true,
    hintIncludes: LOST_STAGE_HINT,
    outcomes: ["customers:loaded:5", "orders:failed"],
  });
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [winner.loadId]);
  physicalOrders(check);
  check.rows("customers", 5);
  check.loadIds("customers", [winner.loadId]);
};

const badPassword: Step = (check) => {
  check.failed("run", check.run("run"), {
    kind: "auth",
    retryable: false,
    hintIncludes: "user or password",
    outcomes: ["customers:failed", "orders:skipped"],
  });
  check.missing("customers");
  check.missing("orders");
  check.equal("state", check.state, "missing");
};

const refusedConnection: Step = (check) => {
  check.failed("run", check.run("run"), {
    kind: "transient",
    retryable: true,
    hintIncludes: "server is running",
    outcomes: ["customers:failed", "orders:skipped"],
  });
  check.missing("customers");
  check.missing("orders");
  check.equal("state", check.state, "missing");
};

const heldMove = (check: Checker) => {
  const held = check.server("holder").find((line) => line.startsWith("holding moves: "));

  check.exit("run", check.run("run"), 137);
  check.holds(
    "killed-while-the-move-is-held",
    held !== undefined && MOVE_ORDERS.test(held.slice("holding moves: ".length)),
    "a held ALTER TABLE <orders stage> MOVE PARTITION statement",
    held,
  );
  check.rows("customers", 5);
  check.equal("pending-apply", pendingOf(check), ["pending:orders"]);
  check.equal("rows-wait-in-one-stage", stagesOf(check).length, 1);
  check.stateTables(["customers", "orders"]);
};

const cancelledWhileMoving: Step = (check) => {
  check.cancelled("run", check.run("run"), ["customers:failed", "orders:skipped"]);
  check.holds(
    "cancelled-while-the-move-is-held",
    check.server("holder").some((line) => line.startsWith("holding moves: ")),
    "a held MOVE PARTITION statement",
    check.server("holder"),
  );
  check.rows("customers", 0);
  check.equal("pending-apply", pendingOf(check), ["pending:customers"]);
  check.equal("rows-wait-in-one-stage", stagesOf(check).length, 1);
  check.missing("orders");
  check.stateTables(["customers"]);
};

const settledAfterCancel: Step = (check) => {
  const run = check.run("run");
  const customers = check.table("customers");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.healthyOrders(FIRST_CURSOR);
  physicalOrders(check);
  check.rows("customers", 5);
  check.equal(
    "customers-physical-rows",
    customers === "missing" ? "missing" : customers.physicalRows,
    5,
  );
  check.loadIds("customers", [run.loadId]);
  check.equal("pending-apply", pendingOf(check), []);
};

const killedWithAnOpenStage: Step = (check) => {
  check.exit("run", check.run("run"), 137);
  check.rows("customers", 5);
  check.missing("orders");
  check.equal("rows-wait-in-one-stage", stagesOf(check).length, 1);
  check.equal("pending-apply", pendingOf(check), []);
  check.stateTables(["customers"]);
};

const afterAnOpenStage: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.healthyOrders(FIRST_CURSOR);
  physicalOrders(check);
  check.loadIds("orders", [run.loadId]);
  check.rows("customers", 5);
};

const nextClaimCleans: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:0"]);
  check.healthyOrders(FIRST_CURSOR);
  physicalOrders(check);
};

const killedBeforeFirstMove: Step = (check) => {
  heldMove(check);
  check.rows("orders", 0);
  check.holds(
    "state-names-rows-the-table-does-not-hold-yet",
    check.state !== "missing" && check.state["orders"]?.progress?.page === 3,
    "orders progress at page 3 while orders holds 0 rows",
    check.state === "missing" ? "missing" : check.state["orders"]?.progress,
  );
  check.equal(
    "orders-state-cursor",
    check.state === "missing" ? "missing" : check.state["orders"]?.cursor,
    null,
  );
};

const killedBeforeFinalMove: Step = (check) => {
  heldMove(check);
  check.rows("orders", ORDERS - ORDERS_PER_COMMIT);
  check.progress("orders", "none");
  check.equal(
    "orders-state-cursor",
    check.state === "missing" ? "missing" : check.state["orders"]?.cursor,
    FIRST_CURSOR,
  );
};

const finishedByTheNextRun =
  (killed: string, firstBatch: boolean): Step =>
  (check) => {
    const run = check.run("run");
    const served = servedOrders(check.server("server"));
    const owner =
      check.evidence.previousProgressLoadId(killed, "orders") ??
      check.evidence.previousLoadIds(killed, "orders")[0];
    const reloaded = firstBatch ? ORDERS - ORDERS_PER_COMMIT : 0;

    check.exit("run", run, 0);
    check.equal(
      "orders-first-request",
      served[0],
      firstBatch
        ? `page=3 since=${START} rows=25`
        : `page=1 since=${String(FIRST_CURSOR.value)} rows=${FIRST_CURSOR.boundary.length}`,
    );
    check.equal("outcomes", run.outcomes, ["customers:loaded:5", `orders:loaded:${reloaded}`]);
    check.healthyOrders(FIRST_CURSOR);
    check.loadIds("orders", firstBatch ? [owner, run.loadId] : [owner]);
    check.loadRows(
      "orders",
      firstBatch
        ? { [owner ?? "missing"]: ORDERS_PER_COMMIT, [run.loadId ?? "missing"]: reloaded }
        : { [owner ?? "missing"]: ORDERS },
    );
    physicalOrders(check);
    check.equal("pending-apply", pendingOf(check), []);
    check.rows("customers", 5);
    check.loadIds("customers", [run.loadId]);
  };

export const clickhouseSteps: ReadonlyArray<readonly [string, Step]> = [
  ["overlap-concurrent/race", concurrentRaceStep([LOST_COMMIT_HINT, LOST_STAGE_HINT])],
  ["overlap-locked/race", losingRun],
  ["destination-failure/auth", badPassword],
  ["destination-failure/refused", refusedConnection],
  ["cancel-commit/race", cancelledWhileMoving],
  ["cancel-commit/settle", settledAfterCancel],
  ["crash-open-stage/kill", killedWithAnOpenStage],
  ["crash-open-stage/rerun", afterAnOpenStage],
  ["crash-open-stage/settle", nextClaimCleans],
  ["pending-apply/kill", killedBeforeFirstMove],
  ["pending-apply/rerun", finishedByTheNextRun("pending-apply/kill", true)],
  ["pending-final/kill", killedBeforeFinalMove],
  ["pending-final/rerun", finishedByTheNextRun("pending-final/kill", false)],
];

export const clickhouseInvariants = (step: string, check: Checker) => {
  check.equal(
    "no-unaccounted-rows",
    unaccountedOf(check),
    ROWS_LEFT_WITHOUT_MARKERS.get(step) ?? [],
  );

  if (!ENDS_INSIDE_A_COMMIT.has(step) && !/\/(kill|killed-copy|killed-change)$/.test(step)) {
    check.equal("no-leftover-stages", stagesOf(check), []);
  }
};

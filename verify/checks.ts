import { Checker } from "./checker.ts";
import { clickhouseInvariants, clickhouseSteps } from "./clickhouse/checks.ts";
import type { Evidence } from "./checker.ts";
import { FIRST_CURSOR, START, TOUCHED_CURSOR } from "./cursors.ts";
import { deleteSteps } from "./deletes/checks.ts";
import { driftSteps } from "./drift/checks.ts";
import { dependentSteps } from "./dependent.checks.ts";
import { redisInvariants, redisSteps } from "./redis/checks.ts";
import { resumeSteps, servedOrders } from "./resume.checks.ts";
import { searchSteps } from "./search.checks.ts";
import { fileSourceSteps } from "./sql-source/file-source.checks.ts";
import { sqlSourceSteps } from "./sql-source/checks.ts";
import { changesSteps } from "./sql-source/changes.checks.ts";
import { graphqlSteps } from "./graphql/checks.ts";
import { filesystemSteps } from "./filesystem.checks.ts";
import { windowSteps } from "./windows.checks.ts";

const CUSTOMER_COLUMNS = [
  "_datatap_load_id:text",
  "id:bigint:pk",
  "name:text",
  "address__city:text",
  "address__zip:text",
];
const ORDER_COLUMNS = [
  "_datatap_load_id:text",
  "id:bigint:pk",
  "customer_id:bigint",
  "status:text",
  "total_cents:bigint",
  "items:json",
  "updated_at:timestamp",
];

type Step = (check: Checker) => void;

const firstLoad: Step = (check) => {
  const run = check.run("run");
  const served = servedOrders(check.server("server"));

  check.exit("run", run, 0);
  check.equal("orders-requests", served.length, 10);
  check.equal("orders-first-request", served[0], `page=1 since=${START} rows=25`);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [run.loadId]);
  check.rows("customers", 5);
};

const incrementalTouch: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("orders-requests", servedOrders(check.server("server")), [
    `page=1 since=${String(FIRST_CURSOR.value)} rows=5`,
  ]);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:3"]);
  check.healthyOrders(TOUCHED_CURSOR);
  check.loadIds("orders", [check.run("seed.run").loadId, run.loadId]);
  check.equal("refunded-ids", check.evidence.snapshot.refunded, [1, 2, 3]);
  check.rows("customers", 5);
  check.loadIds("customers", [run.loadId]);
};

const incrementalRepeat: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("orders-requests", servedOrders(check.server("server")), [
    `page=1 since=${String(TOUCHED_CURSOR.value)} rows=1`,
  ]);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:0"]);
  check.healthyOrders(TOUCHED_CURSOR);
  check.loadCount("orders", 2);
  check.equal("refunded-ids", check.evidence.snapshot.refunded, [1, 2, 3]);
};

const failureRecover: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [run.loadId]);
};

const schemaFirst: Step = (check) => {
  const run = check.run("run");
  const tables = check.state === "missing" ? {} : check.state;

  firstLoad(check);
  check.equal("customers-created-columns", run.createdColumns["customers"], CUSTOMER_COLUMNS);
  check.equal("orders-created-columns", run.createdColumns["orders"], ORDER_COLUMNS);
  check.equal("customers-stored-columns", tables["customers"]?.columns, CUSTOMER_COLUMNS);
  check.equal("orders-stored-columns", tables["orders"]?.columns, ORDER_COLUMNS);
  check.equal("customers-write", tables["customers"]?.writeDisposition, "replace");
  check.equal("orders-write", tables["orders"]?.writeDisposition, "merge");
};

const schemaReplace: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:0"]);
  check.rows("customers", 5);
  check.loadIds("customers", [run.loadId]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [check.run("first.run").loadId]);
};

const schemaFullRefresh: Step = (check) => {
  const run = check.run("run");
  const served = servedOrders(check.server("server"));

  check.exit("run", run, 0);
  check.equal("orders-requests", served.length, 10);
  check.equal("orders-first-request", served[0], `page=1 since=${START} rows=25`);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [run.loadId]);
  check.loadIds("customers", [run.loadId]);
};

const subsetRace: Step = (check) => {
  const full = check.run("run-a");
  const subset = check.run("run-b");

  check.exit("subset-run", subset, 0);
  check.equal("subset-outcomes", subset.outcomes, ["customers:loaded:5"]);
  check.exit("full-run", full, 0);
  check.equal("full-outcomes", full.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.rows("customers", 5);
  check.loadIds("customers", [subset.loadId]);
  check.healthyOrders(FIRST_CURSOR);
};

const settleAfter =
  (race: string): Step =>
  (check) => {
    const run = check.run("run");
    const writers = [check.run(`${race}.run-a`), check.run(`${race}.run-b`)].filter(
      (each) => (each.rowCounts["orders"] ?? 0) > 0,
    );
    const ordersLoadedInRace = writers.length > 0;

    check.exit("run", run, 0);
    check.equal("outcomes", run.outcomes, [
      "customers:loaded:5",
      `orders:loaded:${ordersLoadedInRace ? 0 : 250}`,
    ]);
    check.healthyOrders(FIRST_CURSOR);
    check.loadIds("orders", ordersLoadedInRace ? writers.map((each) => each.loadId) : [run.loadId]);
    check.rows("customers", 5);
    check.loadIds("customers", [run.loadId]);
  };

const settle = settleAfter("race");

const lockedRace: Step = (check) => {
  const waiting = check.run("run-a");
  const holder = check.run("run-b");

  check.exit("holder-run", holder, 0);
  check.equal("holder-outcomes", holder.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.exit("waiting-run", waiting, 0);
  check.equal("waiting-run-saw-holder-cursor", waiting.outcomes, [
    "customers:loaded:5",
    "orders:loaded:0",
  ]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [holder.loadId]);
  check.rows("customers", 5);
  check.loadIds("customers", [waiting.loadId]);
};

const otherTableRace: Step = (check) => {
  const other = check.run("run-a");
  const holder = check.run("run-b");

  check.exit("holder-run", holder, 0);
  check.equal("holder-outcomes", holder.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.exit("other-table-run", other, 0);
  check.equal("other-table-outcomes", other.outcomes, ["customers:loaded:5"]);
  check.stoppedBeforeRelease("other-table-run");
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [holder.loadId]);
  check.rows("customers", 5);
  check.loadIds("customers", [other.loadId]);
};

const concurrentRace: Step = (check) => {
  const runs = [check.run("run-a"), check.run("run-b")];
  const writers = runs.filter((run) => (run.rowCounts["orders"] ?? 0) > 0);

  runs.forEach((run, index) => {
    check.exit(`run-${index === 0 ? "a" : "b"}`, run, 0);
  });
  check.equal(
    "orders-loaded-once",
    runs.reduce((total, run) => total + (run.rowCounts["orders"] ?? 0), 0),
    250,
  );
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds(
    "orders",
    writers.map((run) => run.loadId),
  );
  check.loadRows(
    "orders",
    Object.fromEntries(
      writers.map((run) => [run.loadId ?? "missing", run.rowCounts["orders"] ?? 0]),
    ),
  );
  check.rows("customers", 5);
  check.loadCount("customers", 1);
};

const cancelLockRace: Step = (check) => {
  const waiting = check.run("run-a");
  const holder = check.run("run-b");
  const sqlite = check.evidence.destination === "sqlite";

  check.exit("holder-run", holder, 0);
  check.equal("holder-outcomes", holder.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.cancelled(
    "waiting-run",
    waiting,
    sqlite ? ["customers:failed", "orders:skipped"] : ["customers:loaded:5", "orders:failed"],
  );
  check.stoppedBeforeRelease("waiting-run");
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [holder.loadId]);
  check.rows("customers", 5);
  check.loadIds("customers", [sqlite ? holder.loadId : waiting.loadId]);
};

const cancelCommitRace: Step = (check) => {
  const run = check.run("run");
  const seed = check.run("seed.run");

  check.equal("commits-held-then-released", check.server("holder").slice(0, 2), [
    "holding commits",
    "released commits",
  ]);

  if (check.evidence.destination === "sqlite") {
    check.cancelled("run", run, ["customers:failed", "orders:skipped"]);
    check.stoppedBeforeRelease("run");
    check.loadIds("customers", [seed.loadId]);
  } else {
    check.equal(
      "cancelled-while-commit-waits",
      check.server("blocked").at(0),
      "blocked: a session is waiting on a lock",
    );
    check.cancelled("run", run, ["customers:loaded:5", "orders:skipped"]);
    check.loadIds("customers", [run.loadId]);
  }

  check.rows("customers", 5);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [seed.loadId]);
};

const cancelCommitSettle: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:0"]);
  check.rows("customers", 5);
  check.loadIds("customers", [run.loadId]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [check.run("seed.run").loadId]);
};

const lockTimeoutRace: Step = (check) => {
  const timedOut = check.run("run-a");
  const holder = check.run("run-b");

  check.exit("holder-run", holder, 0);
  check.equal("holder-outcomes", holder.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.failed("timed-out-run", timedOut, {
    kind: "transient",
    retryable: true,
    hintIncludes: "busyTimeoutMs",
    outcomes: ["customers:failed", "orders:skipped"],
  });
  check.holds(
    "timed-out-run-message-names-the-lock",
    (timedOut.message ?? "").includes("database is locked"),
    "a message containing: database is locked",
    timedOut.message,
  );
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [holder.loadId]);
  check.rows("customers", 5);
  check.loadIds("customers", [holder.loadId]);
};

const heldFile: Step = (check) => {
  const refused = check.run("run-a");
  const holder = check.run("run-b");

  check.exit("holder-run", holder, 0);
  check.equal("holder-outcomes", holder.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.failed("refused-run", refused, {
    kind: "transient",
    retryable: true,
    hintIncludes: "Another process holds the DuckDB file",
    outcomes: ["customers:skipped", "orders:skipped"],
  });
  check.holds(
    "refused-run-message-names-the-lock",
    (refused.message ?? "").includes("Could not set lock on file"),
    "a message containing: Could not set lock on file",
    refused.message,
  );
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [holder.loadId]);
  check.rows("customers", 5);
  check.loadIds("customers", [holder.loadId]);
};

const badPassword: Step = (check) => {
  check.failed("run", check.run("run"), {
    kind: "auth",
    retryable: false,
    hintIncludes: "user and password",
    outcomes: ["customers:skipped", "orders:skipped"],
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
    outcomes: ["customers:skipped", "orders:skipped"],
  });
  check.missing("customers");
  check.missing("orders");
  check.equal("state", check.state, "missing");
};

const droppedConnection: Step = (check) => {
  const run = check.run("run");

  check.equal(
    "dropped-connections",
    check.server("drop").at(0),
    "dropped 1 idle-in-transaction connection(s)",
  );
  check.failed("run", run, {
    kind: "transient",
    retryable: true,
    hintIncludes: "server is running",
    outcomes: ["customers:loaded:5", "orders:failed"],
  });
  check.rows("customers", 5);
  check.loadIds("customers", [run.loadId]);
  check.missing("orders");
  check.stateTables(["customers"]);
};

const STEPS = new Map<string, Step>([
  ["incremental/seed", firstLoad],
  ["incremental/touch", incrementalTouch],
  ["incremental/repeat", incrementalRepeat],
  ["schema/first", schemaFirst],
  ["schema/replace", schemaReplace],
  ["schema/full-refresh", schemaFullRefresh],
  ["overlap-subset/race", subsetRace],
  ["overlap-subset/settle", settle],
  ["overlap-locked/race", lockedRace],
  ["overlap-locked/settle", settle],
  ["overlap-locked/other-table", otherTableRace],
  ["overlap-concurrent/race", concurrentRace],
  ["overlap-concurrent/settle", settle],
  ["cancel-lock/race", cancelLockRace],
  ["cancel-lock/settle", settle],
  ["cancel-commit/seed", firstLoad],
  ["cancel-commit/race", cancelCommitRace],
  ["cancel-commit/settle", cancelCommitSettle],
  ["destination-failure/race", lockTimeoutRace],
  ["destination-failure/held", heldFile],
  [
    "destination-failure/settle",
    (check) => {
      (check.evidence.destination === "duckdb" ? settleAfter("held") : settle)(check);
    },
  ],
  ["destination-failure/auth", badPassword],
  ["destination-failure/refused", refusedConnection],
  ["destination-failure/dropped", droppedConnection],
  ["destination-failure/recover", failureRecover],
  ...resumeSteps,
  ...dependentSteps,
  ...searchSteps,
  ...deleteSteps,
  ...driftSteps,
  ...graphqlSteps,
  ...sqlSourceSteps,
  ...changesSteps,
  ...fileSourceSteps,
  ...windowSteps,
]);

const FILESYSTEM_STEPS = new Map<string, Step>(filesystemSteps);
const CLICKHOUSE_STEPS = new Map<string, Step>(clickhouseSteps);
const REDIS_STEPS = new Map<string, Step>(redisSteps);

export const checkStep = (step: string, evidence: Evidence) => {
  const filesystem = evidence.destination === "filesystem";
  const clickhouse = evidence.destination === "clickhouse";
  const redis = evidence.destination === "redis";
  const definition =
    (filesystem ? FILESYSTEM_STEPS.get(step) : undefined) ??
    (clickhouse ? CLICKHOUSE_STEPS.get(step) : undefined) ??
    (redis ? REDIS_STEPS.get(step) : undefined) ??
    STEPS.get(step);
  const journey = step.split("/")[0] ?? step;
  const checker = new Checker(step, {
    ...evidence,
    log: (name) =>
      evidence.log(name.includes(".") ? `${journey}-${name}` : `${step.replace("/", "-")}.${name}`),
  });

  if (definition === undefined) {
    checker.holds("known-step", false, [...STEPS.keys()].join(", "), step);
  } else {
    definition(checker);
  }

  if (filesystem) {
    checker.equal("no-stray-files", evidence.snapshot.strays, []);
  }

  if (clickhouse) {
    clickhouseInvariants(step, checker);
  }

  if (redis) {
    redisInvariants(step, checker);
  }

  return { results: checker.results, notes: checker.notes };
};

import type { Checker } from "../checker.ts";
import { FIRST_CURSOR } from "../cursors.ts";
import { concurrentRaceStep } from "../filesystem.checks.ts";

type Step = (check: Checker) => void;

const KILLED_JOURNEYS = new Set([
  "crash",
  "crash-open-stage",
  "resume",
  "graphql-resume",
  "windows",
  "sql-source-changes-mysql",
  "sql-source-changes-ducklake",
]);

const stagesOf = (check: Checker) =>
  check.evidence.snapshot.strays.filter((stray) => stray.startsWith("stage:"));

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

const killedWithStagedRows: Step = (check) => {
  check.exit("run", check.run("run"), 137);
  check.rows("customers", 5);
  check.missing("orders");
  check.equal("rows-wait-in-one-stage", stagesOf(check).length, 1);
  check.stateTables(["customers"]);
};

const afterAKilledStage: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [run.loadId]);
  check.rows("customers", 5);
  check.equal("the-killed-stage-waits-for-its-expiry", stagesOf(check).length, 1);
};

const nothingNewBesideAKilledStage: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:0"]);
  check.healthyOrders(FIRST_CURSOR);
  check.equal("the-killed-stage-waits-for-its-expiry", stagesOf(check).length, 1);
};

export const redisSteps: ReadonlyArray<readonly [string, Step]> = [
  ["overlap-concurrent/race", concurrentRaceStep(["Another run committed the same table"])],
  ["destination-failure/refused", refusedConnection],
  ["crash-open-stage/kill", killedWithStagedRows],
  ["crash-open-stage/rerun", afterAKilledStage],
  ["crash-open-stage/settle", nothingNewBesideAKilledStage],
];

export const redisInvariants = (step: string, check: Checker) => {
  const { strays } = check.evidence.snapshot;
  const stages = stagesOf(check);

  check.equal(
    "no-unindexed-or-missing-keys",
    strays.filter((stray) => stray.startsWith("unindexed:") || stray.startsWith("missing:")),
    [],
  );
  check.equal(
    "every-stage-expires",
    strays.filter((stray) => stray.startsWith("immortal-stage:")),
    [],
  );

  if (!KILLED_JOURNEYS.has(step.split("/")[0] ?? step)) {
    check.equal("no-leftover-stages", stages, []);
  }
};

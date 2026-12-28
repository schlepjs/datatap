import type { Checker } from "../checker.ts";

type Step = (check: Checker) => void;

const SEEDED = 250;
const READER_GRANTS =
  /^\["GRANT REPLICATION SLAVE, REPLICATION CLIENT ON \*\.\*","GRANT SELECT ON `\w+`\.\*"\]$/;

const sameAsSource = (check: Checker) => {
  const { source = [], stored = [] } = check.evidence.orders ?? {};
  const inSource = new Set(source);
  const inStored = new Set(stored);
  const missing = source.filter((row) => !inStored.has(row));
  const extra = stored.filter((row) => !inSource.has(row));

  check.holds(
    "rows-equal-source",
    source.length > 0 && JSON.stringify(source) === JSON.stringify(stored),
    "every source row stored once, and no other row",
    {
      source: source.length,
      stored: stored.length,
      missing: missing.length,
      extra: extra.length,
      firstMissing: missing[0],
      firstExtra: extra[0],
    },
  );
};

const unchangedSince = (check: Checker, step: string) => {
  const previous = check.evidence.previousOrders(`${check.step.split("/")[0]}/${step}`);
  const stored = check.evidence.orders?.stored ?? [];

  check.holds(
    "rows-as-before",
    previous.length > 0 && JSON.stringify(previous) === JSON.stringify(stored),
    `the ${previous.length} rows stored after ${step}`,
    { stored: stored.length, new: stored.filter((row) => !previous.includes(row)).length },
  );
};

const untouched = (check: Checker) => {
  const before = check.evidence.log("before").join("\n");

  check.holds(
    "source-untouched",
    !before.includes("CHECKSUM") &&
      before.includes('"checksum"') &&
      before === check.evidence.log("after").join("\n"),
    "the same variables, table definitions and checksums before and after the run",
    "they differ, see the before and after logs",
  );
};

const applied =
  (loaded: number, deleted: number): Step =>
  (check) => {
    const run = check.run("run");

    check.exit("run", run, 0);
    check.equal("outcomes", run.outcomes, [`orders:loaded:${loaded}`]);
    check.equal("deleted-counts", run.deletedCounts, { orders: deleted });
    sameAsSource(check);
    untouched(check);
  };

const killedCopy: Step = (check) => {
  const run = check.run("run");
  const stored = check.evidence.orders?.stored.length ?? 0;

  check.equal("run-exit", run.exit, 137);
  check.holds(
    "stored-part-of-the-copy",
    stored > 0 && stored < SEEDED,
    `more than 0 and fewer than ${SEEDED} rows`,
    stored,
  );
  untouched(check);
};

const resumedCopy: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.holds(
    "resumed-and-did-not-read-the-first-rows-again",
    (run.rowCounts["orders"] ?? 0) > 0 && (run.rowCounts["orders"] ?? 0) < SEEDED,
    `fewer than ${SEEDED} rows loaded`,
    run.rowCounts,
  );
  untouched(check);
};

const killedChange: Step = (check) => {
  const run = check.run("run");

  check.equal("run-exit", run.exit, 137);
  check.holds(
    "killed-after-a-batch-was-written",
    run.progress.some((event) => event.startsWith("batch-loaded:orders")),
    "a batch-loaded event before the kill",
    run.progress,
  );
  unchangedSince(check, "repeat");
  untouched(check);
};

const overlapped: Step = (check) => {
  const run = check.run("run");
  const log = check.evidence.log("run");
  const started = ["progress ", "holder-progress "].map((prefix) =>
    log.findIndex((line) => line.startsWith(prefix)),
  );
  const firstDone = log.findIndex((line) => /^(holder-)?(result|run-error) /.test(line));
  const holder = log.find((line) => /^holder-(result|run-error) /.test(line)) ?? "";

  check.holds(
    "both-runs-started-before-either-ended",
    started.every((at) => at !== -1 && at < firstDone),
    "a progress line of each run before the first result",
    { started, firstDone },
  );
  check.holds(
    "one-run-succeeded",
    holder.startsWith("holder-result ") || run.exit === 0,
    "at least one of the two runs succeeds",
    { holder: holder.slice(0, 200), second: run.message },
  );
  check.holds(
    "a-failed-run-is-retryable",
    run.exit === 0 || run.retryable === true,
    "a second run that succeeds or fails with retryable: true",
    { exit: run.exit, kind: run.kind, message: run.message },
  );
  check.note("second-run", { exit: run.exit, outcomes: run.outcomes, kind: run.kind });
  sameAsSource(check);
  untouched(check);
};

const stopped =
  (since: string, because?: string): Step =>
  (check) => {
    const run = check.run("run");

    check.failed("run", run, {
      kind: "data",
      retryable: false,
      hintIncludes: "fullRefresh: true",
      outcomes: ["orders:failed"],
    });
    if (because !== undefined) {
      check.holds("run-message", run.message?.includes(because) === true, because, run.message);
    }
    unchangedSince(check, since);
    untouched(check);
  };

const fullRefresh =
  (rows: number): Step =>
  (check) => {
    const run = check.run("run");

    check.exit("run", run, 0);
    check.equal("outcomes", run.outcomes, [`orders:loaded:${rows}`]);
    check.equal("source-rows", check.evidence.orders?.source.length, rows);
    sameAsSource(check);
    untouched(check);
  };

const emptied: Step = (check) => {
  const before = check.evidence.previousOrders(`${check.step.split("/")[0]}/settled`);

  applied(3, before.length - 1)(check);
};

const caughtUp: Step = (check) => {
  check.exit("run", check.run("run"), 0);
  sameAsSource(check);
  untouched(check);
};

const readerGrants: Step = (check) => {
  killedCopy(check);
  check.holds(
    "reader-grants",
    READER_GRANTS.test(check.evidence.log("grants").join("")),
    "only SELECT on the source database, REPLICATION SLAVE and REPLICATION CLIENT",
    check.evidence.log("grants"),
  );
};

type Steps = ReadonlyArray<readonly [string, Step]>;

const FOLLOWED: Steps = [
  ["resumed-copy", resumedCopy],
  ["catch-up", caughtUp],
  ["change", applied(7, 3)],
  ["repeat", applied(0, 0)],
  ["killed-change", killedChange],
  ["rerun", caughtUp],
  ["overlap", overlapped],
  ["settled", applied(0, 0)],
];

const MYSQL: Steps = [
  ["killed-copy", readerGrants],
  ...FOLLOWED,
  ["truncate", stopped("settled")],
  ["full-refresh", fullRefresh(3)],
  ["after-refresh", applied(3, 2)],
];

const DUCKLAKE: Steps = [
  ["killed-copy", killedCopy],
  ...FOLLOWED,
  ["truncate", emptied],
  ["recreated", stopped("truncate", "dropped and made again")],
  ["full-refresh", fullRefresh(3)],
  ["after-refresh", applied(3, 2)],
  ["expired", stopped("after-refresh", "has expired")],
  ["after-expiry", fullRefresh(4)],
];

export const changesSteps: Steps = Object.entries({ mysql: MYSQL, ducklake: DUCKLAKE }).flatMap(
  ([kind, steps]) =>
    steps.map(([name, step]) => [`sql-source-changes-${kind}/${name}`, step] as const),
);

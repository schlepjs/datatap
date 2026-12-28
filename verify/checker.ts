import { parseRun } from "./report.ts";
import type { CursorState, Snapshot } from "./report.ts";

export interface Evidence {
  readonly destination:
    | "sqlite"
    | "postgres"
    | "mysql"
    | "duckdb"
    | "clickhouse"
    | "filesystem"
    | "redis";
  readonly snapshot: Snapshot;
  readonly sourceTables: Readonly<Record<string, number>> | undefined;
  readonly orders:
    | { readonly source: ReadonlyArray<string>; readonly stored: ReadonlyArray<string> }
    | undefined;
  readonly previousOrders: (step: string) => ReadonlyArray<string>;
  readonly log: (name: string) => ReadonlyArray<string>;
  readonly previousLoadIds: (step: string, table: string) => ReadonlyArray<string>;
  readonly previousRows: (step: string, table: string) => number | undefined;
  readonly previousProgressLoadId: (step: string, table: string) => string | undefined;
}

interface CheckResult {
  readonly name: string;
  readonly pass: boolean;
  readonly expected: string;
  readonly actual: string;
}

type RunReport = ReturnType<typeof parseRun>;

interface ExpectedFailure {
  readonly kind: string;
  readonly retryable: boolean;
  readonly hintIncludes: string;
  readonly outcomes: ReadonlyArray<string>;
}

const CANCELLED = "The run was cancelled.";
const UTC_MICROS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const show = (value: unknown) => JSON.stringify(value === undefined ? null : value);

const toInstant = (value: string | number | null) =>
  typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? new Date(Date.parse(value)).toISOString()
    : value;

const exitAndMessage = (run: RunReport) =>
  run.message === undefined ? { exit: run.exit } : { exit: run.exit, message: run.message };

export class Checker {
  readonly results: Array<CheckResult> = [];
  readonly notes: Array<string> = [];
  readonly step: string;
  readonly evidence: Evidence;

  constructor(step: string, evidence: Evidence) {
    this.step = step;
    this.evidence = evidence;
  }

  equal(name: string, actual: unknown, expected: unknown) {
    this.results.push({
      name: `${this.step}.${name}`,
      pass: show(actual) === show(expected),
      expected: show(expected),
      actual: show(actual),
    });
  }

  note(name: string, value: unknown) {
    this.notes.push(`INFO ${this.step}.${name}: ${show(value)}`);
  }

  holds(name: string, pass: boolean, expected: string, actual: unknown) {
    this.results.push({ name: `${this.step}.${name}`, pass, expected, actual: show(actual) });
  }

  run(name: string) {
    return parseRun(this.evidence.log(name));
  }

  server(name: string) {
    return this.evidence.log(name);
  }

  table(name: string) {
    return this.evidence.snapshot.tables[name] ?? "missing";
  }

  get state() {
    return this.evidence.snapshot.state;
  }

  exit(label: string, run: RunReport, code: number) {
    this.holds(`${label}-exit`, run.exit === code, `exit ${code}`, exitAndMessage(run));
  }

  failed(label: string, run: RunReport, expected: ExpectedFailure) {
    this.equal(`${label}-exit`, run.exit, 1);
    this.equal(`${label}-kind`, [run.kind, run.retryable], [expected.kind, expected.retryable]);
    this.holds(
      `${label}-hint`,
      (run.hint ?? "").includes(expected.hintIncludes),
      `a hint containing: ${expected.hintIncludes}`,
      run.hint,
    );
    this.equal(`${label}-outcomes`, run.outcomes, expected.outcomes);
  }

  cancelled(label: string, run: RunReport, outcomes: ReadonlyArray<string>) {
    this.equal(`${label}-exit`, exitAndMessage(run), { exit: 1, message: CANCELLED });
    this.equal(`${label}-kind`, run.kind, "cancelled");
    this.equal(`${label}-retryable`, run.retryable, true);
    this.equal(`${label}-outcomes`, run.outcomes, outcomes);
  }

  stoppedBeforeRelease(label: string) {
    this.equal(
      `${label}-stopped-before-release`,
      this.server("release").at(0),
      "stopped-before-release",
    );
  }

  rows(name: string, rows: number) {
    const stats = this.table(name);

    this.equal(`${name}-rows`, stats === "missing" ? "missing" : stats.rows, rows);
    this.equal(`${name}-distinct-ids`, stats === "missing" ? "missing" : stats.distinctIds, rows);
  }

  missing(name: string) {
    this.equal(`${name}-table`, this.table(name) === "missing" ? "missing" : "present", "missing");
  }

  loadIds(name: string, expected: ReadonlyArray<string | undefined>) {
    const stats = this.table(name);

    this.equal(
      `${name}-load-ids`,
      stats === "missing" ? "missing" : stats.loadIds,
      expected.toSorted((left = "", right = "") => left.localeCompare(right)),
    );
  }

  loadRows(name: string, expected: Readonly<Record<string, number>>) {
    const stats = this.table(name);

    this.equal(`${name}-rows-per-load`, stats === "missing" ? "missing" : stats.loadRows, expected);
  }

  progress(name: string, expected: { readonly page: number; readonly loadId: string } | "none") {
    const stored = this.state === "missing" ? undefined : this.state[name]?.progress;

    this.equal(
      `${name}-progress`,
      stored === undefined || stored === null
        ? "none"
        : { page: stored.page, loadId: stored.loadId },
      expected,
    );
  }

  loadCount(name: string, count: number) {
    const stats = this.table(name);

    this.equal(`${name}-loads`, stats === "missing" ? "missing" : stats.loadIds.length, count);
  }

  stateTables(expected: ReadonlyArray<string>) {
    this.equal(
      "state-tables",
      this.state === "missing" ? "missing" : Object.keys(this.state).toSorted(),
      expected,
    );
  }

  cursor(expected: CursorState, name = "orders") {
    const stats = this.table(name);

    this.equal(
      `${name}-state-cursor`,
      this.state === "missing" ? "missing" : this.state[name]?.cursor,
      expected,
    );
    this.equal(
      `${name}-cursor-matches-max-row`,
      stats === "missing" ? "missing" : toInstant(stats.maxCursor),
      expected.value,
    );
  }

  instantCursor(expected: CursorState, name = "orders") {
    const stats = this.table(name);
    const stored = this.state === "missing" ? undefined : this.state[name]?.cursor;

    this.equal(
      `${name}-state-cursor`,
      stored === undefined || stored === null
        ? stored
        : { ...stored, value: toInstant(stored.value ?? null) },
      expected,
    );
    this.equal(
      `${name}-cursor-matches-max-row`,
      stats === "missing" ? "missing" : toInstant(stats.maxCursor),
      expected.value,
    );
  }

  sqliteTimestamps() {
    const stats = this.table("orders");
    const stored = stats === "missing" ? "missing" : stats.maxCursor;

    this.holds(
      "orders-timestamps-stored-as-utc-micros",
      typeof stored === "string" && UTC_MICROS.test(stored),
      "UTC text with six fraction digits",
      stored,
    );
  }

  healthyOrders(cursor: CursorState) {
    if (this.evidence.destination === "sqlite" || this.evidence.destination === "clickhouse") {
      this.sqliteTimestamps();
    }

    this.rows("orders", 250);
    this.progress("orders", "none");
    this.cursor(cursor);
    this.stateTables(["customers", "orders"]);
  }
}

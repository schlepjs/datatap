import type { Checker } from "../checker.ts";
import { FIRST_CURSOR, START } from "../cursors.ts";
import { servedOrders } from "../resume.checks.ts";

type Step = (check: Checker) => void;

const ORDERS = 250;

const CUSTOMER_COLUMNS = [
  "_datatap_load_id:text",
  "id:bigint:pk",
  "name:text",
  "address__city:text",
  "address__zip:text",
];

const NEW_KEY_COLUMNS = ["id:bigint:pk", "customer_id:bigint:pk"];

const loadedAll: Step = (check) => {
  const run = check.run("run");
  const served = servedOrders(check.server("server"));

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", `orders:loaded:${ORDERS}`]);
  check.equal("orders-requests", served.length, 10);
  check.equal("orders-first-request", served[0], `page=1 since=${START} rows=25`);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [run.loadId]);
  check.loadIds("customers", [run.loadId]);
  check.rows("customers", 5);
};

const rowsWithoutState: Step = (check) => {
  const run = check.run("run");
  const kept = check.evidence.previousLoadIds("drift/rebuilt", "customers").at(0);
  const orders = check.state === "missing" ? undefined : check.state["orders"];

  check.exit("run", run, 1);
  check.equal("kind", [run.kind, run.retryable], ["data", false]);
  check.holds(
    "message-says-datatap-did-not-create-the-table",
    (run.message ?? "").includes("did not create it"),
    "a message containing: did not create it",
    run.message,
  );
  check.holds(
    "hint-says-how-to-go-on",
    (run.hint ?? "").includes("Drop the table"),
    "a hint containing: Drop the table",
    run.hint,
  );
  check.equal("outcomes", run.outcomes, ["customers:failed", "orders:skipped"]);
  check.rows("customers", 5);
  check.loadIds("customers", [kept]);
  check.loadRows("customers", { [kept ?? "missing"]: 5 });
  check.stateTables(["orders"]);
  check.rows("orders", ORDERS);
  check.equal(
    "orders-state-cursor",
    check.state === "missing" ? "missing" : orders?.cursor,
    FIRST_CURSOR,
  );
};

const adoptedEmptyTable: Step = (check) => {
  const run = check.run("run");
  const tables = check.state === "missing" ? {} : check.state;

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:0"]);
  check.rows("customers", 5);
  check.loadIds("customers", [run.loadId]);
  check.equal("customers-stored-columns", tables["customers"]?.columns, CUSTOMER_COLUMNS);
  check.stateTables(["customers", "orders"]);
  check.healthyOrders(FIRST_CURSOR);
};

const keyChangeRefused: Step = (check) => {
  const run = check.run("run");
  const kept = check.evidence.previousLoadIds("drift/adopted", "orders").at(0);
  const tables = check.state === "missing" ? {} : check.state;

  check.exit("run", run, 1);
  check.equal("kind", [run.kind, run.retryable], ["data", false]);
  check.holds(
    "message-names-the-new-key",
    (run.message ?? "").includes("cannot change to (id, customer_id)"),
    "a message containing: cannot change to (id, customer_id)",
    run.message,
  );
  check.holds(
    "message-says-to-drop-the-table",
    (run.message ?? "").includes("Drop the table to change the primary key"),
    "a message containing: Drop the table to change the primary key",
    run.message,
  );
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:failed"]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [kept]);
  check.equal(
    "orders-stored-key",
    tables["orders"]?.columns.filter((column) => column.endsWith(":pk")),
    ["id:bigint:pk"],
  );
};

const keyChangeRebuilt: Step = (check) => {
  const run = check.run("run");
  const served = servedOrders(check.server("server"));
  const tables = check.state === "missing" ? {} : check.state;
  const stored = tables["orders"]?.cursor ?? null;

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", `orders:loaded:${ORDERS}`]);
  check.equal("orders-first-request", served[0], `page=1 since=${START} rows=25`);
  check.rows("orders", ORDERS);
  check.loadIds("orders", [run.loadId]);
  check.progress("orders", "none");
  check.equal(
    "orders-stored-key",
    tables["orders"]?.columns.filter((column) => column.endsWith(":pk")),
    NEW_KEY_COLUMNS,
  );
  check.equal(
    "orders-state-cursor-value",
    stored === null ? stored : new Date(String(stored.value)).toISOString(),
    FIRST_CURSOR.value,
  );
  check.stateTables(["customers", "orders"]);
};

export const driftSteps: ReadonlyArray<readonly [string, Step]> = [
  ["drift/load", loadedAll],
  ["drift/rebuilt", loadedAll],
  ["drift/no-state", rowsWithoutState],
  ["drift/adopted", adoptedEmptyTable],
  ["drift/key-change", keyChangeRefused],
  ["drift/key-rebuilt", keyChangeRebuilt],
];

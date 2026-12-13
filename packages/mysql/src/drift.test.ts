import { datatap, resource, RunError } from "@datatap/core";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { mysql } from "./mysql.ts";
import { freshName, quoted, readbackPool, readMysqlRows, select } from "./readback.test-utils.ts";

const mysqlUrl = inject("mysqlUrl");

let admin: Pool;

beforeAll(() => {
  admin = readbackPool(mysqlUrl);
});

afterAll(async () => {
  await admin.end();
});

const failureOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error_: unknown) => error_,
  );

  if (!(error instanceof RunError)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return error;
};

const idsOf = async (database: string, table: string, column = "id") =>
  (await readMysqlRows(admin, database, table))
    .map((row) => Number(row[column]))
    .toSorted((left, right) => left - right);

const states = async (database: string) =>
  (
    await select(
      admin,
      `SELECT table_name AS name FROM ${quoted(database)}.\`_datatap_state\` ORDER BY table_name`,
    )
  ).map((row) => String(row["name"]));

const replacing = (ids: ReadonlyArray<number>) =>
  resource("items", { write: "replace", load: () => ids.map((id) => ({ id })) });

describe("the mysql destination looking at its table", () => {
  it("refuses a replace run over rows it has no state for, and leaves them as they are", async () => {
    const database = freshName("stateless");
    const tap = datatap({ destination: mysql({ uri: mysqlUrl, database }) });
    await tap.run(replacing([1, 2]));
    await admin.query(`DELETE FROM ${quoted(database)}.\`_datatap_state\``);

    const error = await failureOf(tap.run(replacing([3])));

    expect(error.cause).toMatchObject({ _tag: "DataError", resource: "items" });
    expect(error.cause.message).toContain("datatap did not create it");
    expect(error.retryable).toBe(false);
    expect(await idsOf(database, "items")).toStrictEqual([1, 2]);
    expect(await states(database)).toStrictEqual([]);
  });

  it("loads again after the table is dropped, as the error about a changed merge key advises", async () => {
    const database = freshName("merge_key");
    const tap = datatap({ destination: mysql({ uri: mysqlUrl, database }) });
    const rows = [
      { id: 1, k: 10 },
      { id: 2, k: 20 },
    ];
    const merged = (primaryKey: "id" | "k") =>
      resource("merged", { write: "merge", primaryKey, load: () => rows });

    await tap.run(merged("id"));

    const error = await failureOf(tap.run(merged("k")));

    expect(error.cause).toMatchObject({ _tag: "DataError", resource: "merged" });
    expect(error.cause.message).toContain("Drop the table");

    await admin.query(`DROP TABLE ${quoted(database)}.merged`);
    await tap.run(merged("k"));

    expect(await idsOf(database, "merged", "k")).toStrictEqual([10, 20]);
  });

  it("starts from the beginning and creates the table again when it was dropped while its state remains", async () => {
    const database = freshName("gone");
    const tap = datatap({ destination: mysql({ uri: mysqlUrl, database }) });
    const seen: Array<unknown> = [];
    const events = (ids: ReadonlyArray<number>) =>
      resource("events", {
        cursor: { field: "id" },
        load: ({ lastValue }) => {
          seen.push(lastValue);

          return ids.map((id) => ({ id, extra: "z" }));
        },
      });

    await tap.run(events([1, 2]));
    await admin.query(`DROP TABLE ${quoted(database)}.events`);
    await tap.run(events([1, 2, 3]));

    expect(seen).toStrictEqual([undefined, undefined]);
    expect(await idsOf(database, "events")).toStrictEqual([1, 2, 3]);
  });

  it("fails before it writes anything when a column the run brings was added by hand with another type", async () => {
    const database = freshName("hand_made");
    const tap = datatap({ destination: mysql({ uri: mysqlUrl, database }) });

    await tap.run(resource("events", { load: () => [{ id: 1 }] }));
    await admin.query(`ALTER TABLE ${quoted(database)}.events ADD COLUMN extra VARCHAR(10)`);

    const error = await failureOf(
      tap.run(resource("events", { load: () => [{ id: 2, extra: 5 }] })),
    );

    expect(error.cause).toMatchObject({
      _tag: "DataError",
      message: 'Column "extra" of table "events" has type varchar, but datatap needs bigint.',
    });
    expect(await idsOf(database, "events")).toStrictEqual([1]);
  });
});

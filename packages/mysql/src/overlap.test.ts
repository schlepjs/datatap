import { datatap, resource } from "@datatap/core";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { eventsThenWait, holdEventsLock, holdsTableLock, statuses } from "./locks.test-utils.ts";
import { mysql } from "./mysql.ts";
import { freshName, quoted, readbackPool, select } from "./readback.test-utils.ts";

const mysqlUrl = inject("mysqlUrl");

let admin: Pool;

beforeAll(() => {
  admin = readbackPool(mysqlUrl);
});

afterAll(async () => {
  await admin.end();
});

const storedEntry = async (database: string, table: string) => {
  const [row] = await select(
    admin,
    `SELECT JSON_UNQUOTE(JSON_EXTRACT(state, '$.cursor.value')) AS \`cursor\`, JSON_CONTAINS_PATH(state, 'one', '$.schema') AS has_schema FROM ${quoted(database)}.\`_datatap_state\` WHERE table_name = ?`,
    [table],
  );

  return row === undefined
    ? undefined
    : { cursor: row["cursor"], table: Number(row["has_schema"]) === 1 };
};

const eventIds = async (database: string) =>
  (await select(admin, `SELECT id FROM ${quoted(database)}.events ORDER BY id`)).map((row) =>
    String(row["id"]),
  );

describe("overlapping runs on MySQL", () => {
  it("lets the next run succeed after two overlapping runs of every resource", async () => {
    const database = freshName("audit");
    const tap = datatap({ destination: mysql({ uri: mysqlUrl, database }) });
    const run1InCatalog = Promise.withResolvers<void>();
    const releaseRun1 = Promise.withResolvers<void>();
    const run2InEvents = Promise.withResolvers<void>();
    const run1Finished = Promise.withResolvers<void>();
    let eventLoads = 0;
    let catalogLoads = 0;
    const events = resource("events", {
      cursor: { field: "id" },
      async *load() {
        eventLoads += 1;

        if (eventLoads === 2) {
          run2InEvents.resolve();
          await run1Finished.promise;
        }

        yield { id: 1 };
        yield { id: 2 };
      },
    });
    const catalog = resource("catalog", {
      write: "replace",
      async *load() {
        catalogLoads += 1;

        if (catalogLoads === 1) {
          run1InCatalog.resolve();
          await releaseRun1.promise;
        }

        yield { sku: "a" };
      },
    });

    const run1 = statuses(tap.run([events, catalog]));
    await run1InCatalog.promise;
    const run2 = statuses(tap.run([events, catalog]));
    await run2InEvents.promise;
    releaseRun1.resolve();
    const run1Result = await run1;
    run1Finished.resolve();
    const run2Result = await run2;

    const catalogEntry = await storedEntry(database, "catalog");
    const nextRun = await statuses(tap.run([events, catalog]));

    expect({ run1Result, run2Result, catalogEntry, nextRun }).toStrictEqual({
      run1Result: [
        ["events", "loaded"],
        ["catalog", "loaded"],
      ],
      run2Result: [
        ["events", "loaded"],
        ["catalog", "loaded"],
      ],
      catalogEntry: { cursor: null, table: true },
      nextRun: [
        ["events", "loaded"],
        ["catalog", "loaded"],
      ],
    });
  });
});

describe("claiming a table on MySQL", () => {
  it("rejects a lock request whose signal is already aborted and frees nothing it does not own", async () => {
    const database = freshName("audit");
    const destination = mysql({ uri: mysqlUrl, database });
    const holderConnection = await destination.connect();
    const holder = await holderConnection.begin();
    const waiterConnection = await destination.connect();
    const waiter = await waiterConnection.begin();
    await holder.claim("events", new AbortController().signal);

    const outcome = await waiter.claim("events", AbortSignal.abort()).then(
      () => "locked",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    await waiter.rollback();
    await waiterConnection.close();
    const holderStillHoldsLock = await holdsTableLock(admin, database, "events");
    await holder.rollback();
    await holderConnection.close();

    expect({ outcome, holderStillHoldsLock }).toStrictEqual({
      outcome: "Cancelled while waiting for a lock.",
      holderStillHoldsLock: true,
    });
  });

  it("frees the lock when its transaction ends, so the next run of the table does not wait", async () => {
    const database = freshName("audit");
    const destination = mysql({ uri: mysqlUrl, database });
    const first = await destination.connect();
    const transaction = await first.begin();

    await transaction.claim("events", new AbortController().signal);

    const heldDuring = await holdsTableLock(admin, database, "events");

    await transaction.rollback();
    await first.close();

    const heldAfter = await holdsTableLock(admin, database, "events");
    const next = await statuses(
      datatap({ destination }).run(resource("events", { load: () => [{ id: 1 }] })),
    );

    expect({ heldDuring, heldAfter, next }).toStrictEqual({
      heldDuring: true,
      heldAfter: false,
      next: [["events", "loaded"]],
    });
  });
});

describe("runs in different databases", () => {
  it("does not wait for a table lock held in another database", async () => {
    const otherDatabase = freshName("audit");
    const holder = await holdEventsLock(mysqlUrl, freshName("audit"));

    const otherOutcome = await statuses(
      datatap({
        destination: mysql({ uri: mysqlUrl, database: otherDatabase }),
      }).run(eventsThenWait([{ id: 3 }])),
    );

    expect({
      otherOutcome,
      holderOutcome: await holder.finish(),
      rows: await eventIds(otherDatabase),
    }).toStrictEqual({
      otherOutcome: [["events", "loaded"]],
      holderOutcome: [["events", "loaded"]],
      rows: ["3"],
    });
  });
});

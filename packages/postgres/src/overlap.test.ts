import { datatap, resource } from "@datatap/core";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { eventsThenWait, holdEventsLock, holdsAdvisoryLock, statuses } from "./locks.test-utils.ts";
import { postgres } from "./postgres.ts";

const databaseUrl = inject("databaseUrl");

let pool: Pool;

beforeAll(() => {
  pool = new Pool({ connectionString: databaseUrl });
});

afterAll(async () => {
  await pool.end();
});

const freshSchema = () => `audit_${crypto.randomUUID().replaceAll("-", "")}`;

const storedEntry = async (schema: string, table: string) => {
  const { rows } = await pool.query<{ readonly cursor: string | null; readonly table: boolean }>(
    `SELECT state #>> '{cursor,value}' AS cursor, jsonb_exists(state, 'schema') AS table FROM "${schema}"._datatap_state WHERE table_name = $1`,
    [table],
  );

  return rows[0];
};

const eventIds = async (schema: string) =>
  (
    await pool.query<{ readonly id: string }>(
      `SELECT id::text AS id FROM "${schema}".events ORDER BY id`,
    )
  ).rows.map(({ id }) => id);

describe("overlapping runs on Postgres", () => {
  it("lets the next run succeed after two overlapping runs of every resource", async () => {
    const schema = freshSchema();
    const tap = datatap({ destination: postgres({ connectionString: databaseUrl, schema }) });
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

    const catalogEntry = await storedEntry(schema, "catalog");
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

describe("claiming a table on Postgres", () => {
  it("rejects a lock request whose signal is already aborted and frees nothing it does not own", async () => {
    const schema = freshSchema();
    const connectionString = new URL(databaseUrl);
    connectionString.searchParams.set("application_name", schema);
    const destination = postgres({ connectionString: connectionString.href, schema });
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
    const holderStillHoldsLock = await holdsAdvisoryLock(pool, schema);
    await holder.rollback();
    await holderConnection.close();

    expect({ outcome, holderStillHoldsLock }).toStrictEqual({
      outcome: "Cancelled while waiting for a lock.",
      holderStillHoldsLock: true,
    });
  });
});

describe("runs in different schemas", () => {
  it("does not wait for a table lock held in another schema", async () => {
    const otherSchema = freshSchema();
    const holder = await holdEventsLock(databaseUrl, freshSchema());

    const otherOutcome = await statuses(
      datatap({
        destination: postgres({ connectionString: databaseUrl, schema: otherSchema }),
      }).run(eventsThenWait([{ id: 3 }])),
    );

    expect({
      otherOutcome,
      holderOutcome: await holder.finish(),
      rows: await eventIds(otherSchema),
    }).toStrictEqual({
      otherOutcome: [["events", "loaded"]],
      holderOutcome: [["events", "loaded"]],
      rows: ["3"],
    });
  });
});

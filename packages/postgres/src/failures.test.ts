import { datatap, resource, RunError } from "@datatap/core";
import { createServer } from "node:net";
import { Pool } from "pg";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { postgres } from "./postgres.ts";

const databaseUrl = inject("databaseUrl");

let pool: Pool;

beforeAll(() => {
  pool = new Pool({ connectionString: databaseUrl });
});

afterAll(async () => {
  await pool.end();
});

const freshSchema = () => `failures_${crypto.randomUUID().replaceAll("-", "")}`;

const rows = resource("rows", { load: () => [{ id: 1 }] });

const readings = (id: number) => resource("readings", { load: () => [{ id }] });

const runErrorOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error_: unknown) => error_,
  );

  if (!(error instanceof RunError)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return error;
};

const withUrl = (change: (url: URL) => void) => {
  const url = new URL(databaseUrl);

  change(url);

  return url.toString();
};

const closedPort = () =>
  new Promise<string>((resolve, reject) => {
    const server = createServer();

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? String(address.port) : "";

      server.close(() => {
        resolve(port);
      });
    });
  });

describe("postgres failure kinds", () => {
  it("rejects a bad password as auth, not retryable, with a hint about the credentials", async () => {
    const error = await runErrorOf(
      datatap({
        destination: postgres({
          connectionString: withUrl((url) => {
            url.password = "not-the-password";
          }),
          schema: freshSchema(),
        }),
      }).run(rows),
    );

    expect([error.kind, error.retryable]).toStrictEqual(["auth", false]);
    expect(error.hint).toContain("user and password");
    expect(error.cause).toMatchObject({
      _tag: "DestinationError",
      operation: "connect",
      cause: { code: "28P01" },
    });
  });

  it("rejects an unknown role as auth", async () => {
    const error = await runErrorOf(
      datatap({
        destination: postgres({
          connectionString: withUrl((url) => {
            url.username = "nobody";
          }),
          schema: freshSchema(),
        }),
      }).run(rows),
    );

    expect([error.kind, error.retryable]).toStrictEqual(["auth", false]);
  });

  it("rejects a refused connection as transient and retryable", async () => {
    const port = await closedPort();
    const error = await runErrorOf(
      datatap({
        destination: postgres({
          connectionString: withUrl((url) => {
            url.hostname = "127.0.0.1";
            url.port = port;
          }),
          schema: freshSchema(),
        }),
      }).run(rows),
    );

    expect([error.kind, error.retryable]).toStrictEqual(["transient", true]);
    expect(error.hint).toContain("server is running");
    expect(error.cause).toMatchObject({ cause: { code: "ECONNREFUSED" } });
  });

  it("rejects a value a constraint refuses as data and keeps the driver error as the cause", async () => {
    const schema = freshSchema();
    const destination = postgres({ connectionString: databaseUrl, schema });
    const tap = datatap({ destination });

    await tap.run(readings(1));
    await pool.query(`ALTER TABLE "${schema}".readings ADD CONSTRAINT small CHECK (id < 100)`);

    const error = await runErrorOf(tap.run(readings(500)));

    expect([error.kind, error.retryable]).toStrictEqual(["data", false]);
    expect(error.cause).toMatchObject({
      _tag: "DestinationError",
      operation: "insert rows",
      cause: { code: "23514" },
    });
  });

  it("rejects missing privileges as auth with a hint about grants", async () => {
    const schema = freshSchema();
    const role = `limited_${crypto.randomUUID().replaceAll("-", "")}`;

    await pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'pw'`);

    try {
      const error = await runErrorOf(
        datatap({
          destination: postgres({
            connectionString: withUrl((url) => {
              url.username = role;
              url.password = "pw";
            }),
            schema,
          }),
        }).run(rows),
      );

      expect([error.kind, error.retryable]).toStrictEqual(["auth", false]);
      expect(error.hint).toContain("Grant");
      expect(error.cause).toMatchObject({ cause: { code: "42501" } });
    } finally {
      await pool.query(`DROP ROLE "${role}"`);
    }
  });

  it("returns the client to the caller's pool without the error listener it added", async () => {
    const own = new Pool({ connectionString: databaseUrl, max: 1 });
    const clients = new Set<PoolClient>();

    own.on("acquire", (client) => {
      clients.add(client);
    });

    try {
      const tap = datatap({ destination: postgres({ pool: own, schema: freshSchema() }) });

      await tap.run(rows);
      await tap.run(rows);

      expect([...clients].map((client) => client.listenerCount("error"))).toStrictEqual([1]);
    } finally {
      await own.end();
    }
  });
});

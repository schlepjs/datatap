import { datatap, resource, RunError } from "@datatap/core";
import { createServer } from "node:net";
import { createPool } from "mysql2/promise";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { mysql } from "./mysql.ts";
import { freshName, quoted, readbackPool } from "./readback.test-utils.ts";

const mysqlUrl = inject("mysqlUrl");

let admin: Pool;

beforeAll(() => {
  admin = readbackPool(mysqlUrl);
});

afterAll(async () => {
  await admin.end();
});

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
  const url = new URL(mysqlUrl);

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

const withUser = async <A>(
  grants: (user: string) => ReadonlyArray<string>,
  work: (user: string) => Promise<A>,
) => {
  const user = `u_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;

  await admin.query(`CREATE USER '${user}'@'%' IDENTIFIED BY 'pw'`);

  try {
    for (const grant of grants(user)) {
      await admin.query(grant);
    }

    return await work(user);
  } finally {
    await admin.query(`DROP USER '${user}'@'%'`);
  }
};

const asUser = (user: string, database: string, secure = true) =>
  withUrl((url) => {
    url.username = user;
    url.password = "pw";
    url.pathname = `/${database}`;

    if (!secure) {
      url.searchParams.delete("allowPublicKeyRetrieval");
    }
  });

describe("mysql failure kinds", () => {
  it("rejects a bad password as auth, not retryable, with a hint about the credentials", async () => {
    const error = await runErrorOf(
      datatap({
        destination: mysql({
          uri: withUrl((url) => {
            url.password = "not-the-password";
          }),
          database: freshName("failures"),
        }),
      }).run(rows),
    );

    expect([error.kind, error.retryable]).toStrictEqual(["auth", false]);
    expect(error.hint).toContain("user and password");
    expect(error.cause).toMatchObject({
      _tag: "DestinationError",
      operation: "connect",
      cause: { code: "ER_ACCESS_DENIED_ERROR" },
    });
  });

  it("rejects an unknown user as auth", async () => {
    const error = await runErrorOf(
      datatap({
        destination: mysql({
          uri: withUrl((url) => {
            url.username = "nobody";
          }),
          database: freshName("failures"),
        }),
      }).run(rows),
    );

    expect([error.kind, error.retryable]).toStrictEqual(["auth", false]);
  });

  it("rejects a user whose key exchange needs TLS as auth, with a hint about allowPublicKeyRetrieval", async () => {
    await withUser(
      () => [],
      async (user) => {
        const error = await runErrorOf(
          datatap({
            destination: mysql({
              uri: asUser(user, "information_schema", false),
              database: freshName("failures"),
            }),
          }).run(rows),
        );

        expect([error.kind, error.retryable]).toStrictEqual(["auth", false]);
        expect(error.hint).toContain("allowPublicKeyRetrieval=true");
        expect(error.cause).toMatchObject({
          operation: "connect",
          cause: { code: "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED" },
        });
      },
    );
  });

  it("rejects a refused connection as transient and retryable", async () => {
    const port = await closedPort();
    const error = await runErrorOf(
      datatap({
        destination: mysql({
          uri: withUrl((url) => {
            url.hostname = "127.0.0.1";
            url.port = port;
          }),
          database: freshName("failures"),
        }),
      }).run(rows),
    );

    expect([error.kind, error.retryable]).toStrictEqual(["transient", true]);
    expect(error.hint).toContain("server is running");
    expect(error.cause).toMatchObject({ cause: { code: "ECONNREFUSED" } });
  });

  it("rejects a value a constraint refuses as data and keeps the driver error as the cause", async () => {
    const database = freshName("failures");
    const tap = datatap({ destination: mysql({ uri: mysqlUrl, database }) });

    await tap.run(readings(1));
    await admin.query(
      `ALTER TABLE ${quoted(database)}.readings ADD CONSTRAINT small CHECK (id < 100)`,
    );

    const error = await runErrorOf(tap.run(readings(500)));

    expect([error.kind, error.retryable]).toStrictEqual(["data", false]);
    expect(error.cause).toMatchObject({
      _tag: "DestinationError",
      operation: "commit",
      cause: { code: "ER_CHECK_CONSTRAINT_VIOLATED" },
    });
  });

  it("rejects a database the user may not use as auth with a hint about privileges", async () => {
    const database = freshName("failures");

    await admin.query(`CREATE DATABASE ${quoted(database)}`);
    await withUser(
      () => [],
      async (user) => {
        const error = await runErrorOf(
          datatap({
            destination: mysql({ uri: asUser(user, database), database }),
          }).run(rows),
        );

        expect([error.kind, error.retryable]).toStrictEqual(["auth", false]);
        expect(error.hint).toContain("privilege");
        expect(error.cause).toMatchObject({ cause: { code: "ER_DBACCESS_DENIED_ERROR" } });
      },
    );
  });

  it("rejects a table the user may not create as auth with a hint about privileges", async () => {
    const database = freshName("failures");

    await admin.query(`CREATE DATABASE ${quoted(database)}`);
    await withUser(
      (user) => [`GRANT SELECT ON ${quoted(database)}.* TO '${user}'@'%'`],
      async (user) => {
        const error = await runErrorOf(
          datatap({ destination: mysql({ uri: asUser(user, database) }) }).run(rows),
        );

        expect([error.kind, error.retryable]).toStrictEqual(["auth", false]);
        expect(error.hint).toContain("privilege");
        expect(error.cause).toMatchObject({ cause: { code: "ER_TABLEACCESS_DENIED_ERROR" } });
      },
    );
  });

  it("returns the connection to the caller's pool without the error listener it added", async () => {
    const own = createPool({ uri: mysqlUrl, connectionLimit: 1 });
    const released = new Array<number>();
    let baseline = -1;

    own.on("connection", (connection) => {
      baseline = connection.listenerCount("error");
    });
    own.on("release", (connection) => {
      released.push(connection.listenerCount("error"));
    });

    try {
      const tap = datatap({
        destination: mysql({ pool: own, database: freshName("failures") }),
      });

      await tap.run(rows);
      await tap.run(rows);

      expect(released).toStrictEqual([baseline, baseline]);
    } finally {
      await own.end();
    }
  });
});

import type { Destination, Resource } from "datatap";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CLIENT_ID } from "./oauth.server.ts";
import { fileFormat, integer, options, positionals } from "./options.ts";
import { isNumber, isString, read } from "./read.ts";
import { seedSource, sourceRowCounts, sourceTarget } from "./sql-source/database.ts";
import { discoveredTables, sqlSourceTables } from "./sql-source/tables.ts";
import type { SourceTarget } from "./sql-source/database.ts";
import { START } from "./shop.fixture.ts";

const POSITION = Symbol.for("@datatap/core/position");

const withoutCheckpoints = (source: Resource): Resource => ({
  ...source,
  async *load(context) {
    for await (const item of source.load(context)) {
      if (!(POSITION in item)) {
        yield item;
      }
    }
  },
});

const closers: Array<() => Promise<void>> = [];

const destination = async (): Promise<Destination> => {
  if (options.filesystem !== undefined || options.s3 !== undefined) {
    const { filesystemDestination, filesystemTarget } = await import("./filesystem.ts");
    const target = filesystemTarget(options);

    if (target !== undefined) {
      return filesystemDestination(target, fileFormat(options.format));
    }
  }

  if (options.sqlite !== undefined) {
    const { sqlite } = await import("datatap/sqlite");

    return sqlite({
      path: options.sqlite,
      busyTimeoutMs:
        options["busy-timeout-ms"] === undefined
          ? undefined
          : integer("busy-timeout-ms", options["busy-timeout-ms"]),
    });
  }

  if (options.postgres !== undefined) {
    const { postgres } = await import("datatap/postgres");

    return postgres({ connectionString: options.postgres, schema: options.schema });
  }

  if (options.mysql !== undefined) {
    const { mysql } = await import("datatap/mysql");

    return mysql({ uri: options.mysql, database: options.database });
  }

  if (options.duckdb !== undefined) {
    const { duckdb } = await import("datatap/duckdb");

    return duckdb({ path: options.duckdb });
  }

  if (options.clickhouse !== undefined) {
    const { clickhouseDestination, clickhouseTarget } = await import("./clickhouse/target.ts");
    const target = clickhouseTarget(options);

    if (target !== undefined) {
      return clickhouseDestination(target);
    }
  }

  if (options.redis !== undefined) {
    const { redisDestination, redisTarget } = await import("./redis/target.ts");
    const target = redisTarget(options);

    if (target !== undefined) {
      const opened = redisDestination(target);

      closers.push(opened.close);

      return opened.destination;
    }
  }

  console.error(
    "Pass --sqlite <file>, --postgres <url>, --mysql <url>, --duckdb <file>, --clickhouse <url>, --redis <url>, --filesystem <dir> or --s3 <endpoint> --bucket <name>",
  );
  return process.exit(2);
};

const sqlResources = async (target: SourceTarget): Promise<ReadonlyArray<Resource>> => {
  if (options.discover) {
    if (target.kind === "files") {
      console.error("--discover reads a database, not --source-files");
      process.exit(2);
    }

    return discoveredTables(target);
  }

  const { customers, orders, events } = await sqlSourceTables(
    target,
    integer("page-size", options["page-size"]),
  );

  return [
    customers,
    options["no-checkpoints"] ? withoutCheckpoints(orders) : orders,
    ...(events === undefined ? [] : [events]),
  ].filter((resource) => options.only === undefined || resource.name === options.only);
};

const run = async () => {
  const sqlSource = sourceTarget();

  if (options.api === undefined && sqlSource === undefined) {
    console.error(
      "Pass --api <url printed by serve>, or --source-sqlite <file>, --source-postgres <url>, --source-mysql <url>, --source-duckdb <file> or --source-files <dir>",
    );
    process.exit(2);
  }

  const [
    { datatap, RunError },
    { oauth2ClientCredentials, rest },
    { ordersConnection, customersFamily },
  ] = await Promise.all([
    import("datatap"),
    import("datatap/rest"),
    import("./graphql/resource.ts"),
  ]);

  const shopResources = (api: string) => {
    const dropped =
      options["drop-customer"] === undefined
        ? undefined
        : integer("drop-customer", options["drop-customer"]);
    const shop = rest({
      baseUrl: api,
      auth: options.oauth2
        ? oauth2ClientCredentials({
            tokenUrl: `${api}/oauth/token`,
            clientId: CLIENT_ID,
            clientSecret: options["client-secret"],
          })
        : undefined,
      paginate: "link-header",
      retry: { maxRetries: 0 },
      concurrency: integer("concurrency", options.concurrency),
    });
    const cursor = { field: "updated_at", param: "since", start: new Date(START).toISOString() };
    const customers = shop.resource("customers", {
      write: "replace",
      primaryKey: "id",
      filter: dropped === undefined ? undefined : (row) => row["id"] !== dropped,
    });
    const orders = shop.resource("orders", {
      write: "merge",
      primaryKey: options["order-key"] === undefined ? "id" : options["order-key"].split(","),
      cursor,
      deleted: options.deletes ? (row) => row["deleted"] === true : undefined,
    });
    const backfill = shop.resource("orders", {
      write: "merge",
      primaryKey: "id",
      cursor: { field: "updated_at", param: "since" },
      window: options.windows
        ? {
            from: "updated_gte",
            to: "updated_lt",
            start: new Date(START),
            size: { days: 30 },
          }
        : undefined,
    });
    const search = shop.resource("orders", {
      path: "orders/search",
      method: "POST",
      body: { limit: 25 },
      dataPath: "results",
      paginate: { type: "cursor", path: "paging.next.after", param: "after" },
      write: "merge",
      primaryKey: "id",
      cursor,
    });
    const connection = ordersConnection(api, cursor.start);
    const family = customersFamily(api, cursor.start);
    const notes = shop.resource("notes", {
      path: "customers/{id}/notes",
      parent: customers,
      include: ["id"],
      write: "merge",
      primaryKey: "id",
      cursor,
    });

    return {
      customers,
      orders: options["no-start"] || options.windows ? backfill : orders,
      search,
      connection,
      notes,
      family,
    };
  };

  const mainResources = (api: string) => {
    const { customers, orders, search, connection, notes, family } = shopResources(api);
    const loaded = options.graphql ? connection : options.search ? search : orders;
    const chosen =
      options.graphql && options.nested
        ? [family.nested]
        : options.graphql && options.notes
          ? [family.customers, family.notes]
          : options.notes
            ? [customers, notes]
            : [customers, options["no-checkpoints"] ? withoutCheckpoints(loaded) : loaded];

    return chosen.filter(
      (resource) => options.only === undefined || resource.name === options.only,
    );
  };

  const holderResources = (api: string) => {
    const { customers, orders } = shopResources(api);

    return [customers, withoutCheckpoints(orders)];
  };

  interface Attempt {
    readonly resources: ReadonlyArray<Resource>;
    readonly signal: AbortSignal;
    readonly tag: "" | "holder-";
    readonly onProgress: (event: { readonly kind: string; readonly resource: string }) => void;
  }

  const attempt = async ({ resources, signal, tag, onProgress }: Attempt) => {
    let failed = false;

    try {
      const result = await datatap({
        destination: await destination(),
        batchSize: integer("batch-size", options["batch-size"]),
      }).run(resources, {
        signal,
        fullRefresh: options["full-refresh"],
        deadline:
          options.deadline === undefined ? undefined : integer("deadline", options.deadline),
        onProgress: (event) => {
          console.log(`${tag}progress ${JSON.stringify(event)}`);
          onProgress(event);
        },
      });

      console.log(`${tag}result ${JSON.stringify(result)}`);
    } catch (error) {
      if (!(error instanceof RunError)) {
        throw error;
      }

      failed = true;
      console.log(
        `${tag}run-error ${JSON.stringify({ message: error.message, kind: error.kind, retryable: error.retryable, hint: error.hint, loadId: error.loadId, resources: error.resources })}`,
      );
    }

    if (tag !== "") {
      console.log(`${tag}exit-status ${failed ? 1 : 0}`);
    }

    return failed;
  };

  const controller = new AbortController();
  process.once("SIGTERM", () => {
    console.log("cancel-requested");
    controller.abort();
  });

  const mainAttempt = async () =>
    attempt({
      resources:
        sqlSource === undefined ? mainResources(options.api ?? "") : await sqlResources(sqlSource),
      signal: controller.signal,
      tag: "",
      onProgress: () => {},
    });

  if (options["hold-api"] === undefined) {
    const startedAt = Date.now();
    const failed = await mainAttempt();

    console.log(`wall-clock-ms ${Date.now() - startedAt}`);
    process.exitCode = failed ? 1 : 0;
    await Promise.all(closers.map((close) => close()));
    return;
  }

  const holding = Promise.withResolvers<void>();
  const holder = attempt({
    resources: holderResources(options["hold-api"]),
    signal: new AbortController().signal,
    tag: "holder-",
    onProgress: (event) => {
      if (event.kind === "batch-loaded" && event.resource === "orders") {
        holding.resolve();
      }
    },
  }).finally(holding.resolve);

  await holding.promise;

  const [mainFailed] = await Promise.all([mainAttempt(), holder]);

  process.exitCode = mainFailed ? 1 : 0;
  await Promise.all(closers.map((close) => close()));
};

const dump = async () => {
  const { snapshotOf } = await import("./snapshot.ts");

  console.log(JSON.stringify((await snapshotOf()).snapshot, null, 2));
};

const check = async (step: string | undefined) => {
  const evidence = options.evidence;

  if (step === undefined || evidence === undefined) {
    console.error(
      "Usage: check <journey>/<step> --evidence DIR (--sqlite FILE | --postgres URL | --mysql URL [--database NAME] | --duckdb FILE | --clickhouse URL [--database NAME] | --redis URL [--key-prefix NAME] | --filesystem DIR | --s3 URL --bucket NAME)",
    );
    process.exit(2);
  }

  const [{ snapshotOf }, { checkStep }] = await Promise.all([
    import("./snapshot.ts"),
    import("./checks.ts"),
  ]);
  const taken = await snapshotOf();
  const source = sourceTarget();
  const sourceTables = source === undefined ? undefined : await sourceRowCounts(source);
  const prefix = step.replace("/", "-");

  writeFileSync(
    join(evidence, `${prefix}.dump.json`),
    `${JSON.stringify(taken.snapshot, null, 2)}\n`,
  );

  const { results, notes } = checkStep(step, {
    ...taken,
    sourceTables,
    previousLoadIds: (previous, table) => {
      const path = join(evidence, `${previous.replace("/", "-")}.dump.json`);
      const stored: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;

      return (read(Array.isArray, stored, "tables", table, "loadIds") ?? []).filter(isString);
    },
    previousRows: (previous, table) => {
      const path = join(evidence, `${previous.replace("/", "-")}.dump.json`);
      const stored: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
      const rows = read(isNumber, stored, "tables", table, "rows");

      return rows === undefined
        ? undefined
        : rows + (read(isNumber, stored, "tables", table, "pendingRows") ?? 0);
    },
    previousProgressLoadId: (previous, table) => {
      const path = join(evidence, `${previous.replace("/", "-")}.dump.json`);
      const stored: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;

      return read(isString, stored, "state", table, "progress", "loadId");
    },
    log: (name) => {
      const path = join(evidence, `${name}.log`);

      return existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
    },
  });

  for (const result of results) {
    console.log(
      result.pass
        ? `PASS ${result.name}`
        : `FAIL ${result.name}: expected ${result.expected}, got ${result.actual}`,
    );
  }

  for (const note of notes) {
    console.log(note);
  }

  process.exitCode = results.every((result) => result.pass) ? 0 : 1;
};

const command = positionals[0];

if (command === "serve") {
  const { serve } = await import("./server.ts");

  serve();
} else if (command === "run") {
  await run();
} else if (command === "seed-source") {
  const target = sourceTarget();

  if (target === undefined) {
    console.error(
      "Usage: seed-source (--source-sqlite FILE | --source-postgres URL [--source-schema NAME] | --source-mysql URL [--source-schema NAME] | --source-duckdb FILE | --source-files DIR) [--orders N] [--touch K] [--grow K]",
    );
    process.exit(2);
  }

  await seedSource(
    target,
    integer("orders", options.orders),
    integer("touch", options.touch),
    integer("grow", options.grow),
    { publish: options.changes, churn: options.churn },
  );
} else if (command === "dump") {
  await dump();
} else if (command === "check") {
  await check(positionals[1]);
} else if (command === "wait-blocked") {
  if (options.mysql === undefined) {
    const { waitBlocked } = await import("./postgres-admin.ts");

    await waitBlocked(options.postgres);
  } else {
    const { waitBlocked } = await import("./mysql/admin.ts");

    await waitBlocked(options);
  }
} else if (command === "drop-idle") {
  if (options.mysql === undefined) {
    const { dropIdleTransactions } = await import("./postgres-admin.ts");

    await dropIdleTransactions(options.postgres);
  } else {
    const { dropIdleTransactions } = await import("./mysql/admin.ts");

    await dropIdleTransactions(options);
  }
} else if (command === "edit") {
  const { edit, isEditAction } = await import("./drift/edit.ts");
  const [, action, table] = positionals;

  if (!isEditAction(action) || table === undefined) {
    console.error(
      "Usage: edit drop-table|drop-state|create-table TABLE (--sqlite FILE | --postgres URL | --duckdb FILE | --mysql URL | --clickhouse URL)",
    );
    process.exit(2);
  }

  await edit(action, table);
} else if (command === "hold-commits") {
  const { holdCommits } = await import("./hold-commits.ts");

  await holdCommits(options);
} else if (command === "runtime") {
  console.log(navigator.userAgent);
} else if (command === "hold-moves") {
  const { holdMoves } = await import("./clickhouse/hold-moves.ts");

  await holdMoves(options);
} else if (command === "create-database") {
  const { createDatabase } = await import("./clickhouse/target.ts");

  await createDatabase(options);
} else if (command === "create-bucket") {
  const { createBucket } = await import("./filesystem.ts");

  await createBucket(options);
} else {
  console.error(
    "Usage: node verify/pipeline.ts serve|run|seed-source|dump|check|edit|wait-blocked|drop-idle|hold-commits|hold-moves|create-database|create-bucket|runtime [options]",
  );
  process.exitCode = 2;
}

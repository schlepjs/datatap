import type { SourceTarget } from "./database.ts";
import { options } from "../options.ts";
import { START } from "../shop.fixture.ts";

const openSource = async (target: Exclude<SourceTarget, { readonly kind: "files" }>) =>
  target.kind === "sqlite"
    ? (await import("datatap/sqlite")).sqliteSource({ path: target.path })
    : target.kind === "duckdb"
      ? (await import("datatap/duckdb")).duckdbSource({ path: target.path })
      : target.kind === "mysql"
        ? (await import("datatap/mysql")).mysqlSource({
            uri: target.url,
            database: target.database,
          })
        : (await import("datatap/postgres")).postgresSource({
            connectionString: target.url,
            schema: target.schema,
          });

export const discoveredTables = async (target: Exclude<SourceTarget, { readonly kind: "files" }>) =>
  (await openSource(target)).tables();

export const sqlSourceTables = async (target: SourceTarget, pageSize: number) => {
  if (target.kind === "files") {
    const { filesystemSource, localDirectory } = await import("datatap/filesystem");
    const files = filesystemSource({ storage: localDirectory(target.directory) });

    return {
      customers: files.files("customers", {
        prefix: "customers",
        write: "replace",
        primaryKey: "id",
        csv: { numbers: ["id"] },
      }),
      orders: files.files("orders", {
        prefix: "orders-",
        write: "merge",
        primaryKey: "id",
        csv: { numbers: ["id", "customer_id", "total_cents"] },
      }),
      events: files.files("events", {
        prefix: "events",
        write: "merge",
        primaryKey: "id",
      }),
    };
  }

  const source = await openSource(target);

  if (options.changes) {
    if (target.kind === "mysql") {
      const { mysqlSource } = await import("datatap/mysql");

      return {
        events: undefined,
        customers: source.table("customers", { write: "replace", primaryKey: "id", pageSize }),
        orders: mysqlSource({ uri: target.url, database: target.database }).changes("orders", {
          primaryKey: "id",
          pageSize,
        }),
      };
    }

    if (target.kind === "duckdb") {
      const { duckdbSource } = await import("datatap/duckdb");

      return {
        events: undefined,
        customers: source.table("customers", { write: "replace", primaryKey: "id", pageSize }),
        orders: duckdbSource({ path: target.path }).changes("orders", {
          primaryKey: "id",
          pageSize,
        }),
      };
    }

    if (target.kind !== "postgres") {
      throw new TypeError(
        "--changes follows --source-postgres, --source-mysql or a DuckLake --source-duckdb",
      );
    }

    const { postgresSource } = await import("datatap/postgres");

    return {
      events: undefined,
      customers: source.table("customers", { write: "replace", primaryKey: "id", pageSize }),
      orders: postgresSource({
        connectionString: target.url,
        schema: target.schema,
      }).changes("orders", {
        primaryKey: "id",
        publication: target.schema,
        slot: target.schema,
        pageSize,
      }),
    };
  }

  return {
    events: undefined,
    customers: source.table("customers", { write: "replace", primaryKey: "id", pageSize }),
    orders: source.table("orders", {
      write: "merge",
      primaryKey: "id",
      cursor: { field: "updated_at", start: new Date(START).toISOString() },
      pageSize,
    }),
  };
};

import { DatabaseSync } from "node:sqlite";

import { options } from "../options.ts";
import { quoted as mysqlQuoted, withConnection } from "../mysql/target.ts";
import { quoted as clickhouseQuoted, select } from "../clickhouse/query.ts";
import { clickhouseTarget, databaseUrl } from "../clickhouse/target.ts";
import { isString, read } from "../read.ts";

const ACTIONS = ["drop-table", "drop-state", "create-table"] as const;

export type EditAction = (typeof ACTIONS)[number];

export const isEditAction = (value: string | undefined): value is EditAction =>
  ACTIONS.some((action) => action === value);

interface Edit {
  readonly dropTable: (table: string) => Promise<void>;
  readonly dropState: (table: string) => Promise<void>;
  readonly createTable: (table: string) => Promise<void>;
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

const sqliteEdit = (path: string): Edit => {
  const run = (sql: string, ...parameters: ReadonlyArray<string>) => {
    const database = new DatabaseSync(path);

    try {
      database.prepare(sql).run(...parameters);
    } finally {
      database.close();
    }

    return Promise.resolve();
  };

  return {
    dropTable: (table) => run(`DROP TABLE ${quoted(table)}`),
    dropState: (table) => run("DELETE FROM _datatap_state WHERE table_name = ?", table),
    createTable: (table) => run(`CREATE TABLE ${quoted(table)} (id INTEGER)`),
  };
};

const postgresEdit = async (url: string, schema: string): Promise<Edit> => {
  const { Pool } = await import("pg");
  const run = async (sql: string, parameters: ReadonlyArray<string> = []) => {
    const pool = new Pool({ connectionString: url });

    try {
      await pool.query(sql, [...parameters]);
    } finally {
      await pool.end();
    }
  };

  return {
    dropTable: (table) => run(`DROP TABLE ${quoted(schema)}.${quoted(table)}`),
    dropState: (table) =>
      run(`DELETE FROM ${quoted(schema)}._datatap_state WHERE table_name = $1`, [table]),
    createTable: (table) => run(`CREATE TABLE ${quoted(schema)}.${quoted(table)} (id bigint)`),
  };
};

const duckdbEdit = async (path: string): Promise<Edit> => {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const run = async (sql: string) => {
    const instance = await DuckDBInstance.create(path);
    const connection = await instance.connect();

    try {
      await connection.run(sql);
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  };

  return {
    dropTable: (table) => run(`DROP TABLE ${quoted(table)}`),
    dropState: (table) =>
      run(`DELETE FROM _datatap_state WHERE table_name = '${table.replaceAll("'", "''")}'`),
    createTable: (table) => run(`CREATE TABLE ${quoted(table)} (id BIGINT)`),
  };
};

const mysqlEdit = (url: string, database: string): Edit => {
  const run = (sql: string, parameters: ReadonlyArray<string> = []) =>
    withConnection(url, async (connection) => {
      await connection.query(sql, [...parameters]);
    });

  return {
    dropTable: (table) => run(`DROP TABLE ${mysqlQuoted(database)}.${mysqlQuoted(table)}`),
    dropState: (table) =>
      run(`DELETE FROM ${mysqlQuoted(database)}._datatap_state WHERE table_name = ?`, [table]),
    createTable: (table) =>
      run(`CREATE TABLE ${mysqlQuoted(database)}.${mysqlQuoted(table)} (id BIGINT)`),
  };
};

const clickhouseEdit = async (target: { url: string; database: string }): Promise<Edit> => {
  const { createClient } = await import("@clickhouse/client");
  const run = async <Result>(
    work: (client: ReturnType<typeof createClient>) => Promise<Result>,
  ) => {
    const client = createClient({ url: databaseUrl(target) });

    try {
      return await work(client);
    } finally {
      await client.close();
    }
  };
  const command = (query: string) =>
    run(async (client) => {
      await client.command({ query });
    });

  return {
    dropTable: (table) => command(`DROP TABLE ${clickhouseQuoted(table)} SYNC`),
    dropState: (table) =>
      run(async (client) => {
        const markers = await select(
          client,
          "SELECT name FROM system.tables WHERE database = currentDatabase() AND startsWith(name, {prefix:String})",
          { prefix: `_datatap_state__${table}__v` },
        );

        for (const marker of markers) {
          await client.command({
            query: `DROP TABLE ${clickhouseQuoted(read(isString, marker, "name") ?? "")} SYNC`,
          });
        }
      }),
    createTable: (table) =>
      command(
        `CREATE TABLE ${clickhouseQuoted(table)} (id Nullable(Int64)) ENGINE = MergeTree ORDER BY tuple()`,
      ),
  };
};

const editOf = async (): Promise<Edit | undefined> => {
  if (options.sqlite !== undefined) {
    return sqliteEdit(options.sqlite);
  }

  if (options.postgres !== undefined) {
    return postgresEdit(options.postgres, options.schema);
  }

  if (options.duckdb !== undefined) {
    return duckdbEdit(options.duckdb);
  }

  if (options.mysql !== undefined) {
    return mysqlEdit(options.mysql, options.database);
  }

  const clickhouse = clickhouseTarget(options);

  return clickhouse === undefined ? undefined : clickhouseEdit(clickhouse);
};

export const edit = async (action: EditAction, table: string) => {
  const destination = await editOf();

  if (destination === undefined) {
    console.error(
      "Usage: edit drop-table|drop-state|create-table TABLE (--sqlite FILE | --postgres URL [--schema NAME] | --duckdb FILE | --mysql URL [--database NAME] | --clickhouse URL [--database NAME])",
    );
    process.exit(2);
  }

  if (action === "drop-table") {
    await destination.dropTable(table);
  } else if (action === "drop-state") {
    await destination.dropState(table);
  } else {
    await destination.createTable(table);
  }

  console.log(`${action} ${table}`);
};

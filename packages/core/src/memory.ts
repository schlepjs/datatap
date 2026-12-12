import type { Destination, DestinationTransaction, Row, SchemaChange } from "./destination.ts";
import { primaryKeyOf } from "./engine/fingerprint.ts";
import type { TableSchema } from "./schema/types.ts";

interface StoredTable {
  readonly schema: TableSchema;
  readonly rows: ReadonlyArray<Row>;
}

interface Snapshot {
  readonly tables: ReadonlyMap<string, StoredTable>;
  readonly states: ReadonlyMap<string, string>;
}

export interface MemoryDestination extends Destination {
  readonly tables: () => ReadonlyArray<TableSchema>;
  readonly rows: (table: string) => ReadonlyArray<Row>;
}

const applyChange = (tables: Map<string, StoredTable>, change: SchemaChange) => {
  if (change.kind === "create-table" && tables.has(change.table.name)) {
    throw new Error(`Table "${change.table.name}" already exists.`);
  }

  const rows = tables.get(change.table.name)?.rows ?? [];

  tables.set(change.table.name, { schema: change.table, rows });
};

const requireTable = (tables: ReadonlyMap<string, StoredTable>, name: string) => {
  const table = tables.get(name);

  if (table === undefined) {
    throw new Error(`Table "${name}" does not exist.`);
  }

  return table;
};

interface WorkingTable {
  readonly rows: Array<Row>;
  positions: Map<string, number> | undefined;
}

export const memory = (): MemoryDestination => {
  let committed: Snapshot = { tables: new Map(), states: new Map() };
  let open = false;

  const begin = (): DestinationTransaction => {
    if (open) {
      throw new Error("The memory destination supports one open transaction at a time.");
    }

    open = true;

    const tables = new Map(committed.tables);
    const states = new Map(committed.states);
    const working = new Map<string, WorkingTable>();
    const finish = () => {
      open = false;
    };

    const workingTable = (schema: TableSchema) => {
      const table = working.get(schema.name) ?? {
        rows: [...requireTable(tables, schema.name).rows],
        positions: undefined,
      };

      working.set(schema.name, table);
      tables.set(schema.name, { schema, rows: table.rows });

      return table;
    };

    return {
      claim: async (table) => states.get(table),
      observe: async () => ({ kind: "in-state" }),
      hasRows: async () => false,
      applySchemaChanges: async (changes) => {
        for (const change of changes) {
          applyChange(tables, change);
        }
      },
      truncate: async (schema) => {
        const rows: Array<Row> = [];

        working.set(schema.name, { rows, positions: undefined });
        tables.set(schema.name, { schema: requireTable(tables, schema.name).schema, rows });
      },
      insert: async (schema, rows) => {
        const table = workingTable(schema);

        for (const row of rows) {
          table.positions?.set(primaryKeyOf(schema, row), table.rows.length);
          table.rows.push(row);
        }
      },
      upsert: async (schema, rows) => {
        const table = workingTable(schema);
        const positions =
          table.positions ??
          new Map(table.rows.map((row, position) => [primaryKeyOf(schema, row), position]));

        table.positions = positions;

        for (const row of rows) {
          const key = primaryKeyOf(schema, row);
          const position = positions.get(key);

          if (position === undefined) {
            positions.set(key, table.rows.length);
            table.rows.push(row);
          } else {
            table.rows[position] = row;
          }
        }
      },
      delete: async (schema, keys) => {
        const doomed = new Set(keys.map((key) => primaryKeyOf(schema, key)));
        const rows = workingTable(schema).rows.filter(
          (row) => !doomed.has(primaryKeyOf(schema, row)),
        );

        working.set(schema.name, { rows, positions: undefined });
        tables.set(schema.name, { schema, rows });
      },
      writeState: async (table, state) => {
        states.set(table, state);
      },
      commit: async () => {
        committed = { tables, states };
        finish();
      },
      rollback: async () => {
        finish();
      },
    };
  };

  return {
    name: "memory",
    connect: async () => ({
      readState: async (table) => committed.states.get(table),
      observe: async () => ({ kind: "in-state" }),
      begin: async () => begin(),
      close: async () => {},
    }),
    tables: () => [...committed.tables.values()].map(({ schema }) => schema),
    rows: (table) => {
      const stored = requireTable(committed.tables, table);

      return stored.rows.map((row) =>
        Object.fromEntries(stored.schema.columns.map(({ name }) => [name, row[name] ?? null])),
      );
    },
  };
};

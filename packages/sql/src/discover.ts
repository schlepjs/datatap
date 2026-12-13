import type { SqlTableOptions } from "./source.ts";

export interface DiscoveredTable {
  readonly name: string;
  readonly primaryKey: ReadonlyArray<string>;
  readonly columns: ReadonlyArray<{ readonly name: string; readonly nullable: boolean }>;
}

export interface CatalogColumn {
  readonly table: string;
  readonly column: string;
  readonly nullable: boolean;
  readonly keyPosition: number | undefined;
}

export const tablesOfColumns = (
  rows: ReadonlyArray<CatalogColumn>,
): ReadonlyArray<DiscoveredTable> => {
  const grouped = Map.groupBy(rows, ({ table }) => table);

  return [...grouped].map(([name, columns]) => ({
    name,
    primaryKey: columns
      .filter(({ keyPosition }) => keyPosition !== undefined)
      .toSorted((left, right) => (left.keyPosition ?? 0) - (right.keyPosition ?? 0))
      .map(({ column }) => column),
    columns: columns.map(({ column, nullable }) => ({ name: column, nullable })),
  }));
};

type Configure = (table: DiscoveredTable) => SqlTableOptions | false;

export type Discovery =
  | {
      readonly kind: "tables";
      readonly tables: ReadonlyArray<{
        readonly name: string;
        readonly options: SqlTableOptions;
      }>;
    }
  | {
      readonly kind: "invalid";
      readonly table: string;
      readonly message: string;
      readonly hint: string;
    };

export const editDistance = (first: string, second: string): number => {
  const left = first.split("");
  const right = second.split("");
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);

  for (const [row, a] of left.entries()) {
    const current = [row + 1];

    for (const [column, b] of right.entries()) {
      current.push(
        Math.min(
          (previous[column + 1] ?? 0) + 1,
          (current[column] ?? 0) + 1,
          (previous[column] ?? 0) + (a === b ? 0 : 1),
        ),
      );
    }

    previous = current;
  }

  return previous[right.length] ?? 0;
};

const nearest = (target: string, names: ReadonlyArray<string>) =>
  names.toSorted((left, right) => editDistance(target, left) - editDistance(target, right))[0];

const withDefaults = (
  table: DiscoveredTable,
  chosen: SqlTableOptions | undefined,
): SqlTableOptions => {
  const keyed = table.primaryKey.length > 0;

  if (chosen === undefined) {
    return keyed ? { primaryKey: table.primaryKey, write: "merge" } : { write: "replace" };
  }

  if (chosen.write === "merge") {
    return chosen;
  }

  if (!keyed) {
    return { ...chosen, write: chosen.write ?? "replace" };
  }

  const primaryKey = chosen.primaryKey ?? table.primaryKey;

  return chosen.write === undefined
    ? { ...chosen, write: "merge", primaryKey }
    : { ...chosen, write: chosen.write, primaryKey };
};

const invalidCursor = (table: DiscoveredTable, options: SqlTableOptions): Discovery | undefined => {
  const field = options.cursor?.field;

  if (field === undefined) {
    return undefined;
  }

  const column = table.columns.find(({ name }) => name === field);

  if (column === undefined) {
    const guess = nearest(
      field,
      table.columns.map(({ name }) => name),
    );

    return {
      kind: "invalid",
      table: table.name,
      message: `Table "${table.name}" has no column "${field}" to use as its cursor.`,
      hint:
        guess === undefined
          ? `Table "${table.name}" has no columns.`
          : `Did you mean "${guess}"? Or return false from configure to skip "${table.name}".`,
    };
  }

  return column.nullable
    ? {
        kind: "invalid",
        table: table.name,
        message: `Cursor column "${field}" of table "${table.name}" can be NULL, so rows with no value would never load incrementally.`,
        hint: `Make "${field}" NOT NULL, or leave the cursor off "${table.name}".`,
      }
    : undefined;
};

export const discover = (
  found: ReadonlyArray<DiscoveredTable>,
  configure: Configure | undefined,
): Discovery => {
  const tables: Array<{ name: string; options: SqlTableOptions }> = [];

  for (const table of found) {
    const chosen = configure?.(table);

    if (chosen === false) {
      continue;
    }

    const options = withDefaults(table, chosen);
    const invalid = invalidCursor(table, options);

    if (invalid !== undefined) {
      return invalid;
    }

    tables.push({ name: table.name, options });
  }

  return { kind: "tables", tables };
};

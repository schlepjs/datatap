import { Array as Arr, Result } from "effect";

import type { SchemaChange } from "../destination.ts";
import type { ColumnDrift, ObservedTable } from "../observed.ts";
import type { TableSchema } from "../schema/types.ts";

export type Plan =
  | { readonly kind: "create" }
  | { readonly kind: "adopt" }
  | { readonly kind: "sync"; readonly addBack: ReadonlyArray<string> }
  | { readonly kind: "recreate" }
  | { readonly kind: "fail"; readonly message: string; readonly hint: string };

export interface Facts {
  readonly table: string;
  readonly stored: TableSchema | undefined;
  readonly observed: ObservedTable;
  readonly hasRows: boolean;
  readonly emptiesTable: boolean;
}

export type Applicable =
  | { readonly kind: "apply"; readonly changes: ReadonlyArray<SchemaChange> }
  | { readonly kind: "vanished" }
  | { readonly kind: "fail"; readonly message: string; readonly hint: string };

const fail = (message: string, hint: string) => ({ kind: "fail", message, hint }) as const;

const quoted = (names: ReadonlyArray<string>) => names.map((name) => `"${name}"`).join(", ");

type Missing = Extract<ColumnDrift, { readonly kind: "missing" }>;
type WrongType = Exclude<ColumnDrift, Missing>;

const separate = (drift: ReadonlyArray<ColumnDrift>) =>
  Arr.partition(drift, (entry) =>
    entry.kind === "missing" ? Result.succeed<Missing>(entry) : Result.fail<WrongType>(entry),
  );

const wrongTypeFailure = (table: string, wrongTypes: ReadonlyArray<WrongType>) =>
  fail(
    wrongTypes
      .map(
        ({ column, found, needed }) =>
          `Column "${column}" of table "${table}" has type ${found}, but datatap needs ${needed}.`,
      )
      .join(" "),
    "Change the column back to the type datatap needs, or drop the table so the next run creates it again.",
  );

export const reconcile = ({ table, stored, observed, hasRows, emptiesTable }: Facts): Plan => {
  if (observed.kind === "in-state") {
    return { kind: "sync", addBack: [] };
  }

  if (observed.kind === "absent") {
    return stored === undefined ? { kind: "create" } : { kind: "recreate" };
  }

  if (stored === undefined) {
    return hasRows
      ? fail(
          `Table "${table}" already exists and holds rows, but datatap has no state for it, so datatap did not create it and will not write to it.`,
          "Drop the table so the next run creates it, or give the resource another table name.",
        )
      : { kind: "adopt" };
  }

  const [missing, wrongTypes] = separate(observed.drift);

  if (wrongTypes.length > 0) {
    return wrongTypeFailure(table, wrongTypes);
  }

  const addBack = missing.map(({ column }) => column);

  if (addBack.length === 0 || emptiesTable) {
    return { kind: "sync", addBack };
  }

  return fail(
    `Table "${table}" has lost the ${addBack.length === 1 ? "column" : "columns"} ${quoted(addBack)} that datatap recorded for it.`,
    "Run once with fullRefresh: true, which empties the table and adds the columns back, or drop the table so the next run loads it again from the beginning.",
  );
};

export const changedUnderneath = (
  plan: Plan,
  { dependsOnState, vouched }: { readonly dependsOnState: boolean; readonly vouched: boolean },
) => dependsOnState && vouched && plan.kind !== "sync";

const introducedBy = (change: SchemaChange) =>
  change.kind === "create-table" ? change.table.columns : change.columns;

export const applicable = (
  table: string,
  changes: ReadonlyArray<SchemaChange>,
  observed: ObservedTable,
): Applicable => {
  if (observed.kind === "in-state") {
    return { kind: "apply", changes };
  }

  if (observed.kind === "absent") {
    return changes.every(({ kind }) => kind === "create-table")
      ? { kind: "apply", changes }
      : { kind: "vanished" };
  }

  const introduced = new Set(
    changes.flatMap((change) => introducedBy(change).map(({ name }) => name)),
  );
  const [missingEntries, wrongTypes] = separate(observed.drift);
  const wrong = wrongTypes.filter(({ column }) => introduced.has(column));

  if (wrong.length > 0) {
    return wrongTypeFailure(table, wrong);
  }

  const missing = new Set(missingEntries.map(({ column }) => column));

  return {
    kind: "apply",
    changes: changes.flatMap((change) => {
      const columns = introducedBy(change).filter(({ name }) => missing.has(name));

      return columns.length === 0 ? [] : [{ kind: "add-columns", table: change.table, columns }];
    }),
  };
};

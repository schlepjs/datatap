import type { Destination } from "@datatap/core";
import { Schema } from "effect";

const ColumnType = Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"]);

const WriteDisposition = Schema.Literals(["append", "replace", "merge"]);

const Column = Schema.Struct({
  name: Schema.String,
  type: ColumnType,
  primaryKey: Schema.Boolean,
});

const Table = Schema.Struct({
  name: Schema.String,
  writeDisposition: WriteDisposition,
  columns: Schema.Array(Column),
});

const CursorState = Schema.Struct({
  field: Schema.String,
  value: Schema.Union([Schema.String, Schema.Finite]),
  boundary: Schema.Array(Schema.String),
});

const TableState = Schema.Struct({
  version: Schema.Literal(2),
  schema: Schema.optional(Table),
  cursor: Schema.optional(CursorState),
  progress: Schema.optional(
    Schema.Struct({
      loadId: Schema.String,
      position: Schema.String,
    }),
  ),
});

const StateJson = Schema.fromJsonString(TableState);

export type DecodedTableState = typeof TableState.Type;

export const readDecodedState = async (
  destination: Destination,
  table: string,
): Promise<DecodedTableState | undefined> => {
  const connection = await destination.connect();

  try {
    const raw = await connection.readState(table, new AbortController().signal);

    return raw === undefined ? undefined : Schema.decodeSync(StateJson)(raw);
  } finally {
    await connection.close();
  }
};

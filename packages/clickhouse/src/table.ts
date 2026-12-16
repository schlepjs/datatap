import { decodeOrFail, VERSION_COLUMN } from "@datatap/core/internal";
import { Effect, Schema } from "effect";

import type { Client } from "./client.ts";
import { isVersionedEngine } from "./engine.ts";
import { quoteIdentifier } from "./quoting.ts";

const LIST_COLUMNS =
  "SELECT name, type FROM system.columns WHERE database = currentDatabase() AND table = {name:String} ORDER BY position";

const LIST_ENGINES =
  "SELECT engine_full FROM system.tables WHERE database = currentDatabase() AND name IN ({stage:String}, {table:String})";

const Engines = Schema.Array(Schema.Struct({ engine_full: Schema.String }));

const Columns = Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String }));

const Floor = Schema.Tuple([Schema.Struct({ version: Schema.FiniteFromString })]);

const decodeColumns = decodeOrFail(Columns);

const decodeEngines = decodeOrFail(Engines);

const decodeFloor = decodeOrFail(Floor);

const hasVersion = (columns: ReadonlyArray<{ readonly name: string }>) =>
  columns.some(({ name }) => name === VERSION_COLUMN);

export const columnsOf = (client: Client, name: string) =>
  client.query(LIST_COLUMNS, { name }).pipe(Effect.flatMap(decodeColumns));

export const versionFloor = Effect.fnUntraced(function* (client: Client, table: string) {
  const columns = yield* columnsOf(client, table);

  if (!hasVersion(columns)) {
    return 0;
  }

  const rows = yield* client.query(
    `SELECT toString(max(${quoteIdentifier(VERSION_COLUMN)})) AS version FROM ${quoteIdentifier(table)}`,
  );
  const [{ version }] = yield* decodeFloor(rows);

  return version;
});

export const versionedEngines = Effect.fnUntraced(function* (
  client: Client,
  stage: string,
  table: string,
) {
  const rows = yield* client.query(LIST_ENGINES, { stage, table });
  const engines = yield* decodeEngines(rows);

  return engines.every(({ engine_full }) => isVersionedEngine(engine_full));
});

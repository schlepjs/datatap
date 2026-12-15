import { createClient } from "@clickhouse/client";
import type { ClickHouseClient } from "@clickhouse/client";

import { isString, read } from "../read.ts";
import { parseState } from "../report.ts";
import { keyedById, SNAPSHOT_TABLES } from "../rows/tables.ts";
import type { Snapshot, StoredState, TableStats } from "../report.ts";
import { quoted, select } from "./query.ts";
import { databaseUrl } from "./target.ts";
import type { ClickhouseTarget } from "./target.ts";

const STATE_PREFIX = "_datatap_state__";
const STAGE_PREFIX = "_datatap_stage__";

interface Marker {
  readonly version: number;
  readonly state: string;
  readonly pendingStage: string | undefined;
}

const markerOf = (table: string, name: string, comment: string): Marker | undefined => {
  const prefix = `${STATE_PREFIX}${table}__v`;
  const version = name.startsWith(prefix) ? /^[1-9]\d*$/.exec(name.slice(prefix.length)) : null;

  if (version === null) {
    return undefined;
  }

  const stored: unknown = JSON.parse(comment);
  const state = read(isString, stored, "state");

  return state === undefined
    ? undefined
    : {
        version: Number(version[0]),
        state,
        pendingStage: read(isString, stored, "pending", "stage"),
      };
};

const rowsIn = async (client: ClickHouseClient, table: string) =>
  Number(
    read(
      isString,
      (await select(client, `SELECT count() AS rows FROM ${quoted(table)}`))[0],
      "rows",
    ),
  );

const statsOf = async (
  client: ClickHouseClient,
  table: string,
  merges: boolean,
  pendingStage: string | undefined,
): Promise<TableStats> => {
  const source = `${quoted(table)}${merges ? " FINAL" : ""}`;
  const cursor = keyedById(table) ? "id" : "updated_at";
  const counted = (
    await select(
      client,
      `SELECT count() AS rows, uniqExact(id) AS distinct_ids, toString(max(${cursor})) AS max_cursor FROM ${source}`,
    )
  )[0];
  const loads = await select(
    client,
    `SELECT _datatap_load_id AS load_id, count() AS load_rows FROM ${source} GROUP BY load_id ORDER BY load_id`,
  );
  const physical = (await select(client, `SELECT count() AS rows FROM ${quoted(table)}`))[0];
  const maxCursor = read(isString, counted, "max_cursor");
  const loadIds = loads.map((row) => read(isString, row, "load_id") ?? null);

  return {
    rows: Number(read(isString, counted, "rows")),
    distinctIds: Number(read(isString, counted, "distinct_ids")),
    physicalRows: Number(read(isString, physical, "rows")),
    pendingRows: pendingStage === undefined ? 0 : await rowsIn(client, pendingStage),
    loadIds,
    loadRows: Object.fromEntries(
      loads.flatMap((row) => {
        const loadId = read(isString, row, "load_id");

        return loadId === undefined ? [] : [[loadId, Number(read(isString, row, "load_rows"))]];
      }),
    ),
    maxCursor:
      maxCursor === undefined || maxCursor === "" || maxCursor === "0"
        ? null
        : keyedById(table)
          ? Number(maxCursor)
          : maxCursor,
  };
};

const hasColumn = async (client: ClickHouseClient, table: string, column: string) =>
  (
    await select(
      client,
      "SELECT 1 AS present FROM system.columns WHERE database = currentDatabase() AND table = {table:String} AND name = {column:String}",
      { table, column },
    )
  ).length > 0;

const rowsAheadOfState = async (
  client: ClickHouseClient,
  table: string,
  merges: boolean,
  cursor: string | number | undefined,
) => {
  if (typeof cursor !== "string") {
    return 0;
  }

  const rows = await select(
    client,
    `SELECT count() AS ahead FROM ${quoted(table)}${merges ? " FINAL" : ""} WHERE parseDateTime64BestEffort(updated_at, 6, 'UTC') > parseDateTime64BestEffort({cursor:String}, 6, 'UTC')`,
    { cursor },
  );

  return Number(read(isString, rows[0], "ahead"));
};

export const snapshotClickhouse = async (target: ClickhouseTarget): Promise<Snapshot> => {
  const client = createClient({ url: databaseUrl(target) });

  try {
    const objects = (
      await select(
        client,
        "SELECT name, engine, comment FROM system.tables WHERE database = currentDatabase() ORDER BY name",
      )
    ).map((row) => ({
      name: read(isString, row, "name") ?? "",
      engine: read(isString, row, "engine") ?? "",
      comment: read(isString, row, "comment") ?? "",
    }));
    const byName = new Map(objects.map((object) => [object.name, object]));
    const markers = new Map(
      SNAPSHOT_TABLES.flatMap((table) => {
        const latest = objects
          .flatMap((object) => {
            const marker = markerOf(table, object.name, object.comment);

            return marker === undefined ? [] : [marker];
          })
          .toSorted((left, right) => right.version - left.version)[0];

        return latest === undefined ? [] : [[table, latest] as const];
      }),
    );
    const stages = objects.filter((object) => object.name.startsWith(STAGE_PREFIX));
    const merges = (table: string) => byName.get(table)?.engine.startsWith("Replacing") === true;
    const tables: Record<string, TableStats | "missing"> = {};

    for (const table of SNAPSHOT_TABLES) {
      const pendingStage = markers.get(table)?.pendingStage;

      tables[table] = byName.has(table)
        ? await statsOf(
            client,
            table,
            merges(table),
            pendingStage !== undefined && byName.has(pendingStage) ? pendingStage : undefined,
          )
        : "missing";
    }

    const states: Record<string, ReturnType<typeof parseState>> = Object.fromEntries(
      [...markers].map(([table, marker]) => [table, parseState(marker.state)]),
    );
    const known = new Set([
      ...SNAPSHOT_TABLES,
      ...objects.filter((object) => object.name.startsWith(STATE_PREFIX)).map(({ name }) => name),
      ...stages.map(({ name }) => name),
    ]);
    const strays = [
      ...stages.map(({ name }) => `stage:${name}`),
      ...[...markers].flatMap(([table, marker]) =>
        marker.pendingStage !== undefined && byName.has(marker.pendingStage)
          ? [`pending:${table}`]
          : [],
      ),
      ...objects.filter(({ name }) => !known.has(name)).map(({ name }) => `unknown:${name}`),
    ];

    for (const table of SNAPSHOT_TABLES) {
      const stats = tables[table];
      const stored = states[table];

      if (stats === undefined || stats === "missing") {
        continue;
      }

      if (stored === undefined && stats.rows > 0) {
        strays.push(`rows-without-state:${table}:${stats.rows}`);
      }

      if (
        stored?.cursor?.field === "updated_at" &&
        (await hasColumn(client, table, "updated_at"))
      ) {
        const ahead = await rowsAheadOfState(client, table, merges(table), stored.cursor.value);

        if (ahead > 0) {
          strays.push(`rows-ahead-of-state:${table}:${ahead}`);
        }
      }
    }

    const hasOrders = byName.has("orders");
    const orders = quoted("orders") + (merges("orders") ? " FINAL" : "");
    const notesParented =
      byName.has("notes") && (await hasColumn(client, "notes", "_customers_id"));
    const snapshot: Snapshot = {
      tables,
      refunded: hasOrders
        ? (await select(client, `SELECT id FROM ${orders} WHERE status = 'refunded' ORDER BY id`))
            .map((row) => Number(read(isString, row, "id")))
            .filter((id) => Number.isFinite(id))
        : [],
      orderIds: hasOrders
        ? (await select(client, `SELECT id FROM ${orders} ORDER BY id`))
            .map((row) => Number(read(isString, row, "id")))
            .filter((id) => Number.isFinite(id))
        : [],
      sample: hasOrders
        ? (
            await select(
              client,
              `SELECT concat(toString(id), ' ', status, ' ', updated_at) AS line FROM ${orders} ORDER BY id LIMIT 3`,
            )
          ).map((row) => String(read(isString, row, "line")))
        : [],
      misparented: byName.has("notes")
        ? Number(
            read(
              isString,
              (
                await select(
                  client,
                  notesParented
                    ? `SELECT count() AS n FROM ${quoted("notes")}${merges("notes") ? " FINAL" : ""} WHERE ifNull(_customers_id, -1) != intDiv(id, 100)`
                    : `SELECT count() AS n FROM ${quoted("notes")}`,
                )
              )[0],
              "n",
            ),
          )
        : 0,
      state: markers.size === 0 ? "missing" : (states satisfies StoredState),
      strays,
    };

    return snapshot;
  } finally {
    await client.close();
  }
};

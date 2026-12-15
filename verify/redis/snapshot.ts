import { parseState } from "../report.ts";
import { SNAPSHOT_TABLES } from "../rows/tables.ts";
import type { Snapshot, StoredState } from "../report.ts";
import { idsOf, statsOf, toStoredRow } from "../rows/stored.ts";
import type { StoredRow } from "../rows/stored.ts";
import { openClient } from "./target.ts";
import type { RedisTarget } from "./target.ts";

export const snapshotRedis = async ({ url, keyPrefix }: RedisTarget): Promise<Snapshot> => {
  const client = await openClient(url).connect();
  const internal = `${keyPrefix}:_datatap:`;

  try {
    const stored = await Promise.all(
      SNAPSHOT_TABLES.map(async (table) => {
        const [state, keys] = await Promise.all([
          client.hGet(`${internal}state:${table}`, "state"),
          client.zRange(`${internal}keys:${table}`, 0, -1),
        ]);
        const values = keys.length === 0 ? [] : await client.mGet(keys);

        return { table, state, keys, values };
      }),
    );
    const rows = new Map<string, ReadonlyArray<StoredRow>>(
      stored
        .filter(({ state, keys }) => state !== null || keys.length > 0)
        .map(({ table, values }) => [
          table,
          values
            .flatMap((value) => (value === null ? [] : [toStoredRow(JSON.parse(value))]))
            .toSorted((left, right) => (left.loadId ?? "").localeCompare(right.loadId ?? "")),
        ]),
    );
    const states: StoredState = Object.fromEntries(
      stored.flatMap(({ table, state }) => (state === null ? [] : [[table, parseState(state)]])),
    );
    const indexed = new Set(stored.flatMap(({ keys }) => keys));
    const existing = await client.keys(`${keyPrefix}:*`);
    const stages = await Promise.all(
      existing
        .filter((key) => key.startsWith(`${internal}stage:`))
        .map(async (key) => {
          const transaction = key.slice(internal.length + "stage:".length);

          return (await client.pTTL(key)) > 0
            ? `stage:${transaction}`
            : `immortal-stage:${transaction}`;
        }),
    );
    const orders = rows.get("orders") ?? [];

    return {
      tables: Object.fromEntries(
        SNAPSHOT_TABLES.map((table) => {
          const tableRows = rows.get(table);

          return [table, tableRows === undefined ? "missing" : statsOf(table, tableRows)];
        }),
      ),
      refunded: idsOf(orders.filter((row) => row.status === "refunded")),
      orderIds: idsOf(orders),
      sample: idsOf(orders)
        .slice(0, 3)
        .map((id) => {
          const row = orders.find((candidate) => candidate.id === id);

          return `${id} ${String(row?.status)} ${String(row?.updatedAt)}`;
        }),
      misparented: (rows.get("notes") ?? []).filter(
        (row) => row.id === undefined || row.customersId !== Math.trunc(row.id / 100),
      ).length,
      state: Object.keys(states).length === 0 ? "missing" : states,
      strays: [
        ...stages,
        ...existing
          .filter((key) => !key.startsWith(internal) && !indexed.has(key))
          .map((key) => `unindexed:${key}`),
        ...stored.flatMap(({ keys, values }) =>
          keys.filter((_key, index) => values[index] === null).map((key) => `missing:${key}`),
        ),
      ].toSorted(),
    };
  } finally {
    await client.close();
  }
};

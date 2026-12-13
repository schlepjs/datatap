import { datatap, memory } from "@datatap/core";
import { Option, Schema } from "effect";

import type { DiscoveryScenario } from "./scenarios.ts";
import type { SourceDiscoveredTable, SourceHarness } from "./harness.ts";
import { BASE_SECONDS, isoMicros, storedRows } from "./support.ts";
import type { SourceColumn } from "./values.ts";

const KEYED: ReadonlyArray<SourceColumn> = [
  { name: "k0", type: "int64", notNull: true },
  { name: "k1", type: "text", notNull: true },
  { name: "ts", type: "timestamp", notNull: true },
  { name: "note", type: "text" },
];

const OTHER: ReadonlyArray<SourceColumn> = [
  { name: "id", type: "int64", notNull: true },
  { name: "label", type: "text" },
];

const KEYS = { none: [], single: ["k0"], composite: ["k1", "k0"] } as const;

const row = (id: number, second: number) => ({
  k0: BigInt(id),
  k1: `key-${id}`,
  ts: isoMicros(BASE_SECONDS + second, 0),
  note: null,
});

const Rejection = Schema.Struct({
  _tag: Schema.String,
  kind: Schema.String,
  message: Schema.String,
  hint: Schema.UndefinedOr(Schema.String),
});

const rejection = (attempt: Promise<unknown>) =>
  attempt.then(
    () => undefined,
    (error: unknown) => {
      const decoded = Schema.decodeUnknownOption(Rejection)(error);

      return Option.isSome(decoded)
        ? {
            tag: decoded.value._tag,
            kind: decoded.value.kind,
            mentions: (parts: ReadonlyArray<string>) =>
              parts.map((part) =>
                `${decoded.value.message} ${decoded.value.hint ?? ""}`.includes(part),
              ),
          }
        : undefined;
    },
  );

const incrementalLoad = async (harness: SourceHarness, fresh: ReadonlyArray<number>) => {
  const resources = await harness.source.tables({
    configure: (table) => (table.name === "keyed" ? { cursor: { field: "ts" } } : {}),
  });
  const tap = datatap({ destination: memory(), batchSize: 2 });

  await tap.run(resources);
  await harness.replaceRows(
    "keyed",
    fresh.map((id) => row(id, 100 + id)),
  );

  const [keyed] = (await tap.run(resources)).resources;

  return keyed?.status === "loaded" ? keyed.rowCount : undefined;
};

export const checkDiscovery = async (
  harness: SourceHarness,
  scenario: typeof DiscoveryScenario.Type,
) => {
  const ids = [...new Set(scenario.ids)];
  const fresh = [...new Set(scenario.fresh)];
  const key = KEYS[scenario.shape];
  const seen: Array<SourceDiscoveredTable> = [];
  const destination = memory();
  const tap = datatap({ destination, batchSize: 2 });

  await harness.createTable("keyed", KEYED, key);
  await harness.createTable("other", OTHER, ["id"]);
  await harness.insertRows(
    "keyed",
    ids.map((id) => row(id, id)),
  );

  const resources = await harness.source.tables({
    configure: (table) => {
      seen.push(table);

      return table.name === "keyed" ? { pageSize: scenario.pageSize } : {};
    },
  });

  await tap.run(resources);
  await tap.run(resources);

  const skipped = await harness.source.tables({
    configure: (table) => (table.name === "other" ? false : {}),
  });
  const missing = await rejection(
    harness.source.tables({
      configure: (table) => (table.name === "keyed" ? { cursor: { field: "tss" } } : {}),
    }),
  );
  const nullable = await rejection(
    harness.source.tables({
      configure: (table) => (table.name === "keyed" ? { cursor: { field: "note" } } : {}),
    }),
  );
  const loaded = key.length > 0 ? await incrementalLoad(harness, fresh) : undefined;

  return {
    actual: {
      seen: seen.toSorted((left, right) => left.name.localeCompare(right.name)),
      names: resources.map(({ name }) => name).toSorted(),
      stored: storedRows(destination, "keyed").length,
      skipped: skipped.map(({ name }) => name),
      missing: {
        tag: missing?.tag,
        kind: missing?.kind,
        mentions: missing?.mentions(["keyed", "tss", '"ts"']),
      },
      nullable: {
        tag: nullable?.tag,
        kind: nullable?.kind,
        mentions: nullable?.mentions(["keyed", "note", "NOT NULL"]),
      },
      loaded,
    },
    expected: {
      seen: [
        {
          name: "keyed",
          primaryKey: key,
          columns: KEYED.map(({ name }) => ({ name, nullable: name === "note" })),
        },
        {
          name: "other",
          primaryKey: ["id"],
          columns: OTHER.map(({ name }) => ({ name, nullable: name === "label" })),
        },
      ],
      names: ["keyed", "other"],
      stored: ids.length,
      skipped: ["keyed"],
      missing: { tag: "SqlReadError", kind: "data", mentions: [true, true, true] },
      nullable: { tag: "SqlReadError", kind: "data", mentions: [true, true, true] },
      loaded: key.length === 0 ? undefined : fresh.length,
    },
  };
};

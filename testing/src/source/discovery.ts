import { datatap, memory } from "@datatap/core";
import { Option, Schema } from "effect";

import type { DiscoveryScenario } from "./scenarios.ts";
import type { SourceDiscoveredTable, SourceHarness } from "./harness.ts";
import { BASE_SECONDS, asBigInt, isoMicros, storedRows } from "./support.ts";
import type { SourceColumn } from "./values.ts";

const keyedColumns = (
  notNull: typeof DiscoveryScenario.Type.notNull,
  key: ReadonlyArray<string>,
): ReadonlyArray<SourceColumn> => [
  { name: "k0", type: "int64", notNull: notNull.k0 || key.includes("k0") },
  { name: "k1", type: "text", notNull: notNull.k1 || key.includes("k1") },
  { name: "ts", type: "timestamp", notNull: true },
  { name: "note", type: "text", notNull: notNull.note },
];

const otherColumns = (
  notNull: typeof DiscoveryScenario.Type.notNull,
): ReadonlyArray<SourceColumn> => [
  { name: "id", type: "int64", notNull: true },
  { name: "label", type: "text", notNull: notNull.label },
];

const KEYS = { none: [], single: ["k0"], composite: ["k1", "k0"] } as const;

const row = (id: number, second: number) => ({
  k0: BigInt(id),
  k1: `key-${id}`,
  ts: isoMicros(BASE_SECONDS + second, 0),
  note: `note-${id}`,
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
  const destination = memory();
  const tap = datatap({ destination, batchSize: 2 });

  await tap.run(resources);
  await harness.replaceRows(
    "keyed",
    fresh.map((id) => row(id, 100 + id)),
  );

  const [keyed] = (await tap.run(resources)).resources;

  return {
    rowCount: keyed?.status === "loaded" ? keyed.rowCount : undefined,
    stored: storedRows(destination, "keyed")
      .map(({ k0 }) => asBigInt(k0))
      .toSorted((left, right) => Number((left ?? 0n) - (right ?? 0n))),
  };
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

  const keyed = keyedColumns(scenario.notNull, key);
  const other = otherColumns(scenario.notNull);
  const nullableColumn = keyed.find(({ notNull }) => notNull !== true)?.name;

  await harness.createTable("keyed", keyed, key);
  await harness.createTable("other", other, ["id"]);
  await harness.createTable("_datatap_hidden", other, ["id"]);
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
  const nullable =
    nullableColumn === undefined
      ? undefined
      : await rejection(
          harness.source.tables({
            configure: (table) =>
              table.name === "keyed" ? { cursor: { field: nullableColumn } } : {},
          }),
        );
  const loaded = await incrementalLoad(harness, fresh);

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
        mentions: nullable?.mentions(["keyed", nullableColumn ?? "", "NOT NULL"]),
      },
      loaded,
    },
    expected: {
      seen: [
        {
          name: "keyed",
          primaryKey: key,
          columns: keyed.map(({ name, notNull }) => ({ name, nullable: notNull !== true })),
        },
        {
          name: "other",
          primaryKey: ["id"],
          columns: other.map(({ name, notNull }) => ({ name, nullable: notNull !== true })),
        },
      ],
      names: ["keyed", "other"],
      stored: ids.length,
      skipped: ["keyed"],
      missing: { tag: "SqlReadError", kind: "data", mentions: [true, true, true] },
      nullable:
        nullableColumn === undefined
          ? { tag: undefined, kind: undefined, mentions: undefined }
          : { tag: "SqlReadError", kind: "data", mentions: [true, true, true] },
      loaded: {
        rowCount: fresh.length,
        stored: [...ids, ...fresh].toSorted((left, right) => left - right).map(BigInt),
      },
    },
  };
};

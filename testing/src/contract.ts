import { datatap, resource } from "@datatap/core";
import type { Row } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import {
  AdversarialText,
  AppendOnlyScenario,
  DeleteScenario,
  Int64,
  MergeScenario,
  SpelledKeyScenario,
  toInt64,
} from "./arbitraries.test-utils.ts";
import { runDifferential } from "./differential.ts";
import { describeDriftCases } from "./drift.ts";
import { withHarness } from "./harness.ts";
import type { DestinationContract, DestinationHarness, TimestampColumnReading } from "./harness.ts";
import { readDecodedState } from "./state.ts";
import { describeEdgeMoment, describeValidMoment, EdgeMoment, ValidMoment } from "./timestamps.ts";

const FIRST_INSTANT_SECONDS = 1_767_276_002;

const LOAD_ID = "_datatap_load_id";

const stripLoadId = (row: Row): Row =>
  Object.fromEntries(Object.entries(row).filter(([key]) => key !== LOAD_ID));

const toBigInt = (value: Row[string] | undefined): Row[string] => {
  if (value === undefined) {
    return null;
  }

  return typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : value;
};

const sortByBigIntKey = (rows: ReadonlyArray<Row>, key: string) =>
  rows.toSorted((left, right) => {
    const leftValue = left[key];
    const rightValue = right[key];

    if (typeof leftValue === "bigint" && typeof rightValue === "bigint") {
      return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
    }

    return 0;
  });

const checkMergeInt64 = async (harness: DestinationHarness, ids: ReadonlyArray<bigint>) => {
  const tap = datatap({ destination: harness.destination });
  const accounts = resource("accounts", {
    write: "merge",
    primaryKey: "id",
    load: () => ids.map((id, version) => ({ id, version })),
  });
  const marker = resource("marker", { load: () => [{ id: 1 }] });

  await tap.run([accounts, marker]);
  await tap.run(accounts);

  const stored = sortByBigIntKey(
    (await harness.readRows("accounts")).map((row): Row => {
      const clean = stripLoadId(row);

      return { id: toBigInt(clean["id"]), version: toBigInt(clean["version"]) };
    }),
    "id",
  );
  const states =
    harness.readStateTables === undefined
      ? ["accounts", "marker"]
      : (await harness.readStateTables()).toSorted();
  const lastVersion = new Map(ids.map((id, version) => [id, BigInt(version)]));

  return {
    actual: { stored, states },
    expected: {
      stored: [...lastVersion]
        .toSorted(([left], [right]) => (left < right ? -1 : 1))
        .map(([id, version]) => ({ id, version })),
      states: ["accounts", "marker"],
    },
  };
};

const checkDeletes = async (harness: DestinationHarness, scenario: typeof DeleteScenario.Type) => {
  const tap = datatap({ destination: harness.destination, batchSize: scenario.batchSize });
  const model = new Map<number, number>();
  const counts: Array<{ readonly rowCount: number; readonly deletedCount: number }> = [];
  const expectedCounts: Array<{ readonly rowCount: number; readonly deletedCount: number }> = [];
  let version = 0;

  for (const operations of scenario.runs) {
    const records = operations.map(({ id, deleted }) => ({ id, deleted, version: version++ }));
    const result = await tap.run(
      resource("items", {
        write: "merge",
        primaryKey: "id",
        deleted: (record: { readonly deleted: boolean }) => record.deleted,
        load: () => records,
      }),
    );
    const [outcome] = result.resources;

    for (const record of records) {
      if (record.deleted) {
        model.delete(record.id);
      } else {
        model.set(record.id, record.version);
      }
    }

    counts.push({ rowCount: outcome?.rowCount ?? -1, deletedCount: outcome?.deletedCount ?? -1 });
    expectedCounts.push({
      rowCount: records.filter(({ deleted }) => !deleted).length,
      deletedCount: records.filter(({ deleted }) => deleted).length,
    });
  }

  const state = await readDecodedState(harness.destination, "items");
  const stored = state?.schema === undefined ? [] : await harness.readRows("items");

  return {
    actual: {
      counts,
      stored: stored
        .map((row) => ({ id: Number(row["id"]), version: Number(row["version"]) }))
        .toSorted((left, right) => left.id - right.id),
    },
    expected: {
      counts: expectedCounts,
      stored: [...model]
        .map(([id, kept]) => ({ id, version: kept }))
        .toSorted((left, right) => left.id - right.id),
    },
  };
};

const checkSpelledKeys = async (
  harness: DestinationHarness,
  scenario: typeof SpelledKeyScenario.Type,
  supportsDelete: boolean,
) => {
  const tap = datatap({ destination: harness.destination, batchSize: scenario.batchSize });
  const model = new Map<number | string, number>();
  let version = 0;

  for (const [run, operations] of scenario.runs.entries()) {
    const seed =
      scenario.textKey && run === 0
        ? [{ instant: -1, at: "not a timestamp", deleted: false, version: version++ }]
        : [];
    const spellings = operations.map(({ instant, offsetMinutes, deleted }) => ({
      instant,
      at: describeValidMoment({
        seconds: FIRST_INSTANT_SECONDS + instant,
        micros: 1,
        nanos: 0,
        offsetMinutes,
        digits: 6,
        separator: "T",
        zulu: "Z",
      }).text,
      deleted: supportsDelete && deleted,
      version: version++,
    }));
    const records = [...seed, ...spellings];

    const spelled = { write: "merge", primaryKey: "at", load: () => records } as const;

    await tap.run(
      supportsDelete
        ? resource("spelled", {
            ...spelled,
            deleted: (record: { readonly deleted: boolean }) => record.deleted,
          })
        : resource("spelled", spelled),
    );

    for (const record of records) {
      const key = scenario.textKey ? record.at : record.instant;

      if (record.deleted) {
        model.delete(key);
      } else {
        model.set(key, record.version);
      }
    }
  }

  const state = await readDecodedState(harness.destination, "spelled");
  const stored = state?.schema === undefined ? [] : await harness.readRows("spelled");

  return {
    actual: stored.map((row) => Number(row["version"])).toSorted((left, right) => left - right),
    expected: [...model.values()].toSorted((left, right) => left - right),
  };
};

const checkAppendInt64 = async (harness: DestinationHarness, ids: ReadonlyArray<bigint>) => {
  const tap = datatap({ destination: harness.destination });
  const accounts = resource("accounts", {
    load: () => ids.map((id, version) => ({ id, version })),
  });

  await tap.run(accounts);

  const stored = sortByBigIntKey(
    (await harness.readRows("accounts")).map((row): Row => {
      const clean = stripLoadId(row);

      return { id: toBigInt(clean["id"]), version: toBigInt(clean["version"]) };
    }),
    "version",
  );

  return {
    actual: { stored },
    expected: { stored: ids.map((id, version) => ({ id, version: BigInt(version) })) },
  };
};

const checkTimestampColumn = async (
  harness: DestinationHarness,
  table: string,
  column: string,
): Promise<TimestampColumnReading | undefined> => {
  if (harness.readTimestampColumn !== undefined) {
    return harness.readTimestampColumn(table, column);
  }

  return undefined;
};

const sortBigIntStrings = (values: ReadonlyArray<string | null>) =>
  values
    .filter((value): value is string => value !== null)
    .toSorted((left, right) => {
      const leftMicros = BigInt(left);
      const rightMicros = BigInt(right);

      return leftMicros < rightMicros ? -1 : leftMicros > rightMicros ? 1 : 0;
    });

export const describeDestinationContract = (contract: DestinationContract) => {
  const differentialRuns = contract.runs?.differential ?? 30;
  const textRuns = contract.runs?.text ?? 40;
  const int64Runs = contract.runs?.int64 ?? 40;
  const timestampRuns = contract.runs?.timestamp ?? 60;
  const scenarioSchema = contract.supportsMerge ? MergeScenario : AppendOnlyScenario;

  describe(`${contract.name} destination contract`, () => {
    if (contract.supportsDrift === true) {
      describeDriftCases(contract, contract.runs?.drift ?? 20);
    }

    it.effect.prop(
      "matches memory() across writes, incremental cursors, schema evolution, full refresh and failed reruns",
      [scenarioSchema],
      ([scenario]) =>
        withHarness(contract.create, async (harness) => {
          const result = await runDifferential(
            harness.destination,
            harness.readRows,
            scenario,
            contract.rowIdentity,
          );

          expect(result.actual).toStrictEqual(result.expected);
        }),
      { arbitrary: { runs: differentialRuns, size: 30 } },
    );

    if (contract.supportsDelete === true) {
      it.effect.prop(
        "leaves exactly the rows a fold of live and deleted records with the last operation per key winning",
        [DeleteScenario],
        ([scenario]) =>
          withHarness(contract.create, async (harness) => {
            const result = await checkDeletes(harness, scenario);

            expect(result.actual).toStrictEqual(result.expected);
          }),
        { arbitrary: { runs: differentialRuns, size: 30 } },
      );
    }

    if (contract.supportsMerge) {
      it.effect.prop(
        "treats two spellings of one instant as one timestamp key and as two text keys",
        [SpelledKeyScenario],
        ([scenario]) =>
          withHarness(contract.create, async (harness) => {
            const result = await checkSpelledKeys(
              harness,
              scenario,
              contract.supportsDelete === true,
            );

            expect(result.actual).toStrictEqual(result.expected);
          }),
        { arbitrary: { runs: differentialRuns, size: 30 } },
      );
    }

    it.effect.prop(
      "round-trips adversarial text, quotes, placeholders, escapes and Unicode verbatim",
      [Schema.Array(AdversarialText).check(Schema.isMinLength(1), Schema.isMaxLength(6))],
      ([texts]) =>
        withHarness(contract.create, async (harness) => {
          const entries = ["", ...texts];

          await datatap({ destination: harness.destination }).run(
            resource("notes", {
              load: () => entries.map((text, id) => ({ id, text })),
            }),
          );

          const stored = sortByBigIntKey(
            (await harness.readRows("notes")).map((row): Row => {
              const clean = stripLoadId(row);

              return { id: toBigInt(clean["id"]), text: clean["text"] ?? null };
            }),
            "id",
          );

          expect(stored).toStrictEqual(entries.map((text, id) => ({ id: BigInt(id), text })));
        }),
      { arbitrary: { runs: textRuns, size: 30 } },
    );

    it.effect.prop(
      "preserves 64-bit integers near ±2^63",
      [Schema.Array(Int64).check(Schema.isMinLength(1), Schema.isMaxLength(5))],
      ([keys]) =>
        withHarness(contract.create, async (harness) => {
          const ids = keys.map(toInt64);
          const result = contract.supportsMerge
            ? await checkMergeInt64(harness, ids)
            : await checkAppendInt64(harness, ids);

          expect(result.actual).toStrictEqual(result.expected);
        }),
      { arbitrary: { runs: int64Runs, size: 30 } },
    );

    it.effect.prop(
      "handles timestamp calendar bounds, offsets, case, fractional precision and missing values",
      [EdgeMoment],
      ([edge]) =>
        withHarness(contract.create, async (harness) => {
          const info = describeEdgeMoment(edge);

          await datatap({ destination: harness.destination }).run(
            resource("events", { load: () => [{ id: 1, at: info.text }, { id: 2 }] }),
          );

          const reading = await checkTimestampColumn(harness, "events", "at");
          const state = await readDecodedState(harness.destination, "events");
          const columnType = state?.schema?.columns.find(({ name }) => name === "at")?.type;

          expect(
            reading === undefined
              ? { isTimestamp: columnType === "timestamp", values: [] }
              : { isTimestamp: reading.isTimestamp, values: reading.values },
          ).toStrictEqual(
            reading === undefined
              ? { isTimestamp: info.isTimestamp, values: [] }
              : {
                  isTimestamp: info.isTimestamp,
                  values: [info.isTimestamp ? info.epochMicros : info.text, null],
                },
          );
        }),
      { arbitrary: { runs: timestampRuns } },
    );

    it.effect.prop(
      "preserves exact UTC instants and chronological order across offsets, case and precision",
      [Schema.Array(ValidMoment).check(Schema.isMinLength(1), Schema.isMaxLength(6))],
      ([moments]) =>
        withHarness(contract.create, async (harness) => {
          const infos = moments.map(describeValidMoment);

          await datatap({ destination: harness.destination }).run(
            resource("events", {
              load: () => [
                ...infos.map(({ text }, id) => ({ id, at: text })),
                { id: infos.length, note: "no time" },
              ],
            }),
          );

          const reading = await checkTimestampColumn(harness, "events", "at");
          const expectedValues = [...infos.map((info) => info.epochMicros), null];
          const expectedOrdered = [...sortBigIntStrings(expectedValues), null];

          expect(
            reading === undefined
              ? { skipped: true }
              : {
                  isTimestamp: reading.isTimestamp,
                  values: reading.values,
                  ordered: reading.orderedValues ?? expectedOrdered,
                },
          ).toStrictEqual(
            reading === undefined
              ? { skipped: true }
              : {
                  isTimestamp: true,
                  values: expectedValues,
                  ordered: expectedOrdered,
                },
          );
        }),
      { arbitrary: { runs: timestampRuns, size: 30 } },
    );
  });
};

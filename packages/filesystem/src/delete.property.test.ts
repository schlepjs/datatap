import { datatap, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { BACKENDS } from "./backends.test-utils.ts";
import type { FileFormat } from "./encoding.ts";
import { filesystem } from "./filesystem.ts";
import { manifestOf, readFiles } from "./filesystem.test-utils.ts";
import { listAll } from "./storage.test-utils.ts";
import type { Storage } from "./storage.ts";

const FORMATS: ReadonlyArray<FileFormat> = ["jsonl", "parquet"];

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const Operation = Schema.Struct({ key: intBetween(0, 6), deleted: Schema.Boolean });

const Run = Schema.Struct({
  operations: Schema.Array(Operation),
  batchSize: intBetween(1, 4),
  spelling: intBetween(0, 2),
});

type Run = typeof Run.Type;

const KEY_SHAPES = [
  {
    name: "an integer key above 2^53",
    column: "id",
    valueOf: (key: number) => 2n ** 53n + BigInt(key),
  },
  {
    name: "a timestamp key spelled in any offset",
    column: "at",
    valueOf: (key: number, spelling: number) =>
      [
        `2026-01-01T12:00:0${key}.000001Z`,
        `2026-01-01T14:00:0${key}.000001+02:00`,
        `2026-01-01T07:00:0${key}.000001-05:00`,
      ][spelling],
  },
] as const;

const survivors = (runs: ReadonlyArray<Run>) => {
  const live = new Map<number, string>();

  runs
    .flatMap((run) => run.operations)
    .forEach(({ key, deleted }, index) => {
      if (deleted) {
        live.delete(key);
      } else {
        live.set(key, `${key}.${index}`);
      }
    });

  return [...live.values()].toSorted();
};

const loadAll = async (
  storage: Storage,
  format: FileFormat,
  shape: (typeof KEY_SHAPES)[number],
  runs: ReadonlyArray<Run>,
) => {
  let index = 0;

  for (const run of runs) {
    const records = run.operations.map(({ key, deleted }) => ({
      [shape.column]: shape.valueOf(key, run.spelling),
      tag: `${key}.${index++}`,
      deleted,
    }));

    await datatap({ destination: filesystem({ storage, format }), batchSize: run.batchSize }).run(
      resource("changes", {
        write: "merge",
        primaryKey: shape.column,
        deleted: (record: { readonly deleted: boolean }) => record.deleted,
        load: () => records,
      }),
    );
  }

  const files = await readFiles(storage, "changes", format);

  return {
    tags: files
      .flat()
      .map((row) => String(row["tag"]))
      .toSorted(),
    emptyFiles: files.filter((file) => file.length === 0).length,
    onStorage: (await listAll(storage.list("changes/"))).map((object) => object.key).toSorted(),
    manifest: (await manifestOf(storage, "changes"))?.files.toSorted() ?? [],
  };
};

describe.each(BACKENDS)("deletes on $name", (backend) => {
  describe.each(FORMATS)("from %s files", (format) => {
    describe.each(KEY_SHAPES)("by $name", (shape) => {
      it.effect.prop(
        "leave the last operation per key, no empty file, and only the manifest's files",
        [Schema.Array(Run)],
        ([runs]) =>
          Effect.gen(function* () {
            const storage = yield* backend.open;
            const stored = yield* Effect.promise(() => loadAll(storage, format, shape, runs));

            expect({
              tags: stored.tags,
              emptyFiles: stored.emptyFiles,
              onStorage: stored.onStorage,
            }).toStrictEqual({
              tags: survivors(runs),
              emptyFiles: 0,
              onStorage: stored.manifest,
            });
          }).pipe(Effect.scoped),
        { arbitrary: { runs: backend.runs.merge } },
      );
    });
  });
});

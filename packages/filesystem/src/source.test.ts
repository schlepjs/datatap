import { datatap, memory } from "@datatap/core";
import type { Resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parquetWriteBuffer } from "hyparquet-writer";

import { temporaryDirectory } from "./backends.test-utils.ts";
import { avroFile, compressWith, stringBytes } from "./avro.test-utils.ts";
import { FileReadError } from "./errors.ts";
import { putFiles } from "./files.test-utils.ts";
import { localDirectory } from "./local-directory.ts";
import { batchesOf, csvOf, idsOf } from "./source.test-utils.ts";
import { filesystemSource } from "./source.ts";

const T0 = new Date("2026-03-01T10:00:00.000Z");

const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

const run = (destination: ReturnType<typeof memory>, resource: Resource) =>
  Effect.promise(() => datatap({ destination }).run(resource));

const idsIn = (destination: ReturnType<typeof memory>, table = "t") =>
  destination.tables().length === 0
    ? []
    : destination
        .rows(table)
        .map((row) => String(row["id"]))
        .toSorted();

const failureOf = async (resource: Resource, resumeFrom?: string) => {
  try {
    await batchesOf(resource, resumeFrom);
  } catch (error) {
    return error instanceof FileReadError ? error : undefined;
  }

  return undefined;
};

const avroOf = (id: string) =>
  avroFile({
    schema: JSON.stringify({ type: "record", name: "R", fields: [{ name: "id", type: "string" }] }),
    codec: "deflate",
    blocks: [{ count: 1, body: stringBytes(id) }],
    compress: compressWith,
  });

const accepted = (build: () => Resource) => {
  try {
    build();

    return "accepted";
  } catch (error) {
    return error instanceof TypeError ? error.message : `not a TypeError: ${String(error)}`;
  }
};

describe("filesystemSource().files options", () => {
  it.effect.prop(
    "accepts a CSV delimiter of one character that is not a quote or a line break, and names a bad one",
    [Schema.Literals(["", ",", ";", "\t", "|", ",,", "ab", '"', "\n", "\r", "\r\n", "🙂"])],
    ([delimiter]) =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const source = filesystemSource({ storage: localDirectory(directory) });
        const message = accepted(() => source.files("t", { prefix: "t/", csv: { delimiter } }));
        const valid = [",", ";", "\t", "|"].includes(delimiter);

        expect(message === "accepted").toBe(valid);
        expect(valid || message.includes("csv.delimiter")).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect("rejects an empty header", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const source = filesystemSource({ storage: localDirectory(directory) });

      expect(accepted(() => source.files("t", { prefix: "t/", csv: { header: [] } }))).toContain(
        "at least one column",
      );
      expect(
        accepted(() => source.files("t", { prefix: "t/", csv: { header: ["a", "b", "a"] } })),
      ).toContain("twice");
      expect(accepted(() => source.files("t", { prefix: "t/", csv: { header: ["a", "b"] } }))).toBe(
        "accepted",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("rejects a format it cannot read", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const source = filesystemSource({ storage: localDirectory(directory) });
      const format: string = "xml";

      expect(
        accepted(() =>
          source.files("t", { prefix: "t/", ...Object.fromEntries([["format", format]]) }),
        ),
      ).toContain('"csv", "jsonl", "parquet" or "avro", got xml');
    }).pipe(Effect.scoped),
  );
});

describe("filesystemSource().files", () => {
  it.effect("tags each row with its file's modified time, key and row number", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      putFiles(directory, [{ key: "t/a.csv", body: csvOf(["x", "y"]), modified: at(0) }]);
      const destination = memory();

      yield* run(
        destination,
        filesystemSource({ storage: localDirectory(directory) }).files("t", {
          prefix: "t/",
          csv: { numbers: ["n"] },
        }),
      );

      expect(destination.rows("t").map((row) => row["_datatap_file_row"])).toStrictEqual([
        "2026-03-01T10:00:00.000Z|t/a.csv|000000000001",
        "2026-03-01T10:00:00.000Z|t/a.csv|000000000002",
      ]);
      expect(destination.rows("t").map((row) => row["n"])).toStrictEqual([0, 1]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads files by extension and skips the others, unless a format is given", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const parquet = new Uint8Array(
        parquetWriteBuffer({
          columnData: [{ name: "id", data: ["p#1"], type: "STRING" }],
        }),
      );
      putFiles(directory, [
        { key: "t/a.CSV", body: csvOf(["c#1"]), modified: at(0) },
        { key: "t/b.jsonl", body: '{"id":"j#1"}\n', modified: at(1) },
        { key: "t/c.ndjson", body: '{"id":"n#1"}\n', modified: at(2) },
        { key: "t/d.parquet", body: parquet, modified: at(3) },
        { key: "t/e.AVRO", body: avroOf("a#1"), modified: at(4) },
        { key: "t/_SUCCESS", body: "", modified: at(5) },
        { key: "t/notes.txt", body: "id\nignored\n", modified: at(6) },
      ]);
      const source = filesystemSource({ storage: localDirectory(directory) });
      const byExtension = memory();
      const asCsv = memory();

      yield* run(byExtension, source.files("t", { prefix: "t/" }));
      yield* run(asCsv, source.files("t", { prefix: "t/", format: "csv" }));

      expect({ byExtension: idsIn(byExtension), asCsv: idsIn(asCsv) }).toStrictEqual({
        byExtension: ["a#1", "c#1", "j#1", "n#1", "p#1"],
        asCsv: ["c#1", "ignored"],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("reads a file of any name as Avro when the format is avro", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      putFiles(directory, [{ key: "t/export.bin", body: avroOf("b#1"), modified: at(0) }]);
      const source = filesystemSource({ storage: localDirectory(directory) });
      const ignored = memory();
      const forced = memory();

      yield* run(ignored, source.files("t", { prefix: "t/" }));
      yield* run(forced, source.files("t", { prefix: "t/", format: "avro" }));

      expect({ ignored: idsIn(ignored), forced: idsIn(forced) }).toStrictEqual({
        ignored: [],
        forced: ["b#1"],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("does not open a file older than the newest one an earlier run loaded", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      putFiles(directory, [
        { key: "t/a.csv", body: csvOf(idsOf("a", 2)), modified: at(0) },
        { key: "t/b.csv", body: csvOf(idsOf("b", 2)), modified: at(1) },
      ]);
      const destination = memory();
      const resource = filesystemSource({ storage: localDirectory(directory) }).files("t", {
        prefix: "t/",
      });

      yield* run(destination, resource);
      chmodSync(join(directory, "t", "a.csv"), 0);
      putFiles(directory, [{ key: "t/c.csv", body: csvOf(idsOf("c", 1)), modified: at(2) }]);
      yield* run(destination, resource);

      expect(idsIn(destination)).toStrictEqual(["a#1", "a#2", "b#1", "b#2", "c#1"]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads every file on every run when the table is replaced", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      putFiles(directory, [{ key: "t/a.csv", body: csvOf(idsOf("a", 2)), modified: at(0) }]);
      const destination = memory();
      const resource = filesystemSource({ storage: localDirectory(directory) }).files("t", {
        prefix: "t/",
        write: "replace",
      });

      yield* run(destination, resource);
      putFiles(directory, [{ key: "t/b.csv", body: csvOf(idsOf("b", 1)), modified: at(1) }]);
      yield* run(destination, resource);

      expect({ cursor: resource.cursor, ids: idsIn(destination) }).toStrictEqual({
        cursor: undefined,
        ids: ["a#1", "a#2", "b#1"],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("does not load a file that arrives older than the newest loaded one", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      putFiles(directory, [{ key: "t/b.csv", body: csvOf(idsOf("b", 1)), modified: at(10) }]);
      const destination = memory();
      const resource = filesystemSource({ storage: localDirectory(directory) }).files("t", {
        prefix: "t/",
      });

      yield* run(destination, resource);
      putFiles(directory, [{ key: "t/a.csv", body: csvOf(idsOf("a", 1)), modified: at(5) }]);
      yield* run(destination, resource);

      expect(idsIn(destination)).toStrictEqual(["b#1"]);
    }).pipe(Effect.scoped),
  );

  it.effect("loads an overwritten file again in full, once more for append and not for merge", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const storage = localDirectory(directory);
      putFiles(directory, [{ key: "t/a.csv", body: csvOf(idsOf("a", 2)), modified: at(0) }]);
      const appended = memory();
      const merged = memory();
      const append = filesystemSource({ storage }).files("t", { prefix: "t/" });
      const merge = filesystemSource({ storage }).files("t", {
        prefix: "t/",
        write: "merge",
        primaryKey: "id",
      });

      yield* run(appended, append);
      yield* run(merged, merge);
      putFiles(directory, [{ key: "t/a.csv", body: csvOf(idsOf("a", 3)), modified: at(5) }]);
      yield* run(appended, append);
      yield* run(merged, merge);

      expect({ appended: idsIn(appended), merged: idsIn(merged) }).toStrictEqual({
        appended: ["a#1", "a#1", "a#2", "a#2", "a#3"],
        merged: ["a#1", "a#2", "a#3"],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("reads a file again in full when it changed since the position was written", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const ids = idsOf("a", 1500);
      putFiles(directory, [{ key: "t/a.csv", body: csvOf(ids), modified: at(0) }]);
      const resource = filesystemSource({ storage: localDirectory(directory) }).files("t", {
        prefix: "t/",
      });
      const [first] = yield* Effect.promise(() => batchesOf(resource, undefined));
      const unchanged = yield* Effect.promise(() => batchesOf(resource, first?.position));
      putFiles(directory, [{ key: "t/a.csv", body: csvOf(ids), modified: at(9) }]);
      const touched = yield* Effect.promise(() => batchesOf(resource, first?.position));

      expect({
        unchanged: unchanged.flatMap((batch) => batch.ids).length,
        touched: touched.flatMap((batch) => batch.ids).length,
      }).toStrictEqual({ unchanged: 500, touched: 1500 });
    }).pipe(Effect.scoped),
  );
});

describe("filesystemSource().files failures", () => {
  it.effect("names the file, its kind and its hint when a file cannot be read", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      putFiles(directory, [{ key: "t/a.csv", body: csvOf(idsOf("a", 1)), modified: at(0) }]);
      chmodSync(join(directory, "t", "a.csv"), 0);
      const failure = yield* Effect.promise(() =>
        failureOf(
          filesystemSource({ storage: localDirectory(directory) }).files("t", { prefix: "t/" }),
        ),
      );

      expect(failure).toBeInstanceOf(FileReadError);
      expect(failure).toMatchObject({
        source: "filesystem",
        key: "t/a.csv",
        kind: "auth",
      });
      expect(failure?.message).toContain(join(directory, "t", "a.csv"));
    }).pipe(Effect.scoped),
  );

  it.effect("fails a position it did not write as a data error that says to restart", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const failure = yield* Effect.promise(() =>
        failureOf(
          filesystemSource({ storage: localDirectory(directory) }).files("t", { prefix: "t/" }),
          '{"version":2}',
        ),
      );

      expect(failure).toMatchObject({ _tag: "FileReadError", kind: "data" });
      expect(failure?.message).toContain("is not a position that datatap wrote");
      expect(failure?.hint).toContain("restart: true");
    }).pipe(Effect.scoped),
  );

  it.effect("fails a file that already has the file row column", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      writeFileSync(join(directory, "x.csv"), "id,_datatap_file_row\n1,\n2,3\n");
      const failure = yield* Effect.promise(() =>
        failureOf(
          filesystemSource({ storage: localDirectory(directory) }).files("t", { prefix: "x" }),
        ),
      );

      expect(failure).toMatchObject({ _tag: "FileReadError", kind: "data", key: "x.csv" });
      expect(failure?.message).toContain("row 1 already has");
    }).pipe(Effect.scoped),
  );

  it.effect("fails a file whose header names a column twice", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      writeFileSync(join(directory, "x.csv"), "id,n,id\n1,2,3\n");
      const failure = yield* Effect.promise(() =>
        failureOf(
          filesystemSource({ storage: localDirectory(directory) }).files("t", { prefix: "x" }),
        ),
      );

      expect(failure).toMatchObject({ _tag: "FileReadError", kind: "data", key: "x.csv" });
      expect(failure?.message).toContain("twice");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "names the prefix when the folder cannot be listed, with and without a classifier",
    () =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        putFiles(directory, [{ key: "t/a.csv", body: csvOf(idsOf("a", 1)), modified: at(0) }]);
        chmodSync(join(directory, "t"), 0);
        const storage = localDirectory(directory);
        const kinds = yield* Effect.promise(async () => {
          const classified = await failureOf(
            filesystemSource({ storage }).files("t", { prefix: "t/" }),
          );
          const plain = await failureOf(
            filesystemSource({ storage: { ...storage, classify: undefined } }).files("t", {
              prefix: "t/",
            }),
          );

          return [
            [classified?.key, classified?.kind, classified?.cause instanceof Error],
            [plain?.key, plain?.kind, plain?.cause instanceof Error],
          ];
        });
        chmodSync(join(directory, "t"), 0o700);

        expect(kinds).toStrictEqual([
          ["t/", "auth", true],
          ["t/", "unknown", true],
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "resumes after a bad record from the last committed position, loading each row once",
    () =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const good = csvOf(idsOf("b", 2500));
        const bad = `${csvOf(idsOf("b", 2200))}x,1,2\n${csvOf(idsOf("c", 300)).slice(5)}`;
        putFiles(directory, [
          { key: "t/a.csv", body: csvOf(idsOf("a", 3)), modified: at(0) },
          { key: "t/b.csv", body: bad, modified: at(1) },
        ]);
        const destination = memory();
        const resource = filesystemSource({ storage: localDirectory(directory) }).files("t", {
          prefix: "t/",
        });

        const failed = yield* Effect.promise(() =>
          datatap({ destination, batchSize: 100 })
            .run(resource)
            .then(
              () => false,
              () => true,
            ),
        );
        putFiles(directory, [{ key: "t/b.csv", body: good, modified: at(1) }]);
        yield* Effect.promise(() => datatap({ destination, batchSize: 100 }).run(resource));

        expect({ failed, ids: idsIn(destination) }).toStrictEqual({
          failed: true,
          ids: [...idsOf("a", 3), ...idsOf("b", 2500)].toSorted(),
        });
      }).pipe(Effect.scoped),
  );
});

import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema, Stream } from "effect";
import { parquetWriteBuffer } from "hyparquet-writer";

import { temporaryDirectory } from "./backends.test-utils.ts";
import { encodeCsv, Layout, Table, tableOf } from "./csv.test-utils.ts";
import { DECODERS } from "./decoders.ts";
import {
  AvroLayout,
  AvroRow,
  avroFile,
  compressWith,
  encodeRows,
  expectedRow,
  fixture,
  fixtureRows,
  long,
  stringBytes,
} from "./avro.test-utils.ts";
import type { Block, Bytes } from "./avro.test-utils.ts";
import { putFiles, settingsOf } from "./files.test-utils.ts";
import type { DecodeSettings, FileRef, SourceFormat } from "./kinds.ts";
import { localDirectory } from "./local-directory.ts";
import { fileReader } from "./reader.ts";

const decodeFile = (
  directory: string,
  format: SourceFormat,
  key: string,
  size: number,
  settings: DecodeSettings,
) => {
  const file: FileRef = { key, location: `${directory}/${key}`, size };

  return Stream.runCollect(DECODERS[format](file, settings)).pipe(
    Effect.provide(fileReader(localDirectory(directory))),
  );
};

const bytes = (text: string) => new TextEncoder().encode(text);

const JsonValue = Schema.Union([
  Schema.String,
  Schema.Boolean,
  Schema.Null,
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 })),
  Schema.Literals([0.5, -2.25, 1e-7, 1e21]),
]);

const chunkSizes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }));

describe("the CSV decoder", () => {
  it.effect.prop(
    "reads the same rows from any chunk size, with or without a byte order mark",
    [Table, Layout, chunkSizes, Schema.Boolean],
    ([cells, { delimiter, newline, trailingNewline }, chunkSize, bom]) =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const table = tableOf(cells);
        const width = Math.max(1, ...table.map((record) => record.length));
        const header = Array.from({ length: width }, (_, index) => `c${index}`);
        const body = bytes(
          `${bom ? "﻿" : ""}${encodeCsv([header, ...table], delimiter, newline, trailingNewline)}`,
        );
        putFiles(directory, [{ key: "t/a.csv", body }]);

        const rows = yield* decodeFile(
          directory,
          "csv",
          "t/a.csv",
          body.length,
          settingsOf(chunkSize, { delimiter }),
        );

        expect(rows).toStrictEqual(
          table.map((record) =>
            Object.fromEntries(
              header.map((name, index) => [
                name,
                record[index] === undefined || record[index] === "" ? null : record[index],
              ]),
            ),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("names the file and the record of a row with more cells than the header", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const body = bytes("a,b\n1,2\n\n3,4,5\n");
      putFiles(directory, [{ key: "t/a.csv", body }]);

      const failure = yield* decodeFile(
        directory,
        "csv",
        "t/a.csv",
        body.length,
        settingsOf(4),
      ).pipe(Effect.flip);

      expect(failure).toMatchObject({
        _tag: "FileReadError",
        kind: "data",
        key: "t/a.csv",
        message: `${directory}/t/a.csv record 3 has 3 cells but the header has 2.`,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("names the file and the record of a quote that is never closed", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const body = bytes('a\n1\n"2\n');
      putFiles(directory, [{ key: "t/a.csv", body }]);

      const failure = yield* decodeFile(
        directory,
        "csv",
        "t/a.csv",
        body.length,
        settingsOf(3),
      ).pipe(Effect.flip);

      expect(failure).toMatchObject({
        kind: "data",
        message: `${directory}/t/a.csv record 3 opens a quote that is never closed.`,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("takes the header from the option and reads numbers only in the named columns", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const body = bytes("1;007\n9007199254740993;x;extra\n".replace(";x;extra", ";x"));
      putFiles(directory, [{ key: "t/a.csv", body }]);

      const rows = yield* decodeFile(
        directory,
        "csv",
        "t/a.csv",
        body.length,
        settingsOf(5, { delimiter: ";", header: ["id", "code"], numbers: new Set(["id"]) }),
      );

      expect(rows).toStrictEqual([
        { id: 1, code: "007" },
        { id: 9_007_199_254_740_993n, code: "x" },
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("the JSON Lines decoder", () => {
  it.effect.prop(
    "reads the same objects from any chunk size and line ending, skipping blank lines",
    [
      Schema.Array(Schema.Record(Schema.String, JsonValue)).check(Schema.isMaxLength(6)),
      Schema.Literals(["\n", "\r\n"]),
      chunkSizes,
    ],
    ([objects, newline, chunkSize]) =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const body = bytes(
          objects.map((object) => `${JSON.stringify(object)}${newline}${newline}`).join(""),
        );
        putFiles(directory, [{ key: "t/a.jsonl", body }]);

        const rows = yield* decodeFile(
          directory,
          "jsonl",
          "t/a.jsonl",
          body.length,
          settingsOf(chunkSize),
        );

        expect(rows).toEqual(objects);
      }).pipe(Effect.scoped),
  );

  it.effect("reads the last line without a newline, and integers beyond a number as bigints", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const body = bytes('{"id":1,"big":9007199254740993,"f":1.5}\n{"id":2,"é":"日"}');
      putFiles(directory, [{ key: "t/a.jsonl", body }]);

      const rows = yield* decodeFile(directory, "jsonl", "t/a.jsonl", body.length, settingsOf(7));

      expect(rows).toStrictEqual([
        { id: 1, big: 9_007_199_254_740_993n, f: 1.5 },
        { id: 2, é: "日" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("names the file and the line of a line that is not a JSON object", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const cases = [
        ["is not valid JSON", '{"a":1}\n{oops\n'],
        ["is not a JSON object", '{"a":1}\n[1]\n'],
        ["is not a JSON object", '{"a":1}\n"text"\n'],
      ] as const;

      for (const [index, [reason, text]] of cases.entries()) {
        const body = bytes(text);
        putFiles(directory, [{ key: `t/${index}.jsonl`, body }]);

        const failure = yield* decodeFile(
          directory,
          "jsonl",
          `t/${index}.jsonl`,
          body.length,
          settingsOf(3),
        ).pipe(Effect.flip);

        expect(failure).toMatchObject({ kind: "data", key: `t/${index}.jsonl` });
        expect(failure.message).toContain(`${directory}/t/${index}.jsonl line 2 ${reason}`);
      }
    }).pipe(Effect.scoped),
  );
});

describe("the Parquet decoder", () => {
  it.effect.prop(
    "reads every row of a file with any number of row groups, in order",
    [
      Schema.Array(
        Schema.Struct({
          id: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
          name: Schema.String.check(Schema.isMaxLength(5)).check(
            Schema.makeFilter((text: string) => text.isWellFormed()),
          ),
        }),
      ).check(Schema.isMaxLength(12)),
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
    ],
    ([rows, rowGroupSize]) =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const body = new Uint8Array(
          parquetWriteBuffer({
            columnData: [
              { name: "id", data: rows.map((row) => row.id), type: "INT32" },
              { name: "name", data: rows.map((row) => row.name), type: "STRING" },
            ],
            rowGroupSize,
          }),
        );
        putFiles(directory, [{ key: "t/a.parquet", body }]);

        const decoded = yield* decodeFile(
          directory,
          "parquet",
          "t/a.parquet",
          body.length,
          settingsOf(1),
        );

        expect(decoded).toEqual(rows);
      }).pipe(Effect.scoped),
  );
});

const AVRO_KEY = "t/a.avro";

const writeAvro = (body: Uint8Array) =>
  Effect.gen(function* () {
    const directory = yield* temporaryDirectory;
    putFiles(directory, [{ key: AVRO_KEY, body }]);

    return directory;
  });

const readAvro = (body: Uint8Array, chunkSize: number) =>
  Effect.gen(function* () {
    const directory = yield* writeAvro(body);

    return yield* decodeFile(directory, "avro", AVRO_KEY, body.length, settingsOf(chunkSize));
  });

const failAvro = (body: Uint8Array, chunkSize = 5) =>
  Effect.gen(function* () {
    const directory = yield* writeAvro(body);
    const failure = yield* decodeFile(
      directory,
      "avro",
      AVRO_KEY,
      body.length,
      settingsOf(chunkSize),
    ).pipe(Effect.flip);

    return { failure, location: `${directory}/${AVRO_KEY}` };
  });

const singleOf = (type: unknown) => ({
  type: "record",
  name: "R",
  fields: [{ name: "a", type }],
});

const recordOf = (type: unknown) => ({
  type: "record",
  name: "R",
  fields: [
    { name: "n", type: "int" },
    { name: "a", type },
  ],
});

const fileOf = (schema: unknown, blocks: ReadonlyArray<Block>, codec?: string) =>
  avroFile({ schema: JSON.stringify(schema), codec, blocks, compress: compressWith });

const intFile = (count: number, body: Bytes) => fileOf(singleOf("int"), [{ count, body }]);

const rowFile = (type: unknown, body: Bytes, count = 1) =>
  fileOf(recordOf(type), [{ count, body: [2, ...body] }]);

const SCHEMA_ONLY = (schema: unknown) => fileOf(schema, []);

const garbage = (codec: string, body: Bytes) =>
  avroFile({
    schema: JSON.stringify(singleOf("int")),
    codec,
    blocks: [{ count: 1, body }],
    compress: (_codec, bytes) => bytes,
  });

const inner = (name: string, namespace: string | undefined, field: string) => ({
  type: "record",
  name,
  namespace,
  fields: [{ name: field, type: "int" }],
});

const enumOf = (name: string) => ({ type: "enum", name, symbols: ["a"] });

const ENDLESS: Bytes = [...Array.from({ length: 10 }, () => 0x80), 0];

describe("the Avro decoder", () => {
  it.effect.prop(
    "reads the rows a writer encoded, in order, with any codec, block size and chunk size",
    [Schema.Array(AvroRow).check(Schema.isMaxLength(7)), AvroLayout],
    ([rows, layout]) =>
      Effect.gen(function* () {
        const decoded = yield* readAvro(encodeRows(rows, layout), layout.chunkSize);

        expect(decoded).toStrictEqual(rows.map(expectedRow));
      }).pipe(Effect.scoped),
  );

  it.effect("reads the rows fastavro wrote with each codec, from any chunk size", () =>
    Effect.gen(function* () {
      for (const codec of ["null", "deflate", "snappy"]) {
        const body = new Uint8Array(fixture(`${codec}.avro`));

        for (const chunkSize of [1, 13, 4096]) {
          expect(yield* readAvro(body, chunkSize)).toStrictEqual(fixtureRows());
        }
      }
    }).pipe(Effect.scoped),
  );

  it.effect("reads past a block that holds no records", () =>
    Effect.gen(function* () {
      const body = fileOf(singleOf("int"), [
        { count: 0, body: [] },
        { count: 1, body: [2] },
      ]);

      expect(yield* readAvro(body, 3)).toStrictEqual([{ a: 1 }]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads each Avro type and logical type as its row value", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [unknown, Bytes, unknown]> = [
        [
          { type: "long", logicalType: "timestamp-millis" },
          long(-1n),
          "1969-12-31T23:59:59.999000Z",
        ],
        [
          { type: "long", logicalType: "timestamp-nanos" },
          long(-1n),
          "1969-12-31T23:59:59.999999Z",
        ],
        [
          { type: "long", logicalType: "timestamp-nanos" },
          long(1999n),
          "1970-01-01T00:00:00.000001Z",
        ],
        [{ type: "int", logicalType: "date" }, long(-1n), "1969-12-31"],
        [{ type: "long", logicalType: "local-timestamp-micros" }, long(5n), 5],
        [{ type: "long", logicalType: "time-micros" }, long(5n), 5],
        [{ type: "string", logicalType: "uuid" }, stringBytes("a"), "a"],
        [{ type: "string", logicalType: "timestamp-millis" }, stringBytes("a"), "a"],
        [{ type: "int", logicalType: "timestamp-millis" }, long(7n), 7],
        [{ type: "bytes", logicalType: "decimal", precision: 9, scale: 3 }, [2, 5], "0.005"],
        [{ type: "bytes", logicalType: "decimal", precision: 9 }, [2, 0xff], "-1"],
        [{ type: "bytes", logicalType: "decimal", precision: 9, scale: 2 }, [0], "0.00"],
        [{ type: "bytes", logicalType: "decimal", precision: 9, scale: 1.5 }, [2, 0xff], "/w=="],
        [{ type: "bytes", logicalType: "decimal", precision: 9, scale: -1 }, [2, 0xff], "/w=="],
        [
          { type: "fixed", name: "D", size: 2, logicalType: "decimal", precision: 4, scale: 2 },
          [0xff, 0x38],
          "-2.00",
        ],
        [{ type: "fixed", name: "F", size: 2, logicalType: "duration" }, [1, 2], "AQI="],
        [{ type: "fixed", name: "Z", size: 0 }, [], ""],
        ["long", long(2n ** 53n), 2n ** 53n],
        ["long", long(2n ** 53n - 1n), 9_007_199_254_740_991],
        ["long", long(-(2n ** 63n)), -(2n ** 63n)],
        ["long", long(-(2n ** 53n) + 1n), -9_007_199_254_740_991],
        ["int", long(-3n), -3],
        ["float", [0, 0, 0xc0, 0x3f], 1.5],
        ["double", [0, 0, 0, 0, 0, 0, 0xf8, 0x3f], 1.5],
        ["boolean", [1], true],
        ["boolean", [0], false],
        ["null", [], null],
        [["null", "string"], [0], null],
        [["null", "string"], [2, ...stringBytes("a")], "a"],
        [{ type: ["null", "int"] }, [2, 6], 3],
        [{ type: { type: "array", items: "int" } }, [2, 2, 0], [1]],
        [{ type: "array", items: "int" }, [1, 2, 4, 0], [2]],
        [{ type: "array", items: "int" }, [2, 4, 2, 6, 0], [2, 3]],
        [{ type: "array", items: "null" }, [4, 0], [null, null]],
        [{ type: "map", values: "null" }, [2, ...stringBytes("k"), 0], { k: null }],
        [
          { type: "map", values: "int" },
          [2, ...stringBytes("__proto__"), 0, 0],
          Object.fromEntries([["__proto__", 0]]),
        ],
      ];

      for (const [type, body, expected] of cases) {
        const rows = yield* readAvro(rowFile(type, body), 3);

        expect(rows).toStrictEqual([{ n: 1, a: expected }]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("resolves named types by full name, enclosing namespace and the empty namespace", () =>
    Effect.gen(function* () {
      const schema = {
        type: "record",
        name: "Top",
        namespace: "x",
        fields: [
          { name: "__proto__", type: inner("C", "y", "v") },
          { name: "z", type: inner("C", "x.y", "w") },
          { name: "b", type: inner("x.B", undefined, "v") },
          { name: "e", type: { type: "enum", name: "E", symbols: ["s", "t"] } },
          { name: "f", type: "y.C" },
          { name: "g", type: "B" },
          { name: "h", type: "E" },
          { name: "p", type: inner("Plain", "", "v") },
          { name: "i", type: "Plain" },
        ],
      };

      const rows = yield* readAvro(
        fileOf(schema, [{ count: 1, body: [2, 14, 4, 2, 6, 8, 0, 10, 12] }]),
        2,
      );

      expect(rows).toStrictEqual([
        Object.fromEntries([
          ["__proto__", { v: 1 }],
          ["z", { w: 7 }],
          ["b", { v: 2 }],
          ["e", "t"],
          ["f", { v: 3 }],
          ["g", { v: 4 }],
          ["h", "s"],
          ["p", { v: 5 }],
          ["i", { v: 6 }],
        ]),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("names the file and the reason of a file that is not a readable container", () =>
    Effect.gen(function* () {
      const good = intFile(2, [2, 4]);
      const flipped = Uint8Array.from(good);
      flipped[flipped.length - 1] = (flipped.at(-1) ?? 0) ^ 0xff;
      const header = intFile(0, []);
      const magic = "is not an Avro object container file.";
      const cases: ReadonlyArray<readonly [Uint8Array, string, string | undefined]> = [
        [Uint8Array.of(0, 0, 0, 0, 1, 2, 3, 4), magic, "Kafka"],
        [Uint8Array.of(0x4f, 0x62, 0x6b), magic, "Kafka"],
        [good.subarray(0, 12), "ends inside its header.", undefined],
        [new Uint8Array(0), "ends inside its header.", undefined],
        [good.subarray(0, 3), "ends inside its header.", undefined],
        [good.subarray(0, good.length - 1), "ends inside a block.", undefined],
        [good.subarray(0, good.length - 10), "ends inside a block.", undefined],
        [flipped, "has a block that does not end in the file's sync marker.", undefined],
        [
          Uint8Array.of(...header, ...long(1n), ...long(-1n)),
          "has a block with a negative size.",
          undefined,
        ],
        [
          Uint8Array.of(...header, ...long(-1n), ...long(0n)),
          "has a block with a negative size.",
          undefined,
        ],
        [
          Uint8Array.of(...header, ...ENDLESS),
          "has a number that is longer than 10 bytes.",
          undefined,
        ],
        [
          Uint8Array.of(0x4f, 0x62, 0x6a, 0x01, ...long(1n), ...long(-1n)),
          "has a negative length.",
          undefined,
        ],
        [
          new Uint8Array(fixture("zstandard.avro")),
          'is compressed with the "zstandard" codec, which datatap does not read.',
          "deflate or snappy",
        ],
        [
          avroFile({ schema: undefined, codec: undefined, blocks: [], compress: compressWith }),
          "has no schema in its header.",
          undefined,
        ],
      ];

      for (const [body, reason, hint] of cases) {
        const { failure, location } = yield* failAvro(body);

        expect(failure).toMatchObject({
          kind: "data",
          key: AVRO_KEY,
          message: `${location} ${reason}`,
        });
        expect(failure).toMatchObject(
          hint === undefined ? {} : { hint: expect.stringContaining(hint) },
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect("names the file and the reason of a schema it cannot compile", () =>
    Effect.gen(function* () {
      const notRecord = "has a schema that is not a record.";
      const noName = "has a schema with a named type that has no name.";
      const noSymbols = "has a schema with an enum that has no list of symbols.";
      const noSize = "has a schema with a fixed type that has no size.";
      const cases: ReadonlyArray<readonly [unknown, string]> = [
        ["string", notRecord],
        [["null"], notRecord],
        [3, notRecord],
        [{ type: "array", items: "int" }, notRecord],
        [recordOf("Missing"), 'has a schema that names the type "Missing" but never defines it.'],
        [
          {
            ...recordOf(null),
            fields: [
              { name: "a", type: enumOf("E") },
              { name: "b", type: enumOf("E") },
            ],
          },
          'has a schema that defines the type "E" twice.',
        ],
        [recordOf({ type: "enum", symbols: ["a"] }), noName],
        [recordOf({ ...enumOf(""), symbols: ["a"] }), noName],
        [{ type: "record", name: "R" }, "has a schema with a record that has no list of fields."],
        [
          { type: "record", name: "R", fields: [{ type: "int" }] },
          "has a schema with a record field that has no name.",
        ],
        [
          { type: "record", name: "R", fields: [3] },
          "has a schema with a record field that has no name.",
        ],
        [recordOf({ type: "enum", name: "E" }), noSymbols],
        [recordOf({ type: "enum", name: "E", symbols: [1] }), noSymbols],
        [recordOf({ type: "enum", name: "E", symbols: ["a", 1] }), noSymbols],
        [recordOf({ type: "fixed", name: "F" }), noSize],
        [recordOf({ type: "fixed", name: "F", size: "4" }), noSize],
        [recordOf({ type: "fixed", name: "F", size: -1 }), noSize],
        [recordOf({ type: "fixed", name: "F", size: 1.5 }), noSize],
        [recordOf(3), "has a schema with a type that is not a name, a list or an object."],
      ];

      for (const [schema, reason] of cases) {
        const { failure, location } = yield* failAvro(SCHEMA_ONLY(schema));

        expect(failure).toMatchObject({ kind: "data", message: `${location} ${reason}` });
      }

      const broken = yield* failAvro(
        avroFile({ schema: "{", codec: undefined, blocks: [], compress: compressWith }),
      );

      expect(broken.failure.message).toContain(
        `${broken.location} has a schema that is not valid JSON: `,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("names the file and the reason of a block whose bytes do not match its schema", () =>
    Effect.gen(function* () {
      const reach = "holds a count, a length or a value that reaches past the end of its block.";
      const union = "holds a union branch that its schema does not have.";
      const cases: ReadonlyArray<readonly [Uint8Array, string]> = [
        [rowFile(["null", "string"], long(5n)), union],
        [rowFile(["null", "string"], long(-1n)), union],
        [
          rowFile({ type: "enum", name: "E", symbols: ["a"] }, [2]),
          "holds an enum symbol that its schema does not have.",
        ],
        [rowFile({ type: "array", items: "null" }, long(2n ** 40n)), reach],
        [rowFile({ type: "map", values: "null" }, long(2n ** 40n)), reach],
        [rowFile({ type: "array", items: "null" }, [6, 0]), reach],
        [rowFile("null", [], 3), reach],
        [fileOf(singleOf("null"), [{ count: 2 ** 40, body: [] }]), reach],
        [rowFile("string", [10, 0x61]), reach],
        [rowFile("float", [0, 0]), reach],
        [rowFile("double", [0, 0, 0, 0, 0]), reach],
        [rowFile("string", [1]), "has a negative length."],
        [rowFile("long", ENDLESS), "has a number that is longer than 10 bytes."],
        [rowFile("int", [2, 4]), "has a block whose records do not fill it."],
        [fileOf(recordOf("int"), [{ count: 2, body: [2, 2, 2, 0x80] }]), reach],
      ];

      for (const [body, reason] of cases) {
        const { failure, location } = yield* failAvro(body);

        expect(failure).toMatchObject({ kind: "data", message: `${location} ${reason}` });
      }

      const unreadable = yield* failAvro(
        rowFile({ type: "long", logicalType: "timestamp-micros" }, long(2n ** 63n - 1n)),
      );

      expect(unreadable.failure.message).toContain(
        `${unreadable.location} holds a value that cannot be read: `,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("names the file and the codec of a block that does not decompress", () =>
    Effect.gen(function* () {
      for (const [codec, body] of [
        ["deflate", [0xff, 0xff, 0xff]],
        ["snappy", [1, 0, 0, 0, 0, 0]],
      ] as const) {
        const { failure, location } = yield* failAvro(garbage(codec, body));

        expect(failure).toMatchObject({
          kind: "data",
          message: `${location} has a block that its ${codec} codec cannot decompress.`,
        });
      }
    }).pipe(Effect.scoped),
  );
});

import { Schema } from "effect";
import { snappyCompress } from "hyparquet-writer/src/snappy.js";
import { readFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";

import { safeIntegers } from "./bytes.ts";

export type Bytes = ReadonlyArray<number>;

export interface Block {
  readonly count: number;
  readonly body: Bytes;
}

export interface FileParts {
  readonly schema: string | undefined;
  readonly codec: string | undefined;
  readonly blocks: ReadonlyArray<Block>;
  readonly compress: (codec: string, body: Bytes) => Bytes;
}

const SYNC: Bytes = Array.from({ length: 16 }, (_, index) => 0xa0 + index);

const BYTE = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }));

const INT32 = Schema.Int.check(
  Schema.isBetween({ minimum: -2_147_483_648, maximum: 2_147_483_647 }),
);

const LONG = Schema.Union([
  Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: -1000n, maximum: 1000n })),
  Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: -(2n ** 63n), maximum: 2n ** 63n - 1n })),
]);

const MICROS = Schema.BigInt.check(
  Schema.isBetweenBigInt({ minimum: -9_000_000_000_000_000n, maximum: 9_000_000_000_000_000n }),
);

const WORD = Schema.String.check(Schema.isMaxLength(6)).check(
  Schema.makeFilter((text: string) => text.isWellFormed()),
);

const KINDS = Schema.Literals(["red", "green", "blue"]);

export const AvroRow = Schema.Struct({
  long: LONG,
  int: INT32,
  double: Schema.Number.check(Schema.isFinite()),
  float: Schema.Number.check(Schema.isFinite()),
  flag: Schema.Boolean,
  text: WORD,
  bytes: Schema.Array(BYTE).check(Schema.isMaxLength(5)),
  fixed: Schema.Tuple([BYTE, BYTE, BYTE, BYTE]),
  kind: KINDS,
  kinds: Schema.Array(KINDS).check(Schema.isMaxLength(3)),
  choice: Schema.Union([Schema.Null, INT32, WORD]),
  tags: Schema.Array(WORD).check(Schema.isMaxLength(4)),
  attrs: Schema.Array(Schema.Tuple([Schema.Literals(["a", "b", "__proto__"]), INT32])).check(
    Schema.isMaxLength(4),
  ),
  micros: MICROS,
  day: Schema.Int.check(Schema.isBetween({ minimum: -719_162, maximum: 2_932_896 })),
  price: Schema.BigInt.check(
    Schema.isBetweenBigInt({ minimum: -(10n ** 20n), maximum: 10n ** 20n }),
  ),
  inner: Schema.Struct({
    x: INT32,
    next: Schema.NullOr(Schema.Struct({ x: INT32, next: Schema.Null })),
  }),
});

export type AvroRowValue = typeof AvroRow.Type;

export const AvroLayout = Schema.Struct({
  codec: Schema.Literals(["null", "deflate", "snappy"]),
  explicitNull: Schema.Boolean,
  perBlock: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
  signedCounts: Schema.Boolean,
  chunkSize: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })),
});

const ROW_SCHEMA = {
  type: "record",
  name: "Row",
  namespace: "p",
  fields: [
    { name: "long", type: "long" },
    { name: "int", type: "int" },
    { name: "double", type: "double" },
    { name: "float", type: "float" },
    { name: "flag", type: "boolean" },
    { name: "text", type: "string" },
    { name: "bytes", type: "bytes" },
    { name: "fixed", type: { type: "fixed", name: "Quad", size: 4 } },
    { name: "kind", type: { type: "enum", name: "Kind", symbols: ["red", "green", "blue"] } },
    { name: "kinds", type: { type: "array", items: "Kind" } },
    { name: "choice", type: ["null", "int", "string"] },
    { name: "tags", type: { type: "array", items: "string" } },
    { name: "attrs", type: { type: "map", values: "int" } },
    { name: "micros", type: { type: "long", logicalType: "timestamp-micros" } },
    { name: "day", type: { type: "int", logicalType: "date" } },
    {
      name: "price",
      type: { type: "bytes", logicalType: "decimal", precision: 22, scale: 2 },
    },
    {
      name: "inner",
      type: {
        type: "record",
        name: "Inner",
        fields: [
          { name: "x", type: "int" },
          { name: "next", type: ["null", "Inner"] },
        ],
      },
    },
  ],
};

export const long = (value: bigint): Bytes => {
  let rest = BigInt.asUintN(64, (value << 1n) ^ (value >> 63n));
  const out: Array<number> = [];

  do {
    const low = Number(rest & 0x7fn);
    rest >>= 7n;
    out.push(rest === 0n ? low : low | 0x80);
  } while (rest !== 0n);

  return out;
};

const sized = (bytes: Bytes): Bytes => [...long(BigInt(bytes.length)), ...bytes];

const utf8 = (text: string): Bytes => [...new TextEncoder().encode(text)];

export const stringBytes = (text: string): Bytes => sized(utf8(text));

const view = (size: number, write: (view: DataView) => void): Bytes => {
  const buffer = new DataView(new ArrayBuffer(size));
  write(buffer);

  return [...new Uint8Array(buffer.buffer)];
};

const blocksOf = (items: ReadonlyArray<Bytes>, signed: boolean): Bytes => {
  if (items.length === 0) {
    return [0];
  }

  const half = Math.ceil(items.length / 2);
  const groups = [items.slice(0, half), items.slice(half)].filter((group) => group.length > 0);

  return [
    ...groups.flatMap((group) => {
      const body = group.flat();

      return signed
        ? [...long(BigInt(-group.length)), ...long(BigInt(body.length)), ...body]
        : [...long(BigInt(group.length)), ...body];
    }),
    0,
  ];
};

const twosComplement = (value: bigint): Bytes => {
  let size = 1;

  while (value < -(1n << BigInt(size * 8 - 1)) || value >= 1n << BigInt(size * 8 - 1)) {
    size += 1;
  }

  const unsigned = BigInt.asUintN(size * 8, value);

  return Array.from({ length: size }, (_, index) =>
    Number((unsigned >> BigInt((size - 1 - index) * 8)) & 0xffn),
  );
};

const encodeRow = (row: AvroRowValue, signed: boolean): Bytes => {
  const choice =
    row.choice === null
      ? long(0n)
      : typeof row.choice === "number"
        ? [...long(1n), ...long(BigInt(row.choice))]
        : [...long(2n), ...sized(utf8(row.choice))];

  return [
    ...long(row.long),
    ...long(BigInt(row.int)),
    ...view(8, (buffer) => buffer.setFloat64(0, row.double, true)),
    ...view(4, (buffer) => buffer.setFloat32(0, row.float, true)),
    row.flag ? 1 : 0,
    ...sized(utf8(row.text)),
    ...sized(row.bytes),
    ...row.fixed,
    ...long(BigInt(KINDS.literals.indexOf(row.kind))),
    ...blocksOf(
      row.kinds.map((kind) => long(BigInt(KINDS.literals.indexOf(kind)))),
      signed,
    ),
    ...choice,
    ...blocksOf(
      row.tags.map((tag) => sized(utf8(tag))),
      signed,
    ),
    ...blocksOf(
      row.attrs.map(([key, value]) => [...sized(utf8(key)), ...long(BigInt(value))]),
      signed,
    ),
    ...long(row.micros),
    ...long(BigInt(row.day)),
    ...sized(twosComplement(row.price)),
    ...long(BigInt(row.inner.x)),
    ...(row.inner.next === null
      ? long(0n)
      : [...long(1n), ...long(BigInt(row.inner.next.x)), ...long(0n)]),
  ];
};

const isoOf = (micros: bigint) => {
  const fraction = ((micros % 1_000_000n) + 1_000_000n) % 1_000_000n;
  const seconds = (micros - fraction) / 1_000_000n;

  return `${new Date(Number(seconds) * 1000).toISOString().slice(0, 19)}.${String(fraction).padStart(6, "0")}Z`;
};

const safe = (value: bigint) =>
  value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value;

export const expectedRow = (row: AvroRowValue) => {
  const price = row.price < 0n ? -row.price : row.price;
  const digits = String(price).padStart(3, "0");

  return {
    long: safe(row.long),
    int: row.int,
    double: row.double,
    float: Math.fround(row.float),
    flag: row.flag,
    text: row.text,
    bytes: Buffer.from(row.bytes).toString("base64"),
    fixed: Buffer.from(row.fixed).toString("base64"),
    kind: row.kind,
    kinds: [...row.kinds],
    choice: row.choice,
    tags: [...row.tags],
    attrs: Object.fromEntries(row.attrs),
    micros: isoOf(row.micros),
    day: new Date(row.day * 86_400_000).toISOString().slice(0, 10),
    price: `${row.price < 0n ? "-" : ""}${digits.slice(0, -2)}.${digits.slice(-2)}`,
    inner: {
      x: row.inner.x,
      next: row.inner.next === null ? null : { x: row.inner.next.x, next: null },
    },
  };
};

const snappyFramed = (body: Bytes): Bytes => [...snappyCompress(Uint8Array.from(body)), 0, 0, 0, 0];

export const compressWith = (codec: string, body: Bytes): Bytes => {
  if (codec === "deflate") {
    return [...deflateRawSync(Uint8Array.from(body))];
  }

  return codec === "snappy" ? snappyFramed(body) : body;
};

export const avroFile = ({ schema, codec, blocks, compress }: FileParts): Uint8Array => {
  const meta: ReadonlyArray<readonly [string, Bytes]> = [
    ...(schema === undefined ? [] : [["avro.schema", utf8(schema)] as const]),
    ...(codec === undefined ? [] : [["avro.codec", utf8(codec)] as const]),
  ];

  return Uint8Array.from([
    0x4f,
    0x62,
    0x6a,
    0x01,
    ...blocksOf(
      meta.map(([key, value]) => [...sized(utf8(key)), ...sized(value)]),
      false,
    ),
    ...SYNC,
    ...blocks.flatMap(({ count, body }) => {
      const stored = compress(codec ?? "null", body);

      return [...long(BigInt(count)), ...long(BigInt(stored.length)), ...stored, ...SYNC];
    }),
  ]);
};

export const encodeRows = (
  rows: ReadonlyArray<AvroRowValue>,
  layout: typeof AvroLayout.Type,
): Uint8Array => {
  const blocks: Array<Block> = [];

  for (let start = 0; start < rows.length; start += layout.perBlock) {
    const group = rows.slice(start, start + layout.perBlock);
    blocks.push({
      count: group.length,
      body: group.flatMap((row) => encodeRow(row, layout.signedCounts)),
    });
  }

  return avroFile({
    schema: JSON.stringify(ROW_SCHEMA),
    codec: layout.codec === "null" && !layout.explicitNull ? undefined : layout.codec,
    blocks,
    compress: compressWith,
  });
};

export const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/avro/${name}`, import.meta.url));

export const fixtureRows = (): ReadonlyArray<unknown> => {
  const parsed: unknown = JSON.parse(fixture("rows.json").toString("utf8"), safeIntegers);

  return Array.isArray(parsed) ? parsed : [];
};

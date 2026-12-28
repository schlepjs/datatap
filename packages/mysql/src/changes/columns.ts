import { byteReader, unreadable } from "./bytes.ts";
import type { ByteReader } from "./bytes.ts";

export interface Column {
  readonly type: number;
  readonly meta: readonly [number, number];
}

export interface TableMap {
  readonly id: number;
  readonly database: string;
  readonly table: string;
  readonly columns: ReadonlyArray<Column>;
  readonly names: ReadonlyArray<string> | undefined;
}

export const TYPE = {
  tiny: 1,
  short: 2,
  long: 3,
  longlong: 8,
  int24: 9,
  date: 10,
  varchar: 15,
  timestamp2: 17,
  datetime2: 18,
  json: 245,
  varString: 253,
  string: 254,
} as const;

const FLOAT = 4;
const DOUBLE = 5;
const TIMESTAMP = 7;
const TIME = 11;
const DATETIME = 12;
const YEAR = 13;
const NEWDATE = 14;
const BIT = 16;
const TIME2 = 19;
const VECTOR = 242;
const NEWDECIMAL = 246;
const ENUM = 247;
const SET = 248;
const BLOB_FIRST = 249;
const BLOB_LAST = 252;
const GEOMETRY = 255;

const FIXED = new Map<number, number>([
  [TYPE.tiny, 1],
  [TYPE.short, 2],
  [TYPE.int24, 3],
  [TYPE.long, 4],
  [TYPE.longlong, 8],
  [FLOAT, 4],
  [DOUBLE, 8],
  [YEAR, 1],
  [TYPE.date, 3],
  [NEWDATE, 3],
  [TIME, 3],
  [DATETIME, 8],
  [TIMESTAMP, 4],
]);

const FRACTIONAL = new Map<number, number>([
  [TYPE.timestamp2, 4],
  [TYPE.datetime2, 5],
  [TIME2, 3],
]);

const LENGTH_PREFIXED = new Set<number>([
  TYPE.json,
  GEOMETRY,
  VECTOR,
  ...Array.from({ length: BLOB_LAST - BLOB_FIRST + 1 }, (_, index) => BLOB_FIRST + index),
]);

const ONE_BYTE_META = new Set<number>([
  FLOAT,
  DOUBLE,
  TYPE.timestamp2,
  TYPE.datetime2,
  TIME2,
  ...LENGTH_PREFIXED,
]);

const TWO_BYTE_META = new Set<number>([TYPE.varchar, BIT, NEWDECIMAL, TYPE.varString, TYPE.string]);

const NAMES_METADATA = 4;

const metaOf = (type: number, reader: ByteReader): readonly [number, number] | undefined => {
  if (ONE_BYTE_META.has(type)) {
    return [reader.uint(1), 0];
  }

  if (TWO_BYTE_META.has(type)) {
    return [reader.uint(1), reader.uint(1)];
  }

  return FIXED.has(type) ? [0, 0] : undefined;
};

const columnsOf = (types: Buffer, metadata: ByteReader) => {
  const columns: Array<Column> = [];
  let known = true;

  for (const type of types) {
    const meta: Column["meta"] | undefined = known ? metaOf(Number(type), metadata) : undefined;

    known = meta !== undefined;
    columns.push(
      meta === undefined ? { type: 0, meta: [Number(type), 0] } : { type: Number(type), meta },
    );
  }

  return columns;
};

const namesOf = (optional: ByteReader) => {
  while (optional.remaining() > 0) {
    const type = optional.uint(1);
    const value = byteReader(optional.take(optional.lengthEncoded()));

    if (type === NAMES_METADATA) {
      const names: Array<string> = [];

      while (value.remaining() > 0) {
        names.push(value.take(value.lengthEncoded()).toString("utf8"));
      }

      return names;
    }
  }

  return undefined;
};

export const parseTableMap = (body: Buffer): TableMap => {
  const reader = byteReader(body);
  const id = reader.uint(6);

  reader.take(2);

  const database = reader.take(reader.uint(1)).toString("utf8");

  reader.take(1);

  const table = reader.take(reader.uint(1)).toString("utf8");

  reader.take(1);

  const types = reader.take(reader.lengthEncoded());
  const columns = columnsOf(types, byteReader(reader.take(reader.lengthEncoded())));

  reader.take(Math.ceil(types.length / 8));

  return { id, database, table, columns, names: namesOf(reader) };
};

const DIGIT_BYTES = [0, 1, 1, 2, 2, 3, 3, 4, 4, 4];

const decimalHalf = (digits: number) => Math.floor(digits / 9) * 4 + (DIGIT_BYTES[digits % 9] ?? 0);

export const stringShape = ([first, second]: Column["meta"]) => ({
  real: first | 0x30,
  length: (((first & 0x30) ^ 0x30) << 4) | second,
});

export const valueOf = ({ type, meta }: Column, reader: ByteReader): Buffer => {
  const fixed = FIXED.get(type);

  if (fixed !== undefined) {
    return reader.take(fixed);
  }

  const fractional = FRACTIONAL.get(type);

  if (fractional !== undefined) {
    return reader.take(fractional + Math.ceil(meta[0] / 2));
  }

  if (LENGTH_PREFIXED.has(type)) {
    return reader.take(reader.uint(meta[0]));
  }

  switch (type) {
    case TYPE.varchar:
    case TYPE.varString:
      return reader.take(reader.uint(meta[0] + meta[1] * 256 > 255 ? 2 : 1));
    case BIT:
      return reader.take(meta[1] + (meta[0] > 0 ? 1 : 0));
    case NEWDECIMAL:
      return reader.take(decimalHalf(meta[0] - meta[1]) + decimalHalf(meta[1]));
    case TYPE.string: {
      const { real, length } = stringShape(meta);

      return real === ENUM || real === SET
        ? reader.take(length)
        : reader.take(reader.uint(length > 255 ? 2 : 1));
    }
    default:
      return unreadable(`the table has a column of the unknown type ${meta[0]}`);
  }
};

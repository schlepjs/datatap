import { isoTimestamptz } from "@datatap/sql";
import type { SourceValue, SqlValue } from "@datatap/sql";

import { PARSERS } from "../values.ts";
import { byteReader, unreadable } from "./bytes.ts";
import type { ByteReader } from "./bytes.ts";
import { stringShape, TYPE, valueOf } from "./columns.ts";
import type { Column, TableMap } from "./columns.ts";
import type { RowsChange } from "./events.ts";

export interface KeyColumn {
  readonly name: string;
  readonly kind: "int" | "text" | "binary" | "date" | "datetime" | "timestamp";
  readonly unsigned: boolean;
}

interface KeyPart {
  readonly value: SourceValue;
  readonly param: SqlValue;
}

export type Key = ReadonlyArray<KeyPart>;

const INTEGERS = new Map<number, string>([
  [TYPE.tiny, "TINY"],
  [TYPE.short, "SHORT"],
  [TYPE.int24, "INT24"],
  [TYPE.long, "LONG"],
  [TYPE.longlong, "LONGLONG"],
]);

const digits = (value: number | bigint, width: number) => String(value).padStart(width, "0");

const dayText = (year: number | bigint, month: number | bigint, day: number | bigint) =>
  `${digits(year, 4)}-${digits(month, 2)}-${digits(day, 2)}`;

const fractionText = (bytes: Buffer, precision: number) => {
  if (precision === 0) {
    return "";
  }

  const micros = bytes.readUIntBE(0, bytes.length) * 100 ** (3 - bytes.length);

  return `.${digits(micros, 6).slice(0, precision)}`;
};

const DATETIME_OFFSET = 0x80_00_00_00_00n;

const datetimeText = (bytes: Buffer, precision: number) => {
  const packed = BigInt(bytes.readUIntBE(0, 5)) - DATETIME_OFFSET;
  const yearMonth = packed >> 22n;
  const time = [(packed >> 12n) & 31n, (packed >> 6n) & 63n, packed & 63n]
    .map((part) => digits(part, 2))
    .join(":");

  return `${dayText(yearMonth / 13n, yearMonth % 13n, (packed >> 17n) & 31n)} ${time}${fractionText(bytes.subarray(5), precision)}`;
};

const timestampText = (bytes: Buffer, precision: number) => {
  const seconds = bytes.readUInt32BE(0);
  const whole =
    seconds === 0
      ? "0000-00-00 00:00:00"
      : new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ");

  return `${whole}${fractionText(bytes.subarray(4), precision)}`;
};

const integerPart = (type: number, bytes: Buffer, unsigned: boolean): KeyPart | undefined => {
  const name = INTEGERS.get(type);

  if (name === undefined) {
    return undefined;
  }

  const read = bytes.reduceRight((total, byte) => (total << 8n) | BigInt(byte), 0n);
  const exact = unsigned ? read : BigInt.asIntN(bytes.length * 8, read);

  return { value: (PARSERS.get(name) ?? Number)(String(exact)), param: exact };
};

const asIs = (text: string): KeyPart => ({ value: text, param: text });

const bytesPart = (column: Column, bytes: Buffer): KeyPart | undefined => {
  if (
    column.type !== TYPE.string &&
    column.type !== TYPE.varchar &&
    column.type !== TYPE.varString
  ) {
    return undefined;
  }

  const width = column.type === TYPE.string ? stringShape(column.meta).length : bytes.length;
  const padded = Buffer.alloc(Math.max(width, bytes.length));

  bytes.copy(padded);

  return asIs(`\\x${padded.toString("hex")}`);
};

const keyPart = (key: KeyColumn, column: Column, bytes: Buffer): KeyPart | undefined => {
  switch (key.kind) {
    case "int":
      return integerPart(column.type, bytes, key.unsigned);
    case "text":
      return column.type === TYPE.string ||
        column.type === TYPE.varchar ||
        column.type === TYPE.varString
        ? asIs(bytes.toString("utf8"))
        : undefined;
    case "binary":
      return bytesPart(column, bytes);
    case "date": {
      if (column.type !== TYPE.date) {
        return undefined;
      }

      const packed = bytes.readUIntLE(0, 3);

      return asIs(dayText(packed >> 9, (packed >> 5) & 15, packed & 31));
    }
    case "datetime":
      return column.type === TYPE.datetime2 ? asIs(datetimeText(bytes, column.meta[0])) : undefined;
    case "timestamp": {
      if (column.type !== TYPE.timestamp2) {
        return undefined;
      }

      const text = timestampText(bytes, column.meta[0]);

      return { value: isoTimestamptz(`${text}+00`), param: text };
    }
  }
};

const bit = (bitmap: Buffer, index: number) => ((bitmap[index >> 3] ?? 0) & (1 << (index % 8))) > 0;

const imageReader = (table: TableMap, keys: ReadonlyArray<KeyColumn>, reader: ByteReader) => {
  const positions = keys.map(({ name }) => {
    const position = table.names?.indexOf(name) ?? -1;

    return position === -1
      ? unreadable(`a change to "${table.table}" was logged without a column "${name}"`)
      : position;
  });

  return (present: Buffer) => {
    const shown = table.columns.map((_, index) => bit(present, index));
    const nulls = reader.take(Math.ceil(shown.filter(Boolean).length / 8));
    const parts: Array<KeyPart | undefined> = keys.map(() => undefined);
    let found = 0;

    table.columns.forEach((column, index) => {
      if (!shown[index]) {
        return;
      }

      const isNull = bit(nulls, found);
      const keyIndex = positions.indexOf(index);
      const key = keys[keyIndex];

      found += 1;

      if (isNull) {
        if (key !== undefined) {
          unreadable(`a change to "${table.table}" has NULL in the key column "${key.name}"`);
        }

        return;
      }

      const bytes = valueOf(column, reader);

      if (key !== undefined) {
        parts[keyIndex] =
          keyPart(key, column, bytes) ??
          unreadable(`the column "${key.name}" had another type when it was logged`);
      }
    });

    return parts;
  };
};

const PARTIAL_JSON = 1;

const PARTIAL_KEY_HINT =
  "An insert logged with binlog_row_image = MINIMAL leaves out a key column that it does not set. Set binlog_row_image = FULL on the server, reconnect the sessions that write to the table, then run with fullRefresh: true.";

const whole = (table: TableMap, parts: ReadonlyArray<KeyPart | undefined>): Key => {
  const key = parts.filter((part) => part !== undefined);

  return key.length === parts.length
    ? key
    : unreadable(
        `a change to "${table.table}" does not carry its whole primary key`,
        PARTIAL_KEY_HINT,
      );
};

export interface ChangedRow {
  readonly before: Key | undefined;
  readonly after: Key | undefined;
}

export const rowsTableId = (body: Buffer) => byteReader(body).uint(6);

export const changedRows = (
  table: TableMap,
  change: RowsChange,
  body: Buffer,
  keys: ReadonlyArray<KeyColumn>,
): ReadonlyArray<ChangedRow> => {
  const reader = byteReader(body);

  reader.take(8);
  reader.take(reader.uint(2) - 2);

  const bitmapBytes = Math.ceil(reader.lengthEncoded() / 8);
  const present = reader.take(bitmapBytes);
  const presentAfter =
    change === "update" || change === "partial-update" ? reader.take(bitmapBytes) : present;
  const image = imageReader(table, keys, reader);
  const jsonColumns = table.columns.filter(({ type }) => type === TYPE.json).length;
  const rows: Array<ChangedRow> = [];

  while (reader.remaining() > 0) {
    if (change === "write") {
      rows.push({ before: undefined, after: whole(table, image(present)) });
    } else {
      const before = whole(table, image(present));

      if (change === "delete") {
        rows.push({ before, after: undefined });
      } else {
        if (change === "partial-update" && (reader.lengthEncoded() & PARTIAL_JSON) !== 0) {
          reader.take(Math.ceil(jsonColumns / 8));
        }

        const after = image(presentAfter).map((part, index) => part ?? before[index]);

        rows.push({ before, after: whole(table, after) });
      }
    }
  }

  return rows;
};

import { zstdDecompressSync } from "node:zlib";

import { byteReader, unreadable } from "./bytes.ts";
import type { ByteReader } from "./bytes.ts";

export interface Statement {
  readonly bytes: Buffer;
  readonly client: number | undefined;
  readonly sqlMode: number | undefined;
}

export type RowsChange = "write" | "update" | "partial-update" | "delete";

export type BinlogEvent =
  | { readonly kind: "format"; readonly checksum: boolean }
  | {
      readonly kind: "gtid";
      readonly uuid: string;
      readonly gno: bigint;
      readonly time: bigint | undefined;
    }
  | { readonly kind: "tagged-gtid" | "xid" | "ignored" }
  | ({ readonly kind: "query"; readonly database: string } & Statement)
  | { readonly kind: "xa-prepare"; readonly onePhase: boolean }
  | { readonly kind: "table-map"; readonly body: Buffer }
  | { readonly kind: "rows"; readonly change: RowsChange; readonly body: Buffer }
  | { readonly kind: "payload"; readonly body: Buffer }
  | { readonly kind: "unreadable" | "lost"; readonly detail: string };

const HEADER_BYTES = 19;
const CHECKSUM_BYTES = 4;
const SIZE_AT = 9;
const FLAGS_AT = 17;
const TYPE_AT = 4;
const IGNORABLE_FLAG = 0x80;

const QUERY = 2;
const FORMAT_DESCRIPTION = 15;
const XID = 16;
const EXECUTE_LOAD_QUERY = 18;
const TABLE_MAP = 19;
const INCIDENT = 26;
const GTID = 33;
const ANONYMOUS_GTID = 34;
const XA_PREPARE = 38;
const TRANSACTION_PAYLOAD = 40;
const GTID_TAGGED = 42;

const IGNORABLE = new Set([3, 4, 5, 9, 11, 13, 14, 17, 27, 29, 35, 36, 37, 41]);

const ROWS = new Map<number, RowsChange>([
  [30, "write"],
  [31, "update"],
  [32, "delete"],
  [39, "partial-update"],
]);

const UNREADABLE = new Map([
  [23, "it holds a row event of a version before MySQL 5.6"],
  [24, "it holds a row event of a version before MySQL 5.6"],
  [25, "it holds a row event of a version before MySQL 5.6"],
]);

const LOST = new Map([
  [INCIDENT, "MySQL logged an incident, which says that the log lost events"],
  [ANONYMOUS_GTID, "it holds a transaction without a GTID"],
]);

const LOGICAL_CLOCK = 2;
const LOGICAL_CLOCK_BYTES = 16;
const TIME_BYTES = 7;
const HIGH_BYTE_AT = 6;
const ORIGINAL_FOLLOWS = 0x80;

const QUERY_POST_HEADER = 13;
const LOAD_QUERY_POST_HEADER = 26;

const FLAGS_STATUS = 0;
const SQL_MODE_STATUS = 1;
const AUTO_INCREMENT_STATUS = 3;
const CHARSET_STATUS = 4;
const CATALOG_STATUS = 6;

const UNKNOWN_SESSION = { sqlMode: undefined, client: undefined };

const statusOf = (bytes: Buffer): Pick<Statement, "client" | "sqlMode"> => {
  const reader = byteReader(bytes);
  let sqlMode: number | undefined;

  while (reader.remaining() > 0) {
    switch (reader.uint(1)) {
      case FLAGS_STATUS:
      case AUTO_INCREMENT_STATUS:
        reader.take(4);
        break;
      case SQL_MODE_STATUS:
        sqlMode = reader.take(8).readUInt32LE(0);
        break;
      case CATALOG_STATUS:
        reader.take(reader.uint(1));
        break;
      case CHARSET_STATUS:
        return { sqlMode, client: reader.uint(2) };
      default:
        return UNKNOWN_SESSION;
    }
  }

  return UNKNOWN_SESSION;
};

const queryOf = (body: Buffer, postHeader: number): BinlogEvent => {
  const reader = byteReader(body);

  reader.take(8);

  const databaseBytes = reader.uint(1);

  reader.take(2);

  const statusBytes = reader.uint(2);

  reader.take(postHeader - QUERY_POST_HEADER);

  const status = statusOf(reader.take(statusBytes));

  const database = reader.take(databaseBytes).toString("utf8");

  reader.take(1);

  return { kind: "query", database, bytes: reader.take(reader.remaining()), ...status };
};

const uuidOf = (bytes: Buffer) => {
  const hex = bytes.toString("hex");

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const microsOf = (bytes: Buffer) =>
  BigInt(bytes.readUIntLE(0, HIGH_BYTE_AT)) |
  (BigInt(bytes.readUInt8(HIGH_BYTE_AT) & ~ORIGINAL_FOLLOWS) << 48n);

const commitTime = (reader: ByteReader) => {
  if (reader.remaining() === 0 || reader.uint(1) !== LOGICAL_CLOCK) {
    return undefined;
  }

  reader.take(LOGICAL_CLOCK_BYTES);

  const immediate = reader.take(TIME_BYTES);

  return microsOf(
    (immediate.readUInt8(HIGH_BYTE_AT) & ORIGINAL_FOLLOWS) === 0
      ? immediate
      : reader.take(TIME_BYTES),
  );
};

const gtidOf = (body: Buffer): BinlogEvent => {
  const reader = byteReader(body);

  reader.take(1);

  const uuid = uuidOf(reader.take(16));
  const gno = reader.take(8).readBigInt64LE(0);

  return { kind: "gtid", uuid, gno, time: commitTime(reader) };
};

const bodyEvent = (type: number, flags: number, body: Buffer): BinlogEvent => {
  const change = ROWS.get(type);

  if (change !== undefined) {
    return { kind: "rows", change, body };
  }

  switch (type) {
    case QUERY:
      return queryOf(body, QUERY_POST_HEADER);
    case EXECUTE_LOAD_QUERY:
      return queryOf(body, LOAD_QUERY_POST_HEADER);
    case GTID:
      return gtidOf(body);
    case GTID_TAGGED:
      return { kind: "tagged-gtid" };
    case XID:
      return { kind: "xid" };
    case XA_PREPARE:
      return { kind: "xa-prepare", onePhase: body[0] === 1 };
    case TABLE_MAP:
      return { kind: "table-map", body };
    case TRANSACTION_PAYLOAD:
      return { kind: "payload", body };
    default: {
      const lost = LOST.get(type);

      if (lost !== undefined) {
        return { kind: "lost", detail: lost };
      }

      const known = UNREADABLE.get(type);

      if (known !== undefined) {
        return { kind: "unreadable", detail: known };
      }

      return IGNORABLE.has(type) || (flags & IGNORABLE_FLAG) !== 0
        ? { kind: "ignored" }
        : { kind: "unreadable", detail: `it holds an event of the unknown type ${type}` };
    }
  }
};

const checksumOf = (bytes: Buffer): BinlogEvent => {
  const algorithm = bytes.at(-CHECKSUM_BYTES - 1);

  return algorithm === 0 || algorithm === 1
    ? { kind: "format", checksum: algorithm === 1 }
    : { kind: "unreadable", detail: `it uses the unknown checksum ${String(algorithm)}` };
};

export const decodeEvent = (bytes: Buffer, checksum: boolean): BinlogEvent => {
  if (bytes.length < HEADER_BYTES || bytes.readUInt32LE(SIZE_AT) !== bytes.length) {
    return { kind: "unreadable", detail: "an event has another size than its header says" };
  }

  const type = bytes.readUInt8(TYPE_AT);

  return type === FORMAT_DESCRIPTION
    ? checksumOf(bytes)
    : bodyEvent(
        type,
        bytes.readUInt16LE(FLAGS_AT),
        bytes.subarray(HEADER_BYTES, bytes.length - (checksum ? CHECKSUM_BYTES : 0)),
      );
};

const PAYLOAD_END = 0;
const PAYLOAD_SIZE = 1;
const COMPRESSION = 2;
const UNCOMPRESSED_SIZE = 3;
const ZSTD = 0;
const NONE = 255;

const payloadFields = (body: Buffer) => {
  const reader = byteReader(body);
  const fields = new Map<number, number>();

  for (let type = reader.lengthEncoded(); type !== PAYLOAD_END; type = reader.lengthEncoded()) {
    fields.set(type, byteReader(reader.take(reader.lengthEncoded())).lengthEncoded());
  }

  return { fields, payload: reader.take(fields.get(PAYLOAD_SIZE) ?? reader.remaining()) };
};

export const unpackPayload = (body: Buffer): ReadonlyArray<Buffer> => {
  const { fields, payload } = payloadFields(body);
  const compression = fields.get(COMPRESSION);

  if (compression !== ZSTD && compression !== NONE) {
    return unreadable(`a transaction uses the unknown compression ${String(compression)}`);
  }

  const events = compression === ZSTD ? zstdDecompressSync(payload) : payload;

  if (events.length !== (fields.get(UNCOMPRESSED_SIZE) ?? events.length)) {
    return unreadable("a compressed transaction has another size than it says");
  }

  const reader = byteReader(events);
  const found: Array<Buffer> = [];

  while (reader.remaining() > 0) {
    const header = reader.take(HEADER_BYTES);
    const rest = reader.take(header.readUInt32LE(SIZE_AT) - HEADER_BYTES);

    found.push(Buffer.concat([header, rest]));
  }

  return found;
};

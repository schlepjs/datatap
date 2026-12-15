import { Schema } from "effect";

type TupleColumn =
  | { readonly kind: "null" }
  | { readonly kind: "unchanged" }
  | { readonly kind: "text"; readonly text: string };

export type Tuple = ReadonlyArray<TupleColumn>;

interface RelationColumn {
  readonly name: string;
  readonly typeOid: number;
  readonly key: boolean;
}

export interface Relation {
  readonly id: number;
  readonly schema: string;
  readonly name: string;
  readonly columns: ReadonlyArray<RelationColumn>;
}

export type PgoutputMessage =
  | { readonly kind: "begin" }
  | { readonly kind: "commit"; readonly endLsn: bigint }
  | ({ readonly kind: "relation" } & Relation)
  | { readonly kind: "insert"; readonly relation: number; readonly new: Tuple }
  | {
      readonly kind: "update";
      readonly relation: number;
      readonly key: Tuple | undefined;
      readonly old: Tuple | undefined;
      readonly new: Tuple;
    }
  | { readonly kind: "delete"; readonly relation: number; readonly before: Tuple }
  | { readonly kind: "truncate"; readonly relations: ReadonlyArray<number> }
  | { readonly kind: "other" }
  | { readonly kind: "malformed"; readonly reason: string };

class Malformed extends Schema.TaggedError<Malformed, { readonly brand: unique symbol }>()(
  "Malformed",
  { reason: Schema.String },
) {}

const TAG = {
  begin: 0x42,
  commit: 0x43,
  relation: 0x52,
  insert: 0x49,
  update: 0x55,
  delete: 0x44,
  truncate: 0x54,
  newTuple: 0x4e,
  keyTuple: 0x4b,
  oldTuple: 0x4f,
  nullColumn: 0x6e,
  unchangedColumn: 0x75,
  textColumn: 0x74,
} as const;

const utf8 = new TextDecoder("utf-8", { fatal: true });

class Cursor {
  private offset = 0;
  private readonly bytes: Uint8Array;
  private readonly view: DataView;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private take(length: number) {
    if (this.offset + length > this.bytes.length) {
      throw new Malformed({
        reason: "it ends early",
      });
    }

    const at = this.offset;

    this.offset += length;

    return at;
  }

  int8() {
    return this.view.getUint8(this.take(1));
  }

  int16() {
    return this.view.getUint16(this.take(2));
  }

  int32() {
    return this.view.getInt32(this.take(4));
  }

  int64() {
    return this.view.getBigUint64(this.take(8));
  }

  text(length: number) {
    const at = this.take(length);

    try {
      return utf8.decode(this.bytes.subarray(at, at + length));
    } catch {
      throw new Malformed({ reason: "it holds text that is not UTF-8" });
    }
  }

  cstring() {
    const end = this.bytes.indexOf(0, this.offset);

    if (end === -1) {
      throw new Malformed({ reason: "it holds a string without its end" });
    }

    const value = this.text(end - this.offset);

    this.offset += 1;

    return value;
  }

  done() {
    if (this.offset !== this.bytes.length) {
      throw new Malformed({ reason: "it has bytes after its end" });
    }
  }
}

const tuple = (cursor: Cursor): Tuple => {
  const count = cursor.int16();
  const columns: Array<TupleColumn> = [];

  for (let index = 0; index < count; index += 1) {
    const kind = cursor.int8();

    if (kind === TAG.nullColumn) {
      columns.push({ kind: "null" });
    } else if (kind === TAG.unchangedColumn) {
      columns.push({ kind: "unchanged" });
    } else if (kind === TAG.textColumn) {
      columns.push({ kind: "text", text: cursor.text(cursor.int32()) });
    } else {
      throw new Malformed({ reason: `it holds a column of kind ${kind}, which is not text` });
    }
  }

  return columns;
};

const relation = (cursor: Cursor): PgoutputMessage => {
  const id = cursor.int32();
  const schema = cursor.cstring();
  const name = cursor.cstring();

  cursor.int8();

  const count = cursor.int16();
  const columns: Array<RelationColumn> = [];

  for (let index = 0; index < count; index += 1) {
    const flags = cursor.int8();
    const columnName = cursor.cstring();
    const typeOid = cursor.int32();

    cursor.int32();
    columns.push({ name: columnName, typeOid, key: (flags & 1) === 1 });
  }

  return { kind: "relation", id, schema, name, columns };
};

const update = (cursor: Cursor): PgoutputMessage => {
  const id = cursor.int32();
  let key: Tuple | undefined;
  let old: Tuple | undefined;
  let marker = cursor.int8();

  if (marker === TAG.keyTuple) {
    key = tuple(cursor);
    marker = cursor.int8();
  } else if (marker === TAG.oldTuple) {
    old = tuple(cursor);
    marker = cursor.int8();
  }

  if (marker !== TAG.newTuple) {
    throw new Malformed({ reason: "it has an update without its new row" });
  }

  return { kind: "update", relation: id, key, old, new: tuple(cursor) };
};

const deletion = (cursor: Cursor): PgoutputMessage => {
  const id = cursor.int32();
  const marker = cursor.int8();

  if (marker === TAG.keyTuple || marker === TAG.oldTuple) {
    return { kind: "delete", relation: id, before: tuple(cursor) };
  }

  throw new Malformed({ reason: "it has a delete without its key" });
};

const truncate = (cursor: Cursor): PgoutputMessage => {
  const count = cursor.int32();

  cursor.int8();

  const relations: Array<number> = [];

  for (let index = 0; index < count; index += 1) {
    relations.push(cursor.int32());
  }

  return { kind: "truncate", relations };
};

const body = (tag: number, cursor: Cursor): PgoutputMessage => {
  switch (tag) {
    case TAG.begin: {
      cursor.int64();
      cursor.int64();
      cursor.int32();

      return { kind: "begin" };
    }
    case TAG.commit: {
      cursor.int8();
      cursor.int64();

      const endLsn = cursor.int64();

      cursor.int64();

      return { kind: "commit", endLsn };
    }
    case TAG.relation:
      return relation(cursor);
    case TAG.insert: {
      const id = cursor.int32();

      if (cursor.int8() !== TAG.newTuple) {
        throw new Malformed({ reason: "it has an insert without its new row" });
      }

      return { kind: "insert", relation: id, new: tuple(cursor) };
    }
    case TAG.update:
      return update(cursor);
    case TAG.delete:
      return deletion(cursor);
    case TAG.truncate:
      return truncate(cursor);
    default:
      return { kind: "other" };
  }
};

export const decodeMessage = (bytes: Uint8Array): PgoutputMessage => {
  if (bytes.length === 0) {
    return { kind: "malformed", reason: "it is empty" };
  }

  const cursor = new Cursor(bytes);

  try {
    const tag = cursor.int8();
    const message = body(tag, cursor);

    if (message.kind !== "other") {
      cursor.done();
    }

    return message;
  } catch (error) {
    if (Schema.is(Malformed)(error)) {
      return { kind: "malformed", reason: String(error.reason) };
    }

    throw error;
  }
};

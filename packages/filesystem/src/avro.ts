import { compileRoot } from "./avro/schema.ts";
import { AvroError, fail, SHORT, Tap } from "./avro/tap.ts";

export { AvroError };

export type AvroCodec = "null" | "deflate" | "snappy";

interface AvroHeader {
  readonly codec: AvroCodec;
  readonly rows: (body: Uint8Array, count: number) => ReadonlyArray<object>;
}

export interface AvroBlock {
  readonly count: number;
  readonly body: Uint8Array;
  readonly header: AvroHeader;
}

export interface AvroSplitter {
  readonly write: (chunk: Uint8Array) => ReadonlyArray<AvroBlock>;
  readonly end: () => void;
}

interface Opened {
  readonly header: AvroHeader;
  readonly sync: Uint8Array;
}

const MAGIC = Uint8Array.of(0x4f, 0x62, 0x6a, 0x01);

const SYNC_SIZE = 16;

const CODECS: ReadonlyMap<string, AvroCodec> = new Map([
  ["null", "null"],
  ["deflate", "deflate"],
  ["snappy", "snappy"],
]);

const text = new TextDecoder();

const headerOf = (meta: ReadonlyMap<string, Uint8Array>): AvroHeader => {
  const named = meta.get("avro.codec");
  const name = named === undefined ? "null" : text.decode(named);
  const codec = CODECS.get(name);

  if (codec === undefined) {
    return fail(
      `is compressed with the "${name}" codec, which datatap does not read.`,
      "Rewrite the file with the deflate or snappy codec.",
    );
  }

  const schema = meta.get("avro.schema");

  return schema === undefined
    ? fail("has no schema in its header.")
    : { codec, rows: compileRoot(text.decode(schema)) };
};

const checkMagic = (bytes: Uint8Array) => {
  for (let index = 0; index < Math.min(bytes.length, MAGIC.length); index += 1) {
    if (bytes[index] !== MAGIC[index]) {
      fail(
        "is not an Avro object container file.",
        "A container file starts with the bytes Obj and 1. A single Avro message, as Kafka or a schema registry sends it, is not supported.",
      );
    }
  }
};

const ahead = <A>(run: () => A): A | undefined => {
  try {
    return run();
  } catch (error) {
    if (error === SHORT) {
      return undefined;
    }

    throw error;
  }
};

export const avroSplitter = (): AvroSplitter => {
  let rest: Uint8Array = new Uint8Array(0);
  let opened: Opened | undefined;

  const openHeader = () => {
    checkMagic(rest);
    const tap = new Tap(rest);
    const meta = new Map<string, Uint8Array>();
    const sync = ahead(() => {
      tap.take(MAGIC.length);
      tap.each(() => meta.set(tap.text(), tap.blob()));

      return tap.take(SYNC_SIZE);
    });

    if (sync === undefined) {
      return undefined;
    }

    rest = rest.subarray(tap.at);

    return { header: headerOf(meta), sync };
  };

  const nextBlock = ({ header, sync }: Opened) => {
    const tap = new Tap(rest);
    const frame = ahead(() => [tap.long(), tap.long()] as const);

    if (frame === undefined) {
      return undefined;
    }

    const [count, size] = frame;

    if (count < 0 || size < 0) {
      return fail("has a block with a negative size.");
    }

    const end = tap.at + Number(size);

    if (end + SYNC_SIZE > rest.length) {
      return undefined;
    }

    if (sync.some((byte, index) => rest[end + index] !== byte)) {
      return fail("has a block that does not end in the file's sync marker.");
    }

    const block: AvroBlock = { count: Number(count), body: rest.subarray(tap.at, end), header };
    rest = rest.subarray(end + SYNC_SIZE);

    return block;
  };

  return {
    write: (chunk) => {
      const joined = new Uint8Array(rest.length + chunk.length);
      joined.set(rest);
      joined.set(chunk, rest.length);
      rest = joined;

      opened ??= openHeader();
      const blocks: Array<AvroBlock> = [];

      if (opened === undefined) {
        return blocks;
      }

      for (let block = nextBlock(opened); block !== undefined; block = nextBlock(opened)) {
        blocks.push(block);
      }

      return blocks;
    },
    end: () => {
      if (opened === undefined) {
        fail("ends inside its header.");
      }

      if (rest.length > 0) {
        fail("ends inside a block.");
      }
    },
  };
};

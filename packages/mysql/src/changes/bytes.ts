import { Schema } from "effect";

export class Faulted extends Schema.TaggedError<Faulted, { readonly brand: unique symbol }>()(
  "Faulted",
  { message: Schema.String, hint: Schema.String },
) {}

export const REFRESH_HINT = "Run with fullRefresh: true to load the table again.";

export const unreadable = (detail: string, hint = REFRESH_HINT): never => {
  throw new Faulted({ message: `datatap cannot follow the binary log: ${detail}.`, hint });
};

const LENGTH_2 = 0xfc;
const LENGTH_3 = 0xfd;
const LENGTH_8 = 0xfe;
const MAX_UINT_BYTES = 6;

export const byteReader = (bytes: Buffer) => {
  let offset = 0;

  const take = (length: number) => {
    if (length < 0 || length > bytes.length - offset) {
      return unreadable("an event is shorter than its fields say");
    }

    offset += length;

    return bytes.subarray(offset - length, offset);
  };
  const uint = (length: number) => {
    if (length > MAX_UINT_BYTES) {
      return unreadable(`an event holds a ${length} byte number`);
    }

    return take(length).readUIntLE(0, length);
  };
  const lengthEncoded = () => {
    const first = uint(1);

    if (first < 251) {
      return first;
    }

    if (first === LENGTH_2) {
      return uint(2);
    }

    if (first === LENGTH_3) {
      return uint(3);
    }

    return first === LENGTH_8
      ? Number(take(8).readBigUInt64LE(0))
      : unreadable("an event holds a length that is not one");
  };

  return { take, uint, lengthEncoded, remaining: () => bytes.length - offset };
};

export type ByteReader = ReturnType<typeof byteReader>;

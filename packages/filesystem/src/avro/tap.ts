import { Schema } from "effect";

export class AvroError extends Schema.TaggedError<AvroError, { readonly brand: unique symbol }>()(
  "AvroError",
  { reason: Schema.String, hint: Schema.UndefinedOr(Schema.String) },
) {}

export const fail = (reason: string, hint?: string): never => {
  throw new AvroError({ reason, hint });
};

export const SHORT = new AvroError({
  reason: "holds a count, a length or a value that reaches past the end of its block.",
  hint: undefined,
});

const MAX_VARINT_BYTES = 10;

const NARROW_VARINT_BYTES = 4;

const decoder = new TextDecoder();

export class Tap {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  at = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  need(size: number) {
    if (size > this.bytes.length - this.at) {
      throw SHORT;
    }
  }

  take(size: number) {
    this.need(size);
    const start = this.at;
    this.at += size;

    return this.bytes.subarray(start, this.at);
  }

  long(): number | bigint {
    let byte = this.byte();
    let low = byte & 0x7f;
    let read = 1;

    while ((byte & 0x80) !== 0 && read < NARROW_VARINT_BYTES) {
      byte = this.byte();
      low |= (byte & 0x7f) << (7 * read);
      read += 1;
    }

    if ((byte & 0x80) === 0) {
      return (low >>> 1) ^ -(low & 1);
    }

    let wide = BigInt(low);

    while ((byte & 0x80) !== 0) {
      if (read === MAX_VARINT_BYTES) {
        return fail("has a number that is longer than 10 bytes.");
      }

      byte = this.byte();
      wide |= BigInt(byte & 0x7f) << BigInt(7 * read);
      read += 1;
    }

    const unsigned = BigInt.asUintN(64, wide);
    const value = (unsigned >> 1n) ^ -(unsigned & 1n);

    return value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER
      ? Number(value)
      : value;
  }

  float() {
    this.need(4);
    this.at += 4;

    return this.view.getFloat32(this.at - 4, true);
  }

  double() {
    this.need(8);
    this.at += 8;

    return this.view.getFloat64(this.at - 8, true);
  }

  blob() {
    const size = this.long();

    return size < 0 ? fail("has a negative length.") : this.take(Number(size));
  }

  text() {
    return decoder.decode(this.blob());
  }

  each(item: () => void) {
    const room = this.bytes.length - this.at;
    let total = 0;

    for (let count = this.long(); count !== 0; count = this.long()) {
      if (count < 0) {
        count = -count;
        this.long();
      }

      total += Number(count);

      // shortcut: arrays of zero-width items longer than the rest of the block are rejected, upgrade when a real file holds one
      if (total > room) {
        throw SHORT;
      }

      for (let left = Number(count); left > 0; left -= 1) {
        item();
      }
    }
  }

  private byte() {
    const byte = this.bytes[this.at];

    if (byte === undefined) {
      throw SHORT;
    }

    this.at += 1;

    return byte;
  }
}

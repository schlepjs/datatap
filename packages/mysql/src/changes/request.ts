import type { GtidSet } from "./gtid.ts";

export interface Outgoing {
  readonly buffer: Buffer;
  readonly length: () => number;
  readonly writeHeader: (sequence: number) => void;
}

const UUID_BYTES = 16;
const WORD_BYTES = 8;
const encodeGtidSet = (set: GtidSet) => {
  const size = [...set.values()].reduce(
    (total, intervals) => total + UUID_BYTES + WORD_BYTES + intervals.length * 2 * WORD_BYTES,
    WORD_BYTES,
  );
  const bytes = Buffer.alloc(size);
  let offset = bytes.writeBigUInt64LE(BigInt(set.size), 0);

  for (const [uuid, intervals] of set) {
    offset += bytes.write(uuid.replaceAll("-", ""), offset, "hex");
    offset = bytes.writeBigUInt64LE(BigInt(intervals.length), offset);

    for (const [start, end] of intervals) {
      offset = bytes.writeBigUInt64LE(start, offset);
      offset = bytes.writeBigUInt64LE(end, offset);
    }
  }

  return bytes;
};

const BINLOG_DUMP_GTID = 0x1e;
const NON_BLOCK = 0x01;
export const PACKET_HEADER = 4;
const FIRST_EVENT_POSITION = 4n;
const FIXED_BYTES = 1 + 2 + 4 + 4 + 8 + 4;
export const dumpRequest = (serverId: number, set: GtidSet): Outgoing => {
  const gtids = encodeGtidSet(set);
  const buffer = Buffer.alloc(PACKET_HEADER + FIXED_BYTES + gtids.length);
  let offset = buffer.writeUInt8(BINLOG_DUMP_GTID, PACKET_HEADER);

  offset = buffer.writeUInt16LE(NON_BLOCK, offset);
  offset = buffer.writeUInt32LE(serverId, offset);
  offset = buffer.writeUInt32LE(0, offset);
  offset = buffer.writeBigUInt64LE(FIRST_EVENT_POSITION, offset);
  offset = buffer.writeUInt32LE(gtids.length, offset);
  gtids.copy(buffer, offset);

  return {
    buffer,
    length: () => buffer.length,
    writeHeader: (sequence) => {
      buffer.writeUIntLE(buffer.length - PACKET_HEADER, 0, 3);
      buffer.writeUInt8(sequence, 3);
    },
  };
};

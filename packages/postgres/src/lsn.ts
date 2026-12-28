export { LSN_FIELD } from "@datatap/sql";

const SEQUENCE_DIGITS = 12;
const LSN_TEXT = /^([0-9A-F]{1,8})\/([0-9A-F]{1,8})$/i;
const LSN_VALUE = /^(0|[1-9]\d*)\.\d+$/;
const LOW_WORD = 0xff_ff_ff_ffn;
const HIGH_SHIFT = 32n;
const HEX = 16;

export const parseLsn = (text: string) => {
  const match = LSN_TEXT.exec(text);

  return match === null
    ? undefined
    : (BigInt(`0x${match[1] ?? ""}`) << HIGH_SHIFT) | BigInt(`0x${match[2] ?? ""}`);
};

export const formatLsn = (lsn: bigint) =>
  `${(lsn >> HIGH_SHIFT).toString(HEX).toUpperCase()}/${(lsn & LOW_WORD).toString(HEX).toUpperCase()}`;

export const lsnValue = (lsn: bigint, sequence: number) =>
  `${lsn}.${String(sequence).padStart(SEQUENCE_DIGITS, "0")}`;

export const lsnOfValue = (value: string | number | undefined) => {
  const match = typeof value === "string" ? LSN_VALUE.exec(value) : null;

  return match === null ? undefined : BigInt(match[1] ?? "");
};

import type { CursorValue } from "@datatap/core";

const COUNT_DIGITS = 20;
const SEQUENCE_DIGITS = 12;
const CURSOR = /^(\d{20})\|(.*)$/s;

const counted = (count: bigint) => String(count).padStart(COUNT_DIGITS, "0");

export const changeCursor = (count: bigint, detail: string) => `${counted(count)}|${detail}`;

export const readChangeCursor = (value: CursorValue) => {
  const match = typeof value === "string" ? CURSOR.exec(value) : null;

  return match === null ? undefined : { count: BigInt(match[1] ?? ""), detail: match[2] ?? "" };
};

export const changeStamp = (count: bigint) => {
  const below = count === 0n ? "-" : counted(count - 1n);

  return (sequence: number) => `${below}~${String(sequence).padStart(SEQUENCE_DIGITS, "0")}`;
};

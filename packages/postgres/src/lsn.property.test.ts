import { compareCursorValues } from "@datatap/core/internal";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { formatLsn, lsnOfValue, lsnValue, parseLsn } from "./lsn.ts";

const Word = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xff_ff_ff_ff }));

const Lsn = Schema.Struct({ high: Word, low: Word });

const lsnOf = ({ high, low }: typeof Lsn.Type) => (BigInt(high) << 32n) | BigInt(low);

const Sequence = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 999_999_999_999 }));

describe("log positions", () => {
  it.prop("reads back the text that Postgres prints for a position", [Lsn], ([words]) => {
    const lsn = lsnOf(words);

    expect(parseLsn(formatLsn(lsn))).toBe(lsn);
  });

  it.prop("reads back the position of a cursor value", [Lsn, Sequence], ([words, sequence]) => {
    const lsn = lsnOf(words);

    expect(lsnOfValue(lsnValue(lsn, sequence))).toBe(lsn);
  });

  it.prop(
    "orders cursor values by position, then by sequence",
    [Lsn, Sequence, Lsn, Sequence],
    ([leftWords, leftSequence, rightWords, rightSequence]) => {
      const leftLsn = lsnOf(leftWords);
      const rightLsn = lsnOf(rightWords);
      const expected =
        leftLsn === rightLsn
          ? Math.sign(leftSequence - rightSequence)
          : leftLsn < rightLsn
            ? -1
            : 1;

      expect(
        compareCursorValues(lsnValue(leftLsn, leftSequence), lsnValue(rightLsn, rightSequence)),
      ).toBe(expected === 0 ? 0 : expected);
    },
  );

  it("prints a position as Postgres does", () => {
    expect(formatLsn(BigInt("0xABCDEF01ABCDEF02"))).toBe("ABCDEF01/ABCDEF02");
  });

  it("refuses text that is not a position", () => {
    expect(
      [
        parseLsn("0/"),
        parseLsn("1234"),
        lsnOfValue("abc"),
        lsnOfValue(7),
        lsnOfValue(7.5),
        lsnOfValue(undefined),
      ].every((parsed) => parsed === undefined),
    ).toBe(true);
  });
});

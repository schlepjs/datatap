import { compareCursorValues } from "@datatap/core/internal";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { changeCursor, changeStamp, readChangeCursor } from "./position.ts";

const Count = Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: 0n, maximum: 10n ** 19n }));

const Sequence = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 999_999_999 }));

const Detail = Schema.Literals(["", "a:1-5", "a|b\nc", "~"]);

describe("change positions", () => {
  it.prop(
    "read back the count and the detail they were written from",
    [Count, Detail],
    ([count, detail]) => {
      expect(readChangeCursor(changeCursor(count, detail))).toStrictEqual({ count, detail });
    },
  );

  it.prop(
    "order the rows of a run below its cursor and above every earlier cursor",
    [Count, Count, Sequence, Sequence, Detail, Detail],
    ([first, second, early, late, before, after]) => {
      const [low, high] = first < second ? [first, second] : [second, first];
      const [left, right] = early < late ? [early, late] : [late, early];
      const stamp = changeStamp(high);

      expect(compareCursorValues(stamp(left), changeCursor(high, after))).toBe(-1);
      expect(Math.sign(compareCursorValues(stamp(left), stamp(right)) ?? Number.NaN)).toBe(
        Math.sign(left - right),
      );
      expect(compareCursorValues(changeCursor(low, before), stamp(left))).toBe(low < high ? -1 : 1);
    },
  );

  it.each([0, 12, "12|a", "1".repeat(21), `${"1".repeat(19)}|a`, `x${"1".repeat(20)}|a`])(
    "does not read %s as a cursor",
    (value) => {
      expect(readChangeCursor(value)).toBeUndefined();
    },
  );
});

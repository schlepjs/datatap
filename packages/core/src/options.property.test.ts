import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import {
  integerAtLeast,
  nonNegativeFinite,
  positiveFinite,
  requireNumber,
  safeIntegerAtLeast,
} from "./options.ts";

const VALUES = [
  "NaN",
  "Infinity",
  "-Infinity",
  "9007199254740992",
  "-9007199254740992",
  "-1",
  "-0.5",
  "0",
  "0.5",
  "1",
  "1.5",
] as const;

const Label = Schema.Literals(["batchSize", "deadline", "pageSize", "busyTimeoutMs", "ttl"]);

const Check = Schema.Literals([
  "positive-finite",
  "positive-finite-milliseconds",
  "non-negative-finite",
  "safe-0",
  "safe-1",
  "safe-1-positive-integer",
  "safe-1-whole-milliseconds",
  "any-0",
]);

type Check = typeof Check.Type;

const specification = (check: Check) => {
  switch (check) {
    case "positive-finite":
      return {
        rule: positiveFinite(),
        text: "a positive number",
        valid: (value: number) => Number.isFinite(value) && value > 0,
      };
    case "positive-finite-milliseconds":
      return {
        rule: positiveFinite("a positive number of milliseconds"),
        text: "a positive number of milliseconds",
        valid: (value: number) => Number.isFinite(value) && value > 0,
      };
    case "non-negative-finite":
      return {
        rule: nonNegativeFinite(),
        text: "zero or more",
        valid: (value: number) => Number.isFinite(value) && value >= 0,
      };
    case "safe-0":
      return {
        rule: safeIntegerAtLeast(0),
        text: "an integer of 0 or more",
        valid: (value: number) => Number.isSafeInteger(value) && value >= 0,
      };
    case "safe-1":
      return {
        rule: safeIntegerAtLeast(1),
        text: "an integer of 1 or more",
        valid: (value: number) => Number.isSafeInteger(value) && value >= 1,
      };
    case "safe-1-positive-integer":
      return {
        rule: safeIntegerAtLeast(1, "a positive integer"),
        text: "a positive integer",
        valid: (value: number) => Number.isSafeInteger(value) && value >= 1,
      };
    case "safe-1-whole-milliseconds":
      return {
        rule: safeIntegerAtLeast(1, "a whole number of milliseconds above 0"),
        text: "a whole number of milliseconds above 0",
        valid: (value: number) => Number.isSafeInteger(value) && value >= 1,
      };
    case "any-0":
      return {
        rule: integerAtLeast(0, "a non-negative integer"),
        text: "a non-negative integer",
        valid: (value: number) => Number.isInteger(value) && value >= 0,
      };
  }
};

describe("requireNumber", () => {
  it.prop(
    "throws a TypeError exactly when the value misses the rule, and ignores undefined",
    [Label, Check],
    ([label, check]) => {
      const { rule, text, valid } = specification(check);
      const outcomeOf = (value: number | undefined) => {
        try {
          requireNumber(label, value, rule);

          return "accepted";
        } catch (error) {
          return error instanceof TypeError ? error.message : `not a TypeError: ${String(error)}`;
        }
      };

      expect(outcomeOf(undefined)).toBe("accepted");

      for (const encoded of VALUES) {
        const value = Number(encoded);

        expect(outcomeOf(value)).toBe(
          valid(value) ? "accepted" : `${label} must be ${text}, got ${String(value)}.`,
        );
      }
    },
  );
});

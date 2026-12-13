import { Schema } from "effect";

import { AdversarialText, Int64 } from "../arbitraries.test-utils.ts";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

export const FullScenario = Schema.Struct({
  ids: Schema.Array(intBetween(1, 40)).check(Schema.isMaxLength(14)),
  pageSize: intBetween(1, 5),
  batchSize: intBetween(1, 4),
  keyed: Schema.Boolean,
});

export const IncrementalScenario = Schema.Struct({
  before: Schema.Array(intBetween(1, 30)).check(Schema.isMaxLength(6)),
  changed: Schema.Array(Schema.Boolean).check(Schema.isMaxLength(6)),
  fresh: Schema.Array(intBetween(31, 60)).check(Schema.isMaxLength(4)),
  tie: Schema.Boolean,
  pageSize: intBetween(1, 3),
});

export const ResumeScenario = Schema.Struct({
  ids: Schema.Array(intBetween(1, 40)).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
  pageSize: intBetween(1, 3),
  crashAt: intBetween(0, 40),
});

export const KeyScenario = Schema.Struct({
  keys: Schema.Array(
    Schema.Struct({
      number: Int64,
      text: AdversarialText,
      second: intBetween(0, 2),
      micros: intBetween(0, 3),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  pageSize: intBetween(1, 3),
});

export const DiscoveryScenario = Schema.Struct({
  shape: Schema.Literals(["none", "single", "composite"]),
  ids: Schema.Array(intBetween(1, 30)).check(Schema.isMaxLength(6)),
  fresh: Schema.Array(intBetween(31, 60)).check(Schema.isMaxLength(4)),
  pageSize: intBetween(1, 3),
  notNull: Schema.Struct({
    k0: Schema.Boolean,
    k1: Schema.Boolean,
    note: Schema.Boolean,
    label: Schema.Boolean,
  }),
});

export const TypeScenario = Schema.Struct({
  rows: Schema.Array(
    Schema.Struct({
      int64: Schema.NullOr(Int64),
      double: Schema.NullOr(intBetween(-1000, 1000)),
      text: Schema.NullOr(AdversarialText),
      timestamp: Schema.NullOr(
        Schema.Struct({ second: intBetween(0, 1000), micros: intBetween(0, 999_999) }),
      ),
      bool: Schema.NullOr(Schema.Boolean),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
  pageSize: intBetween(1, 3),
});

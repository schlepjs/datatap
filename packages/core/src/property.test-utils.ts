import { Schema } from "effect";

export const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

export const Spelling = Schema.Struct({
  offsetMinutes: Schema.Literals([0, -300, -240, 60, 120, 345]),
  extraZeros: intBetween(0, 3),
});

export type Spelling = typeof Spelling.Type;

export const Instant = Schema.Struct({
  halfHours: intBetween(-4, 4),
  micros: Schema.Literals([0, 1, 500_000, 999_999]),
});

export type Instant = typeof Instant.Type;

export const TimestampSpelling = Schema.Struct({ instant: Instant, spelling: Spelling });

const BASE_MILLIS = 1_793_500_200_000;

const epochMicrosOf = ({ halfHours, micros }: Instant) =>
  (BASE_MILLIS + halfHours * 1_800_000) * 1000 + micros;

const twoDigits = (value: number) => String(value).padStart(2, "0");

const zoneOf = (offsetMinutes: number) => {
  if (offsetMinutes === 0) {
    return "Z";
  }

  const sign = offsetMinutes < 0 ? "-" : "+";
  const minutes = Math.abs(offsetMinutes);

  return `${sign}${twoDigits(Math.floor(minutes / 60))}:${twoDigits(minutes % 60)}`;
};

export const spellEpochMicros = (epochMicros: number, spelling: Spelling) => {
  const micros = epochMicros % 1_000_000;
  const seconds = (epochMicros - micros) / 1_000_000;
  const local = new Date((seconds + spelling.offsetMinutes * 60) * 1000).toISOString().slice(0, 19);
  const fraction =
    String(micros).padStart(6, "0").replace(/0+$/, "") + "0".repeat(spelling.extraZeros);

  return `${local}${fraction === "" ? "" : `.${fraction}`}${zoneOf(spelling.offsetMinutes)}`;
};

export const spellInstant = (instant: Instant, spelling: Spelling) =>
  spellEpochMicros(epochMicrosOf(instant), spelling);

export const WrittenInstant = Schema.Struct({
  instant: Instant,
  days: intBetween(-2, 2),
  form: Schema.Literals(["zoned", "zone-less", "zone-less with a space", "date", "Date"]),
  spelling: Spelling,
});

export type WrittenInstant = typeof WrittenInstant.Type;

const MICROS_PER_DAY = 86_400_000_000;

const UTC: Spelling = { offsetMinutes: 0, extraZeros: 0 };

export const writeInstant = ({ instant, days, form, spelling }: WrittenInstant) => {
  const epochMicros = epochMicrosOf(instant) + days * MICROS_PER_DAY;

  switch (form) {
    case "zoned":
      return { epochMicros, value: spellEpochMicros(epochMicros, spelling) };
    case "zone-less":
      return { epochMicros, value: spellEpochMicros(epochMicros, UTC).slice(0, -1) };
    case "zone-less with a space":
      return {
        epochMicros,
        value: spellEpochMicros(epochMicros, UTC).slice(0, -1).replace("T", " "),
      };
    case "date": {
      const midnight = epochMicros - (epochMicros % MICROS_PER_DAY);

      return { epochMicros: midnight, value: spellEpochMicros(midnight, UTC).slice(0, 10) };
    }
    case "Date": {
      const millis = Math.floor(epochMicros / 1000);

      return { epochMicros: millis * 1000, value: new Date(millis) };
    }
  }
};

const DecimalText = Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9]\d{0,2})(?:\.\d{1,2})?$/));

const LargeIntegerText = Schema.String.check(Schema.isPattern(/^[1-9]\d{15,24}$/));

const OtherText = Schema.String.check(Schema.isPattern(/^[\d a-z.:+-]{0,5}$/));

const DateOnlyText = Schema.String.check(Schema.isPattern(/^20\d{2}-[01]\d-[0-3]\d$/));

export const NotACursorText = Schema.Literals([
  "",
  "0000-00-00",
  "0000-00-00 00:00:00",
  "0000-00-00T00:00:00Z",
  "2026-13-01",
  "2026-04-31T10:00:00Z",
  "2026-01-01T24:00",
  "2026-01-01T24:00:00Z",
  "n/a",
  "null",
]);

const DayInCalendarGapText = Schema.String.check(
  Schema.isPattern(
    /^202[34]-(?:02-(?:29|3[01])|0[469]-31|0[0-3]-00|00-[0-3]\d)(?: 0[0-2]:00:00)?$/,
  ),
);

export const CursorString = Schema.Union([
  DayInCalendarGapText,
  TimestampSpelling,
  NotACursorText,
  DecimalText,
  LargeIntegerText,
  OtherText,
  DateOnlyText,
]);

export const CursorValue = Schema.Union([CursorString, Schema.Finite]);

const isTimestampSpelling = Schema.is(TimestampSpelling);

export const cursorOf = (value: typeof CursorValue.Type) =>
  isTimestampSpelling(value) ? spellInstant(value.instant, value.spelling) : value;

export const shuffled = <A>(items: ReadonlyArray<A>, ranks: ReadonlyArray<number>) =>
  items
    .map((item, index) => ({ item, index, rank: ranks[index % Math.max(ranks.length, 1)] ?? 0 }))
    .toSorted((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ item }) => item);

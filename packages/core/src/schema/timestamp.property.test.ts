import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { datatap } from "../datatap.ts";
import { memory } from "../memory.ts";
import { intBetween } from "../property.test-utils.ts";
import { resource } from "../resource.ts";
import { isIsoTimestamp, parseIsoTimestampMicros, toUtcTimestamp } from "./timestamp.ts";

const TimeOfDay = {
  hour: intBetween(0, 25),
  minute: intBetween(0, 61),
  second: Schema.UndefinedOr(intBetween(0, 61)),
  fraction: Schema.Array(intBetween(0, 9)).check(Schema.isMaxLength(9)),
  separator: Schema.Literals(["T", "t", " "]),
  zone: Schema.Union([
    Schema.Literals(["Z", "z"]),
    Schema.Struct({
      sign: Schema.Literals([1, -1]),
      hours: intBetween(0, 25),
      minutes: Schema.UndefinedOr(Schema.Literals([0, 30, 45, 59, 60])),
      colon: Schema.Boolean,
    }),
  ]),
};

const DateTime = Schema.Union([
  Schema.Struct({
    year: intBetween(0, 9999),
    month: intBetween(0, 13),
    day: intBetween(0, 32),
    ...TimeOfDay,
  }),
  Schema.Struct({
    year: Schema.Literals([0, 1]),
    month: Schema.Literal(1),
    day: Schema.Literal(1),
    ...TimeOfDay,
  }),
  Schema.Struct({
    year: Schema.Literal(9999),
    month: Schema.Literal(12),
    day: Schema.Literal(31),
    ...TimeOfDay,
  }),
]);

type DateTime = typeof DateTime.Type;

const FIRST_MILLISECOND_OF_YEAR_10000 = Date.UTC(10_000, 0, 1);

const FIRST_MICROSECOND_OF_YEAR_10000 = BigInt(FIRST_MILLISECOND_OF_YEAR_10000) * 1000n;

const FIRST_MICROSECOND_OF_YEAR_1 = BigInt(new Date(0).setUTCFullYear(1, 0, 1)) * 1000n;

const inRange = (micros: bigint) =>
  micros >= FIRST_MICROSECOND_OF_YEAR_1 && micros < FIRST_MICROSECOND_OF_YEAR_10000;

const digits = (value: number, width: number) => String(value).padStart(width, "0");

const lastDayOf = (year: number, month: number) => {
  const date = new Date(0);

  date.setUTCFullYear(year, month, 0);

  return date.getUTCDate();
};

const offsetMinutesOf = ({ zone }: DateTime) =>
  typeof zone === "string" ? 0 : zone.sign * (zone.hours * 60 + (zone.minutes ?? 0));

const spell = (parts: DateTime) => {
  const { zone } = parts;
  const fraction = parts.fraction.join("");
  const seconds =
    parts.second === undefined
      ? ""
      : `:${digits(parts.second, 2)}${fraction === "" ? "" : `.${fraction}`}`;
  const offset =
    typeof zone === "string"
      ? zone
      : `${zone.sign === 1 ? "+" : "-"}${digits(zone.hours, 2)}${zone.minutes === undefined ? "" : `${zone.colon ? ":" : ""}${digits(zone.minutes, 2)}`}`;

  return `${digits(parts.year, 4)}-${digits(parts.month, 2)}-${digits(parts.day, 2)}${parts.separator}${digits(parts.hour, 2)}:${digits(parts.minute, 2)}${seconds}${offset}`;
};

const isZone = ({ zone }: DateTime) =>
  typeof zone === "string" ||
  (zone.minutes !== undefined && zone.hours <= 15 && zone.minutes <= 59);

const isCalendarInstant = (parts: DateTime) =>
  parts.year >= 1 &&
  parts.month >= 1 &&
  parts.month <= 12 &&
  parts.day >= 1 &&
  parts.day <= lastDayOf(parts.year, parts.month) &&
  parts.hour <= 23 &&
  parts.minute <= 59 &&
  (parts.second ?? 0) <= 59 &&
  isZone(parts);

const epochMicrosOf = (parts: DateTime) => {
  const fraction = parts.second === undefined ? "" : parts.fraction.join("");
  const date = new Date(0);

  date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  date.setUTCHours(
    parts.hour,
    parts.minute - offsetMinutesOf(parts),
    parts.second ?? 0,
    Number(fraction.slice(0, 3).padEnd(3, "0")),
  );

  return BigInt(date.getTime()) * 1000n + BigInt(fraction.slice(3, 6).padEnd(3, "0"));
};

describe("ISO timestamps", () => {
  it.prop(
    "are read exactly when they name a real day and hour from year 1, with an offset up to 15:59, whose instant is from year 1 up to year 10000 in UTC, as that instant",
    [DateTime],
    ([parts]) => {
      const valid = isCalendarInstant(parts) && inRange(epochMicrosOf(parts));
      const text = spell(parts);

      expect({
        text,
        timestamp: isIsoTimestamp(text),
        micros: parseIsoTimestampMicros(text),
      }).toStrictEqual({
        text,
        timestamp: valid,
        micros: valid ? epochMicrosOf(parts) : undefined,
      });
    },
    { arbitrary: { runs: 2000, size: 40 } },
  );
});

const utcTextOf = (micros: bigint) => {
  const belowMillisecond = ((micros % 1000n) + 1000n) % 1000n;
  const toMillisecond = new Date(Number((micros - belowMillisecond) / 1000n)).toISOString();

  return `${toMillisecond.slice(0, -1)}${digits(Number(belowMillisecond), 3)}Z`;
};

describe("ISO timestamps written as UTC", () => {
  it.prop(
    "name the same instant with six fraction digits and Z, which reads back as that instant, and stay as they are when they are not a timestamp",
    [DateTime],
    ([parts]) => {
      const text = spell(parts);
      const micros = epochMicrosOf(parts);
      const written = isCalendarInstant(parts) && inRange(micros);
      const utc = toUtcTimestamp(text);

      expect({ text, utc, readBack: parseIsoTimestampMicros(utc) }).toStrictEqual({
        text,
        utc: written ? utcTextOf(micros) : text,
        readBack: written ? micros : undefined,
      });
    },
    { arbitrary: { runs: 2000, size: 40 } },
  );
});

describe("ISO timestamps written as UTC around the first instant of the year 1", () => {
  it.each([
    { text: "0001-01-01T00:00:00Z", utc: "0001-01-01T00:00:00.000000Z" },
    { text: "0001-01-01T00:00:00+00:01", utc: "0001-01-01T00:00:00+00:01" },
  ])("write $text as $utc", ({ text, utc }) => {
    expect(toUtcTimestamp(text)).toBe(utc);
  });

  it.each([
    ["2024-02-29T00:00:00Z", true],
    ["2000-02-29T00:00:00Z", true],
    ["1900-02-29T00:00:00Z", false],
    ["2100-02-29T00:00:00Z", false],
    ["2026-01-01T00:00:00", false],
    ["2026-01-01", false],
    ["2026-01-01T00:00:00.Z", false],
    ["2026-01-01T00:00:00.1234567890Z", false],
    ["", false],
  ])("validates calendar & syntax edge case %j as %s", (value, expected) => {
    expect(isIsoTimestamp(value)).toBe(expected);
  });
});

const AroundYear10000 = Schema.Struct({ minute: intBetween(0, 59), shift: intBetween(-1, 1) });

describe("ISO timestamps around the first instant of the year 10000", () => {
  it.prop(
    "are read exactly when the instant they name is before it",
    [AroundYear10000],
    ([{ minute, shift }]) => {
      const west = 60 - minute + shift;
      const text = `9999-12-31T23:${digits(minute, 2)}:00-${digits(Math.floor(west / 60), 2)}:${digits(west % 60, 2)}`;

      expect({ text, read: isIsoTimestamp(text) }).toStrictEqual({ text, read: shift < 0 });
    },
  );
});

const DAY_MILLIS = 86_400_000;

const FIRST_MILLISECOND_OF_YEAR_1 = new Date(0).setUTCFullYear(1, 0, 1);

const LATEST_DATE_MILLIS = 8_640_000_000_000_000;

const DateMillis = Schema.Union([
  Schema.Literals([FIRST_MILLISECOND_OF_YEAR_1, FIRST_MILLISECOND_OF_YEAR_10000]),
  intBetween(-LATEST_DATE_MILLIS, LATEST_DATE_MILLIS),
  intBetween(FIRST_MILLISECOND_OF_YEAR_1 - DAY_MILLIS, FIRST_MILLISECOND_OF_YEAR_1 + DAY_MILLIS),
  intBetween(
    FIRST_MILLISECOND_OF_YEAR_10000 - DAY_MILLIS,
    FIRST_MILLISECOND_OF_YEAR_10000 + DAY_MILLIS,
  ),
]);

describe("Date values", () => {
  it.effect.prop(
    "load as timestamps from year 1 up to year 10000 in UTC, and as their ISO text outside it",
    [DateMillis],
    ([millis]) =>
      Effect.promise(async () => {
        const destination = memory();
        const at = new Date(millis);

        await datatap({ destination }).run(resource("moments", { load: () => [{ at }] }));

        expect({
          type: destination.tables()[0]?.columns.find(({ name }) => name === "at")?.type,
          value: destination.rows("moments")[0]?.["at"],
        }).toStrictEqual({
          type:
            millis >= FIRST_MILLISECOND_OF_YEAR_1 && millis < FIRST_MILLISECOND_OF_YEAR_10000
              ? "timestamp"
              : "text",
          value: at.toISOString(),
        });
      }),
    { arbitrary: { runs: 300 } },
  );
});

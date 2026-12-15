import { Schema } from "effect";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const FIRST_SECOND_OF_YEAR_0 = -62_167_219_200;

const FIRST_SECOND_OF_YEAR_1 = -62_135_596_800;

const FIRST_SECOND_OF_YEAR_10000 = 253_402_300_800;

const DAY_SECONDS = 86_400;

const LARGEST_OFFSET_MINUTES = 15 * 60 + 59;

export const EdgeMoment = Schema.Struct({
  localSeconds: Schema.Union([
    intBetween(FIRST_SECOND_OF_YEAR_0, FIRST_SECOND_OF_YEAR_10000 - 1),
    intBetween(FIRST_SECOND_OF_YEAR_0, FIRST_SECOND_OF_YEAR_0 + DAY_SECONDS),
    intBetween(FIRST_SECOND_OF_YEAR_1 - DAY_SECONDS, FIRST_SECOND_OF_YEAR_1 + DAY_SECONDS),
    intBetween(FIRST_SECOND_OF_YEAR_10000 - DAY_SECONDS, FIRST_SECOND_OF_YEAR_10000 - 1),
  ]),
  micros: intBetween(0, 999_999),
  nanos: Schema.Literals([0, 499, 500, 999]),
  digits: Schema.Union([intBetween(0, 9), Schema.Literal(9)]),
  offsetMinutes: Schema.Union([intBetween(-1439, 1439), Schema.Literals([959, -959, 960, -960])]),
  separator: Schema.Literals(["T", "t", " "]),
  zulu: Schema.Literals(["Z", "z"]),
});

export const ValidMoment = Schema.Struct({
  seconds: intBetween(-2_000_000_000, 4_000_000_000),
  micros: intBetween(0, 999_999),
  nanos: Schema.Literals([0, 499, 500, 999]),
  offsetMinutes: Schema.Literals([0, 60, -300, 330, 345, -720, 840, 959, -959]),
  digits: intBetween(0, 9),
  separator: Schema.Literals(["T", "t", " "]),
  zulu: Schema.Literals(["Z", "z"]),
});

interface LocalParts {
  readonly localSeconds: number;
  readonly micros: number;
  readonly nanos: number;
  readonly digits: number;
  readonly offsetMinutes: number;
  readonly separator: "T" | "t" | " ";
  readonly zulu: "Z" | "z";
}

const twoDigits = (value: number) => String(value).padStart(2, "0");

const formatLocal = ({
  localSeconds,
  micros,
  nanos,
  digits,
  offsetMinutes,
  separator,
  zulu,
}: LocalParts) => {
  const local = new Date(localSeconds * 1000).toISOString().slice(0, 19).replace("T", separator);
  const fraction = `${String(micros).padStart(6, "0")}${String(nanos).padStart(3, "0")}`.slice(
    0,
    digits,
  );
  const minutes = Math.abs(offsetMinutes);
  const zone =
    offsetMinutes === 0
      ? zulu
      : `${offsetMinutes < 0 ? "-" : "+"}${twoDigits(Math.floor(minutes / 60))}:${twoDigits(minutes % 60)}`;

  return `${local}${fraction === "" ? "" : `.${fraction}`}${zone}`;
};

const truncatedMicros = (micros: number, digits: number) =>
  digits >= 6 ? micros : micros - (micros % 10 ** (6 - digits));

const epochMicros = (utcSeconds: number, micros: number, digits: number) =>
  String(BigInt(utcSeconds) * 1_000_000n + BigInt(truncatedMicros(micros, digits)));

export const describeEdgeMoment = (moment: typeof EdgeMoment.Type) => {
  const utcSeconds = moment.localSeconds - moment.offsetMinutes * 60;
  const isTimestamp =
    moment.localSeconds >= FIRST_SECOND_OF_YEAR_1 &&
    Math.abs(moment.offsetMinutes) <= LARGEST_OFFSET_MINUTES &&
    utcSeconds >= FIRST_SECOND_OF_YEAR_1 &&
    utcSeconds < FIRST_SECOND_OF_YEAR_10000;

  return {
    text: formatLocal(moment),
    isTimestamp,
    epochMicros: epochMicros(utcSeconds, moment.micros, moment.digits),
  };
};

export const describeValidMoment = (moment: typeof ValidMoment.Type) => ({
  text: formatLocal({
    ...moment,
    localSeconds: moment.seconds + moment.offsetMinutes * 60,
  }),
  epochMicros: epochMicros(moment.seconds, moment.micros, moment.digits),
});

const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d{2}):?(\d{2}))$/i;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const MICROSECOND_DIGITS = 6;

const FIRST_MILLISECOND_OF_YEAR_10000 = Date.UTC(10_000, 0, 1);

const LARGEST_OFFSET_HOURS = 15;

const isLeapYear = (year: number) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);

const daysInMonth = (year: number, month: number) =>
  month === 2 && isLeapYear(year) ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0);

export const parseIsoTimestampMicros = (value: string): bigint | undefined => {
  if (
    value.length < 17 ||
    value.length > 35 ||
    value.charCodeAt(4) !== 45 ||
    value.charCodeAt(7) !== 45 ||
    value.charCodeAt(13) !== 58
  ) {
    return undefined;
  }

  const match = ISO_TIMESTAMP.exec(value);

  if (match === null) {
    return undefined;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? 0);
  const offsetHours = Number(match[9] ?? 0);
  const offsetMinutes = Number(match[10] ?? 0);

  if (
    year < 1 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHours > LARGEST_OFFSET_HOURS ||
    offsetMinutes > 59
  ) {
    return undefined;
  }

  const offset = (match[8] === "-" ? -1 : 1) * (offsetHours * 60 + offsetMinutes);
  const instant = new Date(0);

  instant.setUTCFullYear(year, month - 1, day);
  instant.setUTCHours(hour, minute - offset, second);

  if (instant.getTime() >= FIRST_MILLISECOND_OF_YEAR_10000) {
    return undefined;
  }

  const micros = (match[7] ?? "").padEnd(MICROSECOND_DIGITS, "0").slice(0, MICROSECOND_DIGITS);

  return BigInt(instant.getTime()) * 1000n + BigInt(micros);
};

export const isIsoTimestamp = (value: string) => parseIsoTimestampMicros(value) !== undefined;

const MICROS_PER_SECOND = 1_000_000n;

const FIRST_MICROSECOND_OF_YEAR_1 = BigInt(new Date(0).setUTCFullYear(1, 0, 1)) * 1000n;

export const formatUtcTimestampMicros = (micros: bigint) => {
  const fraction = ((micros % MICROS_PER_SECOND) + MICROS_PER_SECOND) % MICROS_PER_SECOND;
  const whole = new Date(Number((micros - fraction) / 1000n)).toISOString().slice(0, 19);

  return `${whole}.${fraction.toString().padStart(MICROSECOND_DIGITS, "0")}Z`;
};

export const toUtcTimestamp = (value: string) => {
  const micros = parseIsoTimestampMicros(value);

  if (micros === undefined || micros < FIRST_MICROSECOND_OF_YEAR_1) {
    return value;
  }

  return formatUtcTimestampMicros(micros);
};

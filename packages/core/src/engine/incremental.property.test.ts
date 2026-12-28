import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { resource } from "../resource.ts";
import type { CursorValue as CursorLiteral } from "../writes.ts";
import {
  cursorOf,
  CursorString,
  CursorValue,
  Instant,
  intBetween,
  NotACursorText,
  spellEpochMicros,
  Spelling,
  spellInstant,
  writeInstant,
  WrittenInstant,
} from "../property.test-utils.ts";
import { cursorOrder, reversed } from "./cursor-order.test-utils.ts";
import { lastRealDay, makeCursorTracker } from "./incremental.ts";

const events = resource("events", {
  primaryKey: "id",
  cursor: { field: "cursor" },
  load: () => [],
});

const FirstRunCursor = Schema.Union([WrittenInstant, NotACursorText]);

const isNotACursorText = Schema.is(NotACursorText);

const twoDigits = (value: number) => String(value).padStart(2, "0");

const MysqlDate = Schema.Struct({
  year: intBetween(2023, 2024),
  month: intBetween(0, 12),
  day: intBetween(0, 31),
  hour: intBetween(0, 23),
});

const writeMysqlDate = ({ year, month, day }: typeof MysqlDate.Type) =>
  `${year}-${twoDigits(month)}-${twoDigits(day)}`;

const isReal = (value: string) => {
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);

  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value.slice(0, 10));
};

const writeMysqlDateTime = (value: typeof MysqlDate.Type) =>
  `${writeMysqlDate(value)} ${twoDigits(value.hour)}:00:00`;

const recordAt = (id: number, cursor: unknown) => ({ id, cursor });

const isAtMost = (order: ReturnType<typeof cursorOrder>) => order === -1 || order === 0;

const orderings = (values: readonly [CursorLiteral, CursorLiteral, CursorLiteral]) => {
  const [a, b, c] = values;

  return [
    [a, b, c],
    [a, c, b],
    [b, a, c],
    [b, c, a],
    [c, a, b],
    [c, b, a],
  ] as const;
};

describe("incremental cursor order", () => {
  it.prop("treats every cursor value as equal to itself", [CursorValue], ([value]) => {
    expect(cursorOrder(cursorOf(value), cursorOf(value))).toBe(0);
  });

  it.prop(
    "reverses the order when two cursor values swap places",
    [CursorValue, CursorValue],
    ([left, right]) => {
      expect(cursorOrder(cursorOf(right), cursorOf(left))).toBe(
        reversed(cursorOrder(cursorOf(left), cursorOf(right))),
      );
    },
  );

  it.prop(
    "puts two spellings of the same instant at the same cursor position",
    [Instant, Spelling, Spelling],
    ([instant, first, second]) => {
      expect(cursorOrder(spellInstant(instant, first), spellInstant(instant, second))).toBe(0);
    },
  );

  it.prop(
    "orders instants by time whether written zoned, zone-less, as a date or as a Date",
    [WrittenInstant, WrittenInstant],
    ([left, right]) => {
      const first = writeInstant(left);
      const second = writeInstant(right);

      expect({ first, second, order: cursorOrder(first.value, second.value) }).toStrictEqual({
        first,
        second,
        order: Math.sign(first.epochMicros - second.epochMicros),
      });
    },
    { arbitrary: { runs: 1000 } },
  );

  it.prop(
    "orders the dates MySQL can store as MySQL does, days that no calendar has included",
    [MysqlDate, MysqlDate, Schema.Boolean],
    ([left, right, withTime]) => {
      const write = withTime ? writeMysqlDateTime : writeMysqlDate;
      const first = write(left);
      const second = write(right);

      expect({ first, second, order: cursorOrder(first, second) }).toStrictEqual({
        first,
        second,
        order: first === second ? 0 : first < second ? -1 : 1,
      });
    },
    { arbitrary: { runs: 1000 } },
  );

  it.prop(
    "gives a source the last real day at or before the cursor and keeps every real cursor",
    [MysqlDate, Schema.Boolean],
    ([date, withTime]) => {
      const cursor = withTime ? writeMysqlDateTime(date) : writeMysqlDate(date);
      const given = String(lastRealDay(cursor));

      expect({
        cursor,
        given,
        real: isReal(given),
        order: cursorOrder(given, cursor),
      }).toStrictEqual({
        cursor,
        given: isReal(cursor) ? cursor : given,
        real: true,
        order: isReal(cursor) ? 0 : -1,
      });
      expect(given.slice(10)).toBe(cursor.slice(10));
    },
    { arbitrary: { runs: 1000 } },
  );

  it.prop(
    "never hides a later instant behind a value that is not a number or a date",
    [
      Schema.Array(FirstRunCursor).check(Schema.isBetweenLength(1, 8)),
      intBetween(1, 172_800_000_000),
      Spelling,
    ],
    ([firstRun, laterByMicros, spelling]) => {
      const written = firstRun.map((cursor) =>
        isNotACursorText(cursor) ? { epochMicros: undefined, value: cursor } : writeInstant(cursor),
      );
      const latest = Math.max(
        0,
        ...written.flatMap(({ epochMicros }) => (epochMicros === undefined ? [] : [epochMicros])),
      );
      const first = makeCursorTracker(events, undefined);

      written.forEach(({ value }, id) => first?.admit(recordAt(id, value)));

      const later = spellEpochMicros(latest + laterByMicros, spelling);
      const second = makeCursorTracker(events, first?.state());

      expect({
        later,
        stored: first?.state()?.value,
        admission: second?.admit(recordAt(-1, later)),
      }).toStrictEqual({
        later,
        stored: first?.state()?.value,
        admission: { kind: "keep" },
      });
    },
    { arbitrary: { runs: 1000 } },
  );

  it.prop(
    "is transitive: a cursor at most b, and b at most c, puts a at most c",
    [CursorString, CursorString, CursorString],
    ([a, b, c]) => {
      const broken = orderings([cursorOf(a), cursorOf(b), cursorOf(c)]).flatMap(
        ([first, second, third]) => {
          const firstToSecond = cursorOrder(first, second);
          const secondToThird = cursorOrder(second, third);

          if (!isAtMost(firstToSecond) || !isAtMost(secondToThird)) {
            return [];
          }

          const expected = firstToSecond === 0 && secondToThird === 0 ? 0 : -1;
          const actual = cursorOrder(first, third);

          return actual === expected ? [] : [{ first, second, third, expected, actual }];
        },
      );

      expect(broken).toStrictEqual([]);
    },
    { arbitrary: { runs: 2000 } },
  );
});

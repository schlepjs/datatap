import { describe, expect, it } from "vite-plus/test";

import { datatap } from "../datatap.ts";
import { memory } from "../memory.ts";
import { resource } from "../resource.ts";
import type { CursorValue } from "../writes.ts";
import { cursorMark } from "./incremental.ts";

interface Event {
  readonly id: number;
  readonly at: number;
}

const following = (load: (lastValue: CursorValue | undefined) => ReadonlyArray<object>) => {
  const started: Array<CursorValue | undefined> = [];
  const events = resource<Iterable<object>, Event>("events", {
    write: "merge",
    primaryKey: "id",
    cursor: { field: "at" },
    load: ({ lastValue }) => {
      started.push(lastValue);

      return load(lastValue);
    },
  });

  return { events, started };
};

describe("cursorMark", () => {
  it("moves the cursor of a run that loads no record", async () => {
    const destination = memory();
    const tap = datatap({ destination });
    const { events, started } = following((lastValue) =>
      lastValue === undefined ? [{ id: 1, at: 5 }] : [cursorMark(lastValue, 9)],
    );

    await tap.run(events);

    const quiet = await tap.run(events);

    await tap.run(events);

    expect(started).toStrictEqual([undefined, 5, 9]);
    expect(quiet.resources).toMatchObject([{ status: "loaded", rowCount: 0 }]);
    expect(destination.rows("events").map((row) => row["id"])).toStrictEqual([1]);
  });

  it("keeps the keys of the records that share the cursor it reached", async () => {
    const destination = memory();
    const tap = datatap({ destination });
    const { events } = following((lastValue) =>
      lastValue === undefined
        ? [{ id: 1, at: 5 }]
        : [cursorMark(lastValue, 9), { id: 2, at: 9 }, { id: 3, at: 9 }].slice(
            0,
            lastValue === 5 ? 2 : 3,
          ),
    );

    await tap.run(events);
    await tap.run(events);

    expect((await tap.run(events)).resources).toMatchObject([{ status: "loaded", rowCount: 1 }]);
  });

  it("writes nothing when the stored cursor is not the one the mark started from", async () => {
    const destination = memory();
    const tap = datatap({ destination });
    const { events, started } = following((lastValue) =>
      lastValue === undefined ? [{ id: 1, at: 5 }] : [{ id: 2, at: 8 }, cursorMark(4, 9)],
    );

    await tap.run(events);

    const overtaken = await tap.run(events);

    await tap.run(events);

    expect(started).toStrictEqual([undefined, 5, 5]);
    expect(overtaken.resources).toMatchObject([{ status: "partial", rowCount: 0 }]);
    expect(destination.rows("events").map((row) => row["id"])).toStrictEqual([1]);
  });
});

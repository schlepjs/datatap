import { describe, expect, it } from "vite-plus/test";

import type { Row } from "./destination.ts";
import { memory } from "./memory.ts";
import { datatap } from "./datatap.ts";
import { resource } from "./resource.ts";

const withoutLoadId = (rows: ReadonlyArray<Row>) =>
  rows.map(({ _datatap_load_id: _loadId, ...row }) => row);

describe("datatap", () => {
  it("loads records from an async generator into a new table", async () => {
    const destination = memory();
    const tap = datatap({ destination });
    const issues = resource("issues", {
      async *load() {
        yield { id: 1, title: "Crash", author: { login: "ada" }, createdAt: new Date(0) };
        yield { id: 2, title: "Typo", labels: ["docs"] };
      },
    });

    const result = await tap.run(issues);

    expect(result.resources).toStrictEqual([
      {
        status: "loaded",
        resource: "issues",
        table: "issues",
        rowCount: 2,
        deletedCount: 0,
        schemaChanges: [{ kind: "create-table", table: destination.tables()[0] }],
      },
    ]);
    expect(withoutLoadId(destination.rows("issues"))).toStrictEqual([
      {
        id: 1,
        title: "Crash",
        author__login: "ada",
        created_at: "1970-01-01T00:00:00.000Z",
        labels: null,
      },
      { id: 2, title: "Typo", author__login: null, created_at: null, labels: '["docs"]' },
    ]);
    expect(destination.rows("issues")[0]?.["_datatap_load_id"]).toBe(result.loadId);
  });

  it("accepts pages and plain iterables", async () => {
    const destination = memory();
    const users = resource("users", {
      load: () => [[{ id: 1 }, { id: 2 }], { id: 3 }],
    });

    await datatap({ destination, batchSize: 2 }).run([users]);

    expect(withoutLoadId(destination.rows("users"))).toStrictEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ]);
  });

  it("loads every resource of a list into its own table", async () => {
    const destination = memory();
    const result = await datatap({ destination }).run([
      resource("orders", { load: () => [{ id: 1 }] }),
      resource("customers", { table: "people", load: () => [{ id: 7 }] }),
    ]);

    expect(result.resources.map(({ table }) => table)).toStrictEqual(["orders", "people"]);
    expect(destination.tables().map(({ name }) => name)).toStrictEqual(["orders", "people"]);
  });
});

describe("incremental loading", () => {
  it("fails with a DataError when a record has no cursor", async () => {
    const tap = datatap({ destination: memory() });
    const events = resource("events", {
      cursor: { field: "updated_at" },
      load: (): ReadonlyArray<object> => [{ id: 1 }],
    });

    await expect(tap.run(events)).rejects.toMatchObject({
      _tag: "RunError",
      cause: { _tag: "DataError", resource: "events" },
    });
  });
});

describe("run options", () => {
  it("reports progress as resources start, batches load and resources commit", async () => {
    const events: Array<unknown> = [];
    const rows = resource("rows", { load: () => [{ id: 1 }, { id: 2 }, { id: 3 }] });

    await datatap({ destination: memory(), batchSize: 2 }).run(rows, {
      onProgress: (event) => {
        events.push(event);
      },
    });

    expect(events).toStrictEqual([
      { kind: "resource-started", resource: "rows" },
      { kind: "batch-loaded", resource: "rows", rows: 2, totalRows: 2, estimatedTotal: undefined },
      { kind: "batch-loaded", resource: "rows", rows: 1, totalRows: 3, estimatedTotal: undefined },
      { kind: "resource-finished", resource: "rows", totalRows: 3 },
    ]);
  });

  it("reports the estimated total a resource sets", async () => {
    const events: Array<unknown> = [];
    const rows = resource("rows", {
      *load({ setEstimatedTotal }) {
        setEstimatedTotal(40);
        yield { id: 1 };
      },
    });

    await datatap({ destination: memory() }).run(rows, {
      onProgress: (event) => {
        events.push(event);
      },
    });

    expect(events).toContainEqual({
      kind: "batch-loaded",
      resource: "rows",
      rows: 1,
      totalRows: 1,
      estimatedTotal: 40,
    });
  });

  it("keeps loading when onProgress throws", async () => {
    const destination = memory();

    const result = await datatap({ destination }).run(
      resource("rows", { load: () => [{ id: 1 }] }),
      {
        onProgress: () => {
          throw new Error("UI not ready");
        },
      },
    );

    expect(result.resources[0]?.rowCount).toBe(1);
  });

  it("asks the source for records since a real day when the stored cursor is a day that no calendar has", async () => {
    const destination = memory();
    const stored = [{ id: 1, day: "2024-02-20" }];
    const asked: Array<unknown> = [];
    const days = resource("days", {
      primaryKey: "id",
      write: "merge",
      cursor: { field: "day" },
      load: ({ lastValue }) => {
        asked.push(lastValue);

        return lastValue === undefined
          ? [...stored]
          : stored.filter(({ day }) => Date.parse(day) >= Date.parse(String(lastValue)));
      },
    });
    const tap = datatap({ destination });

    await tap.run(days);

    for (const [id, day] of [
      [2, "2024-02-31"],
      [3, "2024-03-01"],
      [4, "2024-03-05"],
    ] as const) {
      stored.push({ id, day });
      await tap.run(days);
    }

    expect({ asked, ids: destination.rows("days").map(({ id }) => id) }).toStrictEqual({
      asked: [undefined, "2024-02-20", "2024-02-29", "2024-03-01"],
      ids: [1, 2, 3, 4],
    });
  });
});

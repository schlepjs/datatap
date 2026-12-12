import { describe, expect, it } from "vite-plus/test";

import { datatap } from "./datatap.ts";
import type { SchemaChange } from "./destination.ts";
import {
  failureOf,
  observing,
  recordingChanges,
  seed,
  storedState,
  tableRows,
} from "./drift.test-utils.ts";
import { memory } from "./memory.ts";
import { position } from "./position.ts";
import { resource } from "./resource.ts";
import type { TableSchema } from "./schema/types.ts";

const tableOf = (names: ReadonlyArray<string>): TableSchema => ({
  name: "items",
  writeDisposition: "append",
  columns: [
    { name: "_datatap_load_id", type: "text", primaryKey: false },
    ...names.map((name) => ({
      name,
      type: name === "name" ? ("text" as const) : ("bigint" as const),
      primaryKey: false,
    })),
  ],
});

const emptied = async () => {
  const destination = memory();
  const tap = datatap({ destination });

  await tap.run(resource("items", { write: "replace", load: () => [{ id: 1 }] }));
  await tap.run(resource("items", { write: "replace", load: () => [] }));
  destination.dropState("items");

  return { destination, tap };
};

const lacking = async () => {
  const destination = memory();

  await seed(destination, tableOf(["id"]), tableOf(["id", "name", "age"]));

  return destination;
};
const source = (called: Array<string>) => () => {
  called.push("load");

  return [{ id: 1, name: "ada", age: 36 }];
};

const checkpointed = (before?: () => void) =>
  resource("items", {
    async *load() {
      yield { id: 1 };
      yield position("one");
      before?.();
      yield { id: 2 };
      yield position("two");
      yield { id: 3 };
    },
  });

const skipping = (fail: boolean) =>
  resource("items", {
    cursor: { field: "at", start: 10 },
    async *load() {
      yield { at: 1 };
      yield position("one");
      yield { at: 2 };
      yield position("two");

      if (fail) {
        throw new Error("stopped");
      }

      yield { at: 11 };
    },
  });

describe("the primary key of a merge table after its table was dropped", () => {
  it("lets the next run change the key, as the error message advises", async () => {
    const destination = memory();
    const tap = datatap({ destination });
    const rows = [
      { id: 1, k: 10 },
      { id: 2, k: 20 },
    ];

    await tap.run(resource("merged", { write: "merge", primaryKey: "id", load: () => rows }));

    const refused = await failureOf(
      tap.run(resource("merged", { write: "merge", primaryKey: "k", load: () => rows })),
    );

    expect(refused.message).toContain("Drop the table to change the primary key");

    destination.dropTable("merged");

    const result = await tap.run(
      resource("merged", { write: "merge", primaryKey: "k", load: () => rows }),
    );

    expect(result.resources[0]).toMatchObject({ status: "loaded", rowCount: 2 });
    expect(tableRows(destination, "merged")).toStrictEqual(rows);
    expect(destination.tables()[0]?.columns.filter(({ primaryKey }) => primaryKey)).toStrictEqual([
      expect.objectContaining({ name: "k" }),
    ]);
  });
});

describe("a replace run over a table whose state is gone", () => {
  it("fails with a DataError that says how to continue, and writes nothing", async () => {
    const destination = memory();
    const tap = datatap({ destination });
    const plans = resource("plans", { write: "replace", load: () => [{ id: 1 }, { id: 2 }] });

    await tap.run(plans);
    destination.dropState("plans");

    const error = await failureOf(
      tap.run(resource("plans", { write: "replace", load: () => [{ id: 3 }] })),
    );

    expect(error.cause).toMatchObject({
      _tag: "DataError",
      resource: "plans",
      message: expect.stringContaining('Table "plans" already exists and holds rows'),
      hint: expect.stringContaining("Drop the table"),
    });
    expect(tableRows(destination, "plans")).toStrictEqual([{ id: 1 }, { id: 2 }]);
    expect(await storedState(destination, "plans")).toBeUndefined();
  });

  it("loads once the table is dropped as the hint says", async () => {
    const destination = memory();
    const tap = datatap({ destination });

    await tap.run(resource("plans", { write: "replace", load: () => [{ id: 1 }] }));
    destination.dropState("plans");
    destination.dropTable("plans");
    await tap.run(resource("plans", { write: "replace", load: () => [{ id: 3 }] }));

    expect(tableRows(destination, "plans")).toStrictEqual([{ id: 3 }]);
  });
});

describe("a table that exists with no rows and no state", () => {
  it("is adopted: the run loads into it and reports no schema change when its columns exist", async () => {
    const { destination, tap } = await emptied();

    const result = await tap.run(resource("items", { load: () => [{ id: 7 }] }));

    expect(result.resources[0]).toMatchObject({ status: "loaded", rowCount: 1, schemaChanges: [] });
    expect(tableRows(destination, "items")).toStrictEqual([{ id: 7 }]);
    expect(
      (await storedState(destination, "items"))?.schema?.columns.map(({ name }) => name),
    ).toStrictEqual(["_datatap_load_id", "id"]);
  });

  it("is adopted and gets only the columns it lacks", async () => {
    const { destination, tap } = await emptied();

    const result = await tap.run(resource("items", { load: () => [{ id: 7, name: "ada" }] }));

    expect(result.resources[0]?.status).toBe("loaded");
    expect(
      result.resources[0] === undefined || !("schemaChanges" in result.resources[0])
        ? []
        : result.resources[0].schemaChanges.map((change) =>
            change.kind === "add-columns" ? change.columns.map(({ name }) => name) : change.kind,
          ),
    ).toStrictEqual([["name"]]);
    expect(tableRows(destination, "items")).toStrictEqual([{ id: 7, name: "ada" }]);
  });
});

describe("a table that lost columns datatap recorded", () => {
  it("fails an append run before it extracts anything, naming the columns and both ways out", async () => {
    const destination = await lacking();
    const called: Array<string> = [];

    const error = await failureOf(
      datatap({ destination }).run(resource("items", { load: source(called) })),
    );

    expect(called).toStrictEqual([]);
    expect(error.cause).toMatchObject({
      _tag: "DataError",
      message: expect.stringContaining('"name", "age"'),
      hint: expect.stringContaining("fullRefresh"),
    });
    expect(error.hint).toContain("drop the table");
  });

  it.each([
    ["a replace run", { write: "replace" as const }, {}],
    ["a fullRefresh run", {}, { fullRefresh: true }],
  ])("adds the columns back and loads, in %s", async (_name, options, runOptions) => {
    const destination = await lacking();
    const applied: Array<SchemaChange> = [];

    const result = await datatap({ destination: recordingChanges(destination, applied) }).run(
      resource("items", { ...options, load: () => [{ id: 1, name: "ada", age: 36 }] }),
      runOptions,
    );
    const [outcome] = result.resources;

    expect(outcome).toMatchObject({ status: "loaded", rowCount: 1 });
    expect(
      outcome !== undefined && "schemaChanges" in outcome
        ? outcome.schemaChanges.map((change) =>
            change.kind === "add-columns" ? change.columns.map(({ name }) => name) : change.kind,
          )
        : [],
    ).toStrictEqual([["name", "age"]]);
    expect(tableRows(destination, "items")).toStrictEqual([{ id: 1, name: "ada", age: 36 }]);
    expect(
      applied.map((change) =>
        change.kind === "add-columns" ? change.columns.map(({ name }) => name) : change.kind,
      ),
    ).toStrictEqual([["name", "age"]]);
  });
});

describe("a column whose type the database would not reject", () => {
  it("fails before extraction, naming the column, the type found and the type needed", async () => {
    const inner = memory();

    await seed(inner, tableOf(["id"]), tableOf(["id"]));

    const destination = observing(inner, (observed) =>
      observed.kind === "present"
        ? {
            kind: "present",
            drift: [{ kind: "wrong-type", column: "id", found: "varchar(20)", needed: "bigint" }],
          }
        : observed,
    );
    const called: Array<string> = [];

    const error = await failureOf(
      datatap({ destination }).run(
        resource("items", {
          write: "replace",
          load: () => {
            called.push("load");

            return [{ id: 1 }];
          },
        }),
      ),
    );

    expect(called).toStrictEqual([]);
    expect(error.cause).toMatchObject({
      _tag: "DataError",
      message: expect.stringContaining('Column "id" of table "items" has type varchar(20)'),
    });
    expect(error.message).toContain("datatap needs bigint");
  });

  it("fails when a column the run introduces has the wrong type, and writes nothing", async () => {
    const inner = memory();

    await seed(inner, tableOf(["id"]), undefined);

    const destination = observing(inner, (observed, expected, where) =>
      where === "claim" && expected.columns.some(({ name }) => name === "name")
        ? {
            kind: "present",
            drift: [{ kind: "wrong-type", column: "name", found: "int", needed: "text" }],
          }
        : observed,
    );

    const error = await failureOf(
      datatap({ destination }).run(resource("items", { load: () => [{ id: 1, name: "ada" }] })),
    );

    expect(error.cause).toMatchObject({
      _tag: "DataError",
      message: expect.stringContaining('Column "name" of table "items" has type int'),
    });
    expect(tableRows(inner, "items")).toStrictEqual([]);
  });
});

describe("a destination that keeps its table in the state", () => {
  it("acts on the state as before: a dropped table fails the insert, and nothing is recreated or recounted", async () => {
    const inner = memory();
    const destination = observing(inner, () => ({ kind: "in-state" }));
    const tap = datatap({ destination });
    const items = resource("items", { load: () => [{ id: 1 }] });

    await tap.run(items);
    inner.dropTable("items");

    const error = await failureOf(tap.run(items));

    expect(error.cause).toMatchObject({
      _tag: "DestinationError",
      message: expect.stringContaining('Table "items" does not exist.'),
    });
    expect(inner.tables()).toStrictEqual([]);
  });
});

describe("a run that resumes from its own checkpoints", () => {
  it("stops with a retryable error when the table is dropped between two transactions of the run", async () => {
    const destination = memory();

    const error = await failureOf(
      datatap({ destination, batchSize: 1 }).run(
        checkpointed(() => {
          destination.dropTable("items");
        }),
      ),
    );

    expect(error.kind).toBe("transient");
    expect(error.retryable).toBe(true);
    expect(destination.tables()).toStrictEqual([]);
    expect((await storedState(destination, "items"))?.progress).toMatchObject({ position: "one" });
  });

  it("finishes a run that nothing touched", async () => {
    const destination = memory();

    await datatap({ destination, batchSize: 1 }).run(checkpointed());

    expect(tableRows(destination, "items")).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it("stops with a retryable error when a column a later batch adds finds the table gone", async () => {
    const destination = memory();
    const dropping = resource("items", {
      async *load() {
        yield { id: 1 };
        yield position("one");
        yield { id: 2 };
        destination.dropTable("items");
        yield { id: 3, name: "ada" };
      },
    });

    const error = await failureOf(datatap({ destination, batchSize: 1 }).run(dropping));

    expect(error.kind).toBe("transient");
    expect(error.cause).toMatchObject({
      _tag: "DestinationError",
      message: expect.stringContaining("disappeared while resource"),
    });
    expect(destination.tables()).toStrictEqual([]);
  });

  it("starts a table from nothing when its state holds only a position and the table was never created", async () => {
    const destination = memory();
    const tap = datatap({ destination, batchSize: 1 });
    await failureOf(tap.run(skipping(true)));

    expect((await storedState(destination, "items"))?.progress).toBeDefined();
    expect((await storedState(destination, "items"))?.schema).toBeUndefined();

    await tap.run(skipping(false));

    expect(tableRows(destination, "items")).toStrictEqual([{ at: 11 }]);
  });
});

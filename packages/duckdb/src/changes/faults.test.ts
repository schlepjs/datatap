import { datatap, memory } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { join } from "node:path";

import { temporaryDirectory } from "../duckdb.test-utils.ts";
import { duckdbSource } from "../source.ts";
import {
  faultOf,
  idsAndStatus,
  INITIAL,
  lake,
  loadError,
  openConnection,
  openInstance,
  REFRESH,
  runErrorOf,
} from "./lake.test-utils.ts";

const copied = Effect.fnUntraced(function* (setup: ReadonlyArray<string> = []) {
  const orders = yield* lake(setup);
  const destination = memory();
  const tap = datatap({ destination });

  yield* Effect.promise(() => tap.run(orders.changes()));

  return { orders, destination, run: () => tap.run(orders.changes()) };
});

describe("duckdbSource changes faults", () => {
  describe.each([
    ["ALTER TABLE orders ADD COLUMN note VARCHAR DEFAULT 'x'", "note"],
    ["ALTER TABLE orders ADD COLUMN note VARCHAR DEFAULT 'NULL'", "note"],
  ])("add column with a default: %s", (statement, column) => {
    it.effect("fails", () =>
      Effect.gen(function* () {
        const { orders, destination, run } = yield* copied([
          "ALTER TABLE orders ADD COLUMN info STRUCT(a INTEGER, note VARCHAR)",
        ]);

        yield* Effect.promise(async () => {
          await orders.exec(statement);

          expect(await faultOf(run())).toStrictEqual({
            kind: "data",
            message: expect.stringContaining(`Column "${column}" of table "orders"`),
            hint: REFRESH,
          });
          expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
        });
      }),
    );
  });

  describe.each([
    ["ALTER TABLE orders DROP COLUMN qty", "qty"],
    ["ALTER TABLE orders RENAME COLUMN qty TO amount", "qty"],
    ["ALTER TABLE orders ALTER COLUMN qty TYPE BIGINT", "qty"],
    ["ALTER TABLE orders DROP COLUMN info.note", "note"],
    ["ALTER TABLE orders RENAME COLUMN info.note TO remark", "note"],
  ])("drop, rename and retype a column: %s", (statement, column) => {
    it.effect("fails", () =>
      Effect.gen(function* () {
        const { orders, destination, run } = yield* copied([
          "ALTER TABLE orders ADD COLUMN info STRUCT(a INTEGER, note VARCHAR)",
        ]);

        yield* Effect.promise(async () => {
          await orders.exec(statement);

          expect(await faultOf(run())).toStrictEqual({
            kind: "data",
            message: expect.stringContaining(`Column "${column}" of table "orders"`),
            hint: REFRESH,
          });
          expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
        });
      }),
    );
  });

  describe.each([
    [
      "a column renamed away and back",
      ["RENAME COLUMN qty TO amount", "RENAME COLUMN amount TO qty"],
    ],
    [
      "a column added and dropped twice under one name",
      ["ADD note INT", "DROP note", "ADD note INT"],
    ],
  ])("fails %s", (_label, alterations) => {
    it.effect("fails", () =>
      Effect.gen(function* () {
        const { orders, run } = yield* copied();

        yield* Effect.promise(async () => {
          await orders.exec(...alterations.map((alteration) => `ALTER TABLE orders ${alteration}`));

          expect((await runErrorOf(run())).message).toContain("would keep old values");
        });
      }),
    );
  });

  it.effect("a new field in a deep struct fails only where the struct is stored as JSON", () =>
    Effect.gen(function* () {
      const { orders, run } = yield* copied([
        "ALTER TABLE orders ADD COLUMN a STRUCT(b STRUCT(c STRUCT(d STRUCT(e STRUCT(f STRUCT(x INTEGER))))))",
      ]);

      yield* Effect.promise(async () => {
        await orders.exec("ALTER TABLE orders ADD COLUMN a.b.c.d.e.y INTEGER");
        await run();
        await orders.exec("ALTER TABLE orders ADD COLUMN a.b.c.d.e.f.z INTEGER");

        expect(await faultOf(run())).toStrictEqual({
          kind: "data",
          message: expect.stringContaining('Column "z" of table "orders"'),
          hint: REFRESH,
        });
      });
    }),
  );

  describe.each([
    ["ALTER TABLE orders ADD COLUMN lines.element.z INTEGER"],
    ["ALTER TABLE orders ADD COLUMN info.tags.element.z INTEGER"],
    ["ALTER TABLE orders ADD COLUMN prices.value.z INTEGER"],
    ["ALTER TABLE orders ADD COLUMN lines.element.deep.z INTEGER"],
  ])("a new field inside a list or a map: %s", (statement) => {
    it.effect("fails", () =>
      Effect.gen(function* () {
        const { orders, destination, run } = yield* copied([
          "ALTER TABLE orders ADD COLUMN lines STRUCT(a INTEGER, deep STRUCT(b INTEGER))[]",
          "ALTER TABLE orders ADD COLUMN info STRUCT(tags STRUCT(a INTEGER)[])",
          "ALTER TABLE orders ADD COLUMN prices MAP(VARCHAR, STRUCT(a INTEGER))",
        ]);

        yield* Effect.promise(async () => {
          await orders.exec(statement);

          expect(await faultOf(run())).toStrictEqual({
            kind: "data",
            message: expect.stringContaining('Column "z" of table "orders"'),
            hint: REFRESH,
          });
          expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
        });
      }),
    );
  });

  it.effect("fails a column that takes the name of one dropped before the copy", () =>
    Effect.gen(function* () {
      const { orders, run } = yield* copied([
        "ALTER TABLE orders ADD COLUMN note VARCHAR",
        "ALTER TABLE orders DROP COLUMN note",
      ]);

      yield* Effect.promise(async () => {
        await orders.exec("ALTER TABLE orders ADD COLUMN note VARCHAR");

        expect((await runErrorOf(run())).message).toContain('Column "note"');
      });
    }),
  );

  it.effect("a source column named _lsn fails the copy, and a run once the table has one", () =>
    Effect.gen(function* () {
      const taken = yield* lake(["ALTER TABLE orders ADD COLUMN _lsn VARCHAR"]);
      const { orders, destination, run } = yield* copied();
      const fault = {
        kind: "data",
        message: expect.stringContaining('column named "_lsn"'),
        hint: expect.stringContaining("Rename the column"),
      };

      yield* Effect.promise(async () => {
        expect(
          await faultOf(datatap({ destination: memory() }).run(taken.changes())),
        ).toStrictEqual(fault);

        await orders.exec(
          "ALTER TABLE orders ADD COLUMN _lsn VARCHAR",
          "UPDATE orders SET _lsn = 'mine' WHERE id = 1",
        );

        expect(await faultOf(run())).toStrictEqual(fault);
        expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
      });
    }),
  );

  it.effect("follows a table whose columns changed before the copy", () =>
    Effect.gen(function* () {
      const { orders, destination, run } = yield* copied([
        "ALTER TABLE orders ADD COLUMN gone VARCHAR DEFAULT 'x'",
        "ALTER TABLE orders DROP COLUMN gone",
        "ALTER TABLE orders ALTER COLUMN qty TYPE BIGINT",
        "ALTER TABLE orders RENAME COLUMN qty TO amount",
      ]);

      yield* Effect.promise(async () => {
        await orders.exec("INSERT INTO orders VALUES (4, 'new', 4)");
        await run();

        expect(idsAndStatus(destination)).toStrictEqual([...INITIAL, [4, "new"]]);
      });
    }),
  );

  it.effect("follows changes to a table that change no stored row", () =>
    Effect.gen(function* () {
      const { orders, destination, run } = yield* copied([
        "ALTER TABLE orders ADD COLUMN info STRUCT(a INTEGER)",
      ]);

      yield* Effect.promise(async () => {
        await orders.exec(
          "ALTER TABLE orders ADD COLUMN note VARCHAR",
          "ALTER TABLE orders ADD COLUMN info.a2 INTEGER",
          "ALTER TABLE orders ALTER COLUMN qty SET DEFAULT 5",
          "ALTER TABLE orders ALTER COLUMN qty SET NOT NULL",
          "ALTER TABLE orders ALTER COLUMN status SET DEFAULT 'x'",
          "ALTER TABLE orders ALTER COLUMN note SET DEFAULT 'y'",
          "ALTER TABLE orders ADD COLUMN info.status VARCHAR",
          "ALTER TABLE orders ADD COLUMN lines STRUCT(a INTEGER)[]",
          "ALTER TABLE orders ADD COLUMN info.prices MAP(VARCHAR, STRUCT(a INTEGER))",
          "CREATE VIEW recent AS SELECT * FROM orders",
          "INSERT INTO orders (id, status, note) VALUES (4, 'new', 'late')",
        );
        await run();

        expect(idsAndStatus(destination)).toStrictEqual([...INITIAL, [4, "new"]]);
        expect(destination.rows("orders").map((row) => row["note"])).toContain("late");

        await orders.exec("UPDATE orders SET note = 'again' WHERE id = 1");
        await run();

        expect(destination.rows("orders").map((row) => row["note"])).toContain("again");
      });
    }),
  );

  describe.each([
    ["dropped and created again", ["DROP TABLE orders", "CREATE TABLE orders (id BIGINT)"]],
    [
      "replaced by another table renamed to its name",
      [
        "CREATE TABLE next AS SELECT * FROM orders",
        "DROP TABLE orders",
        "ALTER TABLE next RENAME TO orders",
      ],
    ],
  ])("a table made again fails: %s", (_label, statements) => {
    it.effect("fails", () =>
      Effect.gen(function* () {
        const { orders, destination, run } = yield* copied();

        yield* Effect.promise(async () => {
          await orders.exec(...statements);

          expect(await faultOf(run())).toStrictEqual({
            kind: "data",
            message: expect.stringContaining("is not the table of the last run"),
            hint: REFRESH,
          });
          expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
        });
      }),
    );
  });

  it.effect("a table made again: rows of one that took the name for a while are not read", () =>
    Effect.gen(function* () {
      const { orders, destination } = yield* copied();

      yield* Effect.promise(async () => {
        const capped = orders.changes({ maxChanges: 1 });
        const tap = datatap({ destination });

        await orders.exec(
          "INSERT INTO orders VALUES (4, 'mine', 4)",
          "ALTER TABLE orders RENAME TO mine",
          "CREATE TABLE orders (id BIGINT, status VARCHAR, qty INTEGER)",
          "INSERT INTO orders VALUES (99, 'other', 0)",
          "INSERT INTO mine VALUES (6, 'mine', 6)",
          "ALTER TABLE orders RENAME TO theirs",
          "ALTER TABLE mine RENAME TO orders",
        );

        const seen: Array<ReadonlyArray<unknown>> = [];

        for (let run = 0; run < 3; run += 1) {
          await tap.run(capped);
          seen.push(idsAndStatus(destination).slice(3));
        }

        expect(seen).toStrictEqual([
          [[4, "mine"]],
          [
            [4, "mine"],
            [6, "mine"],
          ],
          [
            [4, "mine"],
            [6, "mine"],
          ],
        ]);
      });
    }),
  );

  it.effect("keeps to the current schema when another one has a table of the same name", () =>
    Effect.gen(function* () {
      const orders = yield* lake([
        "CREATE SCHEMA archive",
        "CREATE TABLE archive.orders (id BIGINT, status VARCHAR, extra INTEGER)",
      ]);

      yield* Effect.promise(async () => {
        const destination = memory();
        const tap = datatap({ destination });

        await tap.run(orders.changes());
        await orders.exec(
          "INSERT INTO archive.orders VALUES (7, 'old', 0)",
          "ALTER TABLE archive.orders DROP COLUMN extra",
          "INSERT INTO orders VALUES (4, 'new', 4)",
        );
        await tap.run(orders.changes());

        expect(idsAndStatus(destination)).toStrictEqual([...INITIAL, [4, "new"]]);
      });
    }),
  );

  it.effect("a regular DuckDB table fails and points to write: replace", () =>
    Effect.gen(function* () {
      const instance = yield* openInstance(":memory:");
      const connection = yield* openConnection(instance);

      yield* Effect.promise(async () => {
        await connection.run("CREATE TABLE orders (id BIGINT)");

        const orders = duckdbSource({ instance }).changes("orders", { primaryKey: "id" });

        expect(await faultOf(datatap({ destination: memory() }).run(orders))).toStrictEqual({
          kind: "data",
          message: expect.stringContaining("keeps no history of a regular table"),
          hint: expect.stringContaining('write: "replace"'),
        });
      });
    }),
  );

  it.effect("a lake that is only attached to the instance fails and points to its path", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const instance = yield* openInstance(":memory:");
      const connection = yield* openConnection(instance);

      yield* Effect.promise(async () => {
        await connection.run(`ATTACH 'ducklake:${join(directory, "meta.ducklake")}' AS lk`);
        await connection.run("USE lk");
        await connection.run("CREATE TABLE orders (id BIGINT)");

        const orders = duckdbSource({ instance }).changes("orders", { primaryKey: "id" });

        expect(await faultOf(datatap({ destination: memory() }).run(orders))).toStrictEqual({
          kind: "data",
          message: expect.stringMatching(/starts in database "memory".+"lk"/),
          hint: expect.stringContaining('DuckDBInstance.create("ducklake:'),
        });
      });
    }),
  );

  it.effect("a table that only another schema has fails and names that schema", () =>
    Effect.gen(function* () {
      const orders = yield* lake(["CREATE SCHEMA archive", "CREATE TABLE archive.old (id BIGINT)"]);

      yield* Effect.promise(async () => {
        const run = datatap({ destination: memory() }).run(orders.changes({}, "OLD"));

        expect(await faultOf(run)).toStrictEqual({
          kind: "data",
          message: expect.stringMatching(/no table "OLD" in schema "main".+"archive"/),
          hint: expect.stringContaining("USE"),
        });
      });
    }),
  );

  describe.each([
    ["a table that does not exist", "nope", "id", "has no table"],
    ["a view", "recent", "id", "has no table"],
    ["a primaryKey that is not a column", "orders", "nope", "once each"],
    ["a primaryKey in another case", "orders", "ID", "once each"],
    ["a repeated primaryKey column", "orders", ["id", "id"], "once each"],
  ] as const)("fails %s", (_label, table, primaryKey, message) => {
    it.effect("fails", () =>
      Effect.gen(function* () {
        const orders = yield* lake(["CREATE VIEW recent AS SELECT * FROM orders"]);

        yield* Effect.promise(async () => {
          const error = await runErrorOf(
            datatap({ destination: memory() }).run(orders.changes({ primaryKey }, table)),
          );

          expect([error.kind, error.message]).toStrictEqual([
            "data",
            expect.stringContaining(message),
          ]);
        });
      }),
    );
  });

  describe.each([
    ["a stored position", undefined, "orders", "is not a position of a copy"],
    ["a stored cursor", "not-a-position", undefined, "is not a position in the lake"],
    ["a cursor without a table", "00000000000000000002|7", undefined, "is not a position"],
    ["a number as a cursor", "00000000000000000002|@7", undefined, "is not a position"],
  ])("fails %s that datatap did not write", (_label, lastValue, resumeFrom, message) => {
    it.effect("fails", () =>
      Effect.gen(function* () {
        const orders = yield* lake();

        yield* Effect.promise(async () => {
          const error = await loadError(orders.changes(), lastValue, resumeFrom);

          expect([error.kind, error.hint, error.message]).toStrictEqual([
            "data",
            REFRESH,
            expect.stringContaining(message),
          ]);
        });
      }),
    );
  });

  it.each([
    ["a maxChanges of zero", { maxChanges: 0 }, "maxChanges"],
    ["a fractional maxChanges", { maxChanges: 1.5 }, "maxChanges"],
    ["a fractional pageSize", { pageSize: 1.5 }, "pageSize"],
    ["no primaryKey column", { primaryKey: [] }, "primaryKey"],
  ])("throws a TypeError for %s", (_label, options, mention) => {
    expect(() =>
      duckdbSource({ path: ":memory:" }).changes("orders", { primaryKey: "id", ...options }),
    ).toThrow(new RegExp(mention));
  });

  describe.each([
    ["alone in its metadata database", false],
    ["beside another lake in the same metadata database", true],
  ])("refuses a lake whose metadata is in another schema, %s", (_label, beside) => {
    it.effect("fails", () =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const secrets = { secret_directory: join(directory, "secrets") };
        const catalog = join(directory, "catalog.ducklake");
        const create = (path: string, statements: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const instance = yield* openInstance(path, secrets);
              const connection = yield* openConnection(instance);

              yield* Effect.promise(async () => {
                for (const statement of statements) {
                  await connection.run(statement);
                }
              });
            }),
          );
        const table = ["CREATE TABLE orders (id BIGINT)", "INSERT INTO orders VALUES (1)"] as const;

        if (beside) {
          yield* create(`ducklake:${catalog}`, table);
        }

        yield* create(":memory:", [
          `CREATE PERSISTENT SECRET elsewhere (TYPE ducklake, METADATA_PATH '${catalog}', METADATA_SCHEMA 'b', DATA_PATH '${join(directory, "b")}')`,
        ]);
        yield* create("ducklake:elsewhere", table);

        const instance = yield* openInstance("ducklake:elsewhere", secrets);

        yield* Effect.promise(async () => {
          const orders = duckdbSource({ instance }).changes("orders", { primaryKey: "id" });
          const fault = await faultOf(datatap({ destination: memory() }).run(orders));

          expect([fault.kind, fault.hint]).toStrictEqual([
            "data",
            expect.stringContaining("METADATA_SCHEMA"),
          ]);
        });
      }),
    );
  });
});

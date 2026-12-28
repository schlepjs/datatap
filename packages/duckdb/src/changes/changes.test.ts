import { datatap, memory } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { copyFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { connectionCount, temporaryDirectory } from "../duckdb.test-utils.ts";
import { duckdb } from "../duckdb.ts";
import { duckdbSource } from "../source.ts";
import {
  beforeQuery,
  idsAndStatus,
  INITIAL,
  lake,
  lakeOn,
  loadError,
  openConnection,
  openInstance,
  pausedAfter,
  REFRESH,
  runErrorOf,
} from "./lake.test-utils.ts";

const copied = Effect.fnUntraced(function* (setup: ReadonlyArray<string> = []) {
  const orders = yield* lake(setup);
  const destination = memory();
  const tap = datatap({ destination });

  yield* Effect.promise(() => tap.run(orders.changes()));

  return { orders, destination, tap, run: () => tap.run(orders.changes()) };
});

const stampsBelow = (snapshot: number) =>
  [0, 1, 2].map(
    (sequence) => `${String(snapshot - 1).padStart(20, "0")}~${String(sequence).padStart(12, "0")}`,
  );

const stampsIn = (destination: ReturnType<typeof memory>) =>
  destination
    .rows("orders")
    .map((row) => String(row["_lsn"]))
    .toSorted((left, right) => left.localeCompare(right));

const QUERIES_PER_RUN = 7;

describe("duckdbSource changes", () => {
  it.effect("primary key change: applies it with an insert, an update and a delete", () =>
    Effect.gen(function* () {
      const { orders, destination, run } = yield* copied();

      yield* Effect.promise(async () => {
        expect(idsAndStatus(destination)).toStrictEqual(INITIAL);

        await orders.exec(
          "INSERT INTO orders VALUES (4, 'new', 4)",
          "UPDATE orders SET status = 'paid' WHERE id = 1",
          "DELETE FROM orders WHERE id = 2",
          "UPDATE orders SET id = 30 WHERE id = 3",
        );

        const applied = await run();

        expect(idsAndStatus(destination)).toStrictEqual([
          [1, "paid"],
          [4, "new"],
          [30, "new"],
        ]);
        expect(applied.resources).toMatchObject([{ status: "loaded", deletedCount: 2 }]);

        const before = destination.rows("orders");
        const idle = await run();

        expect(idle.resources).toMatchObject([{ rowCount: 0, deletedCount: 0 }]);
        expect(destination.rows("orders")).toStrictEqual(before);
      });
    }),
  );

  it.effect("follows a lake whose catalog is a SQLite file", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const path = `ducklake:sqlite:${join(directory, "meta.sqlite")}`;
      const owner = yield* openConnection(yield* openInstance(":memory:"));

      yield* Effect.promise(async () => {
        await owner.run(`ATTACH '${path}' AS lake (DATA_PATH '${join(directory, "data")}')`);
        await owner.run("CREATE TABLE lake.orders AS SELECT 1 AS id, 'new' AS status");

        const destination = memory();
        const tap = datatap({ destination });
        const orders = duckdbSource({ path }).changes("orders", { primaryKey: "id" });

        await tap.run(orders);
        await owner.run("UPDATE lake.orders SET id = 2");
        await tap.run(orders);

        expect(idsAndStatus(destination)).toStrictEqual([[2, "new"]]);
      });
    }),
  );

  it.effect("numbers the rows of a copy and of each run below the snapshot they were read at", () =>
    Effect.gen(function* () {
      const { orders, destination, run } = yield* copied();

      yield* Effect.promise(async () => {
        expect(stampsIn(destination)).toStrictEqual(stampsBelow(await orders.snapshot()));

        await orders.exec("UPDATE orders SET qty = qty + 1");
        await run();

        expect(stampsIn(destination)).toStrictEqual(stampsBelow(await orders.snapshot()));
      });
    }),
  );

  it.effect("writes during the copy are applied by the next run", () =>
    Effect.gen(function* () {
      const orders = yield* lake();

      yield* Effect.promise(async () => {
        const destination = memory();
        const tap = datatap({ destination });
        const resource = orders.changes({ pageSize: 1 });

        await tap.run(
          pausedAfter(resource, 3, () =>
            orders.exec(
              "UPDATE orders SET status = 'paid' WHERE id = 1",
              "DELETE FROM orders WHERE id = 2",
              "INSERT INTO orders VALUES (0, 'early', 0)",
            ),
          ),
        );
        await tap.run(resource);

        expect(idsAndStatus(destination)).toStrictEqual([
          [0, "early"],
          [1, "paid"],
          [3, "new"],
        ]);
      });
    }),
  );

  it.effect("a row born and deleted while the copy reads is never copied", () =>
    Effect.gen(function* () {
      const orders = yield* lake();

      yield* Effect.promise(async () => {
        const destination = memory();
        const tap = datatap({ destination });
        const resource = orders.changes({ pageSize: 1 });

        await tap.run(
          pausedAfter(resource, 2, () => orders.exec("INSERT INTO orders VALUES (7, 'brief', 7)")),
        );

        expect(idsAndStatus(destination)).toStrictEqual(INITIAL);

        await orders.exec(
          "DELETE FROM orders WHERE id = 7",
          "INSERT INTO orders VALUES (8, 'new', 8)",
        );
        await tap.run(resource);

        expect(idsAndStatus(destination)).toStrictEqual([...INITIAL, [8, "new"]]);
      });
    }),
  );

  it.effect("overlapping runs keep a change made while two first runs overlap", () =>
    Effect.gen(function* () {
      const orders = yield* lake();
      const copy = yield* openInstance(":memory:");
      const reader = yield* openConnection(copy);

      yield* Effect.promise(async () => {
        const tap = datatap({ destination: duckdb({ instance: copy }), batchSize: 1 });
        const resource = orders.changes({ pageSize: 1 });
        const firstPage = Promise.withResolvers<undefined>();
        const secondRun = Promise.withResolvers<undefined>();
        const first = tap.run(
          pausedAfter(resource, 1, async () => {
            firstPage.resolve(undefined);
            await secondRun.promise;
          }),
        );

        await firstPage.promise;
        await orders.exec("UPDATE orders SET status = 'paid' WHERE id = 1");

        const second = tap.run(orders.changes());

        secondRun.resolve(undefined);
        await Promise.all([first, second]);
        await tap.run(resource);

        expect(
          (await reader.runAndReadAll("SELECT id, status FROM orders ORDER BY id")).getRowsJson(),
        ).toStrictEqual([
          ["1", "paid"],
          ["2", "new"],
          ["3", "new"],
        ]);
      });
    }),
  );

  it.effect("resumes an interrupted copy where it was and then applies the changes", () =>
    Effect.gen(function* () {
      const orders = yield* lake();

      yield* Effect.promise(async () => {
        const destination = memory();
        const tap = datatap({ destination, batchSize: 1 });
        const resource = orders.changes({ pageSize: 1 });

        await tap
          .run(pausedAfter(resource, 2, () => Promise.reject(new Error("crash"))))
          .catch(() => undefined);
        await orders.exec(
          "UPDATE orders SET status = 'paid' WHERE id = 3",
          "INSERT INTO orders VALUES (4, 'new', 4)",
        );

        const resumed = await tap.run(resource);

        expect(resumed.resources).toMatchObject([{ status: "loaded", rowCount: 2 }]);
        expect(idsAndStatus(destination)).toStrictEqual(INITIAL);

        await tap.run(resource);

        expect(idsAndStatus(destination)).toStrictEqual([
          [1, "new"],
          [2, "new"],
          [3, "paid"],
          [4, "new"],
        ]);
      });
    }),
  );

  it.effect("a copy that resumes after the log is gone fails", () =>
    Effect.gen(function* () {
      const orders = yield* lake();

      yield* Effect.promise(async () => {
        const tap = datatap({ destination: memory(), batchSize: 1 });
        const resource = orders.changes({ pageSize: 1 });
        const copiedAt = await orders.snapshot();

        await tap
          .run(pausedAfter(resource, 3, () => Promise.reject(new Error("crash"))))
          .catch(() => undefined);
        await orders.exec("INSERT INTO orders VALUES (4, 'new', 4)");
        await orders.expire(copiedAt, copiedAt);

        expect((await runErrorOf(tap.run(resource))).message).toContain("has expired");
      });
    }),
  );

  it.effect("a snapshot that expires while the copy reads its pages is a data fault", () =>
    Effect.gen(function* () {
      const orders = yield* lake();

      yield* Effect.promise(async () => {
        const resource = orders.changes({ pageSize: 1 });
        const copiedAt = await orders.snapshot();
        const error = await runErrorOf(
          datatap({ destination: memory() }).run(
            pausedAfter(resource, 2, async () => {
              await orders.exec("INSERT INTO orders VALUES (4, 'new', 4)");
              await orders.expire(copiedAt, copiedAt);
            }),
          ),
        );

        expect([error.kind, error.hint]).toStrictEqual(["data", REFRESH]);
      });
    }),
  );

  describe.each([
    ["the cursor's snapshot", 0],
    ["a compaction after the cursor", 1],
    ["a change after the cursor", 2],
  ])("expired snapshots: %s", (_label, after) => {
    it.effect("fails and writes nothing until a full refresh", () =>
      Effect.gen(function* () {
        const { orders, destination, tap, run } = yield* copied([
          "CALL ducklake_set_option(current_database(), 'data_inlining_row_limit', 0)",
          "INSERT INTO orders VALUES (4, 'new', 4), (5, 'new', 5)",
          "DELETE FROM orders WHERE id = 5",
        ]);

        yield* Effect.promise(async () => {
          const copy = [...INITIAL, [4, "new"]];
          const cursor = await orders.snapshot();

          await orders.exec(
            "CALL ducklake_rewrite_data_files(current_database(), delete_threshold => 0)",
            "DELETE FROM orders WHERE id = 4",
            "INSERT INTO orders VALUES (6, 'new', 6)",
          );

          expect(await orders.snapshot()).toBe(cursor + 3);

          await orders.expire(cursor + after, cursor + after);

          const error = await runErrorOf(run());

          expect([error.kind, error.message, error.hint]).toStrictEqual([
            "data",
            expect.stringContaining("has expired"),
            REFRESH,
          ]);
          expect(idsAndStatus(destination)).toStrictEqual(copy);

          await tap.run(orders.changes(), { fullRefresh: true });
          await orders.exec("DELETE FROM orders WHERE id = 1");
          await run();

          expect(idsAndStatus(destination)).toStrictEqual([
            [2, "new"],
            [3, "new"],
            [6, "new"],
          ]);
        });
      }),
    );
  });

  describe.each([
    ["the next commit reused the cursor's snapshot id", ["DELETE FROM orders WHERE id = 3"]],
    ["the lake is behind the cursor", []],
  ] as const)("a restored lake, when %s", (_label, after) => {
    it.effect("fails", () =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const file = join(directory, "meta.ducklake");
        const backup = join(directory, "backup");
        const tap = datatap({ destination: memory() });
        const writeAndRun = (statements: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const instance = yield* openInstance(`ducklake:${file}`);
              const connection = yield* openConnection(instance);
              const source = duckdbSource({ instance });

              return yield* Effect.promise(async () => {
                for (const statement of statements) {
                  await connection.run(statement);
                }

                return tap.run(source.changes("orders", { primaryKey: "id" }));
              });
            }),
          );

        yield* Effect.scoped(
          Effect.flatMap(openInstance(`ducklake:${file}`), (instance) => lakeOn(instance)),
        );
        copyFileSync(file, backup);
        yield* writeAndRun(["UPDATE orders SET status = 'lost' WHERE id = 1"]);
        copyFileSync(backup, file);

        const error = yield* Effect.flip(writeAndRun(after)).pipe(
          Effect.catchDefect(Effect.succeed),
        );

        expect(error).toMatchObject({
          kind: "data",
          message: expect.stringContaining("restored from a backup"),
          hint: REFRESH,
        });
      }),
    );
  });

  describe.each(Array.from({ length: QUERIES_PER_RUN + 1 }, (_, at) => at + 1))(
    "another connection commits before query %i",
    (query) => {
      it.effect("a run reads one moment", () =>
        Effect.gen(function* () {
          const { orders, destination } = yield* copied();
          let interrupted = false;

          yield* Effect.promise(async () => {
            await orders.exec("DELETE FROM orders WHERE id = 2");

            const instance = beforeQuery(orders.instance, query, async () => {
              interrupted = true;
              await orders.exec(
                "UPDATE orders SET status = 'late' WHERE id = 1",
                "ALTER TABLE orders ADD COLUMN note VARCHAR DEFAULT 'x'",
              );
              await orders.expire(0, (await orders.snapshot()) - 1);
            });

            await datatap({ destination }).run(
              duckdbSource({ instance }).changes("orders", { primaryKey: "id" }),
            );

            expect(interrupted).toBe(query <= QUERIES_PER_RUN);
            expect(idsAndStatus(destination)).toStrictEqual([
              [1, "new"],
              [3, "new"],
            ]);
          });
        }),
      );
    },
  );

  it.effect("a run reads in a transaction that DuckDB lets write nothing", () =>
    Effect.gen(function* () {
      const { orders, destination } = yield* copied();
      const refused: Array<string> = [];
      const instance = beforeQuery(orders.instance, 1, (own) =>
        own.run("DELETE FROM orders").then(
          () => undefined,
          (error: unknown) => {
            refused.push(String(error));
          },
        ),
      );
      const changes = duckdbSource({ instance }).changes("orders", { primaryKey: "id" });

      yield* Effect.promise(async () => {
        await expect(datatap({ destination }).run(changes)).rejects.toThrow("aborted");
        expect(refused).toStrictEqual([expect.stringContaining("read-only")]);
      });
    }),
  );

  it.effect("a slow writer: its rows come with the run after its commit", () =>
    Effect.gen(function* () {
      const { orders, destination, run } = yield* copied();
      const slow = yield* openConnection(orders.instance);

      yield* Effect.promise(async () => {
        await slow.run("BEGIN");
        await slow.run("INSERT INTO orders VALUES (4, 'slow', 4)");
        await orders.exec("INSERT INTO orders VALUES (5, 'fast', 5)");
        await run();

        expect(idsAndStatus(destination)).toStrictEqual([...INITIAL, [5, "fast"]]);

        await slow.run("COMMIT");
        await run();

        expect(idsAndStatus(destination)).toStrictEqual([...INITIAL, [4, "slow"], [5, "fast"]]);
      });
    }),
  );

  it.effect("one transaction, many changes to one key, leaves the last value", () =>
    Effect.gen(function* () {
      const { orders, destination, run } = yield* copied();

      yield* Effect.promise(async () => {
        await orders.exec(
          "BEGIN",
          "DELETE FROM orders WHERE id = 1",
          "INSERT INTO orders VALUES (1, 'again', 1)",
          "INSERT INTO orders VALUES (4, 'new', 4)",
          "UPDATE orders SET status = 'paid' WHERE id = 4",
          "INSERT INTO orders VALUES (5, 'brief', 5)",
          "DELETE FROM orders WHERE id = 5",
          "COMMIT",
        );
        await run();

        expect(idsAndStatus(destination)).toStrictEqual([
          [1, "again"],
          [2, "new"],
          [3, "new"],
          [4, "paid"],
        ]);
      });
    }),
  );

  it.effect("truncate, merge and compaction are followed", () =>
    Effect.gen(function* () {
      const { orders, destination, run } = yield* copied();

      yield* Effect.promise(async () => {
        await orders.exec("TRUNCATE orders");
        await run();

        expect(idsAndStatus(destination)).toStrictEqual([]);

        await orders.exec(
          "INSERT INTO orders SELECT range, 'new', 0 FROM range(20)",
          "MERGE INTO orders USING (SELECT range AS id FROM range(18, 22)) AS s ON orders.id = s.id WHEN MATCHED THEN UPDATE SET status = 'merged' WHEN NOT MATCHED THEN INSERT VALUES (s.id, 'added', 0)",
          "DELETE FROM orders WHERE id < 18",
          "CALL ducklake_flush_inlined_data(current_database())",
          "CALL ducklake_rewrite_data_files(current_database(), delete_threshold => 0)",
          "CALL ducklake_merge_adjacent_files(current_database())",
          "CALL ducklake_cleanup_old_files(current_database(), cleanup_all => true)",
        );
        await run();

        expect(idsAndStatus(destination)).toStrictEqual([
          [18, "merged"],
          [19, "merged"],
          [20, "added"],
          [21, "added"],
        ]);
      });
    }),
  );

  it.effect("takes several runs for a backlog larger than maxChanges, a snapshot at a time", () =>
    Effect.gen(function* () {
      const { orders, destination, tap } = yield* copied();

      yield* Effect.promise(async () => {
        const capped = orders.changes({ maxChanges: 2 });

        await orders.exec(
          "INSERT INTO orders VALUES (4, 'a', 4), (5, 'a', 5), (6, 'a', 6)",
          "INSERT INTO orders VALUES (7, 'a', 7)",
          "UPDATE orders SET status = 'b' WHERE id = 4",
          "INSERT INTO orders VALUES (8, 'a', 8)",
          "INSERT INTO orders VALUES (9, 'a', 9)",
          "INSERT INTO orders VALUES (10, 'a', 10)",
        );

        const seen: Array<string> = [];

        for (let run = 0; run < 5; run += 1) {
          await tap.run(capped);
          seen.push(
            idsAndStatus(destination)
              .slice(3)
              .map(([id, status]) => `${String(id)}${String(status)}`)
              .join(" "),
          );
        }

        expect(seen).toStrictEqual([
          "4a 5a 6a",
          "4a 5a 6a 7a",
          "4b 5a 6a 7a",
          "4b 5a 6a 7a 8a 9a",
          "4b 5a 6a 7a 8a 9a 10a",
        ]);
      });
    }),
  );

  it.effect("moves the cursor on when only other tables changed", () =>
    Effect.gen(function* () {
      const { orders, destination, run } = yield* copied();

      yield* Effect.promise(async () => {
        const cursor = await orders.snapshot();

        await orders.exec("CREATE TABLE other (id INTEGER)", "INSERT INTO other VALUES (1)");
        await run();
        await orders.expire(cursor, cursor);
        await orders.exec("INSERT INTO orders VALUES (4, 'new', 4)");
        await run();

        expect(idsAndStatus(destination)).toStrictEqual([...INITIAL, [4, "new"]]);
      });
    }),
  );

  describe.each([
    ["at the start of the copy", [], ["INSERT INTO orders VALUES (1, 'twin', 9)"]],
    ["at the start of the copy, without a value", [], ["INSERT INTO orders VALUES (NULL, 'x', 9)"]],
    ["in a later change", ["run"], ["INSERT INTO orders VALUES (1, 'twin', 9)"]],
    ["in a later change, without a value", ["run"], ["UPDATE orders SET id = NULL WHERE id = 1"]],
  ] as const)("a duplicate or missing key %s", (_label, first, statements) => {
    it.effect("fails", () =>
      Effect.gen(function* () {
        const orders = yield* lake();

        yield* Effect.promise(async () => {
          const destination = memory();
          const tap = datatap({ destination });

          if (first.length > 0) {
            await tap.run(orders.changes());
          }

          const stored = () => (first.length === 0 ? [] : destination.rows("orders"));
          const before = stored();

          await orders.exec(...statements);

          const error = await runErrorOf(tap.run(orders.changes()));

          expect([error.kind, error.message, error.hint]).toStrictEqual([
            "data",
            expect.stringContaining("does not name one row"),
            REFRESH,
          ]);
          expect(stored()).toStrictEqual(before);
        });
      }),
    );
  });

  it.effect("a NULL key that came and went between two runs is not a fault", () =>
    Effect.gen(function* () {
      const orders = yield* lake([
        "CREATE TABLE tags (name VARCHAR, uses INTEGER)",
        "INSERT INTO tags VALUES ('null', 1), ('blue', 2)",
      ]);

      yield* Effect.promise(async () => {
        const destination = memory();
        const tap = datatap({ destination });
        const tags = orders.changes({ primaryKey: "name" }, "tags");
        const stored = () =>
          destination
            .rows("tags")
            .map((row) => [row["name"], row["uses"]])
            .toSorted(([, left], [, right]) => Number(left) - Number(right));

        await tap.run(tags);
        await orders.exec(
          "UPDATE tags SET uses = 3 WHERE name = 'null'",
          "INSERT INTO tags VALUES (NULL, 9)",
          "DELETE FROM tags WHERE name IS NULL",
        );
        await tap.run(tags);

        expect(stored()).toStrictEqual([
          ["blue", 2],
          ["null", 3],
        ]);

        await orders.exec(
          "UPDATE tags SET name = NULL WHERE name = 'null'",
          "DELETE FROM tags WHERE name IS NULL",
        );
        await tap.run(tags);

        expect(stored()).toStrictEqual([["blue", 2]]);
      });
    }),
  );

  it.effect("case-only key change deletes the old spelling under a default collation", () =>
    Effect.gen(function* () {
      const orders = yield* lake([
        "CREATE TABLE tags (name VARCHAR, uses INTEGER)",
        "INSERT INTO tags VALUES ('red', 1), ('blue', 2)",
      ]);

      yield* Effect.promise(async () => {
        const destination = memory();
        const tap = datatap({ destination });
        const tags = orders.changes({ primaryKey: "name" }, "tags");

        await tap.run(tags);
        await orders.exec(
          "SET default_collation = 'nocase'",
          "UPDATE tags SET name = 'RED' WHERE name = 'red'",
        );
        await tap.run(tags);

        expect(
          destination
            .rows("tags")
            .map((row) => String(row["name"]))
            .toSorted((left, right) => left.localeCompare(right)),
        ).toStrictEqual(["blue", "RED"]);
      });
    }),
  );

  it.effect("spells a TIMESTAMPTZ key in UTC, whatever the time zone of the process", () =>
    Effect.gen(function* () {
      const orders = yield* lake([
        "CREATE TABLE events (seen TIMESTAMPTZ, uses INTEGER)",
        "INSERT INTO events VALUES ('2026-01-01 10:00:00+00', 1), ('2026-07-01 10:00:00+02', 2)",
      ]);

      yield* Effect.promise(async () => {
        const destination = memory();
        const tap = datatap({ destination });
        const events = orders.changes({ primaryKey: "seen" }, "events");
        const stored = () =>
          destination
            .rows("events")
            .map((row) => [row["seen"], row["uses"]])
            .toSorted(([, left], [, right]) => Number(left) - Number(right));

        await tap.run(events);

        expect(stored()).toStrictEqual([
          ["2026-01-01T10:00:00.000000Z", 1],
          ["2026-07-01T08:00:00.000000Z", 2],
        ]);

        await orders.exec("UPDATE events SET uses = 3 WHERE uses = 1");
        await tap.run(events);

        expect(stored()).toStrictEqual([
          ["2026-07-01T08:00:00.000000Z", 2],
          ["2026-01-01T10:00:00.000000Z", 3],
        ]);
      });
    }),
  );

  it.effect("columns named like the ones of DuckLake's change list are keys and values", () =>
    Effect.gen(function* () {
      const orders = yield* lake([
        "CREATE TABLE logs (change_type VARCHAR, snapshot_id INTEGER, rowid INTEGER, _datatap_row VARCHAR)",
        "INSERT INTO logs VALUES ('a', 100, 1, 'x'), ('b', 101, 2, 'y')",
      ]);

      yield* Effect.promise(async () => {
        const destination = memory();
        const tap = datatap({ destination });
        const logs = orders.changes({ primaryKey: ["snapshot_id", "rowid"] }, "logs");

        await tap.run(logs);
        await orders.exec(
          "UPDATE logs SET change_type = 'c' WHERE snapshot_id = 100",
          "DELETE FROM logs WHERE snapshot_id = 101",
        );
        await tap.run(logs);

        expect(
          destination
            .rows("logs")
            .map((row) => [
              row["snapshot_id"],
              row["rowid"],
              row["change_type"],
              row["_datatap_row"],
            ]),
        ).toStrictEqual([[100, 1, "c", "x"]]);
      });
    }),
  );

  it.effect("changes nothing in the lake: files, snapshots, settings and connections", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const path = `ducklake:${join(directory, "meta.ducklake")}`;

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* lakeOn(yield* openInstance(path), [
            "INSERT INTO orders SELECT range, 'new', 0 FROM range(10, 40)",
            "CREATE TABLE twins (id INTEGER)",
            "INSERT INTO twins VALUES (1), (1)",
          ]);
        }),
      );

      const files = () =>
        readdirSync(directory, { recursive: true, withFileTypes: true })
          .flatMap((entry) =>
            entry.isFile()
              ? [
                  `${join(entry.parentPath, entry.name)} ${readFileSync(join(entry.parentPath, entry.name), "base64")}`,
                ]
              : [],
          )
          .toSorted((left, right) => left.localeCompare(right));
      const before = files();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const instance = yield* openInstance(path);
          const connection = yield* openConnection(instance);
          const settings = () =>
            connection
              .runAndReadAll("SELECT name, value FROM duckdb_settings() ORDER BY name")
              .then((result) => result.getRowsJson());

          yield* Effect.promise(async () => {
            const source = duckdbSource({ instance });
            const orders = source.changes("orders", { primaryKey: "id", pageSize: 5 });
            const tap = datatap({ destination: memory(), batchSize: 5 });
            const set = await settings();
            const open = await connectionCount(connection);

            await tap
              .run(pausedAfter(orders, 3, () => Promise.reject(new Error("crash"))))
              .catch(() => undefined);
            await tap.run(orders);
            await tap.run(orders);
            await loadError(source.changes("twins", { primaryKey: "id" }));
            await loadError(orders, "00000000000000000099|nonsense");

            expect(await settings()).toStrictEqual(set);
            expect(await connectionCount(connection)).toBe(open);
          });
        }),
      );

      expect(files()).toStrictEqual(before);
    }),
  );

  it.effect("follows the lake of a path, spelled in another case", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const path = `ducklake:${join(directory, 'it\'s "odd".name.ducklake')}`;

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* lakeOn(yield* openInstance(path));
        }),
      );

      yield* Effect.promise(async () => {
        const destination = memory();
        const tap = datatap({ destination });
        const orders = duckdbSource({ path }).changes("ORDERS", { primaryKey: "id" });

        await tap.run(orders);
        await tap.run(orders);

        expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
      });
    }),
  );
});

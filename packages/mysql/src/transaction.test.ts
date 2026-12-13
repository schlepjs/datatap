import { it } from "@effect/vitest";
import { DescribedError } from "@datatap/core";
import type { TableSchema } from "@datatap/core";
import { DriverError } from "@datatap/core/internal";
import type { EffectConnection, EffectTransaction } from "@datatap/core/internal";
import { Context, Effect, Layer } from "effect";
import { createPool } from "mysql2/promise";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, inject } from "vite-plus/test";

import { MysqlClient } from "./connection.ts";
import { holdsTableLock } from "./locks.test-utils.ts";
import { freshName, quoted, readbackPool, readMysqlRows, select } from "./readback.test-utils.ts";
import { mysqlConnection } from "./transaction.ts";

const mysqlUrl = inject("mysqlUrl");

let pool: Pool;
let admin: Pool;

beforeAll(() => {
  pool = createPool({ uri: mysqlUrl, connectionLimit: 1 });
  admin = readbackPool(mysqlUrl);
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

const events: TableSchema = {
  name: "events",
  writeDisposition: "append",
  columns: [{ name: "id", type: "bigint", primaryKey: false }],
};

const tickets: TableSchema = {
  name: "tickets",
  writeDisposition: "merge",
  columns: [
    { name: "id", type: "bigint", primaryKey: true },
    { name: "title", type: "text", primaryKey: false },
  ],
};

const removal = (open: EffectTransaction) => {
  if (open.delete === undefined) {
    throw new Error("The MySQL transaction has no delete.");
  }

  return open.delete;
};

const connected = <A, E>(
  database: string,
  work: (connection: EffectConnection) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const context = yield* Layer.buildWithScope(MysqlClient.layer({ pool }, database), scope);
    const connection = yield* Effect.provideContext(mysqlConnection, context);

    return yield* work(connection);
  }).pipe(Effect.scoped);

const holdsEventsLock = (database: string) =>
  Effect.promise(() => holdsTableLock(admin, database, "events"));

const tablesOf = (database: string) =>
  Effect.promise(async () =>
    (
      await select(
        admin,
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name",
        [database],
      )
    ).map((row) => String(row["name"])),
  );

const seeded = (
  database: string,
  work: (connection: EffectConnection) => Effect.Effect<void, unknown>,
) =>
  connected(database, (connection) =>
    Effect.gen(function* () {
      const open = yield* connection.begin;

      yield* open.claim("tickets");
      yield* open.applySchemaChanges([{ kind: "create-table", table: tickets }]);
      yield* open.upsert(tickets, [
        { id: 1, title: "one" },
        { id: 2, title: "two" },
      ]);
      yield* open.writeState("tickets", "first");
      yield* open.commit;
      yield* work(connection);
    }),
  );

const stateOf = async (database: string) =>
  (await select(admin, `SELECT state FROM ${quoted(database)}.\`_datatap_state\``))[0]?.["state"];

const idsOf = (database: string) =>
  Effect.promise(async () =>
    (await readMysqlRows(admin, database, "tickets"))
      .map((row) => Number(row["id"]))
      .toSorted((left, right) => left - right),
  );

describe("a mysql transaction", () => {
  it.effect("refuses to look at, change or write a table before it has claimed one", () =>
    connected(freshName("unclaimed"), (connection) =>
      Effect.gen(function* () {
        const open = yield* connection.begin;
        const failures = yield* Effect.forEach(
          [
            open.observe(events),
            open.hasRows("events"),
            open.applySchemaChanges([{ kind: "create-table", table: events }]),
            open.truncate(events),
            open.insert(events, [{ id: 1 }]),
            open.upsert(events, [{ id: 1 }]),
            removal(open)(tickets, [{ id: 1 }]),
            open.writeState("events", "{}"),
          ],
          Effect.flip,
        );

        expect(failures.map((failure) => failure.cause)).toStrictEqual(
          failures.map(
            () =>
              new DescribedError({
                message: "A MySQL transaction works on its table only after it claims it.",
              }),
          ),
        );
      }),
    ),
  );

  it.effect("has nothing to commit or roll back before it claims, and can still claim after", () =>
    Effect.gen(function* () {
      const database = freshName("idle");

      yield* connected(database, (connection) =>
        Effect.gen(function* () {
          const open = yield* connection.begin;

          yield* open.commit;
          yield* open.rollback;
          yield* open.claim("events");

          expect(yield* holdsEventsLock(database)).toBe(true);

          yield* open.rollback;
        }),
      );
    }),
  );

  it.effect(
    "takes the lock of its table once however often it claims, and frees it on commit",
    () =>
      Effect.gen(function* () {
        const database = freshName("twice");

        yield* connected(database, (connection) =>
          Effect.gen(function* () {
            const open = yield* connection.begin;

            yield* open.claim("events");
            yield* open.claim("events");
            yield* open.commit;

            expect(yield* holdsEventsLock(database)).toBe(false);
          }),
        );
      }),
  );

  it.effect("commits without a state to write, and leaves no state behind", () =>
    connected(freshName("stateless"), (connection) =>
      Effect.gen(function* () {
        const open = yield* connection.begin;

        yield* open.claim("events");
        yield* open.commit;

        expect(yield* connection.readState("events")).toBeUndefined();
      }),
    ),
  );

  it.effect(
    "frees its lock and drops what it staged on rollback, and a commit after that does nothing",
    () =>
      Effect.gen(function* () {
        const database = freshName("rolled");

        yield* connected(database, (connection) =>
          Effect.gen(function* () {
            const open = yield* connection.begin;

            yield* open.claim("events");
            yield* open.applySchemaChanges([{ kind: "create-table", table: events }]);
            yield* open.insert(events, [{ id: 1 }]);
            yield* open.rollback;

            const holdsAfterRollback = yield* holdsEventsLock(database);

            yield* open.commit;

            expect({ holdsAfterRollback, tables: yield* tablesOf(database) }).toStrictEqual({
              holdsAfterRollback: false,
              tables: ["_datatap_state"],
            });
          }),
        );
      }),
  );

  it.effect("fails with the decoding problem when the stored state is not text", () =>
    Effect.gen(function* () {
      const database = freshName("json");

      yield* Effect.promise(async () => {
        await admin.query(`CREATE DATABASE ${quoted(database)}`);
        await admin.query(
          `CREATE TABLE ${quoted(database)}.\`_datatap_state\` (table_name VARCHAR(255) PRIMARY KEY, state JSON NOT NULL, updated_at DATETIME(6) NOT NULL)`,
        );
        await admin.query(
          `INSERT INTO ${quoted(database)}.\`_datatap_state\` VALUES ('events', '{}', NOW(6))`,
        );
      });

      yield* connected(database, (connection) =>
        Effect.gen(function* () {
          const open = yield* connection.begin;
          const failure = yield* Effect.flip(open.claim("events"));

          yield* open.rollback;

          expect(failure).toBeInstanceOf(DriverError);
          expect(String(failure.cause)).toContain("string");
        }),
      );
    }),
  );

  describe("deleting keys", () => {
    it.effect(
      "keeps the key and its state until commit, then removes the key with the new state",
      () =>
        Effect.gen(function* () {
          const database = freshName("staged");

          yield* seeded(database, (connection) =>
            Effect.gen(function* () {
              const open = yield* connection.begin;

              yield* open.claim("tickets");
              yield* removal(open)(tickets, [{ id: 1 }, { id: 3 }]);
              yield* open.writeState("tickets", "second");

              const during = {
                ids: yield* idsOf(database),
                state: yield* connection.readState("tickets"),
              };

              yield* open.commit;

              expect({
                during,
                after: {
                  ids: yield* idsOf(database),
                  state: yield* connection.readState("tickets"),
                },
              }).toStrictEqual({
                during: { ids: [1, 2], state: "first" },
                after: { ids: [2], state: "second" },
              });
            }),
          );
        }),
    );

    it.effect(
      "applies upsert and delete calls of one key in call order, so the last one wins",
      () =>
        Effect.gen(function* () {
          const database = freshName("call_order");

          yield* seeded(database, (connection) =>
            Effect.gen(function* () {
              const open = yield* connection.begin;

              yield* open.claim("tickets");
              yield* open.upsert(tickets, [{ id: 1, title: "again" }]);
              yield* removal(open)(tickets, [{ id: 1 }]);
              yield* removal(open)(tickets, [{ id: 2 }]);
              yield* open.upsert(tickets, [
                { id: 2, title: "back" },
                { id: 3, title: "new" },
              ]);
              yield* open.insert(tickets, [{ id: 4, title: "inserted" }]);
              yield* open.commit;

              expect(
                yield* Effect.promise(async () =>
                  (await readMysqlRows(admin, database, "tickets"))
                    .map((row) => `${String(row["id"])}:${String(row["title"])}`)
                    .toSorted(),
                ),
              ).toStrictEqual(["2:back", "3:new", "4:inserted"]);
            }),
          );
        }),
    );

    it.effect("leaves the key and the state when it rolls back after staging the deletion", () =>
      Effect.gen(function* () {
        const database = freshName("rolled_back");

        yield* seeded(database, (connection) =>
          Effect.gen(function* () {
            const open = yield* connection.begin;

            yield* open.claim("tickets");
            yield* removal(open)(tickets, [{ id: 1 }]);
            yield* open.writeState("tickets", "second");
            yield* open.rollback;

            expect({
              ids: yield* idsOf(database),
              state: yield* connection.readState("tickets"),
            }).toStrictEqual({
              ids: [1, 2],
              state: "first",
            });
          }),
        );
      }),
    );

    it.effect(
      "leaves the key and the state when its session ends before the commit, and a retry deletes it",
      () =>
        Effect.gen(function* () {
          const database = freshName("session_ended");
          const scope = yield* Effect.scope;
          const context = yield* Layer.buildWithScope(MysqlClient.layer({ pool }, database), scope);
          const client = Context.get(context, MysqlClient);
          const connection = yield* Effect.provideContext(mysqlConnection, context);
          const seed = yield* connection.begin;

          yield* seed.claim("tickets");
          yield* seed.applySchemaChanges([{ kind: "create-table", table: tickets }]);
          yield* seed.upsert(tickets, [{ id: 1, title: "one" }]);
          yield* seed.writeState("tickets", "first");
          yield* seed.commit;

          const open = yield* connection.begin;

          yield* open.claim("tickets");
          yield* removal(open)(tickets, [{ id: 1 }]);
          yield* open.writeState("tickets", "second");

          const [session] = yield* client.query("SELECT CONNECTION_ID() AS id");

          yield* Effect.promise(() => admin.query(`KILL CONNECTION ${String(session?.["id"])}`));
          yield* Effect.flip(open.commit);
          yield* open.rollback;

          const survived = {
            ids: yield* idsOf(database),
            state: yield* Effect.promise(() => stateOf(database)),
          };
          const retry = yield* connected(database, (fresh) =>
            Effect.gen(function* () {
              const again = yield* fresh.begin;

              yield* again.claim("tickets");
              yield* removal(again)(tickets, [{ id: 1 }]);
              yield* again.writeState("tickets", "second");
              yield* again.commit;
            }),
          );

          expect({
            survived,
            retried: {
              ids: yield* idsOf(database),
              state: yield* Effect.promise(() => stateOf(database)),
              retry,
            },
          }).toStrictEqual({
            survived: { ids: [1], state: "first" },
            retried: { ids: [], state: "second", retry: undefined },
          });
        }).pipe(Effect.scoped),
    );

    it.effect("refuses to delete from a table that is not a merge table, and stages nothing", () =>
      Effect.gen(function* () {
        const database = freshName("append_delete");

        yield* connected(database, (connection) =>
          Effect.gen(function* () {
            const open = yield* connection.begin;

            yield* open.claim("events");
            yield* open.applySchemaChanges([{ kind: "create-table", table: events }]);
            yield* open.insert(events, [{ id: 7 }]);

            const failure = yield* Effect.flip(removal(open)(events, [{ id: 7 }]));

            yield* open.commit;

            expect(String(failure.cause)).toContain("not a merge table");
            expect(
              (yield* Effect.promise(() => readMysqlRows(admin, database, "events"))).map((row) =>
                Number(row["id"]),
              ),
            ).toStrictEqual([7]);
          }),
        );
      }),
    );
  });
});

const wider: TableSchema = {
  ...events,
  columns: [...events.columns, { name: "title", type: "text", primaryKey: false }],
};

const retyped: TableSchema = {
  ...events,
  columns: [{ name: "id", type: "text", primaryKey: false }],
};

const LONG = "c".repeat(70);

const longNamed = (columns: ReadonlyArray<string>): TableSchema => ({
  name: `t${LONG}`,
  writeDisposition: "append",
  columns: columns.map((name) => ({ name, type: "bigint", primaryKey: false })),
});

const created = (open: EffectTransaction, table: TableSchema) =>
  Effect.gen(function* () {
    yield* open.claim(table.name);
    yield* open.applySchemaChanges([{ kind: "create-table", table }]);
    yield* open.commit;
  });

describe("a mysql connection and transaction looking at a table", () => {
  it.effect(
    "tell on the connection, without a lock, whether the table is absent, whole, short of a column or retyped",
    () =>
      Effect.gen(function* () {
        const database = freshName("observed");

        yield* connected(database, (connection) =>
          Effect.gen(function* () {
            const absent = yield* connection.observe(events);
            const lockedByLooking = yield* holdsEventsLock(database);

            yield* created(yield* connection.begin, events);

            expect({
              absent,
              lockedByLooking,
              whole: yield* connection.observe(events),
              short: yield* connection.observe(wider),
              retyped: yield* connection.observe(retyped),
            }).toStrictEqual({
              absent: { kind: "absent" },
              lockedByLooking: false,
              whole: { kind: "present", drift: [] },
              short: { kind: "present", drift: [{ kind: "missing", column: "title" }] },
              retyped: {
                kind: "present",
                drift: [{ kind: "wrong-type", column: "id", found: "bigint", needed: "longtext" }],
              },
            });
          }),
        );
      }),
  );

  it.effect("answers absent instead of failing when the database is gone", () =>
    Effect.gen(function* () {
      const database = freshName("no_database");

      yield* connected(database, (connection) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => admin.query(`DROP DATABASE ${quoted(database)}`));

          expect(yield* connection.observe(events)).toStrictEqual({ kind: "absent" });
        }),
      );
    }),
  );

  it.effect("compares the names MySQL stores and answers with the names it was asked about", () =>
    Effect.gen(function* () {
      const database = freshName("long_names");

      yield* connected(database, (connection) =>
        Effect.gen(function* () {
          yield* created(yield* connection.begin, longNamed([LONG]));

          expect({
            whole: yield* connection.observe(longNamed([LONG])),
            short: yield* connection.observe(longNamed([LONG, `${LONG}2`])),
          }).toStrictEqual({
            whole: { kind: "present", drift: [] },
            short: { kind: "present", drift: [{ kind: "missing", column: `${LONG}2` }] },
          });
        }),
      );
    }),
  );

  it.effect(
    "counts the table and the columns it has staged as there, though nothing is created",
    () =>
      Effect.gen(function* () {
        const database = freshName("staged_table");

        yield* connected(database, (connection) =>
          Effect.gen(function* () {
            const open = yield* connection.begin;

            yield* open.claim("events");

            const first = yield* open.observe(events);

            yield* open.applySchemaChanges([{ kind: "create-table", table: events }]);

            const created = yield* open.observe(events);
            const wanting = yield* open.observe(wider);

            yield* open.applySchemaChanges([
              {
                kind: "add-columns",
                table: wider,
                columns: [{ name: "title", type: "text", primaryKey: false }],
              },
            ]);

            const grown = yield* open.observe(wider);
            const real = yield* tablesOf(database);

            yield* open.commit;

            expect({
              first,
              created,
              wanting,
              grown,
              real,
              after: yield* tablesOf(database),
            }).toStrictEqual({
              first: { kind: "absent" },
              created: { kind: "present", drift: [] },
              wanting: { kind: "present", drift: [{ kind: "missing", column: "title" }] },
              grown: { kind: "present", drift: [] },
              real: ["_datatap_state"],
              after: ["_datatap_state", "events"],
            });
          }),
        );
      }),
  );

  it.effect("tells whether the real table holds a row, not what it has staged", () =>
    Effect.gen(function* () {
      const database = freshName("rows");

      yield* connected(database, (connection) =>
        Effect.gen(function* () {
          yield* created(yield* connection.begin, events);

          const open = yield* connection.begin;

          yield* open.claim("events");

          const empty = yield* open.hasRows("events");

          yield* open.insert(events, [{ id: 1 }]);

          const stagedOnly = yield* open.hasRows("events");

          yield* open.commit;

          const next = yield* connection.begin;

          yield* next.claim("events");

          const committed = yield* next.hasRows("events");

          yield* next.rollback;

          expect({ empty, stagedOnly, committed }).toStrictEqual({
            empty: false,
            stagedOnly: false,
            committed: true,
          });
        }),
      );
    }),
  );
});

const labels: TableSchema = {
  name: "labels",
  writeDisposition: "merge",
  columns: [
    { name: "name", type: "text", primaryKey: true },
    { name: "note", type: "text", primaryKey: false },
  ],
};

describe("a mysql commit that applies schema changes to a table that already exists", () => {
  it.effect("fails on a column retyped since the engine last looked, and keeps the state", () =>
    Effect.gen(function* () {
      const database = freshName("retyped_late");

      yield* connected(database, (connection) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            admin.query(`CREATE TABLE ${quoted(database)}.events (id INT)`),
          );

          const open = yield* connection.begin;

          yield* open.claim("events");
          yield* open.applySchemaChanges([{ kind: "create-table", table: events }]);
          yield* open.writeState("events", "state");

          const failure = yield* Effect.flip(open.commit);

          yield* open.rollback;

          expect(String(failure.cause)).toContain(
            'Column "id" of table "events" is int in MySQL, but datatap needs bigint.',
          );
          expect(yield* connection.readState("events")).toBeUndefined();
        }),
      );
    }),
  );

  it.effect("accepts the types it chose itself, a varchar for a merge key and text otherwise", () =>
    Effect.gen(function* () {
      const database = freshName("own_types");

      yield* connected(database, (connection) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            admin.query(
              `CREATE TABLE ${quoted(database)}.labels (name VARCHAR(255) NOT NULL PRIMARY KEY, note LONGTEXT)`,
            ),
          );

          const open = yield* connection.begin;

          yield* open.claim("labels");
          yield* open.applySchemaChanges([{ kind: "create-table", table: labels }]);
          yield* open.writeState("labels", "state");
          yield* open.commit;

          expect(yield* connection.readState("labels")).toBe("state");
        }),
      );
    }),
  );
  it.effect("adds only the columns its change names, though its table has more", () =>
    Effect.gen(function* () {
      const database = freshName("named_columns");
      const named = { name: "title", type: "text", primaryKey: false } as const;
      const other = { name: "note", type: "text", primaryKey: false } as const;
      const table: TableSchema = { ...events, columns: [...events.columns, named, other] };

      yield* connected(database, (connection) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            admin.query(`CREATE TABLE ${quoted(database)}.events (id BIGINT)`),
          );

          const open = yield* connection.begin;

          yield* open.claim("events");
          yield* open.applySchemaChanges([{ kind: "add-columns", table, columns: [named] }]);
          yield* open.commit;

          expect(
            yield* Effect.promise(async () =>
              (
                await select(
                  admin,
                  "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = ? AND table_name = 'events' ORDER BY ordinal_position",
                  [database],
                )
              ).map((row) => String(row["name"])),
            ),
          ).toStrictEqual(["id", "title"]);
        }),
      );
    }),
  );

  it.effect(
    "fails, and creates nothing, when columns are to be added to a table that is gone",
    () =>
      Effect.gen(function* () {
        const database = freshName("add_to_gone");

        yield* connected(database, (connection) =>
          Effect.gen(function* () {
            const open = yield* connection.begin;

            yield* open.claim("events");
            yield* open.applySchemaChanges([
              {
                kind: "add-columns",
                table: wider,
                columns: [{ name: "title", type: "text", primaryKey: false }],
              },
            ]);

            const failure = yield* Effect.flip(open.commit);

            yield* open.rollback;

            expect(failure).toBeInstanceOf(DriverError);
            expect(yield* tablesOf(database)).toStrictEqual(["_datatap_state"]);
          }),
        );
      }),
  );

  it.effect("accepts text for a key column of a table that is not merged", () =>
    Effect.gen(function* () {
      const database = freshName("append_key");
      const tags: TableSchema = {
        name: "tags",
        writeDisposition: "append",
        columns: [{ name: "name", type: "text", primaryKey: true }],
      };

      yield* connected(database, (connection) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            admin.query(`CREATE TABLE ${quoted(database)}.tags (name LONGTEXT)`),
          );

          const open = yield* connection.begin;

          yield* open.claim("tags");
          yield* open.applySchemaChanges([{ kind: "create-table", table: tags }]);
          yield* open.writeState("tags", "state");
          yield* open.commit;

          expect(yield* connection.readState("tags")).toBe("state");
        }),
      );
    }),
  );
});

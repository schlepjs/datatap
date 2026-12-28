# datatap

Open-source TypeScript library for pulling data from any source (APIs, databases, files) into the app developer's own database. Public interfaces stay Promise-based (plain values, Promises, async iterables, and tagged error classes); first-party internals use Effect v4.

## Workspace

- `packages/datatap`: umbrella package (`npm install datatap`) that only re-exports `@datatap/core` and subpaths (`rest`, `graphql`, `sqlite`, `postgres`, `mysql`, `duckdb`, `clickhouse`, `redis`, `filesystem`, `filesystem/s3`). Add a subpath here when adding a package.
- `packages/core`: public API (`datatap`, `resource`), Effect engine (`src/engine`), schema inference (`src/schema`), `memory()`, and `@datatap/core/internal` (`fromEffect`, first-party only, no semver promise). Runtime-agnostic (Node, Bun, Deno, Workers).
- `packages/sql`: shared first-party SQL kit (`@datatap/sql`, no semver promise). For destinations it owns SQL statements, batching, state table, and transaction state machine (`SqlDialect` + `SqlDriver` + `sqlDestination`). For sources it owns keyset paging, the resume position and value decoding helpers (`SqlReader` + `sqlSource`), and the copy, cursor marks and deletes of `changes()` behind a per-database `ChangeFeed` (`changesResource`). Build new SQL destinations and sources on this kit. Runtime-agnostic.
- `packages/sqlite`: SQLite destination (`sqlite`) and source (`sqliteSource`) on `node:sqlite`, built on `@datatap/sql`. Each database package has a `connection.ts` service (`SqliteDatabase`, `PostgresClient`, `MysqlClient`, `DuckdbConnection`) that owns acquire and release; its destination driver and its source reader are Layers on top of it.
- `packages/postgres`: Postgres destination (`postgres`) and source (`postgresSource`) on `pg`, built on `@datatap/sql`. Tests start Postgres 17 via Testcontainers (`src/container.test-utils.ts`); **Docker must be running**.
- `packages/mysql`: MySQL destination (`mysql`) and source (`mysqlSource`) on `mysql2` (optional peer), written in Effect behind `fromEffect` on `@datatap/sql`'s statements, dialect and reader but with its own connection: MySQL commits implicitly on DDL, so writes go to a per-transaction TEMPORARY stage table and the commit applies the schema changes, then moves the rows and state in one DDL-free transaction, under a session `GET_LOCK` per table. Tests start MySQL 8.4 via Testcontainers (`src/container.test-utils.ts`, or `DATATAP_TEST_MYSQL_URL`); **Docker must be running**.
- `packages/duckdb`: DuckDB destination (`duckdb`) and source (`duckdbSource`) on `@duckdb/node-api`, built on `@datatap/sql`. Takes an in-process per-table lock before `BEGIN` because DuckDB fails conflicting transactions instead of waiting.
- `packages/clickhouse`: ClickHouse destination on `@clickhouse/client`, written in Effect behind `fromEffect` (not on `@datatap/sql`: ClickHouse has no transactions). Compare-and-set marker tables plus a stage table per run. Tests start ClickHouse 25.8 via Testcontainers (`src/container.test-utils.ts`, or `DATATAP_TEST_CLICKHOUSE_URL`); **Docker must be running**.
- `packages/redis`: Redis destination that caches each row as JSON under its own key, written in Effect behind `fromEffect`. It imports no Redis SDK: `redis({ client })` takes a `sendCommand(args)` client, and `entry()` holds a table's key function and TTL. Rows are staged in a hash and one Lua script commits them with the state. Runtime-agnostic. Tests start Redis 8 via Testcontainers (`src/container.test-utils.ts`, or `DATATAP_TEST_REDIS_URL`); **Docker must be running**.
- `packages/filesystem`: JSON Lines and Parquet destination written in Effect behind `fromEffect`, writing through the Promise `Storage` interface (`localDirectory()` on `node:fs`; `s3()` on optional peer `@aws-sdk/client-s3`), and a file source (`filesystemSource`) that reads CSV, JSON Lines and Parquet through a `FileReader` service built from the read-only `ReadableStorage` subset of `Storage`. `reader.ts`, `source.ts` and the decoders (`csv.ts`, `decoders.ts`) import nothing from Node. Tests start Floci via Testcontainers; **Docker must be running**.
- `packages/rest`: runtime-agnostic declarative REST source (`rest().resource()`). Effect `RestClient` handles fetch, auth, retries, and throttling, and redacts every configured credential from error text. `@datatap/rest/internal` (`loadPages`, `registerPlan`, `PagedPlan`, `PageReader`, `failureOf`) is for first-party sources only, with no semver promise. Tests use MSW (`src/msw.test-utils.ts`).
- `packages/graphql`: runtime-agnostic GraphQL source (`graphql().resource()`): one POST of `{ query, variables }`, Relay connections paged with the variable `after`, an incremental `cursor.variable`, and any non-empty `errors` failing the page. Built on `@datatap/rest/internal`, so the page loop, position and retry schedule stay in `packages/rest`. Tests use MSW (`src/msw.test-utils.ts`).
- `examples`: runnable programs against real APIs/files (`vpx examples/<name>.ts`), type-checked and linted but not run in tests. Update when a public API changes, and add one for each new source or destination (`workspace.contract.test.ts` fails when an umbrella subpath has no example).
- `testing`: private `@datatap/testing` package with shared conformance tests for destinations (`describeDestinationContract`) and SQL sources (`describeSourceContract`).
- `verify`: private harness for end-to-end verification (`node verify/pipeline.ts serve|run|dump|check`, plus `hold-moves` for ClickHouse), formal model checkers (`verify/formal/`), the app that runs the packed tarballs on Node, Bun and Workers (`verify/packed/`), and journey/mutation scripts (`verify/scripts/`, `verify/mutations/`). Keep updated with public API changes.
- `docs/architecture.md`: concepts, run lifecycle, design decisions, and roadmap. Read before changing the engine; update when a decision changes.
- Package `exports` point at `src` in workspace dev; `vp pack` writes `dist` exports into `publishConfig`, so publish with pnpm. New packages copy `packages/core` as a template.

## Commands

| Task                                | Command                                           |
| ----------------------------------- | ------------------------------------------------- |
| Install                             | `vp install`                                      |
| Format, lint, and type check        | `vp check` (`vp check --fix` to autofix)          |
| Full test suite                     | `vp test` (`vp test --coverage` for the 80% gate) |
| Inner-loop changed tests            | `vp test --since-last-run`                        |
| Stryker mutation test (single file) | `vp run mutate --mutate <file>`                   |
| Stryker across changed source files | `vp run mutate:diff`                              |
| End-to-end verify journeys          | `vp run verify:all`                               |
| Verify journeys on Bun              | `vp run verify:all -- --runtime bun`              |
| Packed tarballs on Node and Workers | `vp run verify:packed`                            |
| Formal protocol model checks        | `vp run verify:formal`                            |
| Dead code and unused dependencies   | `vp run knip`                                     |
| Monorepo `package.json` consistency | `vp run sherif`                                   |
| Build packages (publint + attw)     | `vp run -r build`                                 |
| Record a user-facing change         | `vp run changeset`                                |

## Project skills

Repo-specific skills live in `.agents/skills` and are symlinked into `.claude/skills` (checked by `workspace.contract.test.ts`):

- `verify`: real end-to-end pipelines against a local fixture API (REST and GraphQL) and SQLite, Postgres, MySQL, DuckDB, ClickHouse, Redis, filesystem, and S3 destinations. Read `.agents/skills/verify/SKILL.md` and `.agents/skills/verify/features/` when changing `packages/core`, a destination, or `datatap/rest`.
- `mutation-testing`: Stryker workflow for proving Vitest tests catch observable behavior changes. Read `.agents/skills/mutation-testing/SKILL.md` whenever writing, changing, deleting, or auditing tests.
- `filesystem-commit-protocol`: TLA+ model, checked with TLC, of filesystem commit, conflict, merge rewrite, ambiguous-write recovery, orphan cleanup, and crash recovery. Read `.agents/skills/filesystem-commit-protocol/SKILL.md` whenever changing `packages/filesystem/src/{filesystem,state,local-directory,s3,storage}.ts`.
- `clickhouse-commit-protocol`: TLA+ model, checked with TLC, of the ClickHouse commit protocol: compare-and-set marker tables, stage tables, claim-time settle, idempotent apply, ambiguous marker writes, and crash recovery. Read `.agents/skills/clickhouse-commit-protocol/SKILL.md` whenever changing `packages/clickhouse/src/{protocol,names,marker,stage}.ts`.
- `redis-commit-protocol`: TLA+ model, checked with TLC, of the Redis commit protocol: the one-read claim, staged batches and the stage TTL, the commit script (transaction, version and count checks, promote, state), the lost reply and its one resend, rollback and crash. Read `.agents/skills/redis-commit-protocol/SKILL.md` whenever changing `packages/redis/src/{protocol,scripts,names}.ts`.
- `mysql-commit-protocol`: TLA+ model, checked with TLC, of the MySQL commit protocol: the setup and table `GET_LOCK` locks and the wait ended by destroying the connection on interrupt, the temporary stage table, the recorded DDL before the one move transaction (DELETE, INSERT ... SELECT, state, COMMIT), rollback, the lost COMMIT reply, a dropped session and crash. Read `.agents/skills/mysql-commit-protocol/SKILL.md` whenever changing `packages/mysql/src/{transaction,statements,connection}.ts`.
- `rest-token-cache-protocol`: TLA+ model, checked with TLC, of the OAuth2 single-flight token cache and 401 discard/retry protocol. Read `.agents/skills/rest-token-cache-protocol/SKILL.md` whenever changing `packages/rest/src/token-cache.ts` or token caching/401 retry in `packages/rest/src/client.ts`.
- `engine-load-protocol`: TLA+ model, checked with TLC, of the engine's loop of transactions per resource: claim and ownership check, checkpoint, resume, complete, taken-over, deadline and cancel, and the cursor, its boundary keys and the high-water mark, with overlapping runs. Read `.agents/skills/engine-load-protocol/SKILL.md` whenever changing `packages/core/src/engine/load.ts`, `makeCursorTracker` in `packages/core/src/engine/incremental.ts`, or the transaction path in `packages/core/src/engine/client.ts`.
- `sql-transaction-protocol`: TLA+ model, checked with TLC, of the SQL transaction lifecycle (`idle`, `open`, `closed`), lock waits, interruption, failed open and failed commit, and each driver's setup, on SQLite, Postgres and DuckDB. Read `.agents/skills/sql-transaction-protocol/SKILL.md` whenever changing `packages/sql/src/connection.ts`, a SQL driver's setup, `open`, `commit` or `rollback`, `packages/postgres/src/connection.ts`, `fromEffect` in `packages/core/src/internal.ts`, or `untilSettled` in `packages/core/src/engine/client.ts`.
- `postgres-changes-protocol`: TLA+ model, checked with TLC, of the replication slot protocol of `postgresSource().changes()`: the copy that creates the slot only when it is missing and never moves it, the position the copy is stamped with, the stop on a slot that is ahead of the stored cursor, the move to that cursor, the peek and the second look at the slot, and the cursor mark that the engine applies only from the cursor the run started at, with overlapping runs, a second destination on the same slot, a slot dropped by hand, a failed full refresh and another database's slot of the same name. Read `.agents/skills/postgres-changes-protocol/SKILL.md` whenever changing `start`, `resume`, `read` or a replication slot call in `packages/postgres/src/changes.ts`, `snapshot` or `streaming` in `packages/sql/src/changes/resource.ts`, or `cursorMark` in `packages/core/src/engine/incremental.ts` and its use in `admitBatch`.
- `mysql-changes-protocol`: TLA+ model, checked with TLC, of the binary log protocol of `mysqlSource().changes()`: `gtid_executed` read first, the purged and unknown checks, the anchor that notices a reset server, the second look at `gtid_executed` when a copy starts, the dump that stops at `maxChanges` after its anchor, XA transactions and statements it cannot follow, the rows read after it, and the cursor mark that the engine applies only from the cursor the run started at and refuses over the rows of another load, with overlapping runs, commits that finish out of order, and an owner who purges, resets or loses the log. Read `.agents/skills/mysql-changes-protocol/SKILL.md` whenever changing `packages/mysql/src/changes/{feed,fold,checks,position,gtid,dump}.ts`, `snapshot` or `streaming` in `packages/sql/src/changes/resource.ts`, or `cursorMark` in `packages/core/src/engine/incremental.ts` and its use in `admitBatch`.

## Definition of done

Use `vp test --since-last-run` during the inner loop. Before saying a change is finished, make all applicable checks pass:

1. `vp check`
2. `vp test` (full run, not `--since-last-run`)
3. `vp run knip`
4. `vp run verify:formal` when touching verified filesystem, ClickHouse commit, Redis commit, MySQL commit, REST token-cache, engine load, SQL transaction, Postgres changes or MySQL changes protocol code. It needs Java 11 or later, and downloads a JRE into `node_modules/.cache/tlc` when there is none.
5. `vp run mutate:diff` when touching non-test files under `packages/*/src`. Close every observable `[Survived]` or `[NoCoverage]` mutant and quote the score table (CI does not run Stryker). Skip and say so if no source files changed.
6. `vp run verify:all` (or narrowed with `-- --destination ...` / `-- --no-docker`) when changing `packages/core`, a destination, or `datatap/rest`. Quote the run and dump output; add a journey to the feature map if none covers the changed behavior. Docs/tests/examples-only changes can skip `verify` (say why).
7. `vp run changeset` for any change under `packages/*` (`vp run changeset --empty` when nothing needs a release). CI runs `vp exec changeset status --since=origin/main` on pull requests.

## Testing judgment

Linters enforce test file naming, `vite-plus/test` imports, no test doubles, no comments, and no `setTimeout`/`msw` `delay`/`Effect.runPromise` in tests. Beyond what lint checks:

- Prefer property tests to example tests. Describe inputs as an Effect `Schema`, write `it.effect.prop` or `it.prop` from `@effect/vitest`, and assert a rule holding for all generated inputs. Put properties in `<subject>.property.test.ts` and shared arbitraries in `*.test-utils.ts` (`packages/core/src/property.test-utils.ts` is the model). Write an example test (`it`, `it.each`) only for one fixed exchange that no generated input describes better.
- No fixed sleeps, retries, or wall-clock timeouts in tests. Await the actual signal, or use `TestClock` in Effect tests.
- Every new or changed test must kill an observable mutant; before deleting or merging a test, run Stryker with and without it.
- Tests run with `isolate: false` and shuffled file and test order, so test files share worker processes. Reset all cross-file state after every file: call `listenDuringTests()` in REST tests, close database pools and remove temp directories in `afterEach`/`afterAll`, use unique schemas or buckets per test, and restore any `process.env` or global change.

## Effect v4 conventions

Before writing Effect code, read `packages/core/node_modules/effect/AGENTS.md` completely (and search `packages/core/node_modules/effect/src` for uncovered APIs). Do not rely on Effect v2/v3 memory. Follow `packages/core/src/engine` as the reference:

- **Services and facades.** Model engine dependencies as `Context.Service` classes with a static `layer`. Only a package's public facade (`datatap.ts`, `rest.ts`) provides layers. Lint allows `Effect.run*` only in `packages/core/src/datatap.ts` and `packages/core/src/internal.ts`; other packages cross to a Promise with `run` or `fromEffect` from `@datatap/core/internal`.
- **Tracing vs hot paths.** Use `Effect.fn("Name")` where a tracing span helps (one per pipeline step) and `Effect.fnUntraced` in hot paths and helpers.
- **Boundaries.** Decode untrusted external data with `Schema` and use `Predicate` instead of hand-written type guards. Map foreign errors once at the boundary (`Effect.tryPromise({ try, catch })`), never deep inside logic.
- **Resources and cleanup.** Manage resources with `Effect.acquireRelease` or `Effect.acquireUseRelease`. Never swallow failures silently; use `Effect.ignore({ log: "Warn", message })` for best-effort cleanup.
- **Destinations.** First-party destinations build an `EffectConnection` under a `Scope` and wrap it with `fromEffect`; map driver throws with `attempt` or `attemptPromise`. Lock waits must stop on interruption (`Effect.onInterrupt`). Keep `memory()` plain Promise code as the in-repo public-interface example.
- **Plain functions stay plain.** Keep pure synchronous logic (naming, fingerprinting, cursor comparison) as ordinary TypeScript.
- If lint fails with `Unknown plugin: 'effecttsgo'`, run `vp run prepare`.

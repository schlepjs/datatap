#!/bin/sh
set -eu

usage() {
  echo "usage: journeys.sh --sqlite FILE | --postgres URL | --mysql URL | --duckdb FILE | --clickhouse URL | --redis URL | --filesystem DIR | --s3 ENDPOINT [--source-postgres URL] [--source-mysql URL] [--format jsonl|parquet] [--runtime node|bun|deno] [--evidence DIR] [--journey NAME]..." >&2
  echo "journeys: $ALL_JOURNEYS" >&2
  echo "filesystem and s3 runs these and skips the rest with a reason: $FILE_JOURNEYS" >&2
  echo "duckdb runs these and skips the rest with a reason: $DUCKDB_JOURNEYS" >&2
  echo "clickhouse runs these and skips the rest with a reason: $CLICKHOUSE_JOURNEYS" >&2
  echo "redis runs these and skips the rest with a reason: $REDIS_JOURNEYS" >&2
  exit 2
}

ALL_JOURNEYS="drift windows crash resume deadline incremental failure schema overlap-subset overlap-locked overlap-concurrent cancel cancel-lock cancel-commit destination-failure dependent dependent-drop dependent-concurrent search graphql graphql-resume graphql-throttled graphql-dependent graphql-nested deletes sql-source-sqlite sql-source-duckdb sql-source-postgres sql-source-mysql sql-source-changes sql-source-changes-mysql sql-source-changes-ducklake sql-source-tables file-source pending-apply pending-final crash-open-stage"
FILE_JOURNEYS="crash resume deadline incremental failure schema overlap-concurrent cancel destination-failure dependent dependent-drop dependent-concurrent search graphql graphql-resume graphql-throttled graphql-dependent graphql-nested deletes sql-source-sqlite sql-source-duckdb sql-source-postgres sql-source-mysql sql-source-changes sql-source-changes-mysql sql-source-changes-ducklake sql-source-tables file-source"
DUCKDB_JOURNEYS="drift windows crash resume deadline incremental failure schema overlap-locked cancel cancel-lock destination-failure dependent dependent-drop dependent-concurrent search graphql graphql-resume graphql-throttled graphql-dependent graphql-nested deletes sql-source-sqlite sql-source-duckdb sql-source-postgres sql-source-mysql sql-source-changes sql-source-changes-mysql sql-source-changes-ducklake sql-source-tables file-source"
CLICKHOUSE_JOURNEYS="drift windows crash resume deadline incremental failure schema overlap-subset overlap-locked overlap-concurrent cancel cancel-commit destination-failure dependent dependent-drop dependent-concurrent search graphql graphql-resume graphql-throttled graphql-dependent graphql-nested deletes sql-source-sqlite sql-source-duckdb sql-source-postgres sql-source-mysql sql-source-changes sql-source-changes-mysql sql-source-changes-ducklake sql-source-tables file-source pending-apply pending-final crash-open-stage"
CLICKHOUSE_ONLY_JOURNEYS="pending-apply pending-final crash-open-stage"
REDIS_JOURNEYS="crash-open-stage windows crash resume deadline incremental failure schema overlap-subset overlap-concurrent cancel destination-failure dependent dependent-drop dependent-concurrent search graphql graphql-resume graphql-throttled graphql-dependent graphql-nested deletes sql-source-sqlite sql-source-duckdb sql-source-postgres sql-source-mysql sql-source-changes sql-source-changes-mysql sql-source-changes-ducklake sql-source-tables file-source"
SERIAL_JOURNEYS="deadline"
PG_SERIAL_JOURNEYS="overlap-locked cancel-lock cancel-commit destination-failure"
duckdb_skip_reason() {
  case "$1" in
    cancel-commit) echo "a DuckDB COMMIT never waits for another transaction, so no commit can be held and cancelled" ;;
    *) echo "DuckDB lets one process open a database file for writing, so a journey that starts a second process on the same file cannot run" ;;
  esac
}
clickhouse_skip_reason() {
  case "$1" in
    cancel-lock)
      echo "the ClickHouse destination takes no lock, so a second run has nothing to wait on and cancel"
      ;;
    *)
      echo "not supported on the ClickHouse destination"
      ;;
  esac
}
redis_skip_reason() {
  case "$1" in
    drift)
      echo "Redis keeps each row under its own key and the state in one hash, so there is no separate table to drop or make by hand"
      ;;
    overlap-locked | cancel-lock)
      echo "the Redis destination takes no lock, so a second run has nothing to wait on"
      ;;
    cancel-commit)
      echo "a Redis commit is one script that Redis runs to its end, so no commit can be held and cancelled"
      ;;
    *)
      echo "not supported on the Redis destination"
      ;;
  esac
}
clickhouse_only_reason() {
  echo "this journey kills a run between a ClickHouse commit's state marker and the move of its rows, which no other destination has"
}
files_skip_reason() {
  case "$1" in
    drift)
      echo "a filesystem or S3 table is its manifest and state object with no separate table, so there is nothing to drop or make by hand"
      ;;
    overlap-subset | overlap-locked | cancel-lock | cancel-commit)
      echo "the filesystem destination uses optimistic concurrency with no database lock or held commit"
      ;;
    windows)
      echo "killing a concurrent windowed run mid-commit can race file completion and manifest writes, leaving crash orphans that trip no-stray-files"
      ;;
    *)
      echo "not supported on the filesystem destination"
      ;;
  esac
}
root="$(cd "$(dirname "$0")/../.." && pwd)"
harness="$root/verify/pipeline.ts"
runtime_name="node"
sqlite_base=""
postgres_url=""
mysql_url=""
duckdb_base=""
clickhouse_url=""
ch_database=""
redis_url=""
filesystem_base=""
s3_endpoint=""
source_postgres_url=""
source_mysql_url=""
source_target=""
format="jsonl"
evidence="$root/.verify-evidence/journeys-$(date +%Y%m%d-%H%M%S)"
journeys=""

while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || usage
  case "$1" in
    --sqlite) sqlite_base="$2" ;;
    --postgres) postgres_url="$2" ;;
    --mysql) mysql_url="$2" ;;
    --duckdb) duckdb_base="$2" ;;
    --clickhouse) clickhouse_url="$2" ;;
    --redis) redis_url="$2" ;;
    --filesystem) filesystem_base="$2" ;;
    --s3) s3_endpoint="$2" ;;
    --source-postgres) source_postgres_url="$2" ;;
    --source-mysql) source_mysql_url="$2" ;;
    --format) format="$2" ;;
    --runtime) runtime_name="$2" ;;
    --evidence) evidence="$2" ;;
    --journey) journeys="$journeys $2" ;;
    *) usage ;;
  esac
  shift 2
done
case "$format" in
  jsonl | parquet) ;;
  *)
    echo "journeys.sh: --format must be jsonl or parquet, got '$format'" >&2
    usage
    ;;
esac
case "$runtime_name" in
  node) runtime="node" agent="Node.js" ;;
  bun) runtime="bun" agent="Bun" ;;
  deno) runtime="deno run --allow-all" agent="Deno" ;;
  *)
    echo "journeys.sh: --runtime must be node, bun or deno, got '$runtime_name'" >&2
    usage
    ;;
esac
targets=0
for value in "$sqlite_base" "$postgres_url" "$mysql_url" "$duckdb_base" "$clickhouse_url" "$redis_url" "$filesystem_base" "$s3_endpoint"; do
  [ -z "$value" ] || targets=$((targets + 1))
done
[ "$targets" -eq 1 ] || usage
source_postgres_url="${source_postgres_url:-${postgres_url:-${DATATAP_VERIFY_PG_URL:-}}}"
source_mysql_url="${source_mysql_url:-${mysql_url:-${DATATAP_VERIFY_MYSQL_URL:-}}}"
files=""
[ -z "$filesystem_base$s3_endpoint" ] || files=1
format_args=""
[ -z "$files" ] || format_args="--format $format"
if [ -z "$journeys" ]; then
  if [ -n "$files" ]; then
    journeys="$FILE_JOURNEYS"
  elif [ -n "$clickhouse_url" ]; then
    journeys="$CLICKHOUSE_JOURNEYS"
  elif [ -n "$redis_url" ]; then
    journeys="$REDIS_JOURNEYS"
  else
    journeys="$ALL_JOURNEYS"
  fi
fi

running_on="$($runtime "$harness" runtime)"
case "$running_on" in
  "$agent"/*) echo "runtime: $running_on" ;;
  *)
    echo "journeys.sh: --runtime $runtime_name ran the harness on '$running_on'" >&2
    exit 2
    ;;
esac

mkdir -p "$evidence"
checks_log="$evidence/checks.log"
: >"$checks_log"
schema_prefix="verify_$(date +%s)_$$"
worker_pids=""
pids=""
broken=0

cleanup() {
  for wpid in $worker_pids; do
    kill -TERM "$wpid" 2>/dev/null || true
  done
  for wpid in $worker_pids; do
    wait "$wpid" 2>/dev/null || true
  done
  for pid in $pids; do
    kill -9 "$pid" 2>/dev/null || true
  done
}
trap cleanup EXIT
trap 'cleanup; exit 143' INT TERM

lock_waits_visible() {
  [ -n "$postgres_url" ] || [ -n "$mysql_url" ]
}

wait_blocked() {
  if [ -n "$mysql_url" ]; then
    # shellcheck disable=SC2086
    node "$harness" wait-blocked $target >"$1" 2>&1 || true
  else
    node "$harness" wait-blocked --postgres "$postgres_url" >"$1" 2>&1 || true
  fi
}

wait_for() {
  tries=0
  until grep -q "$2" "$1" 2>/dev/null; do
    if [ -n "${3:-}" ] && ! kill -0 "$3" 2>/dev/null; then
      echo "process $3 exited before '$2' appeared in $1" >&2
      return 1
    fi
    tries=$((tries + 1))
    if [ "$tries" -gt 1500 ]; then
      echo "timed out after 30s waiting for '$2' in $1" >&2
      return 1
    fi
    sleep 0.02
  done
}

use_database() {
  if [ -n "$sqlite_base" ]; then
    db="${sqlite_base%.db}-$1.db"
    if [ -e "$db" ]; then
      echo "$db already exists; pass a --sqlite path whose journey files do not exist yet" >&2
      exit 2
    fi
    mkdir -p "$(dirname "$db")"
    target="--sqlite $db"
  elif [ -n "$duckdb_base" ]; then
    db="${duckdb_base%.duckdb}-$1.duckdb"
    if [ -e "$db" ]; then
      echo "$db already exists; pass a --duckdb path whose journey files do not exist yet" >&2
      exit 2
    fi
    mkdir -p "$(dirname "$db")"
    target="--duckdb $db"
  elif [ -n "$clickhouse_url" ]; then
    ch_database="${schema_prefix}_$(echo "$1" | tr - _)"
    node "$harness" create-database --clickhouse "$clickhouse_url" --database "$ch_database" >/dev/null
    target="--clickhouse $clickhouse_url --database $ch_database"
  elif [ -n "$mysql_url" ]; then
    target="--mysql $mysql_url --database ${schema_prefix}_$(echo "$1" | tr - _)"
  elif [ -n "$redis_url" ]; then
    key_prefix="${schema_prefix}_$(echo "$1" | tr - _)"
    target="--redis $redis_url --key-prefix $key_prefix"
  elif [ -n "$filesystem_base" ]; then
    directory="$filesystem_base/$1"
    if [ -e "$directory" ]; then
      echo "$directory already exists; pass a --filesystem path whose journey folders do not exist yet" >&2
      exit 2
    fi
    target="--filesystem $directory"
  elif [ -n "$s3_endpoint" ]; then
    bucket="datatap-verify-$(echo "${schema_prefix#verify_}" | tr _ -)-$1"
    node "$harness" create-bucket --s3 "$s3_endpoint" --bucket "$bucket" >/dev/null
    echo "$bucket" >"$evidence/$1.bucket"
    target="--s3 $s3_endpoint --bucket $bucket"
  else
    target="--postgres $postgres_url --schema ${schema_prefix}_$(echo "$1" | tr - _)"
  fi
}

serve() {
  log="$evidence/$1.log"
  shift
  node "$harness" serve "$@" >"$log" 2>&1 &
  server_pid=$!
  pids="$pids $server_pid"
  wait_for "$log" '^listening ' "$server_pid"
  api="$(sed -n 's/^listening //p' "$log")"
}

stop() {
  kill "$1" 2>/dev/null || true
  wait "$1" 2>/dev/null || true
}

release() {
  curl -fsS "$1/release" >/dev/null || true
}

run_now() {
  log="$evidence/$1.log"
  url="$2"
  shift 2
  # shellcheck disable=SC2086
  $runtime "$harness" run --api "$url" $target $format_args "$@" >"$log" 2>&1 && status=0 || status=$?
  echo "exit-status $status" >>"$log"
}

run_later() {
  log="$evidence/$1.log"
  url="$2"
  shift 2
  # shellcheck disable=SC2086
  $runtime "$harness" run --api "$url" $target $format_args "$@" >"$log" 2>&1 &
  run_pid=$!
  pids="$pids $run_pid"
}

finish() {
  wait "$1" && status=0 || status=$?
  echo "exit-status $status" >>"$evidence/$2.log"
}

check() {
  out="$evidence/$(echo "$1" | tr / -).checks.txt"
  # shellcheck disable=SC2086
  node "$harness" check "$1" --evidence "$evidence" $target $source_target >"$out" 2>&1 && status=0 || status=$?
  cat "$out"
  cat "$out" >>"$checks_log"
  if [ "$status" -ne 0 ] && ! grep -q '^FAIL ' "$out"; then
    echo "FAIL $1.checker: exit $status without a FAIL line" | tee -a "$checks_log"
    broken=1
  fi
}

plain_step() {
  journey="$1"
  step="$2"
  shift 2
  serve_args=""
  run_args=""
  while [ $# -gt 0 ]; do
    if [ "$1" = "--" ]; then
      shift
      run_args="$*"
      break
    fi
    serve_args="$serve_args $1"
    shift
  done
  # shellcheck disable=SC2086
  serve "$journey-$step.server" $serve_args
  # shellcheck disable=SC2086
  run_now "$journey-$step.run" "$api" $run_args
  stop "$server_pid"
  check "$journey/$step"
}

kill_then_rerun() {
  serve "$1-kill.server" --hang-on-page "$2"
  port="${api##*:}"
  run_later "$1-kill.run" "$api"
  wait_for "$evidence/$1-kill.server.log" '^hanging /orders' "$run_pid" || true
  kill -9 "$run_pid" 2>/dev/null || true
  finish "$run_pid" "$1-kill.run"
  stop "$server_pid"
  check "$1/kill"
  plain_step "$1" rerun --port "$port"
}

journey_crash() {
  kill_then_rerun crash 4
}

journey_resume() {
  kill_then_rerun resume 6
}

journey_deadline() {
  serve deadline-finish.server --page-delay-ms 120
  deadline=550
  attempt=1
  while [ "$attempt" -le 20 ]; do
    run_now "deadline-$attempt.run" "$api" --deadline "$deadline"
    log="$evidence/deadline-$attempt.run.log"
    grep -q '"status":"partial"\|"status":"skipped"' "$log" || break
    grep -q '"status":"skipped"' "$log" && deadline=$((deadline + 200))
    attempt=$((attempt + 1))
  done
  stop "$server_pid"
  check deadline/finish
}

journey_incremental() {
  plain_step incremental seed
  plain_step incremental touch --touch 3
  plain_step incremental repeat --touch 3
}

journey_failure() {
  plain_step failure fail --fail-on-page 3
  plain_step failure recover --port "${api##*:}"
}

journey_schema() {
  plain_step schema first
  plain_step schema replace
  plain_step schema full-refresh -- --full-refresh
}

journey_overlap_subset() {
  serve overlap-subset-race.server-b --hang-customers
  server_b=$server_pid
  api_b=$api
  run_later overlap-subset-race.run-b "$api_b" --only customers
  subset_pid=$run_pid
  wait_for "$evidence/overlap-subset-race.server-b.log" '^hanging /customers' "$subset_pid" || true
  serve overlap-subset-race.server-a
  run_now overlap-subset-race.run-a "$api"
  stop "$server_pid"
  release "$api_b"
  finish "$subset_pid" overlap-subset-race.run-b
  stop "$server_b"
  check overlap-subset/race
  plain_step overlap-subset settle
}

journey_overlap_locked() {
  if [ -n "$clickhouse_url" ]; then
    serve overlap-locked-race.server-b --hang-on-page 4
    server_b=$server_pid
    api_b=$api
    run_later overlap-locked-race.run-b "$api_b" --no-checkpoints
    holder_pid=$run_pid
    wait_for "$evidence/overlap-locked-race.server-b.log" '^hanging /orders' "$holder_pid" || true
    serve overlap-locked-race.server-a
    run_now overlap-locked-race.run-a "$api"
    release "$api_b"
    finish "$holder_pid" overlap-locked-race.run-b
    stop "$server_pid"
    stop "$server_b"
    check overlap-locked/race
    plain_step overlap-locked settle
    return
  fi
  if [ -n "$duckdb_base" ]; then
    hold_in_process overlap-locked-race
    wait_for_orders_lock overlap-locked-race
    release_in_process overlap-locked-race
    check overlap-locked/race
    plain_step overlap-locked settle
    hold_in_process overlap-locked-other-table --only customers --full-refresh
    wait_for "$evidence/overlap-locked-other-table.run-a.log" '^run-error \|^result ' "$waiting_pid" || true
    record_release overlap-locked-other-table.run-a overlap-locked-other-table.release
    release_in_process overlap-locked-other-table
    check overlap-locked/other-table
    return
  fi
  serve overlap-locked-race.server-b --hang-on-page 4
  server_b=$server_pid
  api_b=$api
  run_later overlap-locked-race.run-b "$api_b" --no-checkpoints
  holder_pid=$run_pid
  wait_for "$evidence/overlap-locked-race.server-b.log" '^hanging /orders' "$holder_pid" || true
  serve overlap-locked-race.server-a
  run_later overlap-locked-race.run-a "$api"
  waiting_pid=$run_pid
  if lock_waits_visible; then
    wait_blocked "$evidence/overlap-locked-race.blocked.log"
  else
    wait_for "$evidence/overlap-locked-race.server-a.log" '^served /customers' "$waiting_pid" || true
  fi
  release "$api_b"
  finish "$holder_pid" overlap-locked-race.run-b
  finish "$waiting_pid" overlap-locked-race.run-a
  stop "$server_pid"
  stop "$server_b"
  check overlap-locked/race
  plain_step overlap-locked settle
}

journey_overlap_concurrent() {
  serve overlap-concurrent-race.server
  run_later overlap-concurrent-race.run-a "$api" --no-checkpoints
  first_pid=$run_pid
  run_later overlap-concurrent-race.run-b "$api" --no-checkpoints
  second_pid=$run_pid
  finish "$first_pid" overlap-concurrent-race.run-a
  finish "$second_pid" overlap-concurrent-race.run-b
  stop "$server_pid"
  check overlap-concurrent/race
  plain_step overlap-concurrent settle
}

record_release() {
  if grep -q '^run-error \|^result ' "$evidence/$1.log"; then
    echo stopped-before-release
  else
    echo still-running-at-release
  fi >"$evidence/$2.log"
}

stop_run() {
  kill -TERM "$1" 2>/dev/null || true
  wait_for "$evidence/$2.log" '^run-error \|^result ' "$1" || true
  record_release "$2" "$3"
}

hold_in_process() {
  prefix="$1"
  shift
  serve "$prefix.server-b" --hang-on-page 4
  server_b=$server_pid
  api_b=$api
  serve "$prefix.server-a"
  run_later "$prefix.run-a" "$api" --hold-api "$api_b" "$@"
  waiting_pid=$run_pid
  wait_for "$evidence/$prefix.server-b.log" '^hanging /orders' "$waiting_pid" || true
}

wait_for_orders_lock() {
  wait_for "$evidence/$1.server-a.log" '^served /orders page=2 ' "$waiting_pid" || true
}

release_in_process() {
  release "$api_b"
  finish "$waiting_pid" "$1.run-a"
  sed -n 's/^holder-//p' "$evidence/$1.run-a.log" >"$evidence/$1.run-b.log"
  stop "$server_pid"
  stop "$server_b"
}

journey_cancel() {
  serve cancel-abort.server --hang-on-page 4
  run_later cancel-abort.run "$api"
  wait_for "$evidence/cancel-abort.server.log" '^hanging /orders' "$run_pid" || true
  stop_run "$run_pid" cancel-abort.run cancel-abort.release
  release "$api"
  finish "$run_pid" cancel-abort.run
  stop "$server_pid"
  check cancel/abort
  plain_step cancel rerun --port "${api##*:}"
}

journey_cancel_lock() {
  if [ -n "$duckdb_base" ]; then
    hold_in_process cancel-lock-race
    wait_for_orders_lock cancel-lock-race
    stop_run "$waiting_pid" cancel-lock-race.run-a cancel-lock-race.release
    release_in_process cancel-lock-race
    check cancel-lock/race
    plain_step cancel-lock settle
    return
  fi
  serve cancel-lock-race.server-b --hang-on-page 4
  server_b=$server_pid
  api_b=$api
  run_later cancel-lock-race.run-b "$api_b" --no-checkpoints
  holder_pid=$run_pid
  wait_for "$evidence/cancel-lock-race.server-b.log" '^hanging /orders' "$holder_pid" || true
  serve cancel-lock-race.server-a
  if lock_waits_visible; then
    run_later cancel-lock-race.run-a "$api"
    waiting_pid=$run_pid
    wait_blocked "$evidence/cancel-lock-race.blocked.log"
  else
    run_later cancel-lock-race.run-a "$api" --busy-timeout-ms 60000
    waiting_pid=$run_pid
    wait_for "$evidence/cancel-lock-race.server-a.log" '^served /customers' "$waiting_pid" || true
  fi
  stop_run "$waiting_pid" cancel-lock-race.run-a cancel-lock-race.release
  release "$api_b"
  finish "$holder_pid" cancel-lock-race.run-b
  finish "$waiting_pid" cancel-lock-race.run-a
  stop "$server_pid"
  stop "$server_b"
  check cancel-lock/race
  plain_step cancel-lock settle
}

journey_cancel_commit() {
  if [ -n "$clickhouse_url" ]; then
    serve cancel-commit-race.server
    run_through_move_holder cancel-commit-race customers 0
    kill -TERM "$run_pid" 2>/dev/null || true
    wait_for "$evidence/cancel-commit-race.run.log" '^cancel-requested' "$run_pid" || true
    stop "$holder_pid"
    finish "$run_pid" cancel-commit-race.run
    stop "$server_pid"
    check cancel-commit/race
    plain_step cancel-commit settle
    return
  fi
  plain_step cancel-commit seed
  holder_log="$evidence/cancel-commit-race.holder.log"
  # shellcheck disable=SC2086
  node "$harness" hold-commits $target >"$holder_log" 2>&1 &
  holder_pid=$!
  pids="$pids $holder_pid"
  wait_for "$holder_log" '^holding commits' "$holder_pid" || true
  serve cancel-commit-race.server
  if lock_waits_visible; then
    run_later cancel-commit-race.run "$api"
    wait_blocked "$evidence/cancel-commit-race.blocked.log"
    kill -TERM "$run_pid" 2>/dev/null || true
    wait_for "$evidence/cancel-commit-race.run.log" '^cancel-requested' "$run_pid" || true
  else
    run_later cancel-commit-race.run "$api" --busy-timeout-ms 60000
    wait_for "$evidence/cancel-commit-race.run.log" '"kind":"batch-loaded","resource":"customers"' "$run_pid" || true
    stop_run "$run_pid" cancel-commit-race.run cancel-commit-race.release
  fi
  stop "$holder_pid"
  finish "$run_pid" cancel-commit-race.run
  stop "$server_pid"
  check cancel-commit/race
  plain_step cancel-commit settle
}

failing_destination_run() {
  serve "destination-failure-$1.server"
  good_target="$target"
  target="$2"
  run_now "destination-failure-$1.run" "$api"
  target="$good_target"
  stop "$server_pid"
  check "destination-failure/$1"
}

journey_destination_failure() {
  if [ -n "$clickhouse_url" ]; then
    bad_password_url="$(echo "$clickhouse_url" | sed 's#^\(http://[^:/@]*\):[^@]*@#\1:not-the-password@#')"
    refused_url="$(echo "$clickhouse_url" | sed 's#@\([^:/]*\):[0-9]*#@\1:1#')"
    failing_destination_run auth "--clickhouse $bad_password_url --database $ch_database"
    failing_destination_run refused "--clickhouse $refused_url --database $ch_database"
    plain_step destination-failure recover
  elif [ -n "$redis_url" ]; then
    failing_destination_run refused "--redis redis://127.0.0.1:1 --key-prefix $key_prefix"
    plain_step destination-failure recover
  elif [ -n "$filesystem_base" ]; then
    mkdir -p "$directory/_datatap"
    : >"$directory/_datatap/customers.json.lock"
    plain_step destination-failure locked
    rm "$directory/_datatap/customers.json.lock"
    plain_step destination-failure recover
  elif [ -n "$s3_endpoint" ]; then
    failing_destination_run no-bucket "--s3 $s3_endpoint --bucket $bucket-missing"
    failing_destination_run unreachable "--s3 http://127.0.0.1:1 --bucket $bucket"
    plain_step destination-failure recover
  elif [ -n "$duckdb_base" ]; then
    serve destination-failure-held.server-b --hang-on-page 4
    server_b=$server_pid
    api_b=$api
    run_later destination-failure-held.run-b "$api_b"
    holder_pid=$run_pid
    wait_for "$evidence/destination-failure-held.server-b.log" '^hanging /orders' "$holder_pid" || true
    serve destination-failure-held.server-a
    run_now destination-failure-held.run-a "$api"
    release "$api_b"
    finish "$holder_pid" destination-failure-held.run-b
    stop "$server_pid"
    stop "$server_b"
    check destination-failure/held
    plain_step destination-failure settle
  elif [ -n "$sqlite_base" ]; then
    serve destination-failure-race.server-b --hang-on-page 4
    server_b=$server_pid
    api_b=$api
    run_later destination-failure-race.run-b "$api_b" --no-checkpoints
    holder_pid=$run_pid
    wait_for "$evidence/destination-failure-race.server-b.log" '^hanging /orders' "$holder_pid" || true
    serve destination-failure-race.server-a
    run_now destination-failure-race.run-a "$api" --busy-timeout-ms 300
    release "$api_b"
    finish "$holder_pid" destination-failure-race.run-b
    stop "$server_pid"
    stop "$server_b"
    check destination-failure/race
    plain_step destination-failure settle
  elif [ -n "$mysql_url" ]; then
    bad_password_url="$(echo "$mysql_url" | sed 's#^\(mysql://[^:/@]*\):[^@]*@#\1:not-the-password@#')"
    refused_url="$(echo "$mysql_url" | sed 's#@\([^:/]*\):[0-9]*/#@\1:1/#')"
    my_database="${schema_prefix}_destination_failure"
    failing_destination_run auth "--mysql $bad_password_url --database $my_database"
    failing_destination_run refused "--mysql $refused_url --database $my_database"
    serve destination-failure-dropped.server --hang-on-page 4
    run_later destination-failure-dropped.run "$api" --no-checkpoints
    wait_for "$evidence/destination-failure-dropped.server.log" '^hanging /orders' "$run_pid" || true
    # shellcheck disable=SC2086
    node "$harness" drop-idle $target >"$evidence/destination-failure-dropped.drop.log" 2>&1 || true
    release "$api"
    finish "$run_pid" destination-failure-dropped.run
    stop "$server_pid"
    check destination-failure/dropped
    plain_step destination-failure recover
  else
    bad_password_url="$(echo "$postgres_url" | sed 's#^\(postgres\(ql\)\{0,1\}://[^:/@]*\):[^@]*@#\1:not-the-password@#')"
    refused_url="$(echo "$postgres_url" | sed 's#@\([^:/]*\):[0-9]*/#@\1:1/#')"
    pg_schema="--schema ${schema_prefix}_destination_failure"
    failing_destination_run auth "--postgres $bad_password_url $pg_schema"
    failing_destination_run refused "--postgres $refused_url $pg_schema"
    serve destination-failure-dropped.server --hang-on-page 4
    run_later destination-failure-dropped.run "$api" --no-checkpoints
    wait_for "$evidence/destination-failure-dropped.server.log" '^hanging /orders' "$run_pid" || true
    node "$harness" drop-idle --postgres "$postgres_url" >"$evidence/destination-failure-dropped.drop.log" 2>&1 || true
    release "$api"
    finish "$run_pid" destination-failure-dropped.run
    stop "$server_pid"
    check destination-failure/dropped
    plain_step destination-failure recover
  fi
}

journey_dependent() {
  plain_step dependent fail --fail-notes-of 3 -- --notes --batch-size 2
  plain_step dependent recover -- --notes
  plain_step dependent grow --grow 1 -- --notes
  plain_step dependent repeat --grow 1 -- --notes
}

journey_dependent_drop() {
  plain_step dependent-drop run -- --notes --drop-customer 2
}

journey_dependent_concurrent() {
  plain_step dependent-concurrent run --gate-notes 3 -- --notes --concurrency 3
}

journey_deletes() {
  plain_step deletes seed -- --deletes
  plain_step deletes retire --retire 5 -- --deletes
  plain_step deletes revive --retire 5 --revive 2 -- --deletes
  plain_step deletes repeat --retire 5 --revive 2 -- --deletes
}

journey_search() {
  plain_step search seed --oauth2 --revoke-after 3 -- --search --oauth2
  plain_step search touch --oauth2 --touch 3 -- --search --oauth2
  plain_step search bad-secret --oauth2 -- --search --oauth2 --client-secret wrong
  serve search-cancel-token.server --oauth2 --hang-token
  run_later search-cancel-token.run "$api" --search --oauth2
  wait_for "$evidence/search-cancel-token.server.log" '^hanging token' "$run_pid" || true
  stop_run "$run_pid" search-cancel-token.run search-cancel-token.release
  release "$api"
  finish "$run_pid" search-cancel-token.run
  stop "$server_pid"
  check search/cancel-token
}

journey_graphql() {
  plain_step graphql seed -- --graphql
  plain_step graphql touch --touch 3 -- --graphql
  plain_step graphql repeat --touch 3 -- --graphql
}

journey_graphql_resume() {
  serve graphql-resume-kill.server --hang-on-page 6
  port="${api##*:}"
  run_later graphql-resume-kill.run "$api" --graphql
  wait_for "$evidence/graphql-resume-kill.server.log" '^hanging POST /graphql' "$run_pid" || true
  kill -9 "$run_pid" 2>/dev/null || true
  finish "$run_pid" graphql-resume-kill.run
  stop "$server_pid"
  check graphql-resume/kill
  plain_step graphql-resume rerun --port "$port" -- --graphql
}

journey_graphql_throttled() {
  plain_step graphql-throttled retry --throttle 2 --throttle-after 4 -- --graphql
  use_database graphql-throttled-partial
  [ ! -f "$evidence/graphql-throttled-partial.bucket" ] || cat "$evidence/graphql-throttled-partial.bucket" >>"$evidence/graphql-throttled.bucket"
  plain_step graphql-throttled partial --partial-on-page 3 -- --graphql
}

journey_graphql_dependent() {
  plain_step graphql-dependent run -- --graphql --notes
}

journey_graphql_nested() {
  plain_step graphql-nested run -- --graphql --nested
}

run_source() {
  log="$evidence/$1.log"
  shift
  # shellcheck disable=SC2086
  $runtime "$harness" run $source_target $target $format_args "$@" >"$log" 2>&1 && status=0 || status=$?
  echo "exit-status $status" >>"$log"
}

seed_source() {
  # shellcheck disable=SC2086
  node "$harness" seed-source $source_target "$@" >>"$evidence/$journey.seed.log" 2>&1
}

resume_with_deadline() {
  deadline=10
  attempt=1
  while [ "$attempt" -le 80 ]; do
    run_source "$journey-resume-$attempt.run" --page-size 5 --deadline "$deadline"
    log="$evidence/$journey-resume-$attempt.run.log"
    grep -q '^result ' "$log" || break
    grep -q '"status":"partial"\|"status":"skipped"' "$log" || break
    grep -q '"status":"skipped"' "$log" && deadline=$((deadline + 10))
    attempt=$((attempt + 1))
  done
}

sql_source_journey() {
  kind="$1"
  journey="sql-source-$kind"
  case "$kind" in
    sqlite) source_target="--source-sqlite $evidence/$journey.source.db" ;;
    duckdb) source_target="--source-duckdb $evidence/$journey.source.duckdb" ;;
    postgres) source_target="--source-postgres $source_postgres_url --source-schema ${schema_prefix}_$(echo "$journey" | tr - _)_src" ;;
    mysql) source_target="--source-mysql $source_mysql_url --source-schema ${schema_prefix}_$(echo "$journey" | tr - _)_src" ;;
  esac
  seed_source
  run_source "$journey-load.run"
  check "$journey/load"
  seed_source --touch 3 --grow 2
  run_source "$journey-touch.run"
  check "$journey/touch"
  run_source "$journey-repeat.run"
  check "$journey/repeat"
  use_database "$journey-resume"
  [ ! -f "$evidence/$journey-resume.bucket" ] || cat "$evidence/$journey-resume.bucket" >>"$evidence/$journey.bucket"
  resume_with_deadline
  check "$journey/resume"
  source_target=""
}

journey_sql_source_sqlite() {
  sql_source_journey sqlite
}

journey_sql_source_duckdb() {
  sql_source_journey duckdb
}

journey_sql_source_postgres() {
  sql_source_journey postgres
}

journey_sql_source_mysql() {
  sql_source_journey mysql
}

journey_sql_source_changes() {
  journey=sql-source-changes
  source_target="--source-postgres $source_postgres_url --source-schema ${schema_prefix}_$(echo "$journey" | tr - _)_src"
  seed_source --changes
  run_source "$journey-load.run" --changes
  check "$journey/load"
  seed_source --churn
  run_source "$journey-change.run" --changes
  check "$journey/change"
  run_source "$journey-repeat.run" --changes
  check "$journey/repeat"
  source_target=""
}

changes_run() {
  step="$1"
  shift
  node "$harness" source-fingerprint $source_target >"$evidence/$journey-$step.before.log"
  run_target="$source_target"
  source_target="$reader_target"
  run_source "$journey-$step.run" --changes --only orders "$@"
  source_target="$run_target"
  node "$harness" source-fingerprint $source_target >"$evidence/$journey-$step.after.log"
  check "$journey/$step"
}

follow_changes_journey() {
  journey="sql-source-changes-$1"
  source_schema="${schema_prefix}_$(echo "$journey" | tr - _)_src"
  reader="r_${schema_prefix#verify_}"
  case "$1" in
    mysql)
      source_target="--source-mysql $source_mysql_url --source-schema $source_schema"
      reader_url="$(echo "$source_mysql_url" | sed "s#//[^@]*@\([^/]*\)/[^?]*#//$reader:verify@\1/$source_schema#")"
      reader_target="--source-mysql $reader_url --source-schema $source_schema"
      seed_source --source-reader "$reader"
      node "$harness" source-grants $source_target --source-reader "$reader" >"$evidence/$journey-killed-copy.grants.log"
      ;;
    ducklake)
      mkdir "$evidence/$journey.lake"
      source_target="--source-duckdb ducklake:$evidence/$journey.lake/meta.ducklake"
      reader_target="$source_target"
      seed_source
      ;;
  esac
  changes_run killed-copy --kill-after resource-checkpointed
  seed_source --mutate during-copy
  changes_run resumed-copy
  changes_run catch-up
  seed_source --mutate change
  changes_run change
  changes_run repeat
  seed_source --mutate bulk
  changes_run killed-change --kill-after batch-loaded
  changes_run rerun
  seed_source --mutate overlap
  changes_run overlap --overlap
  changes_run settled
  seed_source --mutate truncate
  seed_source --mutate after-truncate
  changes_run truncate
  if [ "$1" = ducklake ]; then
    seed_source --mutate recreate
    changes_run recreated
  fi
  changes_run full-refresh --full-refresh
  seed_source --mutate after-recover
  changes_run after-refresh
  if [ "$1" = ducklake ]; then
    seed_source --mutate before-expiry
    seed_source --mutate expire
    changes_run expired
    changes_run after-expiry --full-refresh
  fi
  source_target=""
}

journey_sql_source_changes_mysql() {
  follow_changes_journey mysql
}

journey_sql_source_changes_ducklake() {
  follow_changes_journey ducklake
}

journey_sql_source_tables() {
  journey=sql-source-tables
  source_target="--source-sqlite $evidence/$journey.source.db"
  seed_source
  run_source "$journey-load.run" --discover
  check "$journey/load"
  seed_source --touch 3 --grow 2
  run_source "$journey-touch.run" --discover
  check "$journey/touch"
  source_target=""
}

journey_file_source() {
  journey=file-source
  source_target="--source-files $evidence/$journey.files"
  seed_source
  run_source "$journey-load.run"
  check "$journey/load"
  seed_source --grow 2
  run_source "$journey-grow.run"
  check "$journey/grow"
  run_source "$journey-repeat.run"
  check "$journey/repeat"
  source_target=""
}

run_through_move_holder() {
  held_run="$1"
  table="$2"
  skip="$3"
  holder_log="$evidence/$held_run.holder.log"
  node "$harness" hold-moves --clickhouse "$clickhouse_url" --table "$table" --skip "$skip" >"$holder_log" 2>&1 &
  holder_pid=$!
  pids="$pids $holder_pid"
  wait_for "$holder_log" '^listening ' "$holder_pid"
  proxy_url="$(sed -n 's/^listening //p' "$holder_log")"
  proxied_target="$target"
  target="--clickhouse $proxy_url --database $ch_database"
  run_later "$held_run.run" "$api"
  target="$proxied_target"
  wait_for "$holder_log" '^holding moves' "$run_pid" || true
}

pending_then_rerun() {
  prefix="$1"
  serve "$prefix-kill.server"
  port="${api##*:}"
  run_through_move_holder "$prefix-kill" orders "$2"
  kill -9 "$run_pid" 2>/dev/null || true
  finish "$run_pid" "$prefix-kill.run"
  stop "$holder_pid"
  stop "$server_pid"
  check "$prefix/kill"
  plain_step "$prefix" rerun --port "$port"
}

journey_crash_open_stage() {
  serve crash-open-stage-kill.server --hang-on-page 4
  port="${api##*:}"
  run_later crash-open-stage-kill.run "$api" --no-checkpoints
  wait_for "$evidence/crash-open-stage-kill.server.log" '^hanging /orders' "$run_pid" || true
  kill -9 "$run_pid" 2>/dev/null || true
  finish "$run_pid" crash-open-stage-kill.run
  stop "$server_pid"
  check crash-open-stage/kill
  plain_step crash-open-stage rerun --port "$port" -- --no-checkpoints
  plain_step crash-open-stage settle
}

journey_pending_apply() {
  pending_then_rerun pending-apply 0
}

journey_pending_final() {
  pending_then_rerun pending-final 4
}

drift_edit() {
  edit_step="$1"
  shift
  # shellcheck disable=SC2086
  node "$harness" edit "$@" $target >>"$evidence/drift-$edit_step.edit.log" 2>&1 || {
    echo "FAIL drift/$edit_step.edit: edit $* failed, see drift-$edit_step.edit.log" | tee -a "$checks_log"
    broken=1
  }
}

journey_drift() {
  plain_step drift load
  drift_edit rebuilt drop-table orders
  plain_step drift rebuilt
  drift_edit no-state drop-state customers
  plain_step drift no-state
  drift_edit adopted drop-table customers
  drift_edit adopted create-table customers
  plain_step drift adopted
  plain_step drift key-change -- --order-key id,customer_id
  drift_edit key-rebuilt drop-table orders
  plain_step drift key-rebuilt -- --order-key id,customer_id
}

journey_windows() {
  windowed="--spread-hours 32 --page-size 10 --page-delay-ms 100"
  # shellcheck disable=SC2086
  serve windows-kill.server $windowed --hang-on-page 3
  port="${api##*:}"
  run_later windows-kill.run "$api" --windows --concurrency 4 --batch-size 10
  wait_for "$evidence/windows-kill.server.log" '^hanging /orders' "$run_pid" || true
  kill -9 "$run_pid" 2>/dev/null || true
  finish "$run_pid" windows-kill.run
  stop "$server_pid"
  check windows/kill
  plain_step windows rerun $windowed --port "$port" -- --windows --concurrency 4 --batch-size 10
  plain_step windows incremental $windowed -- --windows --concurrency 4
  plain_step windows backfill-windowed $windowed -- --windows --concurrency 4 --full-refresh
  plain_step windows backfill-sequential $windowed -- --no-start --full-refresh
}

default_concurrency() {
  cpus="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 2)"
  if [ "$cpus" -gt 4 ]; then
    echo 4
  elif [ "$cpus" -lt 1 ]; then
    echo 1
  else
    echo "$cpus"
  fi
}

concurrency="${VERIFY_CONCURRENCY:-$(default_concurrency)}"
parallel_journeys=""
serial_journeys=""

for journey in $journeys; do
  case " $ALL_JOURNEYS " in
    *" $journey "*) ;;
    *) usage ;;
  esac
  if [ "$journey" = sql-source-postgres ] && [ -z "$source_postgres_url" ]; then
    echo "== $journey (skipped: it reads a Postgres source; pass --source-postgres URL, or run against --postgres)"
    continue
  fi
  if [ "$journey" = sql-source-changes ] && [ -z "$source_postgres_url" ]; then
    echo "== $journey (skipped: it follows a Postgres source with wal_level = logical; pass --source-postgres URL, or run against --postgres)"
    continue
  fi
  if [ "$journey" = sql-source-changes-mysql ] && [ -z "$source_mysql_url" ]; then
    echo "== $journey (skipped: it follows a MySQL source with gtid_mode = ON; pass --source-mysql URL, or run against --mysql)"
    continue
  fi
  if [ "$journey" = sql-source-mysql ] && [ -z "$source_mysql_url" ]; then
    echo "== $journey (skipped: it reads a MySQL source; pass --source-mysql URL, or run against --mysql)"
    continue
  fi
  if [ -z "$clickhouse_url" ]; then
    case " $CLICKHOUSE_ONLY_JOURNEYS " in
      *" $journey "*)
        if [ -z "$redis_url" ] || [ "$journey" != crash-open-stage ]; then
          echo "== $journey (skipped: $(clickhouse_only_reason))"
          continue
        fi
        ;;
    esac
  fi
  if [ -n "$clickhouse_url" ]; then
    case " $CLICKHOUSE_JOURNEYS " in
      *" $journey "*) ;;
      *)
        echo "== $journey (skipped: $(clickhouse_skip_reason "$journey"))"
        continue
        ;;
    esac
  fi
  if [ -n "$redis_url" ]; then
    case " $REDIS_JOURNEYS " in
      *" $journey "*) ;;
      *)
        echo "== $journey (skipped: $(redis_skip_reason "$journey"))"
        continue
        ;;
    esac
  fi
  if [ -n "$duckdb_base" ]; then
    case " $DUCKDB_JOURNEYS " in
      *" $journey "*) ;;
      *)
        echo "== $journey (skipped: $(duckdb_skip_reason "$journey"))"
        continue
        ;;
    esac
  fi
  if [ -n "$files" ]; then
    case " $FILE_JOURNEYS " in
      *" $journey "*) ;;
      *)
        echo "== $journey (skipped: $(files_skip_reason "$journey"))"
        continue
        ;;
    esac
  fi
  case " $SERIAL_JOURNEYS " in
    *" $journey "*)
      serial_journeys="$serial_journeys $journey"
      continue
      ;;
  esac
  if lock_waits_visible; then
    case " $PG_SERIAL_JOURNEYS " in
      *" $journey "*)
        serial_journeys="$serial_journeys $journey"
        continue
        ;;
    esac
  fi
  parallel_journeys="$parallel_journeys $journey"
done

run_one_journey() {
  j="$1"
  checks_log="$evidence/$j.checks.log"
  : >"$checks_log"
  worker_pids=""
  pids=""
  broken=0
  trap cleanup EXIT
  trap 'cleanup; exit 143' INT TERM
  echo "== $j"
  use_database "$j"
  "journey_$(echo "$j" | tr - _)"
  [ "$broken" -eq 0 ]
}

if [ "$concurrency" -le 1 ]; then
  for journey in $parallel_journeys $serial_journeys; do
    echo "== $journey"
    use_database "$journey"
    "journey_$(echo "$journey" | tr - _)"
  done
else
  warmup=""
  rest_parallel=""
  for journey in $parallel_journeys; do
    if [ -z "$warmup" ] && [ "$journey" = "crash" ]; then
      warmup="$journey"
    else
      rest_parallel="$rest_parallel $journey"
    fi
  done
  if [ -n "$warmup" ]; then
    echo "== $warmup"
    use_database "$warmup"
    "journey_$(echo "$warmup" | tr - _)"
  fi
  for journey in $serial_journeys; do
    echo "== $journey"
    use_database "$journey"
    "journey_$(echo "$journey" | tr - _)"
  done
  running_pids=""
  running_count=0
  for journey in $rest_parallel; do
    while [ "$running_count" -ge "$concurrency" ]; do
      next_pids=""
      next_count=0
      for rpid in $running_pids; do
        if kill -0 "$rpid" 2>/dev/null; then
          next_pids="$next_pids $rpid"
          next_count=$((next_count + 1))
        else
          wait "$rpid" || broken=1
        fi
      done
      running_pids="$next_pids"
      running_count="$next_count"
      if [ "$running_count" -ge "$concurrency" ]; then
        sleep 0.05
      fi
    done
    (run_one_journey "$journey") >"$evidence/$journey.stdout" 2>&1 &
    rpid=$!
    worker_pids="$worker_pids $rpid"
    running_pids="$running_pids $rpid"
    running_count=$((running_count + 1))
  done
  for rpid in $running_pids; do
    wait "$rpid" || broken=1
  done
  for journey in $rest_parallel; do
    cat "$evidence/$journey.stdout"
    if [ -f "$evidence/$journey.checks.log" ]; then
      cat "$evidence/$journey.checks.log" >>"$checks_log"
    fi
    if [ -f "$evidence/$journey.bucket" ]; then
      cat "$evidence/$journey.bucket" >>"$evidence/buckets.txt"
    fi
  done
fi

if [ "$concurrency" -le 1 ]; then
  for journey in $parallel_journeys $serial_journeys; do
    if [ -f "$evidence/$journey.bucket" ]; then
      cat "$evidence/$journey.bucket" >>"$evidence/buckets.txt"
    fi
  done
fi

passed="$(grep -c '^PASS ' "$checks_log" || true)"
failed="$(grep -c '^FAIL ' "$checks_log" || true)"
if [ "$failed" -gt 0 ]; then
  grep '^FAIL ' "$checks_log" || true
fi
echo "journeys: $passed passed, $failed failed"
echo "evidence: $evidence"
[ "$failed" -eq 0 ] && [ "$broken" -eq 0 ]

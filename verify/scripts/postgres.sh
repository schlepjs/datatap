#!/bin/sh
set -eu

name="${DATATAP_VERIFY_PG:-datatap-verify-pg}"

url() {
  port="$(docker port "$name" 5432/tcp | head -n 1 | sed 's/.*://')"
  echo "postgres://postgres:verify@127.0.0.1:${port}/postgres"
}

case "${1:-}" in
  up)
    if docker container inspect "$name" >/dev/null 2>&1; then
      echo "container $name already exists; run down first or set DATATAP_VERIFY_PG" >&2
      exit 1
    fi
    docker run -d --name "$name" --label datatap-verify=1 \
      -e POSTGRES_PASSWORD=verify -p 127.0.0.1::5432 postgres:17-alpine -c wal_level=logical >/dev/null
    tries=0
    until docker exec "$name" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; do
      tries=$((tries + 1))
      if [ "$tries" -gt 60 ]; then
        echo "postgres in $name did not accept TCP connections after 60s" >&2
        docker logs --tail 20 "$name" >&2
        exit 1
      fi
      sleep 1
    done
    url
    ;;
  url)
    url
    ;;
  doctor)
    docker container inspect -f '{{.State.Status}} {{.Config.Image}}' "$name"
    docker exec "$name" psql -h 127.0.0.1 -U postgres -tAc 'select version()'
    url
    ;;
  down)
    docker rm -f -v "$name" >/dev/null && echo "removed $name"
    ;;
  *)
    echo "usage: postgres.sh up|url|doctor|down" >&2
    exit 2
    ;;
esac

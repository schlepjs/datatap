#!/bin/sh
set -eu

name="${DATATAP_VERIFY_CH:-datatap-verify-ch}"
image="clickhouse/clickhouse-server:25.8-alpine"

url() {
  port="$(docker port "$name" 8123/tcp | head -n 1 | sed 's/.*://')"
  echo "http://default:verify@127.0.0.1:${port}"
}

# A real query over HTTP, not /ping: /ping answers while the server still runs its init scripts.
query() {
  curl -fsS --max-time 5 --data-binary "$1" "$(url)/"
}

case "${1:-}" in
  up)
    if docker container inspect "$name" >/dev/null 2>&1; then
      echo "container $name already exists; run down first or set DATATAP_VERIFY_CH" >&2
      exit 1
    fi
    docker run -d --name "$name" --label datatap-verify=1 \
      -e CLICKHOUSE_PASSWORD=verify -p 127.0.0.1::8123 "$image" >/dev/null
    tries=0
    until [ "$(query 'SELECT 40 + 2' 2>/dev/null || true)" = "42" ]; do
      tries=$((tries + 1))
      if [ "$tries" -gt 60 ]; then
        echo "clickhouse in $name did not answer a query over HTTP after 60s" >&2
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
    query 'SELECT version()'
    url
    ;;
  down)
    docker rm -f -v "$name" >/dev/null && echo "removed $name"
    ;;
  *)
    echo "usage: clickhouse.sh up|url|doctor|down" >&2
    exit 2
    ;;
esac

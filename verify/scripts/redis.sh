#!/bin/sh
set -eu

name="${DATATAP_VERIFY_REDIS:-datatap-verify-redis}"
image="redis:8-alpine"

url() {
  port="$(docker port "$name" 6379/tcp | head -n 1 | sed 's/.*://')"
  echo "redis://127.0.0.1:${port}"
}

case "${1:-}" in
  up)
    if docker container inspect "$name" >/dev/null 2>&1; then
      echo "container $name already exists; run down first or set DATATAP_VERIFY_REDIS" >&2
      exit 1
    fi
    docker run -d --name "$name" --label datatap-verify=1 -p 127.0.0.1::6379 "$image" >/dev/null
    tries=0
    until [ "$(docker exec "$name" redis-cli ping 2>/dev/null || true)" = "PONG" ]; do
      tries=$((tries + 1))
      if [ "$tries" -gt 30 ]; then
        echo "redis in $name did not answer PING after 30s" >&2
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
    docker exec "$name" redis-cli info server | grep redis_version
    url
    ;;
  down)
    docker rm -f -v "$name" >/dev/null && echo "removed $name"
    ;;
  *)
    echo "usage: redis.sh up|url|doctor|down" >&2
    exit 2
    ;;
esac

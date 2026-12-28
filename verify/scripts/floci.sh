#!/bin/sh
set -eu

name="${DATATAP_VERIFY_FLOCI:-datatap-verify-floci}"

url() {
  port="$(docker port "$name" 4566/tcp | head -n 1 | sed 's/.*://')"
  echo "http://127.0.0.1:${port}"
}

case "${1:-}" in
  up)
    if docker container inspect "$name" >/dev/null 2>&1; then
      echo "container $name already exists; run down first or set DATATAP_VERIFY_FLOCI" >&2
      exit 1
    fi
    docker run -d --name "$name" --label datatap-verify=1 -p 127.0.0.1::4566 floci/floci:2.6.0 >/dev/null
    tries=0
    until [ "$(docker inspect -f '{{.State.Health.Status}}' "$name")" = "healthy" ]; do
      tries=$((tries + 1))
      if [ "$tries" -gt 60 ]; then
        echo "floci in $name was not healthy after 60s" >&2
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
  down)
    docker rm -f -v "$name" >/dev/null && echo "removed $name"
    ;;
  *)
    echo "usage: floci.sh up|url|down" >&2
    exit 2
    ;;
esac

#!/bin/sh
set -eu

name="${DATATAP_VERIFY_MYSQL:-datatap-verify-mysql}"

url() {
  port="$(docker port "$name" 3306/tcp | head -n 1 | sed 's/.*://')"
  echo "mysql://root:verify@127.0.0.1:${port}/verify?allowPublicKeyRetrieval=true"
}

case "${1:-}" in
  up)
    if docker container inspect "$name" >/dev/null 2>&1; then
      echo "container $name already exists; run down first or set DATATAP_VERIFY_MYSQL" >&2
      exit 1
    fi
    docker run -d --name "$name" --label datatap-verify=1 \
      -e MYSQL_ROOT_PASSWORD=verify -e MYSQL_DATABASE=verify -p 127.0.0.1::3306 mysql:8.4 \
      --gtid-mode=ON --enforce-gtid-consistency=ON --binlog-row-metadata=FULL >/dev/null
    tries=0
    until docker exec "$name" mysqladmin ping -h 127.0.0.1 -uroot -pverify --silent >/dev/null 2>&1; do
      tries=$((tries + 1))
      if [ "$tries" -gt 120 ]; then
        echo "mysql in $name did not accept TCP connections after 120s" >&2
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
    docker exec "$name" mysql -h 127.0.0.1 -uroot -pverify -N -e 'select version()'
    url
    ;;
  down)
    docker rm -f -v "$name" >/dev/null && echo "removed $name"
    ;;
  *)
    echo "usage: mysql.sh up|url|doctor|down" >&2
    exit 2
    ;;
esac

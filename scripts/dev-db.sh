#!/usr/bin/env bash
# Starts the local development MongoDB (`npm run dev:db`): a single-node replica set (Prisma needs
# one for writes) in a named container with named volumes, so the data survives `docker stop`.
# Safe to run again: an existing container is started, never recreated, and the replica set is
# initiated only once. The port is bound to 127.0.0.1 only: there is no auth.
# Reset: docker rm -f adtell-dev-mongo && docker volume rm adtell-dev-mongo adtell-dev-mongo-config
set -euo pipefail

readonly NAME="adtell-dev-mongo"
readonly HOST_PORT="27018"
readonly IMAGE="mongo:7"
readonly READY_TRIES=30

mongo_eval() {
  docker exec "$NAME" mongosh --quiet --eval "$1"
}

# Waits up to READY_TRIES seconds until `script` prints "true"
wait_for() {
  local script="$1" what="$2" try
  for ((try = 1; try <= READY_TRIES; try++)); do
    if [[ "$(mongo_eval "$script" 2>/dev/null)" == "true" ]]; then
      return 0
    fi
    sleep 1
  done
  echo "dev-db: $what after ${READY_TRIES}s; see: docker logs $NAME" >&2
  exit 1
}

# `docker start || docker run` would hide a busy port behind a name conflict, so look first
if docker container inspect "$NAME" >/dev/null 2>&1; then
  docker start "$NAME" >/dev/null
else
  docker run -d --name "$NAME" \
    -p "127.0.0.1:${HOST_PORT}:27017" \
    -v "${NAME}:/data/db" \
    -v "${NAME}-config:/data/configdb" \
    "$IMAGE" --replSet rs0 --bind_ip_all >/dev/null
fi

wait_for 'db.runCommand({ ping: 1 }).ok === 1' "mongod did not answer"
# rs.status() throws NotYetInitialized until the replica set is initiated; a stored config is
# kept as it is, and any other error is reported as it is
mongo_eval 'try { rs.status() } catch (error) { if (error.codeName !== "NotYetInitialized") throw error; rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "localhost:27017" }] }) }' >/dev/null
wait_for 'db.hello().isWritablePrimary' "the replica set has no primary"

echo "dev-db: $NAME is ready on localhost:${HOST_PORT} (replica set rs0)"

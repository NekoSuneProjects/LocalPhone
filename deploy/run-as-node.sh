#!/bin/sh
# Start of the server and bridge containers. Docker creates ./data/... folders as root:
# hand them to the "node" user, then run the program as that user, not as root.
set -eu
if [ "$(id -u)" != 0 ]; then exec "$@"; fi
for d in ${DATA_DIRS:-}; do
  mkdir -p "$d"
  find "$d" ! -user node -exec chown node:node {} +
done
exec setpriv --reuid=node --regid=node --init-groups "$@"

#!/usr/bin/env bash
# Resume an existing local PostgreSQL snapshot database over its private socket.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${BASES:?Set BASES to the v10 world address without 0x}"
: "${UMBRADB_DB_HOST:?Set UMBRADB_DB_HOST to the PostgreSQL socket directory}"
: "${UMBRADB_HISTORY_FILE:?Set UMBRADB_HISTORY_FILE to this database history path}"
export UMBRADB_NETWORK=preprod UMBRADB_NODE_URL=ws://127.0.0.1:8790/rpc/midnight
export UMBRADB_LISTEN_API=127.0.0.1:18682 UMBRADB_LISTEN_ADMIN=127.0.0.1:18683
config=examples/dominion/snapshot.config.ts
node dist/cli/main.js history export --config "$config"
exec node dist/cli/main.js run --config "$config"

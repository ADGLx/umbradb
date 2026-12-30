#!/bin/sh
# The image's entrypoint: the umbradb CLI. Before `run` it restores a snapshot into an empty database when
# UMBRADB_RESTORE_SNAPSHOT=true, and stops if that fails. Then it exports the database's history, so the configuration
# continues it.
set -eu
cli="node /app/dist/cli/main.js"
if [ "${1:-}" = run ]; then
  case "${UMBRADB_RESTORE_SNAPSHOT:-false}" in
    true | false) ;;
    *) echo "start.sh: UMBRADB_RESTORE_SNAPSHOT is neither true nor false" >&2; exit 2 ;;
  esac
  if [ "${UMBRADB_RESTORE_SNAPSHOT:-false}" = true ]; then
    # In the background so a stop reaches it: this shell is PID 1 and ignores SIGTERM otherwise.
    node /app/restore-snapshot.mjs &
    restore=$!
    trap 'kill -TERM "$restore" 2> /dev/null || true' TERM INT
    status=0
    wait "$restore" || status=$?
    # A trapped signal ends `wait` early; wait again for the script itself.
    while kill -0 "$restore" 2> /dev/null; do
      status=0
      wait "$restore" || status=$?
    done
    trap - TERM INT
    [ "$status" -eq 0 ] || exit "$status"
  fi
  # A stale file from an earlier start would be read by the export's own configuration load.
  rm -f "${UMBRADB_HISTORY_FILE:-/tmp/umbradb.history.json}"
  # A new database has nothing to export; any other failure is left to `run`, which reports it.
  $cli history export --config /app/umbradb.config.ts || echo "start.sh: history export failed (above); running without it" >&2
fi
exec $cli "$@"

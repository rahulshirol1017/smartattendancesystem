#!/usr/bin/env bash
# Local Release Snapshot & Rollback Utility (NO automatic production deploys/rollbacks)
#
# Usage:
#   bash scripts/rollback.sh snapshot [label]   # Save current dist/ + git SHA
#   bash scripts/rollback.sh list               # List saved local snapshots
#   bash scripts/rollback.sh restore <snapshot> # Restore dist/ from snapshot locally
set -euo pipefail

SNAPSHOT_DIR=".backup/releases"
CMD="${1:-list}"

mkdir -p "$SNAPSHOT_DIR"

case "$CMD" in
  snapshot)
    LABEL="${2:-$(git rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M%S)}"
    STAMP="$(date -u +%Y%m%dT%H%M%SZ)-${LABEL}"
    DEST="${SNAPSHOT_DIR}/${STAMP}"
    if [[ ! -d "dist" ]]; then
      echo "Error: dist/ does not exist. Run 'npm run build' first." >&2
      exit 1
    fi
    mkdir -p "$DEST"
    cp -R dist "$DEST/dist"
    {
      echo "timestamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      echo "commit=$(git rev-parse HEAD 2>/dev/null || echo unknown)"
      echo "branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
    } > "$DEST/metadata.env"
    echo "Created local release snapshot: ${DEST}"
    ;;
  list)
    ls -1 "$SNAPSHOT_DIR" 2>/dev/null || echo "(no local release snapshots)"
    ;;
  restore)
    TARGET="${2:-}"
    if [[ -z "$TARGET" ]]; then
      echo "Usage: bash scripts/rollback.sh restore <snapshot-name>" >&2
      exit 1
    fi
    SRC="${SNAPSHOT_DIR}/${TARGET}/dist"
    if [[ ! -d "$SRC" ]]; then
      echo "Error: snapshot dist/ not found at ${SRC}" >&2
      exit 1
    fi
    rm -rf dist.rollback.tmp
    cp -R "$SRC" dist.rollback.tmp
    rm -rf dist.prev
    if [[ -d dist ]]; then
      mv dist dist.prev
    fi
    mv dist.rollback.tmp dist
    rm -rf dist.prev
    echo "Restored local dist/ from snapshot: ${TARGET}"
    cat "${SNAPSHOT_DIR}/${TARGET}/metadata.env"
    ;;
  *)
    echo "Unknown command: $CMD (use snapshot | list | restore)" >&2
    exit 1
    ;;
esac

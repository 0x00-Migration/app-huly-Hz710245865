#!/usr/bin/env bash
# Run the thin adapter + bundled services without acdev runtime (for this
# machine if the runtime cannot start, and for API checks).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export ACDE_APP_DATA="${ACDE_APP_DATA:-$ROOT/.dev-data}"
export ACDE_APP_SOCKETS="${ACDE_APP_SOCKETS:-$ACDE_APP_DATA/sockets}"
export PORT="${PORT:-13000}"
export HULY_PUBLIC_ORIGIN="${HULY_PUBLIC_ORIGIN:-http://127.0.0.1:${PORT}}"
mkdir -p "$ACDE_APP_DATA" "$ACDE_APP_SOCKETS"
cd "$ROOT"
exec bun "$ROOT/server.ts"

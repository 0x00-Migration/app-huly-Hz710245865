#!/usr/bin/env bash
# Download and place bundled runtime bits (PostgreSQL, MinIO, official Huly
# service bundles at the pinned version, compiled hulykvs).
# Not packaged: Redpanda, Elasticsearch.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VENDOR="$ROOT/vendor"
EXTRACT="$ROOT/scripts/docker-extract.py"
HULY_VERSION="${HULY_VERSION:-v0.7.426}"
PG_VERSION="${PG_VERSION:-16.16.0}"
mkdir -p "$VENDOR"

log() { printf '==> %s\n' "$*"; }

need() {
  local dest="$1"
  if [[ -e "$dest" ]]; then
    log "exists: $dest"
    return 1
  fi
  return 0
}

# --- PostgreSQL 16 (theseus-rs official-style binaries, linux gnu) ---
pg_dir="$VENDOR/postgres"
if [[ ! -x "$pg_dir/bin/postgres" ]]; then
  log "PostgreSQL $PG_VERSION"
  tmp="$(mktemp -d)"
  url="https://github.com/theseus-rs/postgresql-binaries/releases/download/${PG_VERSION}/postgresql-${PG_VERSION}-x86_64-unknown-linux-gnu.tar.gz"
  curl -fL --retry 3 -o "$tmp/pg.tar.gz" "$url"
  mkdir -p "$tmp/out"
  tar -C "$tmp/out" -xzf "$tmp/pg.tar.gz"
  # tarball may have a top-level directory
  inner="$(find "$tmp/out" -type d -name bin -printf '%h\n' | head -1)"
  rm -rf "$pg_dir"
  mkdir -p "$(dirname "$pg_dir")"
  mv "$inner" "$pg_dir"
  rm -rf "$tmp"
  test -x "$pg_dir/bin/postgres"
  test -x "$pg_dir/bin/initdb"
  "$pg_dir/bin/postgres" --version
else
  log "PostgreSQL already present"
fi

# --- MinIO ---
minio_bin="$VENDOR/minio/minio"
if [[ ! -x "$minio_bin" ]]; then
  log "MinIO"
  mkdir -p "$VENDOR/minio"
  # Community binaries were removed from dl.min.io (HTTP 410). Use the last
  # GitHub release that still ships linux-amd64 assets.
  MINIO_RELEASE="${MINIO_RELEASE:-RELEASE.2025-09-07T16-13-09Z}"
  curl -fL --retry 3 -o "$minio_bin" \
    "https://github.com/minio/minio/releases/download/${MINIO_RELEASE}/minio.linux-amd64.${MINIO_RELEASE}"
  chmod +x "$minio_bin"
  "$minio_bin" --version | head -5
else
  log "MinIO already present"
fi

# --- Official Huly service bundles (same version as upstream tag) ---
extract_svc() {
  local image="$1" only="$2" dest="$3"
  if [[ -f "$dest/bundle.js" || -f "$dest/usr/src/app/bundle.js" || -f "$dest/app/bundle.js" ]]; then
    log "service already present: $dest"
    return 0
  fi
  log "extract $image -> $dest"
  python3 "$EXTRACT" "$image" --out "$dest" --only "$only"
}

SERVICES="$VENDOR/services-raw"
mkdir -p "$SERVICES"
extract_svc "hardcoreeng/account:${HULY_VERSION}" "/usr/src/app" "$SERVICES/account"
extract_svc "hardcoreeng/transactor:${HULY_VERSION}" "/usr/src/app" "$SERVICES/transactor"
extract_svc "hardcoreeng/collaborator:${HULY_VERSION}" "/usr/src/app" "$SERVICES/collaborator"
extract_svc "hardcoreeng/workspace:${HULY_VERSION}" "/usr/src/app" "$SERVICES/workspace"
extract_svc "hardcoreeng/front:${HULY_VERSION}" "/app" "$SERVICES/front"
extract_svc "hardcoreeng/fulltext:${HULY_VERSION}" "/usr/src/app" "$SERVICES/fulltext"
extract_svc "hardcoreeng/stats:${HULY_VERSION}" "/usr/src/app" "$SERVICES/stats"
extract_svc "hardcoreeng/rekoni-service:${HULY_VERSION}" "/usr/src/app" "$SERVICES/rekoni"

# Flatten to vendor/services/<name>/{bundle.js,...}
flatten_svc() {
  local name="$1"
  local raw="$SERVICES/$name"
  local dest="$VENDOR/services/$name"
  mkdir -p "$dest"
  if [[ -f "$raw/usr/src/app/bundle.js" ]]; then
    src="$raw/usr/src/app"
  elif [[ -f "$raw/app/bundle.js" ]]; then
    src="$raw/app"
  elif [[ -f "$raw/bundle.js" ]]; then
    src="$raw"
  else
    echo "missing bundle.js in $raw" >&2
    find "$raw" -name 'bundle.js' -o -name 'package.json' | head
    return 1
  fi
  # copy contents, keep executable bits
  rsync -a --delete "$src/" "$dest/"
  test -f "$dest/bundle.js"
  log "flattened $name ($(du -sh "$dest" | awk '{print $1}'))"
}

if command -v rsync >/dev/null; then
  :
else
  # fallback without rsync
  flatten_svc() {
    local name="$1"
    local raw="$SERVICES/$name"
    local dest="$VENDOR/services/$name"
    mkdir -p "$dest"
    if [[ -f "$raw/usr/src/app/bundle.js" ]]; then src="$raw/usr/src/app"
    elif [[ -f "$raw/app/bundle.js" ]]; then src="$raw/app"
    elif [[ -f "$raw/bundle.js" ]]; then src="$raw"
    else echo "missing bundle.js in $raw" >&2; return 1; fi
    rm -rf "$dest"
    mkdir -p "$dest"
    cp -a "$src/." "$dest/"
    test -f "$dest/bundle.js"
    log "flattened $name"
  }
fi

for s in account transactor collaborator workspace front fulltext stats rekoni; do
  flatten_svc "$s"
done

# Dopame model tweaks (Board shows empty status columns by default)
python3 "$ROOT/scripts/patch-vendor-model.py"

log "vendor ready"
du -sh "$VENDOR"/* "$VENDOR"/services/* 2>/dev/null | sort -h

# Node resolves the repo package.json ("type": "module") unless each bundle
# directory declares CommonJS. Official Huly bundles are CJS.
for s in account transactor collaborator workspace front fulltext stats rekoni; do
  python3 -c 'import json,sys; from pathlib import Path; p=Path(sys.argv[1]); d=json.loads(p.read_text()) if p.exists() else {}; d["type"]="commonjs"; p.write_text(json.dumps(d, indent=2)+"\n")' \
    "$VENDOR/services/$s/package.json"
done

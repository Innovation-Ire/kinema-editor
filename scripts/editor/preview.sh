#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
export PATH="$PWD/.hoplite/runtime/codex/node/bin:$PWD/.hoplite/tooling/node_modules/.bin:$PWD/.hoplite/tooling/bun:$PWD/.hoplite/native/bin:$PATH"
for tool in node pg_ctl psql ffmpeg ffprobe; do command -v "$tool" >/dev/null || { echo "Run the approved editor setup before preview: missing $tool" >&2; exit 1; }; done
if [ ! -f .hoplite/postgres/PG_VERSION ]; then
 initdb -D .hoplite/postgres --auth=trust --username=hoplite -E UTF8 --no-locale
fi
if ! pg_ctl -D .hoplite/postgres status >/dev/null; then
 pg_ctl -D .hoplite/postgres -l .hoplite/artifacts/postgres.log -o "-h 127.0.0.1 -p 55432 -k $PWD/.hoplite" start
fi
export DATABASE_URL='postgres://hoplite@127.0.0.1:55432/postgres?options=-c%20search_path%3Deditor_preview'
psql 'postgres://hoplite@127.0.0.1:55432/postgres' -v ON_ERROR_STOP=1 -c 'CREATE SCHEMA IF NOT EXISTS editor_preview' >/dev/null
export KINEMA_DATA_DIR="$PWD/.hoplite/editor-preview"
export KINEMA_PORT=5297 KINEMA_BIND=127.0.0.1 KINEMA_ORIGIN=http://127.0.0.1:5297
export KINEMA_FFMPEG="$PWD/.hoplite/native/bin/ffmpeg" KINEMA_FFPROBE="$PWD/.hoplite/native/bin/ffprobe"
bun scripts/editor/preview-seed.ts
pnpm editor:build
exec node dist/host/main.mjs

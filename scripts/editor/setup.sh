#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
TOOLS="$PWD/.hoplite/tooling"
if ! command -v node >/dev/null; then
  if [ -x .hoplite/runtime/codex/node/bin/node ]; then
    export PATH="$PWD/.hoplite/runtime/codex/node/bin:$PATH"
  else
    echo 'Node 24 is required; provision it before running setup.' >&2
    exit 1
  fi
fi
# Desktop verification uses the login PATH rather than this script's exports.
if [ ! -e "$HOME/.local/bin/node" ]; then
  mkdir -p "$HOME/.local/bin"
  ln -s "$(command -v node)" "$HOME/.local/bin/node"
fi
export PATH="$TOOLS/node_modules/.bin:$TOOLS/bun:$PATH"
if ! command -v pnpm >/dev/null || [ "$(pnpm --version)" != 10.16.0 ]; then
  npm install --prefix "$TOOLS" pnpm@10.16.0 --ignore-scripts
fi
if ! command -v bun >/dev/null || [ "$(bun --version)" != 1.3.8 ]; then
  if [ "$(uname -s)/$(uname -m)" != Linux/x86_64 ]; then
    echo 'This sandbox setup supports Linux x64; provision Bun 1.3.8 for your platform.' >&2
    exit 1
  fi
  archive=$(mktemp)
  trap 'rm -f "$archive"' EXIT
  curl -fL --retry 2 https://github.com/oven-sh/bun/releases/download/bun-v1.3.8/bun-linux-x64.zip -o "$archive"
  python3 - "$archive" "$TOOLS/bun" <<'PY'
import pathlib, sys, zipfile
folder = pathlib.Path(sys.argv[2])
folder.mkdir(parents=True, exist_ok=True)
with zipfile.ZipFile(sys.argv[1]) as source:
    binary = folder / 'bun'
    binary.write_bytes(source.read('bun-linux-x64/bun'))
    binary.chmod(0o755)
PY
fi
pnpm install --frozen-lockfile

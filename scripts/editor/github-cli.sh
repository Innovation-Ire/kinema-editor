#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
version=2.108.0
if [ "$(uname -s)/$(uname -m)" != Linux/x86_64 ]; then
  echo 'This approved GitHub CLI setup supports Linux x64 only.' >&2
  exit 1
fi
tools="$PWD/.hoplite/tooling/gh-download"
mkdir -p "$tools" "$HOME/.local/bin"
archive="gh_${version}_linux_amd64.tar.gz"
base="https://github.com/cli/cli/releases/download/v${version}"
if [ ! -x "$tools/gh_${version}_linux_amd64/bin/gh" ]; then
  curl -fsSL "$base/$archive" -o "$tools/$archive"
  curl -fsSL "$base/gh_${version}_checksums.txt" -o "$tools/checksums.txt"
  (cd "$tools"; grep " $archive$" checksums.txt | sha256sum -c -; tar -xzf "$archive")
fi
if [ ! -e "$HOME/.local/bin/gh" ]; then
  ln -s "$tools/gh_${version}_linux_amd64/bin/gh" "$HOME/.local/bin/gh"
fi
"$HOME/.local/bin/gh" --version

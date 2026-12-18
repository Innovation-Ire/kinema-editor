#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
base="$PWD/.hoplite"
mkdir -p "$base/apt/lists/partial" "$base/apt/cache/archives/partial" "$base/native"
cat > "$base/apt/sources.list" <<'SOURCES'
deb https://deb.debian.org/debian bookworm main
deb https://deb.debian.org/debian bookworm-updates main
SOURCES
apt=(/usr/bin/apt-get -o "Dir::Etc::sourcelist=$base/apt/sources.list" -o Dir::Etc::sourceparts=- -o "Dir::State::lists=$base/apt/lists" -o "Dir::Cache=$base/apt/cache" -o Debug::NoLocking=1)
"${apt[@]}" update
"${apt[@]}" --download-only --no-install-recommends -y install postgresql-15=15.18-0+deb12u1 postgresql-client-15=15.18-0+deb12u1 ffmpeg=7:5.1.9-0+deb12u1
for deb in "$base"/apt/cache/archives/*.deb; do dpkg-deb -x "$deb" "$base/native"; done
# Apt authenticates repository metadata and package hashes; no package scripts or services run.
python3 - "$base/native" <<'PY'
import hashlib, json, pathlib, sys, urllib.request, zipfile, io
root=pathlib.Path(sys.argv[1])
meta=json.load(urllib.request.urlopen('https://pypi.org/pypi/OpenTimelineIO/0.18.1/json'))
tag=f'cp{sys.version_info.major}{sys.version_info.minor}'
wheel=next(x for x in meta['urls'] if tag in x['filename'] and 'manylinux' in x['filename'] and 'x86_64' in x['filename'])
data=urllib.request.urlopen(wheel['url']).read()
if hashlib.sha256(data).hexdigest()!=wheel['digests']['sha256']: raise RuntimeError('OTIO checksum mismatch')
with zipfile.ZipFile(io.BytesIO(data)) as archive: archive.extractall(root/'python')
PY
mkdir -p "$base/native/bin"
for tool in ffmpeg ffprobe psql pg_dump pg_restore initdb pg_ctl postgres; do
  target="usr/lib/postgresql/15/bin/$tool"
  case "$tool" in ffmpeg|ffprobe) target="usr/bin/$tool";; esac
  printf '#!/bin/sh\nroot="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"\nexport LD_LIBRARY_PATH="$root/usr/lib/x86_64-linux-gnu/blas:$root/usr/lib/x86_64-linux-gnu/lapack:$root/lib/x86_64-linux-gnu:$root/usr/lib/x86_64-linux-gnu:$root/usr/lib/x86_64-linux-gnu/pulseaudio${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"\nexec "$root/%s" "$@"\n' "$target" > "$base/native/bin/$tool"
  chmod +x "$base/native/bin/$tool"
done
"$base/native/bin/postgres" --version
"$base/native/bin/ffmpeg" -version | head -1
PYTHONPATH="$base/native/python" python3 -c 'import opentimelineio; print("OpenTimelineIO", opentimelineio.__version__)'

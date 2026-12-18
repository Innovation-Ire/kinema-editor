#!/bin/sh
# Explicit administrator action; never installs packages or starts an unconfigured service.
set -eu
if [ "${1:-}" != "--install" ] || [ "$#" -ne 2 ]; then
    printf '%s\n' 'Usage: sudo deployment/linux/install.sh --install /absolute/built/release' >&2
    exit 64
fi
[ "$(id -u)" -eq 0 ] || { echo 'Installation requires root.' >&2; exit 77; }
case "$2" in /*) release=$2 ;; *) echo 'Release path must be absolute.' >&2; exit 64 ;; esac
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
for command in systemctl useradd getent install cp; do
    command -v "$command" >/dev/null || { echo "Required tool missing: $command" >&2; exit 69; }
done
[ -x /usr/bin/node ] || { echo 'Approved Node runtime required at /usr/bin/node.' >&2; exit 69; }
for file in dist/host/main.mjs dist/editor-client/index.html dist/tools/manifest.json; do
    [ -r "$release/$file" ] || { echo "Incomplete release: $file" >&2; exit 65; }
done
[ -d "$release/dist/host/migrations" ] || { echo 'Missing host migrations.' >&2; exit 65; }
for tool in ffmpeg ffprobe; do
    [ -x "$release/dist/tools/ffmpeg/bin/$tool" ] || { echo "Missing native $tool runtime." >&2; exit 65; }
done
for tool in postgres initdb pg_ctl; do
    [ -x "$release/dist/tools/postgres/bin/$tool" ] || { echo "Missing private PostgreSQL runtime: $tool" >&2; exit 65; }
done
if [ -e /opt/kinema/dist ]; then
    echo 'Existing installation preserved. Stop the service and deploy a separately reviewed upgrade; this installer handles first installation only.' >&2
    exit 73
fi
if getent passwd kinema >/dev/null; then
    echo 'Existing kinema account requires administrator review; refusing to reuse it automatically.' >&2
    exit 73
fi
useradd --system --user-group --home-dir /var/lib/kinema --shell /usr/sbin/nologin kinema
install -d -o root -g root -m 0755 /opt/kinema
cp -R "$release/dist" /opt/kinema/dist
chown -R root:root /opt/kinema/dist
chmod -R go-w /opt/kinema/dist
install -d -o root -g root -m 0700 /etc/kinema
install -d -o kinema -g kinema -m 0700 /var/lib/kinema
install -d -o root -g kinema -m 0750 /srv/kinema-media
if [ ! -e /etc/kinema/host.env ]; then
    install -o root -g root -m 0600 "$here/host.env.example" /etc/kinema/host.env
fi
install -o root -g root -m 0644 "$here/kinema-host.service" /etc/systemd/system/kinema-host.service
systemctl daemon-reload
printf '%s\n' 'Installed, not started. Review /etc/kinema/host.env and native tool relocation, then run systemctl enable --now kinema-host. Private PostgreSQL initializes automatically. HTTPS is required only for non-loopback access.'

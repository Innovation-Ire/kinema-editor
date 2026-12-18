#!/bin/sh
set -eu
# Loopback liveness only. Authenticated playback/jobs need separate acceptance checks.
exec curl --fail --silent --show-error --max-time 10 http://127.0.0.1:53817/health

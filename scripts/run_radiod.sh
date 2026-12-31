#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Run this project's own radiod: scripts/run_radiod.sh [b210|simulated]. Ctrl-C to stop.
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NAME="${1:-b210}"
export UHD_IMAGES_DIR="$ROOT/firmware/uhd-images" SOAPY_SDR_PLUGIN_PATH="$ROOT/tools/SoapyUHD/build"
mkdir -p "$ROOT/radiod/state"
sed "s#@ROOT@#$ROOT#g" "$ROOT/radiod/$NAME.conf" > "$ROOT/radiod/state/$NAME.conf" || exit 1
# The process is radiod-b210 or radiod-rx888: Activity Monitor and top show the file's own name, so a copy and
# not a link, moved into place so that a running radiod's file is never written to. In bin, not src: rx888-radio
# stops every process matching ka9q-radio/src/radiod when it restarts its own.
KA9Q="$ROOT/tools/ka9q-radio" AS="radiod-${NAME%%-*}"
mkdir -p "$KA9Q/bin"
cp "$KA9Q/src/radiod" "$KA9Q/bin/$AS.$$" && mv -f "$KA9Q/bin/$AS.$$" "$KA9Q/bin/$AS" || exit 1
[ "$NAME" != b210 ] || export RADIOD_HOLD_LO=1     # vhf/sdrapp/vhf.py places the tuner; channels never move it
cd "$ROOT/radiod" && exec "../tools/ka9q-radio/bin/$AS" "state/$NAME.conf"

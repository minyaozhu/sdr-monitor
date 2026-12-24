#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Run this project's own radiod: scripts/run_radiod.sh [b210|simulated]. Ctrl-C to stop.
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NAME="${1:-b210}"
export UHD_IMAGES_DIR="$ROOT/firmware/uhd-images" SOAPY_SDR_PLUGIN_PATH="$ROOT/tools/SoapyUHD/build"
mkdir -p "$ROOT/radiod/state"
sed "s#@ROOT@#$ROOT#g" "$ROOT/radiod/$NAME.conf" > "$ROOT/radiod/state/$NAME.conf" || exit 1
# A name of its own: rx888-radio stops every process called ka9q-radio/src/radiod when it restarts its own.
ln -sf radiod "$ROOT/tools/ka9q-radio/src/$NAME-radiod"
[ "$NAME" != b210 ] || export RADIOD_HOLD_LO=1     # vhf/sdrapp/vhf.py places the tuner; channels never move it
cd "$ROOT/radiod" && exec "../tools/ka9q-radio/src/$NAME-radiod" "state/$NAME.conf"

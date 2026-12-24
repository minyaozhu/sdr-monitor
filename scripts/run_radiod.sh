#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Run this project's own radiod: scripts/run_radiod.sh [b210|simulated]. Ctrl-C to stop.
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NAME="${1:-b210}"
export UHD_IMAGES_DIR="$ROOT/firmware/uhd-images" SOAPY_SDR_PLUGIN_PATH="$ROOT/tools/SoapyUHD/build"
mkdir -p "$ROOT/radiod/state"
sed "s#@ROOT@#$ROOT#g" "$ROOT/radiod/$NAME.conf" > "$ROOT/radiod/state/$NAME.conf" || exit 1
cd "$ROOT/radiod" && exec ../tools/ka9q-radio/src/radiod "state/$NAME.conf"

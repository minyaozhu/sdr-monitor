#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Fetch and build everything SDR_Monitor needs at pinned versions. Safe to run again.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"; cd "$ROOT"
case "$ROOT" in *[[:space:]]*) echo "The folder's path can't contain spaces: $ROOT" >&2; exit 1 ;; esac
for p in cmake pkgconf uhd soapysdr fftw ncurses opus iniparser portaudio libsamplerate libogg libcsv; do
  brew list --versions "$p" >/dev/null || brew install "$p"     # only what's missing: never upgrade under rx888-radio
done

grep -v '^#' tools/versions.txt | while read -r name url sha patch; do
  dir="tools/$name"
  [ -d "$dir/.git" ] || git clone -q "$url" "$dir"
  if [ "$(git -C "$dir" rev-parse HEAD)" != "$sha" ]; then
    git -C "$dir" fetch -q origin; git -C "$dir" checkout -q "$sha"
  fi
  git -C "$dir" apply --check -R "$ROOT/$patch" 2>/dev/null || git -C "$dir" apply "$ROOT/$patch"
done

k="$ROOT/tools/ka9q-radio"
hold="$ROOT/patches/ka9q-radio-hold-lo.patch"
git -C "$k" apply --check -R "$hold" 2>/dev/null || git -C "$k" apply "$hold"
make -C "$k/src" -j8 ENABLE_SOAPY=1 ENABLE_SIG_GEN=1 pkgdatadir="$k/share" pkglibdir="$k/src" \
  statedir="$ROOT/radiod/state" radiod soapy.so sig_gen.so control monitor pcmrecord tune
cmake -S tools/SoapyUHD -B tools/SoapyUHD/build -DBUILD_SOAPY_SUPPORT=OFF -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_POLICY_VERSION_MINIMUM=3.5
cmake --build tools/SoapyUHD/build --target uhdSupport -j8

img=firmware/uhd-images     # FX3 firmware from files.ettus.com; the FPGA image from the board's maker (Kintex-7 XC7K325T)
mkdir -p "$img"
if [ ! -s "$img/usrp_b200_fw.hex" ]; then
  python3 "$(brew --prefix uhd)/lib/uhd/utils/uhd_images_downloader.py" -t 'b2xx_common_fw_default' -i "$ROOT/$img"
fi
fpga_sha=0595c6f991a8f0318d377a9125869f9428af90d3
if [ "$(shasum "$img/usrp_b210_fpga.bin" 2>/dev/null | cut -d' ' -f1)" != "$fpga_sha" ]; then
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/k7.zip" https://github.com/OpenSourceSDRLab/B210-Kintex-7/releases/download/v1.0/B210-Kintex-7_FPGA-image_Vivado2024.1.zip
  echo "9b660808335d681c0cd9a9363578324b233dedfaaeeefd70a38b428ce6fc514f  $tmp/k7.zip" | shasum -a 256 -c - >/dev/null
  unzip -q "$tmp/k7.zip" usrp_b210_fpga.bin -d "$tmp"
  [ ! -e "$img/usrp_b210_fpga.bin" ] || mv -n "$img/usrp_b210_fpga.bin" "$img/usrp_b210_fpga.previous.bin"
  mv "$tmp/usrp_b210_fpga.bin" "$img/usrp_b210_fpga.bin"; rm -r "$tmp"
fi
[ -d .venv ] || python3 -m venv .venv
.venv/bin/pip install -q -r requirements.txt
echo "==> Ready"

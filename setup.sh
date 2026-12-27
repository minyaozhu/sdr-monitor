#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Set up SDR_Monitor from a fresh clone: Homebrew packages, the outside programs at the commits in tools/versions.txt
# with our patches, the B210's firmware, and the Python packages in requirements.lock. Safe to run again: finished parts
# are skipped, settings and recordings are never touched. No radio needed.
#
#   ./setup.sh             everything
#   ./setup.sh --no-tv     without GNU Radio and ffmpeg (the TV tab)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"; cd "$ROOT"
TV=1; [ "${1:-}" != --no-tv ] || TV=0
JOBS="${JOBS:-$(sysctl -n hw.ncpu)}"
say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nsetup.sh: %s\n' "$*" >&2; exit 1; }
[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || die "this needs an Apple-silicon Mac"
case "$ROOT" in *[[:space:]]*) die "the folder's path can't contain spaces: $ROOT" ;; esac
command -v brew >/dev/null || die "install Homebrew first: https://brew.sh"

say "Homebrew packages"
PKGS="cmake pkgconf uhd soapysdr libusb fftw ncurses opus iniparser portaudio libsamplerate libogg gdbm glib gettext libcsv
      libsndfile pulseaudio"
[ $TV = 0 ] || PKGS="$PKGS gnuradio ffmpeg"
PY="$(command -v python3.13 || true)"
[ -x .venv/bin/python ] || "${PY:-false}" -c 'import venv' 2>/dev/null || { PKGS="$PKGS python@3.13"; PY=""; }
for p in $PKGS; do brew list --versions "$p" >/dev/null || HOMEBREW_NO_INSTALL_UPGRADE=1 brew install "$p"; done     # only what's missing
HB="$(brew --prefix)"

# ---------------------------------------------------------------- outside programs, at their pinned commits
field() { awk -v n="$1" -v f="$2" '$1 == n { print $f }' tools/versions.txt; }

# fetch <folder>: tools/<folder> at its pinned commit with our patches on. Keep no changes of your own there: a new
# patch starts from a clean checkout.
fetch() {
  local name="$1" dir="tools/$1" url sha patch want p
  url="$(field "$name" 2)" sha="$(field "$name" 3)" patch="$(field "$name" 4 | tr , " ")"
  [ -n "$sha" ] || die "$name isn't in tools/versions.txt"
  if [ ! -e "$dir/.git" ]; then
    [ ! -e "$dir" ] || die "$dir exists but isn't a git clone: move it away and run setup.sh again"
    git init -q "$dir"
    git -C "$dir" remote add origin "$url"
  fi
  if [ "$(git -C "$dir" rev-parse -q --verify HEAD 2>/dev/null || true)" != "$sha" ]; then
    echo "$name: getting ${sha:0:7}"
    if git -C "$dir" rev-parse -q --verify HEAD >/dev/null 2>&1; then           # an older pin: take our patch off
      for p in $(echo "$patch" | tr " " "\n" | tail -r); do [ "$p" = - ] || git -C "$dir" apply -R "$ROOT/$p" 2>/dev/null || true; done
      [ -z "$(git -C "$dir" status --porcelain -uno)" ] ||
        die "$dir has changes and isn't at the pinned commit $sha: save them, delete the folder and run setup.sh again"
    fi
    if [ "$name" = wsjtx ]; then                                             # only the WSPR decoder's folder
      git -C "$dir" sparse-checkout set lib/wsprd
      git -C "$dir" config remote.origin.promisor true
      git -C "$dir" config remote.origin.partialclonefilter blob:none
      git -C "$dir" fetch -q --depth 1 --filter=blob:none origin "$sha"
    else
      git -C "$dir" fetch -q --depth 1 origin "$sha"
    fi
    git -C "$dir" -c advice.detachedHead=false checkout -q "$sha"
    rm -f "$dir/.sdrapp-built"
  fi
  want="$(cd "$ROOT"; [ "$patch" = - ] || cat $patch | shasum | cut -d' ' -f1)"      # patches are put on once, in order
  if [ "$patch" != - ] && [ "$(cat "$dir/.sdrmon-patched" 2>/dev/null || true)" != "$sha $want" ]; then
    git -C "$dir" checkout -q -- .
    git -C "$dir" clean -fdq                                # files a patch had added; ignored ones (builds) stay
    for p in $patch; do git -C "$dir" apply "$ROOT/$p" || die "$p doesn't apply to $dir"; done
    echo "$sha $want" > "$dir/.sdrmon-patched"
    rm -f "$dir/.sdrapp-built"
  fi
}

# build <folder> <program it makes> <function>: skipped when that program was built from this commit and patch
build() {
  local name="$1" out="$2" fn="$3" dir="tools/$1" want log
  fetch "$name"
  want="$(cat "$dir/.sdrmon-patched" 2>/dev/null || field "$name" 3) $ROOT"         # the folder: some have its path inside
  if [ -e "$out" ] && [ "$(cat "$dir/.sdrapp-built" 2>/dev/null || true)" = "$want" ]; then
    echo "$name: built"
    return
  fi
  echo "$name: building"
  log="$dir/.sdrapp-build.log"
  # not "if ! $fn": bash ignores set -e inside a function whose result is tested
  ( set +e; ( set -e; "$fn" ) >"$log" 2>&1 </dev/null; echo $? >"$log.status" )
  if [ "$(cat "$log.status")" != 0 ] || [ ! -e "$out" ]; then
    tail -30 "$log" >&2
    die "$name didn't build; the full log is $log"
  fi
  rm -f "$log.status"
  echo "$want" > "$dir/.sdrapp-built"
}

build_ka9q() {                                      # radiod, with both radios' drivers; the RX888's firmware is in share/
  local k="$ROOT/tools/ka9q-radio"
  make -C "$k/src" -j"$JOBS" ENABLE_RX888=1 ENABLE_SOAPY=1 ENABLE_SIG_GEN=1 pkgdatadir="$k/share" pkglibdir="$k/src" \
       statedir="$ROOT/radiod/state" radiod rx888.so soapy.so sig_gen.so control monitor pcmrecord tune
}
build_soapyuhd() {
  cmake -S tools/SoapyUHD -B tools/SoapyUHD/build -DBUILD_SOAPY_SUPPORT=OFF -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_POLICY_VERSION_MINIMUM=3.5
  cmake --build tools/SoapyUHD/build --target uhdSupport -j"$JOBS"
}
build_ft8() {                                       # stdio.h: current macOS SDKs; gen_ft8 makes the tests' signals
  make -C tools/ft8_lib decode_ft8 gen_ft8 CFLAGS="-O3 -DHAVE_STPCPY -I. -include stdio.h"
}
build_wsprd() {                                     # C only: its optional Fortran OSD decoder becomes a stub
  cd tools/wsjtx/lib/wsprd
  printf 'void osdwspr_(float s[], unsigned char a[], int *d, unsigned char c[], int *h, float *m){*h=999;*m=999;}\n' > osd_stub.c
  clang -O3 -ffast-math -o wsprd wsprd.c wsprsim_utils.c wsprd_utils.c tab.c fano.c jelinek.c nhash.c \
        metric_tables.c osd_stub.c -I"$HB/include" -L"$HB/lib" -lfftw3f -lm
  clang -O3 -o wsprsim wsprsim.c wsprsim_utils.c wsprd_utils.c tab.c fano.c nhash.c -lm       # the tests' signals
}
build_multimon() {
  cmake -S tools/multimon-ng -B tools/multimon-ng/build -DCMAKE_BUILD_TYPE=Release
  cmake --build tools/multimon-ng/build -j"$JOBS"
}
build_ais() {
  cmake -S tools/AIS-catcher -B tools/AIS-catcher/build -DCMAKE_BUILD_TYPE=Release
  cmake --build tools/AIS-catcher/build -j"$JOBS"
}
build_mbelib() {
  cmake -S tools/mbelib -B tools/mbelib/build -DCMAKE_INSTALL_PREFIX="$ROOT/tools/local" -DCMAKE_POLICY_VERSION_MINIMUM=3.5
  cmake --build tools/mbelib/build -j"$JOBS"
  cmake --install tools/mbelib/build
}
build_dsd() {
  local pa="$HB/opt/pulseaudio" nc="$HB/opt/ncurses"
  cmake -S tools/dsd-fme -B tools/dsd-fme/build -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
        -DMBE_INCLUDE_DIR="$ROOT/tools/local/include" -DMBE_LIBRARY="$ROOT/tools/local/lib/libmbe.dylib" \
        -DPULSEAUDIO_INCLUDE_DIR="$pa/include" -DPULSEAUDIO_LIBRARY="$pa/lib/libpulse.dylib" \
        -DPULSEAUDIO_SIMPLE_LIBRARY="$pa/lib/libpulse-simple.dylib" \
        -DPULSEAUDIO_MAINLOOP_LIBRARY="$pa/lib/libpulse-mainloop-glib.dylib" \
        -DCURSES_INCLUDE_PATH="$nc/include" -DCURSES_LIBRARY="$nc/lib/libncursesw.dylib"
  cmake --build tools/dsd-fme/build -j"$JOBS"
}

build_nrsc5() {                                     # the library only; it fetches faad2, at the commit in our patch, and patches it
  cmake -S tools/nrsc5 -B tools/nrsc5/build -DCMAKE_BUILD_TYPE=Release -DUSE_NEON=ON -DBUILD_CLI=OFF -DCMAKE_POLICY_VERSION_MINIMUM=3.5
  cmake --build tools/nrsc5/build -j"$JOBS"
}

say "Radio server and decoders (tools/)"
build ka9q-radio tools/ka9q-radio/src/rx888.so build_ka9q
[ -s tools/ka9q-radio/share/SDDC_FX3.img ] || die "the RX888's firmware is missing from tools/ka9q-radio/share"
build SoapyUHD tools/SoapyUHD/build/libuhdSupport.so build_soapyuhd
build ft8_lib tools/ft8_lib/decode_ft8 build_ft8
build wsjtx tools/wsjtx/lib/wsprd/wsprd build_wsprd
build multimon-ng tools/multimon-ng/build/multimon-ng build_multimon
build AIS-catcher tools/AIS-catcher/build/AIS-catcher build_ais
build mbelib tools/local/lib/libmbe.dylib build_mbelib
build dsd-fme tools/dsd-fme/build/dsd-fme build_dsd
hd_radio() {                                        # HD Radio: optional, everything else works without it
  local p
  for p in autoconf automake libtool librtlsdr; do
    brew list --versions "$p" >/dev/null || HOMEBREW_NO_INSTALL_UPGRADE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 brew install "$p" || return 1
  done
  build nrsc5 tools/nrsc5/build/src/libnrsc5.dylib build_nrsc5
}
( hd_radio ) || echo "nrsc5: not built, so the Broadcast tab has no HD Radio. Run setup.sh again to retry"

build_welle() {                                     # its DAB receiver only, with vhf/dab around it: no Qt, no other packages
  cmake -S vhf/dab -B tools/welle.io/build-sdrmon -DCMAKE_BUILD_TYPE=Release -DWELLE="$ROOT/tools/welle.io"
  cmake --build tools/welle.io/build-sdrmon -j"$JOBS"
}
(                                                   # DAB+: optional too
  build welle.io tools/welle.io/build-sdrmon/libdab.dylib build_welle
) || echo "welle.io: not built, so the Broadcast tab has no DAB+. Run setup.sh again to retry"

say "Python packages (.venv)"
[ -x .venv/bin/python ] || "${PY:-$HB/opt/python@3.13/bin/python3.13}" -m venv .venv
.venv/bin/python -m pip install -q --disable-pip-version-check -r requirements.txt -c requirements.lock

say "The B210's firmware"
img=firmware/uhd-images     # FX3 firmware from files.ettus.com; the FPGA image from the board's maker (Kintex-7 XC7K325T)
mkdir -p "$img"
if [ ! -s "$img/usrp_b200_fw.hex" ]; then
  # .venv's Python: it has the "requests" the downloader needs, which Homebrew's own lacks
  .venv/bin/python "$(brew --prefix uhd)/lib/uhd/utils/uhd_images_downloader.py" -t 'b2xx_common_fw_default' -i "$ROOT/$img"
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

say "Tests (no radio needed)"
.venv/bin/python -m unittest discover tests
(cd hf && ../.venv/bin/python -m pytest -q tests)
say "Ready: plug in the radios, then ./run.sh"

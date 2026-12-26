#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Find the fastest way for this Mac to do radiod's big transforms, once: scripts/tune_fft.sh [again]
# radiod reads the result (radiod/state/wisdom) when it starts. Without it everything works, on a third to three quarters
# more CPU for those transforms. Takes about 25 minutes on an M4 Pro and says nothing until it ends. Best while the Mac is
# otherwise idle. To undo it, delete the file.
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/radiod/state/wisdom"
if [ -s "$OUT" ] && [ "${1:-}" != again ]; then echo "already done: $OUT"; exit 0; fi
mkdir -p "$ROOT/radiod/state"
# r/c real or complex, o/i out of or in place, f/b forward or back. The RX888's 20 ms blocks at 129.6 and 64.8 MS/s, the
# B210's at 56, the B210's live window, then the channels' own (more than one size each way: radiod/state/fft.log)
# In three jobs at once, each a program of its own. -n: not the system's own file, which may be from another FFTW
T="$(mktemp -d)"
trap '[ -z "$JOBS" ] || kill $JOBS 2>/dev/null || true; rm -r "$T"' EXIT
JOBS=
plan() { n="$1"; shift; fftwf-wisdom -n -T 1 -o "$T/$n" "$@" & JOBS="$JOBS $!"; }
plan 1 rof3240000
plan 2 cof1400000
plan 3 rof1620000 cof6615 rof129600 cob300 cob600 cob1200 cob1920 cob2600 cob3375 cob5625 cob6400 \
       cif300 cif600 cif1200 cif1920
for j in $JOBS; do wait "$j"; done
fftwf-wisdom -n -T 1 -w "$T/1" -w "$T/2" -w "$T/3" -o "$T/all" cob300
[ -s "$T/all" ] && cp "$T/all" "$OUT.new" && mv "$OUT.new" "$OUT"
echo "done: $OUT (radiod uses it from its next start)"

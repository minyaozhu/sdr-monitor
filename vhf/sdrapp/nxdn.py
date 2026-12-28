# SPDX-License-Identifier: GPL-3.0-or-later
"""NXDN voice (Icom IDAS, Kenwood NEXEDGE): decode the calls sent in the clear with dsd-fme.

Its sync word is only 10 symbols, too short to look for as sdrapp/dmr.py does, so dsd-fme itself says what is NXDN: a
recording with VOICE_MIN voice frames in it. 6.25 kHz channels (2400 symbols a second) first, then 12.5 kHz ones.

As with DMR, nothing is decoded to a file until the whole recording has been read. The call message (VCALL), sent again
every 0.6 s or so, names the cipher; dsd-fme prints it on a line of its own, and nothing for a call in the clear. So: clear
only if a call message came through and no cipher was named anywhere; without a call message it is unknown, and left out.
"""
import re
import subprocess
import tempfile
import wave
from pathlib import Path

import numpy as np

from .dmr import RATE, _speech, most_common          # noqa: F401  (RATE: dsd-fme's speech)
from .p25 import DSD_FME

VOICE_MIN = 8                    # voice frames (80 ms each at 2400 symbols a second)
MODES = ("-fi", "-fn")           # NXDN48, NXDN96
MIN_SEC = 0.6                    # shorter holds no call


def read_log(text: str) -> dict:
    """What dsd-fme printed -> {"voice": frames, "enc", "clear", "tg", "src"}."""
    voice, enc, who, on = 0, False, [], False
    for line in re.sub(r"\x1b\[[0-9;]*m", "", text).splitlines():
        if re.search(r"Sync: NXDN", line):
            on = True
            voice += bool(re.search(r"\bRTCH2? Voice\b", line))
        elif on and re.search(r"\b(Scrambler|DES|AES|Cipher|Encrypt\w*|Enc|ALG|Key ID)\b", line, re.I):
            enc = True
        elif on and "ERR" not in line and (m := re.search(r"\bCall - .*bps/E[HF]R.* Src=(\d+) - Dst/TG=(\d+)", line)):
            who.append((int(m[2]), int(m[1])))
    tg, src = most_common(who) or (None, None)
    return {"voice": voice, "enc": enc, "clear": bool(who) and not enc, "tg": tg, "src": src}


def _run(wav: Path, mode: str, cwd: str, calls: Path = None) -> str:
    p = subprocess.run([str(DSD_FME), mode, "-i", str(wav), "-o", "null", *(["-P", "-7", str(calls)] if calls else [])], cwd=cwd,
                       env={"DSD_FME_SKIP_ENC": "1", "PATH": "/usr/bin:/bin", "HOME": cwd}, stdin=subprocess.DEVNULL,
                       capture_output=True, timeout=60)
    return (p.stderr + p.stdout).decode(errors="replace")


def _joined(calls: Path) -> np.ndarray:
    """The speech of a recording: dsd-fme writes a file per call (its one file for all, -w, stays silent for NXDN)."""
    parts = [_speech(p) for p in sorted(calls.glob("*NXDN*.wav"), key=lambda p: p.stat().st_mtime_ns)]
    return np.concatenate(parts) if parts else np.zeros(0, np.int16)


def decode(a: np.ndarray, rate: int) -> dict:
    """A recording -> as dmr.decode: {"calls": [{"slot": None, "tg", "src", "audio"}], "encrypted", "unknown"}; all empty:
    no NXDN voice in it."""
    from scipy.signal import resample_poly
    res = {"calls": [], "encrypted": [], "unknown": []}
    if len(a) < MIN_SEC * rate:
        return res
    x = np.r_[np.zeros(rate // 4), a.astype(np.float64), np.zeros(rate // 2)]
    x = np.clip(resample_poly(x, 48000, rate), -32767, 32767).astype("<i2")
    with tempfile.TemporaryDirectory(prefix="nxdn-") as tmp:
        wav, calls = Path(tmp) / "in.wav", Path(tmp) / "calls"
        with wave.open(str(wav), "wb") as w:
            w.setparams((1, 2, 48000, 0, "NONE", ""))
            w.writeframes(x.tobytes())
        for mode in MODES:
            s = read_log(_run(wav, mode, tmp))
            if s["voice"] < VOICE_MIN:
                continue
            if s["enc"] or not s["clear"]:
                res["encrypted" if s["enc"] else "unknown"].append(None)
            else:
                calls.mkdir()
                _run(wav, mode, tmp, calls)
                res["calls"].append({"slot": None, "tg": s["tg"], "src": s["src"], "audio": _joined(calls)})
            break
    return res

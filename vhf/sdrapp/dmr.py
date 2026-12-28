# SPDX-License-Identifier: GPL-3.0-or-later
"""DMR voice: find it in a recorded FM transmission, and decode the calls sent in the clear with dsd-fme.

A DMR signal is two time slots, each its own call, 4800 four-level symbols a second. Every other burst or so
carries one of a few fixed 24-symbol sync words, so a recording that matches them twice is DMR and nothing else
(290 recordings of 450-470 MHz, Dec 2026: all matched above 0.88; scrambled copies of the words never above 0.79).

Encrypted calls are never decoded to a file or played. dsd-fme only learns that a call is encrypted from its link
control, and had put out 2 s of one by then, so nothing is kept until the whole recording has been read: a slot
counts as clear only if its link control names an ordinary call and nothing in it mentions encryption. Control
channels and idle repeaters have no voice bursts, so there is nothing to keep.
"""
import re
import subprocess
import tempfile
import wave
from pathlib import Path

import numpy as np

from .p25 import DSD_FME

SYNC = ("755FD7DF75F7", "7F7D5DD57DFD", "77D55F7DFD77", "5D577F7757FF", "7DFFD5F55D5F", "D5D7F77FD757")
SYNC_MATCH = 0.88
SYNC_MAYBE = 0.82                # worth asking dsd-fme: 1,791 DMR recordings of Nov-Dec 2026 matched this well, only 532 of
                                 # them above SYNC_MATCH; but so do some short data bursts that aren't DMR
SYNC_MIN = 2                     # this many sync words in a recording = DMR
VOICE_MIN = 6                    # voice bursts (60 ms each) in a slot: one superframe, the least that holds a call
RATE = 8000                      # dsd-fme's speech
QUIET = 300                      # a peak below this is dsd-fme's silence
LEVEL, MAX_GAIN = 20000, 8.0


def _template(word: str, rate: int) -> np.ndarray:
    level = {0: 1, 1: 3, 2: -1, 3: -3}
    n = int(word, 16)
    sym = np.array([level[(n >> i) & 3] for i in range(46, -1, -2)], float)
    sps = rate / 4800
    x = sym[np.minimum((np.arange(int(round(24 * sps))) / sps).astype(int), 23)]
    w = max(1, int(sps * 0.6))                             # rounded off, about as the filtered signal is
    x = np.convolve(np.pad(x, w, mode="edge"), np.ones(w) / w, "same")[w:-w]
    x -= x.mean()
    return x / np.linalg.norm(x)


def is_dmr(a: np.ndarray, rate: int, match: float = SYNC_MATCH) -> bool:
    """Does this FM audio carry DMR sync words?"""
    from scipy.signal import fftconvolve
    x = a.astype(np.float64)
    if len(x) < 0.2 * rate:
        return False
    gap, n = int(0.0025 * rate), 0
    for word in SYNC:
        t = _template(word, rate)
        one = np.ones(len(t))
        c = fftconvolve(x, t[::-1], "valid")
        e = fftconvolve(x * x, one, "valid") - fftconvolve(x, one, "valid") ** 2 / len(t)
        m = np.abs(c) / np.sqrt(np.maximum(e, 1e-3 * np.median(np.abs(e)) + 1e-9))
        at = np.flatnonzero(m > match)
        n += int(len(at) > 0) + int((np.diff(at) > gap).sum())
        if n >= SYNC_MIN:
            return True
    return False


def most_common(x: list):
    """What came through most often (None of nothing): one garbled message doesn't name the call."""
    return max(x, key=x.count) if x else None


def read_log(text: str) -> dict:
    """What dsd-fme printed -> {slot: {"voice": bursts, "enc": bool, "clear": bool, "tg", "src"}}."""
    slots = {s: {"voice": 0, "enc": False, "clear": False, "tg": None, "src": None} for s in (1, 2)}
    who = {1: [], 2: []}
    for line in re.sub(r"\x1b\[[0-9;]*m", "", text).splitlines():
        if m := re.search(r"\[SLOT(\d)\].*\| VC\d", line):
            slots[int(m[1])]["voice"] += 1
            continue
        named = re.search(r"\bslot ([12])\b", line, re.I)
        about = [slots[int(named[1])]] if named else list(slots.values())      # no slot named: count it against both
        if re.search(r"Encrypt|ALG ID|\bALG:|DMR PI|Scrambl|Privacy", line, re.I) and "No Encrypted Call" not in line:
            for s in about:
                s["enc"] = True
        elif (m := re.search(r"TGT=(\d+) SRC=(\d+) .*\bCall\b", line)) and named and "ERR" not in line:
            about[0]["clear"] = True
            who[int(named[1])].append((int(m[1]), int(m[2])))
    for s, x in who.items():
        slots[s]["tg"], slots[s]["src"] = most_common(x) or (None, None)
    return slots


def _run(wav: Path, out: Path, slot: int, cwd: str) -> str:
    p = subprocess.run([str(DSD_FME), "-fs", "-V", str(slot), "-i", str(wav), "-o", "null", "-w", str(out)], cwd=cwd,
                       env={"DSD_FME_SKIP_ENC": "1", "PATH": "/usr/bin:/bin", "HOME": cwd}, stdin=subprocess.DEVNULL,
                       capture_output=True, timeout=60)
    return (p.stderr + p.stdout).decode(errors="replace")


def _speech(path: Path) -> np.ndarray:
    """dsd-fme's recording as mono, without the silence at its ends, at an even level."""
    if not path.exists():
        return np.zeros(0, np.int16)
    with wave.open(str(path)) as w:
        a = np.frombuffer(w.readframes(w.getnframes()), "<i2").reshape(-1, w.getnchannels()).astype(np.float64)
    a = a[:, int(np.argmax(np.abs(a).sum(0)))] if len(a) else np.zeros(0)
    loud = np.flatnonzero(np.abs(a) > QUIET)
    if not len(loud):
        return np.zeros(0, np.int16)
    a = a[max(0, loud[0] - RATE // 10): loud[-1] + RATE // 10]
    return (a * min(MAX_GAIN, LEVEL / np.abs(a).max())).astype(np.int16)


def decode(a: np.ndarray, rate: int) -> dict:
    """A DMR recording -> {"calls": [{"slot", "tg", "src", "audio"}] sent in the clear, "encrypted": slots left out,
    "unknown": slots whose link control never came through, also left out}. All empty: no voice in it."""
    from scipy.signal import resample_poly
    x = np.r_[np.zeros(rate // 4), a.astype(np.float64), np.zeros(rate // 2)]
    x = np.clip(resample_poly(x, 48000, rate), -32767, 32767).astype("<i2")
    res = {"calls": [], "encrypted": [], "unknown": []}
    with tempfile.TemporaryDirectory(prefix="dmr-") as tmp:
        wav = Path(tmp) / "in.wav"
        with wave.open(str(wav), "wb") as w:
            w.setparams((1, 2, 48000, 0, "NONE", ""))
            w.writeframes(x.tobytes())
        slots = None
        for slot in (1, 2):
            out = Path(tmp) / f"slot{slot}.wav"
            if slots is None:
                slots = read_log(_run(wav, out, slot, tmp))
            elif slots[slot]["voice"] >= VOICE_MIN:
                _run(wav, out, slot, tmp)
            s = slots[slot]
            if s["voice"] < VOICE_MIN:
                continue
            if s["enc"] or not s["clear"]:
                res["encrypted" if s["enc"] else "unknown"].append(slot)
                continue
            res["calls"].append({"slot": slot, "tg": s["tg"], "src": s["src"], "audio": _speech(out)})
    return res

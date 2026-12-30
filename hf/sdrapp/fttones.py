# SPDX-License-Identifier: GPL-3.0-or-later
"""The tone map of a decoded FT8 / FT4 / WSPR transmission: how strong each of its tones was in each of its steps.

FT8 sends 79 steps of 0.16 s, each on one of 8 tones 6.25 Hz apart; FT4 103 steps of 0.048 s on 4 tones 20.83 Hz apart (and a
ramp before and after); WSPR 162 steps of 0.683 s on 4 tones 1.46 Hz apart. It is measured from the slot's audio right after decoding, so no audio is kept, only about 1 KB a message.
"""
import threading
from collections import OrderedDict
from typing import List, NamedTuple, Optional

import numpy as np

RATE = 12000
KEEP = 12000                 # messages: over an hour on the busiest evening, most of a day otherwise


class Shape(NamedTuple):
    tones: int
    steps: int
    step: int                 # samples at RATE; the tones are RATE / step apart
    down: int                 # samples of the slot to one of the channel cut out of it
    lead: float               # seconds from the start of the transmission to the first step
    sync: tuple               # (first step, its tones) of each sync pattern
    low_bit: str = ""         # WSPR has none: the low bit of every step's tone is its sync, the high one the message
    quiet: tuple = (300, 2900)          # Hz of the audio where the noise is measured: inside radiod's filter

    def fits(self):
        """-> the steps that carry sync, and for each which tones agree with it"""
        if self.low_bit:
            return np.arange(self.steps), np.array([[v % 2 == int(c) for v in range(self.tones)] for c in self.low_bit])
        at = [a + i for a, s in self.sync for i in range(len(s))]
        return np.array(at), np.array([[v == x for v in range(self.tones)] for _, s in self.sync for x in s])


SHAPES = {
    "ft8": Shape(8, 79, 1920, 60, 0.0, tuple((k, (3, 1, 4, 0, 6, 5, 2)) for k in (0, 36, 72))),
    "ft4": Shape(4, 103, 576, 36, 0.048, ((0, (0, 1, 3, 2)), (33, (1, 0, 2, 3)), (66, (2, 3, 1, 0)), (99, (3, 2, 0, 1)))),
    "wspr": Shape(4, 162, 8192, 256, 0.0, (), quiet=(1400, 1600), low_bit=
                  "110000001000111000100101111000000010010100000010110011010001101000011010101010010"
                  "010110001101010001000001001001110110011010001110000010100110000000110101100011000"),
}


class Slot:
    """One slot's audio, transformed once for all its messages."""

    def __init__(self, audio: np.ndarray, quiet: tuple = (300, 2900)):
        self.n = len(audio)
        self.X = np.fft.rfft(audio.astype(np.float64))
        lo, hi = (int(f * self.n / RATE) for f in quiet)
        # the noise: most of the band is empty, and the median of an exponential spread is ln 2 of its mean
        self.noise = max(float(np.median(np.abs(self.X[lo:hi]) ** 2)) / np.log(2), 1e-9)

    def tones(self, shape: Shape, hz: float, start: float, drift: float = 0.0) -> Optional[dict]:
        """hz: the lowest tone; start: the transmission's, s into the slot; drift: Hz from its start to its end. As
        decoded, so only roughly: the best fit of the sync nearby is used. -> db (one row per step, dB over the noise), hz, start, sync (steps right), of"""
        gap, m, w = RATE / shape.step, self.n // shape.down, shape.step // shape.down
        k0 = int(round((hz + gap * (shape.tones - 1) / 2) * self.n / RATE))
        k = np.arange(k0 - m // 2, k0 - m // 2 + m)
        ok = (k >= 0) & (k < len(self.X))
        cut = np.zeros(m, complex)
        cut[ok] = self.X[k[ok]]
        y = np.fft.ifft(np.fft.ifftshift(cut)) * m / self.n * shape.down      # x60: sums come out as at the full rate
        fs, t = RATE / shape.down, np.arange(m) * shape.down / RATE
        low = hz - k0 * RATE / self.n                                         # the lowest tone in y
        at, want = shape.fits()
        if drift:
            sec = shape.steps * shape.step / RATE
            u = np.clip(t - start - shape.lead, 0, sec) - sec / 2
            y = y * np.exp(-1j * np.pi * drift * u ** 2 / sec)

        def energy(off, first, steps):
            """|step sums|^2: (first, step, tone), for starts `first` (samples of y) and the tones moved by off Hz"""
            z = np.cumsum(y * np.exp(-2j * np.pi * (low + off + gap * np.arange(shape.tones))[:, None] * t), axis=1)
            z = np.pad(z, ((0, 0), (1, 0)))
            i = first[:, None] + steps * w
            a, b = np.clip(i, 0, m), np.clip(i + w, 0, m)
            return np.moveaxis(np.abs(z[:, b] - z[:, a]) ** 2, 0, -1)

        def fit(offs, first):
            best = (-1.0, 0.0, 0)
            for off in offs:
                e = energy(off, first, at)
                s = (e * want).sum((1, 2)) / np.maximum(e.sum((1, 2)), 1e-9)
                j = int(s.argmax())
                if s[j] > best[0]:
                    best = (float(s[j]), float(off), int(first[j]))
            return best
        i0, near = int(round((start + shape.lead) * fs)), int(0.25 * fs)
        _, off, first = fit(np.arange(-0.6, 0.61, 0.15) * gap, np.arange(i0 - near, i0 + near + 1, 3))
        _, off, first = fit(off + np.arange(-0.1, 0.11, 0.05) * gap, np.arange(first - 3, first + 4))
        e = energy(off, np.array([first]), np.arange(shape.steps))[0]
        if not e.any():
            return None
        right = int(want[np.arange(len(at)), e[at].argmax(1)].sum())
        db = 10 * np.log10(np.maximum(e / (self.noise * shape.step / self.n), 1e-3))
        return {"db": np.clip(np.round(db), 0, 99).astype(np.uint8), "hz": round(hz + off, 1),
                "start": round(first / fs - shape.lead, 3), "sync": right, "of": len(at)}


class ToneMaps:
    """The latest messages' maps, by slot, band and message."""

    def __init__(self, proto: str, keep: int = KEEP):
        self.shape, self.keep = SHAPES[proto], keep
        self.maps: OrderedDict = OrderedDict()
        self.lock = threading.Lock()

    def add(self, t0: float, band: str, audio: np.ndarray, rows: List[dict], tx_start: float):
        """The messages of one slot; their dt is from tx_start seconds into it."""
        slot = Slot(audio, self.shape.quiet)
        for r in rows:
            got = slot.tones(self.shape, r["hz"], r["dt"] + tx_start, r.get("drift", 0))
            if got:
                with self.lock:
                    self.maps[(round(t0, 1), band, r["msg"])] = got
                    while len(self.maps) > self.keep:
                        self.maps.popitem(last=False)

    def get(self, t0: float, band: str, msg: str) -> Optional[dict]:
        with self.lock:
            m = self.maps.get((round(t0, 1), band, msg))
        s = self.shape
        return m and {**m, "db": m["db"].tolist(), "step_sec": s.step / RATE, "gap_hz": round(RATE / s.step, 2),
                      "syncs": [[a, len(v)] for a, v in s.sync]}

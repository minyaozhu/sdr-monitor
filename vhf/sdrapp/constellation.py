# SPDX-License-Identifier: GPL-3.0-or-later
"""A signal as a picture of dots, for Explore (iqscope.py): the symbols of P25, or the plain IQ of anything.

symbols(): a point is a symbol times the conjugate of the one before: its angle is the phase change that carries two bits (+45 deg 00,
+135 deg 01, -45 deg 10, -135 deg 11), its distance from the middle the strength."""

import math

import numpy as np

EVERY = 0.5                   # seconds between pictures
SPAN = 0.4                    # seconds of signal in each
POINTS = 600                  # at most, evenly picked
LOCK_DEG = 20.0               # a spread under this is a signal; noise alone gives about 26 (even over +-45)


def symbols(d: np.ndarray, sps: int, symbol_rate: int):
    """d: each sample times the conjugate of the one a symbol earlier. Finds the sampling moment with the tightest angles and
    turns the tuning error out. Returns (points, spread in degrees, tuning error in Hz), or None without a signal. The error is
    known only within +-symbol_rate / 8: a quarter turn more looks the same."""
    best = None
    for k in range(sps):
        s = d[k::sps]
        a = np.abs(s)
        s = s[a > 0]
        if len(s) < 50:
            return None
        u4 = -(s / np.abs(s)) ** 4                       # the four phase changes fall together on 1
        turn = float(np.angle(u4.mean())) / 4
        err = np.angle(u4 * np.exp(-4j * turn)) / 4
        spread = math.degrees(float(np.sqrt(np.mean(err ** 2))))
        if best is None or spread < best[1]:
            best = (s * np.exp(-1j * turn), spread, turn * symbol_rate / (2 * math.pi))
    return best


def dots(z) -> list:
    """At most POINTS of them, with a mean distance of 1 from the middle."""
    z = z[np.linspace(0, len(z) - 1, min(POINTS, len(z))).astype(int)] / np.mean(np.abs(z))
    return np.round(np.column_stack([z.real, z.imag]), 2).tolist()


def describe(got, rate: int, now: float) -> dict:
    """symbols()'s answer as the page takes it."""
    out = {"view": "symbols", "t": round(now, 2), "rate": rate, "locked": False, "points": []}
    if got:
        z, spread, hz = got
        out.update(locked=spread < LOCK_DEG, spread_deg=round(spread, 1), error_hz=round(hz), points=dots(z))
    return out


def raw(z: np.ndarray, fs: int, now: float) -> dict:
    """The samples themselves. The strongest line (a carrier) is brought to rest pointing right, or tuning error would smear
    every shape into a disc. varies: the strength's spread over its mean, 0.52 for noise alone. shape: "dot" a bare carrier, "ring"
    constant strength (FM), "line" a carrier whose strength changes (AM), "cloud" anything else."""
    out = {"view": "iq", "t": round(now, 2), "points": []}
    a = np.abs(z)
    if len(z) < 256 or not a.mean() > 0:
        return out
    n, t = 4 * len(z), np.arange(len(z)) / fs
    hz = float(np.fft.fftfreq(n, 1 / fs)[np.argmax(np.abs(np.fft.fft(z * np.hanning(len(z)), n)))])
    z = z * np.exp(-2j * np.pi * hz * t)
    h = len(z) // 2                                         # what the FFT's step leaves: the turn from one half to the other
    more = float(np.angle(z[h:2 * h].mean() * np.conj(z[:h].mean()))) / (2 * np.pi * h / fs)
    z = z * np.exp(-2j * np.pi * more * t)
    z = z * np.exp(-1j * np.angle(z.mean()))
    varies, carrier = float(a.std() / a.mean()), float(abs(z.mean()) ** 2 / np.mean(a ** 2))
    shape = "dot" if carrier > 0.9 and varies < 0.25 else "ring" if varies < 0.3 else \
        "line" if carrier > 0.4 and z.imag.var() < 0.4 * z.real.var() else "cloud"
    out.update(shape=shape, varies=round(varies, 3), points=dots(z))
    if carrier > 0.4:
        out["offset_hz"] = round(hz + more)
    return out

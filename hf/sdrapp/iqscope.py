# SPDX-License-Identifier: GPL-3.0-or-later
"""Explore's signal picture on HF: the plain IQ of whatever is tuned, as dots, from an IQ channel of the page's own. Nothing is retuned:
the RX888 has all of HF at once. (The B210's, with P25's symbols too, is vhf/sdrapp/iqscope.py.)

Page -> {"hz", "edges"} (hz null: nothing; edges: what is heard, Hz from hz, so one sideband only for SSB). Back: a picture twice a
second with "hz", "view" and "live"; without "live", once.
"""
import asyncio
import logging
import secrets
import time

import numpy as np

from .addr import maddr
from .zoom import reaches

log = logging.getLogger(__name__)
FS = 48000
EDGE_MAX, WIDTH_MIN = 20e3, 100.0
POINTS = 600                    # at most, evenly picked
EVERY = 0.5                     # seconds between pictures
RAW_SEC = 0.1                   # of signal in each: longer and tuning drift shows
GROUP = "sdrmon-hf-iqscope.local"
SETTLE_SEC = 0.15               # after opening or retuning: what comes first may still be from before
F32 = 4                         # radiod's encoding: 32-bit float, little-endian
LIFETIME, KEEP_SEC = 1500, 10   # frames of 20 ms: radiod drops the channel 30 s after a page that just vanished


def dots(z) -> list:
    """At most POINTS of them, with a mean distance of 1 from the middle."""
    z = z[np.linspace(0, len(z) - 1, min(POINTS, len(z))).astype(int)] / np.mean(np.abs(z))
    return np.round(np.column_stack([z.real, z.imag]), 2).tolist()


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


class Tap:
    """One IQ channel that follows what the page wants: (hz, low edge, high edge)."""
    def __init__(self, radio, rtp):
        self.radio, self.rtp = radio, rtp
        self.ssrc, self.want, self.since, self.kept = None, None, 0.0, 0.0
        self.parts, self.n = [], 0

    def _on_packet(self, pcm, ts, seq):
        if time.monotonic() - self.since < SETTLE_SEC:
            return
        x = np.frombuffer(pcm, "<i2").byteswap().tobytes()        # the hub swaps bytes for 16-bit audio: back again
        x = np.frombuffer(x[:len(x) // 8 * 8], "<c8")
        self.parts.append(x)
        self.n += len(x)
        while self.n - len(self.parts[0]) >= RAW_SEC * FS:
            self.n -= len(self.parts.pop(0))

    async def _close(self):
        ssrc, self.ssrc, self.want = self.ssrc, None, None
        self.rtp.unsubscribe(ssrc, self._on_packet)
        try:
            await asyncio.to_thread(self.radio.ctl.remove_channel, ssrc)
        except Exception as e:
            log.warning("signal picture's channel: %s", e)

    async def tune(self, want):
        if want == self.want and (want is None or time.monotonic() - self.kept < KEEP_SEC):
            return
        ctl, moved = self.radio.ctl, want != self.want
        if self.ssrc is not None and (want is None or want[1:] != self.want[1:]):
            await self._close()                                     # another width: a channel of its own
        if want is not None:
            hz, lo, hi = want
            if self.ssrc is None:
                group = await asyncio.to_thread(maddr, GROUP)
                await self.rtp.join(group)
                self.ssrc, self.want = secrets.randbelow(0x7FFFFFFF - 1000) + 1000, want
                self.rtp.subscribe(self.ssrc, self._on_packet)
                await asyncio.to_thread(ctl.create_channel, frequency_hz=hz, preset="iq", sample_rate=FS, destination=group,
                                        ssrc=self.ssrc, lifetime=LIFETIME, encoding=F32, low_edge=lo, high_edge=hi)
            else:
                self.want = want
                if moved:
                    await asyncio.to_thread(ctl.set_frequency, self.ssrc, hz)
                await asyncio.to_thread(ctl.set_channel_lifetime, self.ssrc, LIFETIME)
        self.kept = time.monotonic()
        if moved:
            self.since, self.parts, self.n = self.kept, [], 0

    def take(self):
        """The last RAW_SEC, once there is that much."""
        if self.n < RAW_SEC * FS:
            return None
        x, self.parts, self.n = np.concatenate(self.parts), [], 0
        return x[-int(RAW_SEC * FS):]


def wanted(d):
    """(hz, low edge, high edge) or None."""
    hz, e = (d.get("hz"), d.get("edges")) if isinstance(d, dict) else (None, None)
    if not isinstance(hz, (int, float)) or not 1e4 < hz < 1e8:
        return None
    if not (isinstance(e, list) and len(e) == 2 and all(isinstance(x, (int, float)) and abs(x) < 1e9 for x in e) and e[1] > e[0]):
        return None
    lo, hi = (min(EDGE_MAX, max(-EDGE_MAX, float(x))) for x in e)
    return (float(hz), lo, hi) if hi - lo >= WIDTH_MIN else None


async def serve(ws, radio, rtp):
    """One page, until it leaves."""
    tap, want, said = Tap(radio, rtp), None, None

    async def reader():
        nonlocal want
        while True:
            want = wanted(await ws.receive_json())
    task = asyncio.create_task(reader())
    try:
        last = 0.0
        while not task.done():
            now = want
            hz, lo, hi = now or (None, 0, 0)
            live = hz is not None and reaches(radio, hz + lo, hz + hi)
            await tap.tune(now if live else None)
            if said != (now, live):
                said = (now, live)
                await ws.send_json({"hz": hz, "view": "iq", "live": live, "points": []})
            if live and time.monotonic() - last >= EVERY and (x := tap.take()) is not None:
                last = time.monotonic()
                pic = await asyncio.to_thread(raw, np.nan_to_num(x), FS, time.time())
                if now == want:
                    await ws.send_json({"hz": hz, "live": True, **pic})
            await asyncio.sleep(0.05)
        task.result()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await tap.tune(None)

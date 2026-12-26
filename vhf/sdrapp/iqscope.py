# SPDX-License-Identifier: GPL-3.0-or-later
"""Explore's signal picture: whatever is tuned on the B210, as dots, from an IQ channel of the page's own.

It never moves the tuner. Two views (constellation.py): "symbols" for P25, where P25's decoder (p25.py) isn't needed and of both symbol
rates the one with the tighter arms is shown (4800 a second for control channels and Phase 1 voice, 6000 for Phase 2 voice); and
"iq", the samples themselves as wide as the page listens, for anything.

Page -> {"hz", "view", "half"} (hz null: nothing; half: the raw view's width to each side, Hz). Back: a picture twice a second
with "hz", "view" and "live"; without "live", once.
"""
import asyncio
import logging
import secrets
import time

import numpy as np
from scipy.signal import lfilter

from .addr import maddr
from .constellation import EVERY, SPAN, describe, raw, symbols
from .p25 import rrc_taps
from .zoom import reaches

log = logging.getLogger(__name__)
FS, FS_WIDE = 48000, 240000     # wide: broadcast FM
HALF_HZ = 12e3                  # the symbols' filter
HALF_MIN, HALF_NARROW, HALF_MAX = 1.5e3, 20e3, 110e3
RAW_SEC = 0.1                   # of signal in a raw picture: longer and tuning drift shows
RATES = (4800, 6000)
TAPS = {r: rrc_taps(FS // r) for r in RATES}
GROUP = "b210-iqscope.local"
SETTLE_SEC = 0.15               # after opening or retuning: what comes first may still be from before
F32 = 4                         # radiod's encoding: 32-bit float, little-endian
LIFETIME, KEEP_SEC = 1500, 10   # frames of 20 ms: radiod drops the channel 30 s after a page that just vanished


def picture(iq: np.ndarray, now: float) -> dict:
    iq, best, rate = np.nan_to_num(iq), None, RATES[0]
    for r in RATES:
        sps, taps = FS // r, TAPS[r]
        y = lfilter(taps, 1, iq)[len(taps):]
        got = symbols(y[sps:] * np.conj(y[:-sps]), sps, r)
        if got and (best is None or got[1] < best[1]):
            best, rate = got, r
    return describe(best, rate, now)


class Tap:
    """One IQ channel that follows what the page wants: (hz, view, half)."""
    def __init__(self, radio, rtp):
        self.radio, self.rtp = radio, rtp
        self.ssrc, self.want, self.since, self.kept = None, None, 0.0, 0.0
        self.fs = FS
        self.parts, self.n = [], 0

    def _on_packet(self, pcm, ts, seq):
        if time.monotonic() - self.since < SETTLE_SEC:
            return
        x = np.frombuffer(pcm, "<i2").byteswap().tobytes()        # the hub swaps bytes for 16-bit audio: back again
        x = np.frombuffer(x[:len(x) // 8 * 8], "<c8")
        self.parts.append(x)
        self.n += len(x)
        while self.n - len(self.parts[0]) >= SPAN * self.fs:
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
        if self.ssrc is not None and (want is None or want[2] != self.want[2]):
            await self._close()                                     # another width: a channel of its own
        if want is not None:
            hz, _, half = want
            if self.ssrc is None:
                group = await asyncio.to_thread(maddr, GROUP)
                await self.rtp.join(group)
                self.ssrc, self.want = secrets.randbelow(0x7FFFFFFF - 1000) + 1000, want
                self.fs = FS if half <= HALF_NARROW else FS_WIDE
                self.rtp.subscribe(self.ssrc, self._on_packet)
                await asyncio.to_thread(ctl.create_channel, frequency_hz=self.radio.vhf.to_if(hz), preset="iq", sample_rate=self.fs,
                                        destination=group, ssrc=self.ssrc, lifetime=LIFETIME, encoding=F32, low_edge=-half, high_edge=half)
            else:
                self.want = want
                if moved:
                    await asyncio.to_thread(ctl.set_frequency, self.ssrc, self.radio.vhf.to_if(hz))
                await asyncio.to_thread(ctl.set_channel_lifetime, self.ssrc, LIFETIME)
        self.kept = time.monotonic()
        if moved:
            self.since, self.parts, self.n = self.kept, [], 0

    def take(self):
        """The last SPAN seconds, once there are that many."""
        if self.n < SPAN * self.fs:
            return None
        x, self.parts, self.n = np.concatenate(self.parts), [], 0
        return x


def wanted(d):
    """(hz, view, half) or None."""
    hz = d.get("hz") if isinstance(d, dict) else None
    if not isinstance(hz, (int, float)) or not 1e6 < hz < 1e10:
        return None
    if d.get("view") != "iq":
        return float(hz), "symbols", HALF_HZ
    half = d.get("half")
    return float(hz), "iq", min(HALF_MAX, max(HALF_MIN, float(half))) if isinstance(half, (int, float)) and half > 0 else HALF_HZ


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
            hz, view, half = now or (None, None, 0)
            live = hz is not None and reaches(radio, hz - half, hz + half)
            await tap.tune(now if live else None)
            if said != (now, live):
                said = (now, live)
                await ws.send_json({"hz": hz, "view": view, "live": live, "locked": False, "points": []})
            if live and time.monotonic() - last >= EVERY and (x := tap.take()) is not None:
                last = time.monotonic()
                if view == "iq":
                    pic = await asyncio.to_thread(raw, np.nan_to_num(x[-int(RAW_SEC * tap.fs):]), tap.fs, time.time())
                else:
                    pic = await asyncio.to_thread(picture, x, time.time())
                if now == want:
                    await ws.send_json({"hz": hz, "live": True, **pic})
            await asyncio.sleep(0.05)
        task.result()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await tap.tune(None)

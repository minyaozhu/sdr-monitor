# SPDX-License-Identifier: GPL-3.0-or-later
"""The Explore tab's spectrum: one page's view, at whatever zoom, live from a spectrum channel of its own.

Both radios: any range the receiver has in front of it, which is all of HF, or on VHF the tuner's window. It never moves
the tuner; a view the tuner has left is said to be not live, and comes back by itself when the tuner does. Measured on
the B210 (Dec 2026): 10 frames a second at every width from 51 MHz to 2 kHz.

Page -> {"lo", "hi"} (Hz). Back: {"live", "lo", "hi"} when that changes, and frames as panels.py's.
"""
import asyncio
import logging
import time
from typing import Optional

import numpy as np

from .config import CONFIG
from .fftsize import fit
from .panels import frame_bytes
from .spectrum import LIVE_VHF_SPAN, LeasedSpectrumStream

log = logging.getLogger(__name__)
BINS = 2048
MIN_SPAN_HZ = 2e3
STALL_SEC = 3.0                 # no frame for this long: open the channel again (radiod restarted)
FEED = 1                        # the frames' feed id; one view per socket


def reaches(radio, lo: float, hi: float) -> bool:
    """Does the receiver have all of [lo, hi] in front of it now?"""
    if radio.band == "vhf":
        return not radio.vhf_paused and radio.vhf.in_window(lo) and radio.vhf.in_window(hi)
    return 0 <= lo and hi <= CONFIG.max_freq_hz


def blank(db) -> bool:
    """radiod's first frame after a change, before it has any signal: one value in every bin."""
    return float(db.min()) == float(db.max())


def view(d) -> tuple:
    lo, hi = float(d["lo"]), float(d["hi"])
    if not 0 <= lo < hi < 1e10:                 # also refuses NaN
        raise ValueError("a view is lo < hi, in Hz")
    if hi - lo < MIN_SPAN_HZ:
        lo = max(0.0, (lo + hi - MIN_SPAN_HZ) / 2)
        hi = lo + MIN_SPAN_HZ
    return lo, hi


class View:
    """One spectrum channel that follows what the page looks at."""
    def __init__(self, radio):
        self.radio, self.loop = radio, asyncio.get_running_loop()
        self.q: asyncio.Queue = asyncio.Queue(maxsize=8)
        self.stream, self.open_for, self.center, self.bin, self.got = None, None, None, 0.0, 0.0

    def rate(self) -> tuple:
        """The receiver's sample rate, and on HF the top of its range."""
        if self.radio.band == "vhf":
            return LIVE_VHF_SPAN / 0.92, None
        return 2 * CONFIG.max_freq_hz, CONFIG.max_freq_hz

    def _on_spectrum(self, st):
        db = st.spectrum.bin_power_db
        if db is not None and len(db):
            self.loop.call_soon_threadsafe(self._put, st.frequency, np.asarray(db, np.float32))

    def _put(self, center, db):
        if self.center is None or abs(center - self.center) > 1 or len(db) != BINS or blank(db):
            return                              # from before the view changed
        self.got = time.monotonic()
        if not self.q.full():                   # a slow page: drop rather than fall behind
            self.q.put_nowait(frame_bytes(FEED, center - BINS // 2 * self.bin, self.bin, db, time.time()))

    async def show(self, want: Optional[tuple]):
        """Bring the channel to [lo, hi], or close it (None)."""
        stalled = self.stream and time.monotonic() - self.got > STALL_SEC
        if want == self.open_for and not stalled:
            return
        was, self.open_for = self.open_for, want
        self.center = None                      # nothing counts until the channel is where it should be
        while not self.q.empty():
            self.q.get_nowait()
        if self.stream and (want is None or stalled or abs((was[1] - was[0]) - (want[1] - want[0])) > 1e-3):
            s, self.stream = self.stream, None
            await asyncio.to_thread(s.stop)
        if want is None:
            return
        lo, hi = want
        center, bin_hz = fit(lo, hi, BINS, *self.rate())
        if not self.stream:
            self.bin = bin_hz                   # a pan keeps the channel, and so its bins
        self.center = center
        self.got = time.monotonic()
        if self.stream:
            await asyncio.to_thread(self.stream.set_frequency, self.center)
        else:
            self.stream = LeasedSpectrumStream(control=self.radio.ctl, frequency_hz=self.center, bin_count=BINS,
                                               resolution_bw=self.bin, on_spectrum=self._on_spectrum)
            await asyncio.to_thread(self.stream.start)

    async def close(self):
        await self.show(None)


async def serve(ws, radio):
    """One page, until it leaves."""
    v, want, said = View(radio), None, None

    async def reader():
        nonlocal want
        while True:
            d = await ws.receive_json()
            try:
                want = view(d)
            except (KeyError, TypeError, ValueError):
                pass                            # keep the view it had
    task = asyncio.create_task(reader())
    try:
        while not task.done():
            now = want
            live = now is not None and reaches(radio, *now)
            await v.show(now if live else None)
            if now is not None and said != (live, now):
                said = (live, now)
                await ws.send_json({"live": live, "lo": now[0], "hi": now[1]})
            try:
                await ws.send_bytes(await asyncio.wait_for(v.q.get(), 0.05))
            except asyncio.TimeoutError:
                pass
        task.result()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await v.close()


# -- what exactly is there: a survey's cell is up to 100 kHz wide -------------------------------------------
def measure(db, first_hz: float, bin_hz: float, near_hz: float, reach_hz: float) -> Optional[dict]:
    """The strongest signal within reach_hz of near_hz in an averaged spectrum: its edges, middle and strongest point,
    or None when nothing there stands 6 dB above the floor."""
    p = 10 ** (np.asarray(db, np.float64) / 10)
    n = len(p)
    f = first_hz + np.arange(n) * bin_hz
    k = max(1, n // 100) | 1                    # smoothed over about 1% of the view: speech is a comb of lines
    s = 10 * np.log10(np.convolve(np.pad(p, k // 2, mode="edge"), np.ones(k) / k, "valid") + 1e-30)
    floor = float(np.percentile(s, 30))
    here = np.flatnonzero(np.abs(f - near_hz) <= reach_hz)
    if not len(here):
        return None
    i = int(here[np.argmax(s[here])])
    if s[i] - floor < 6:
        return None
    on = s >= max(floor + 5, s[i] - 20)
    gap = max(1, n // 50)                       # a dip this short is still the same signal
    a = b = i
    for j in range(i, -1, -1):
        if on[j]:
            a = j
        elif a - j > gap:
            break
    for j in range(i, n):
        if on[j]:
            b = j
        elif j - b > gap:
            break
    top = a + int(np.argmax(p[a:b + 1]))
    return {"lo_hz": float(f[a]), "hi_hz": float(f[b]), "center_hz": float((f[a] + f[b]) / 2), "peak_hz": float(f[top]),
            "width_hz": float((b - a + 1) * bin_hz), "snr_db": round(float(s[i] - floor), 1)}


async def find(radio, near_hz: float, reach_hz: float, span_hz: float, secs: float = 0.8) -> Optional[dict]:
    """measure() over a short live look at span_hz around near_hz. ValueError if the receiver isn't there."""
    want = view({"lo": max(0.0, near_hz - span_hz / 2), "hi": near_hz + span_hz / 2})
    if not reaches(radio, *want):
        raise ValueError("the receiver isn't on that frequency now")
    v, acc, n = View(radio), 0.0, 0
    try:
        await v.show(want)
        end = time.monotonic() + secs
        while time.monotonic() < end:
            try:
                fr = await asyncio.wait_for(v.q.get(), max(0.01, end - time.monotonic()))
            except asyncio.TimeoutError:
                break
            acc, n = acc + 10 ** (np.frombuffer(fr, "<f4", offset=28).astype(np.float64) / 10), n + 1
    finally:
        await v.close()
    if not n:
        raise ValueError("no spectrum came back; try again")
    bin_hz = (want[1] - want[0]) / BINS
    return measure(10 * np.log10(acc / n + 1e-30), (want[0] + want[1]) / 2 - BINS // 2 * bin_hz, bin_hz, near_hz, reach_hz)

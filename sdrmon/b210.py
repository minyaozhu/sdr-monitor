# SPDX-License-Identifier: GPL-3.0-or-later
"""The USRP B210: runs this project's radiod, moves its tuner, and serves its spectrum and audio channels.

There is one tuner, seen by every open page. It moves only to reach a station outside the window it covers.
"""
import asyncio
import contextlib
import logging
import math
import os
import secrets
import signal
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path

import numpy as np
from ka9q import RadiodControl, SpectrumStream
from ka9q.control import CMD, encode_double, encode_eol, encode_float, encode_int
from ka9q.types import StatusType

from .addr import maddr
from .rtp import RtpHub
from .wire import panel_frame

log = logging.getLogger(__name__)
ROOT = Path(__file__).resolve().parent.parent
STATE = ROOT / "radiod" / "state"
IFACE = "127.0.0.1"
LOW, HIGH = 50e6, 6000e6          # what UHD reports for this board
USABLE = 0.92                     # of the sample rate; radiod itself stops at 0.94
TILES, BINS = 3, 2048             # the window in three spectrum channels: 3.6 kHz bins, each in one UDP packet
FEED = 0                          # the feed id rx888-radio's page expects for the VHF tuner
HISTORY = 40                      # tuner positions whose last picture is kept
# Bands that fit in the window: tuning into one shows all of it. Centres avoid the channels themselves (DC spike).
BANDS = [(87e6, 109e6, 98e6), (117.5e6, 137.5e6, 127.49e6), (143e6, 149e6, 146.0025e6), (150e6, 172e6, 161.003e6),
         (430e6, 450e6, 440.003e6), (455e6, 475e6, 465.003e6), (904e6, 926e6, 915.003e6)]
GAIN = (0.0, 76.0)
LIFETIME, RENEW, END = 1500, 10.0, 50       # radiod frames (20 ms): 30 s unless renewed; END deletes a channel
STALL = 6.0
# mode -> radiod preset, sample rate, audio half-width (Hz) used to keep a channel inside the window
MODES = {"am": ("am", 12000, 5e3), "usb": ("usb", 12000, 3e3), "lsb": ("lsb", 12000, 3e3),
         "cwu": ("cwu", 12000, 1e3), "nfm": ("nfm", 24000, 8e3), "wfm": ("wfm", 48000, 110e3)}


def snr_db(d: dict):
    """Signal over noise from radiod's status: baseband power against noise density over the filter's width."""
    p, n0, lo, hi = (d.get(k) for k in ("baseband_power", "noise_density", "low_edge", "high_edge"))
    if None in (p, n0, lo, hi) or hi <= lo or not math.isfinite(p) or not math.isfinite(n0):
        return None
    return 10 * math.log10(max(10 ** ((p - n0 - 10 * math.log10(hi - lo)) / 10) - 1, 1e-3))


class Stream(SpectrumStream):
    """A spectrum channel that first puts the tuner where asked, and that radiod deletes if we vanish."""

    def __init__(self, *a, tuner_hz=None, **kw):
        super().__init__(*a, **kw)
        self.tuner_hz, self.renewed = tuner_hz, 0.0

    def _send_spectrum_command(self):
        super()._send_spectrum_command()
        if self.tuner_hz:
            command(self._control, self._ssrc, StatusType.FIRST_LO_FREQUENCY, self.tuner_hz, encode_double)
            self.tuner_hz = None
        if time.monotonic() - self.renewed > RENEW:
            self.renewed = time.monotonic()
            self._control.set_channel_lifetime(self._ssrc, LIFETIME)

    def stop(self):
        ssrc, running = self._ssrc, self._running
        super().stop()
        if running and ssrc is not None:
            with contextlib.suppress(Exception):
                self._control.set_channel_lifetime(ssrc, END)


def command(ctl, ssrc, tag, value, encode):
    buf = bytearray([CMD])
    encode(buf, tag, value)
    encode_int(buf, StatusType.OUTPUT_SSRC, ssrc)
    encode_int(buf, StatusType.COMMAND_TAG, secrets.randbits(31))
    encode_eol(buf)
    ctl.send_command(buf)


@dataclass
class Channel:
    """The fields rx888-radio's page reads."""
    ssrc: int
    freq_hz: float
    mode: str
    label: str = "main"
    kind: str = "listen"
    band: str = "vhf"
    parked: bool = True             # not in radiod: outside the tuner's window, or radiod is down
    filter_hz: tuple = None
    stereo: bool = False
    power_db: float = None
    snr_db: float = None
    renewed: float = field(default=0.0, repr=False)

    def to_dict(self):
        return asdict(self)


def tuner_for(freq, half_window):
    """Where to put the tuner to hear freq: the middle of its band if that shows it, else on it (a little beside,
    clear of the DC spike)."""
    for lo, hi, mid in BANDS:
        if lo <= freq <= hi and hi - lo <= 2 * half_window and abs(freq - mid) + 0.15e6 <= half_window:
            return mid
    return freq + 0.5e6


class B210:
    def __init__(self, conf="b210", status="b210-status.local"):
        self.conf, self.status_name = conf, status
        self.pcm = maddr(status.replace("-status", "-pcm"))
        self.center = 98e6              # where the tuner is
        self.rate = None                # sample rate, once radiod has said
        self.gain = self.level = None
        self.ok, self.error = False, "Starting the B210…"
        self.clients, self.channels = set(), {}
        self.history, self.tiles = {}, {}     # tuner kHz -> its last frame; tile -> its newest bins
        self.ctl = self.proc = self.adopted = None
        self.streams = []
        self.hub = RtpHub(IFACE, 5004)
        self.lock = asyncio.Lock()      # one change to the tuner or the spectrum channel at a time
        self.got = 0.0
        self.tasks = []

    # -- state for the page ---------------------------------------------------------------------------
    @property
    def window(self):
        half = USABLE * (self.rate or 24e6) / 2
        return self.center - half, self.center + half

    def info(self):
        """The page's "vhf" tuner."""
        w = self.window
        return {"id": FEED, "center_hz": self.center, "span_hz": w[1] - w[0], "gain_db": self.gain}

    def health(self):
        return {"ok": self.ok, "error": self.error, "samprate": self.rate, "if_power_db": self.level,
                "rf_gain_db": self.gain}

    # -- radiod ---------------------------------------------------------------------------------------
    async def start(self):
        self.loop = asyncio.get_running_loop()
        await self.hub.join(self.pcm)
        self.tasks = [asyncio.create_task(self._supervise()), asyncio.create_task(self._tick())]

    async def stop(self):
        for t in self.tasks:
            t.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        await self._down("The B210 was stopped.")
        await self._kill()
        self.hub.close()

    async def _running_already(self):
        """radiod left running by scripts/run_radiod.sh, or by a server that crashed: use it, there is one B210."""
        p = await asyncio.create_subprocess_exec("pgrep", "-f", f"src/radiod state/{self.conf}.conf",
                                                 stdout=asyncio.subprocess.PIPE)
        out, _ = await p.communicate()
        return int(out.split()[0]) if out.split() else None

    @staticmethod
    def _alive(pid):
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False

    async def _kill(self):
        p, self.proc = self.proc, None
        if p and p.returncode is None:
            p.send_signal(signal.SIGINT)
            try:
                await asyncio.wait_for(p.wait(), 8)
            except asyncio.TimeoutError:
                p.kill()
                await p.wait()
        if p:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(p.pid, signal.SIGTERM)        # radiod leaves its dns-sd helpers running

    def _why(self):
        try:
            lines = (STATE / f"{self.conf}.log").read_text(errors="replace").splitlines()
        except OSError:
            lines = []
        text = "\n".join(lines)
        if "fx3 is in state 5" in text:
            return "The B210 has the wrong FPGA image. Run ./setup.sh to fetch the right one."
        if "No devices found" in text or "no match" in text.lower() or "SoapySDRDevice_make" in text:
            return "The B210 isn't connected. Plug it in and it will start by itself."
        bad = [x for x in lines if "error" in x.lower() or "SoapySDR readStream" in x]
        return f"radiod stopped: {bad[-1][:160]}" if bad else "The B210's radiod stopped. Trying again."

    async def _supervise(self):
        while True:
            try:
                await self._run_once()
            except asyncio.CancelledError:
                raise
            except Exception as e:
                log.exception("b210")
                self.error = f"B210: {e}"
            await self._down(self.error)
            await self._kill()
            await asyncio.sleep(5)

    async def _run_once(self):
        STATE.mkdir(exist_ok=True)
        self.adopted = await self._running_already()
        if not self.adopted:
            with open(STATE / f"{self.conf}.log", "wb") as f:
                # its own session: Ctrl-C reaches only this server, which then stops radiod in order
                self.proc = await asyncio.create_subprocess_exec(
                    str(ROOT / "scripts" / "run_radiod.sh"), self.conf, stdout=f, stderr=f, start_new_session=True)
            for _ in range(240):
                # "SoapySDR running" comes only with the first channel; this comes when radiod takes commands
                if "demodulators started" in (STATE / f"{self.conf}.log").read_text(errors="replace"):
                    break
                if self.proc.returncode is not None:
                    self.error = self._why()
                    return
                await asyncio.sleep(0.25)
            else:
                self.error = "The B210 took over a minute to start. Trying again."
                return
        await asyncio.sleep(0.5)
        self.ctl = await asyncio.to_thread(RadiodControl, maddr(self.status_name), client_id="sdrmon", interface=IFACE)
        async with self.lock:
            await self._open_streams(self.center)
            for ch in list(self.channels.values()):
                await self._place(ch)
        stalls = 0
        while True:
            await asyncio.sleep(0.5)
            if self.proc and self.proc.returncode is not None:
                self.error = self._why()
                return
            if self.adopted and not self._alive(self.adopted):
                self.error = "The B210's radiod stopped. Starting it again."
                return
            if time.monotonic() - self.got < STALL:
                stalls = 0
                continue
            stalls += 1
            self.ok, self.error = False, "The B210 stopped sending spectrum. Trying again."
            if stalls > 3:
                self.error = "The B210 stopped sending spectrum. Restarting it."
                return
            async with self.lock:
                await self._open_streams(self.center)

    async def _down(self, why):
        self.ok, self.error = False, why
        for ch in self.channels.values():
            ch.parked, ch.power_db, ch.snr_db = True, None, None
        async with self.lock:
            await self._close_streams()
        ctl, self.ctl = self.ctl, None
        if ctl:
            await asyncio.to_thread(ctl.close)

    # -- spectrum -------------------------------------------------------------------------------------
    async def _close_streams(self):
        old, self.streams, self.tiles = self.streams, [], {}
        await asyncio.gather(*(asyncio.to_thread(s.stop) for s in old))

    async def _open_streams(self, tuner_hz):
        """Spectrum over the whole window, with the tuner at tuner_hz."""
        # The old streams go first: their polls name the old frequencies, which would pull the tuner back.
        await self._close_streams()
        self.center, self.got = tuner_hz, time.monotonic()
        w = self.window
        bin_hz = (w[1] - w[0]) / (TILES * BINS)
        for i in range(TILES):
            s = Stream(self.ctl, tuner_hz + (i - (TILES - 1) / 2) * BINS * bin_hz, BINS, bin_hz, tuner_hz=tuner_hz)
            s._on_spectrum = lambda st, s=s, i=i: self.loop.call_soon_threadsafe(self._tile, s, i, st)
            self.streams.append(s)
            await asyncio.to_thread(s.start)

    def _tile(self, s, i, st):
        db = st.spectrum.bin_power_db
        if s not in self.streams or db is None or len(db) != BINS or st.frequency is None \
                or abs(st.frequency - s._frequency_hz) > s._resolution_bw:
            return
        fe = st.frontend
        if fe.first_lo is None or abs(fe.first_lo - self.center) > 1e3:
            return                      # not there yet
        rate, self.rate = self.rate, fe.input_samprate or self.rate
        self.gain, self.level = fe.rf_gain, fe.if_power
        if rate and self.rate != rate:
            log.warning("B210 sample rate %s", self.rate)
        self.got = time.monotonic()
        self.ok, self.error = True, None
        if not np.isfinite(db).any():
            return                      # the first frame after a retune can be empty
        self.tiles[i] = np.nan_to_num(np.asarray(db, np.float32), neginf=-200.0)
        if len(self.tiles) < TILES:
            return
        bins, self.tiles = np.concatenate([self.tiles[k] for k in range(TILES)]), {}
        first = self.center - len(bins) / 2 * s._resolution_bw
        frame = panel_frame(FEED, first, s._resolution_bw, bins, time.time())
        key = round(self.center / 1e3)
        self.history.pop(key, None)
        self.history[key] = frame
        if len(self.history) > HISTORY:
            del self.history[next(iter(self.history))]
        for c in list(self.clients):
            c.put(frame)

    async def set_gain(self, db):
        db = min(max(float(db), GAIN[0]), GAIN[1])
        if not self.ok or not self.streams or not math.isfinite(db):
            raise ValueError(self.error or "The B210 isn't ready.")
        await asyncio.to_thread(command, self.ctl, self.streams[0]._ssrc, StatusType.RF_GAIN, db, encode_float)

    # -- channels -------------------------------------------------------------------------------------
    def audible(self, freq, mode):
        w, half = self.window, MODES[mode][2]
        return w[0] <= freq - half and freq + half <= w[1]

    @staticmethod
    def _check(freq, mode):
        if mode not in MODES:
            raise ValueError(f"the B210 has no {mode} mode here")
        if not (math.isfinite(freq) and LOW + 0.2e6 <= freq <= HIGH - 0.2e6):
            raise ValueError("that is outside the B210's 50 MHz to 6 GHz")

    async def create(self, freq, mode):
        freq = float(freq)
        self._check(freq, mode)
        ch = Channel(secrets.randbelow(0x7FFFFFFF - 1000) + 1000, freq, mode)
        self.channels[ch.ssrc] = ch
        async with self.lock:
            await self._place(ch)
        return ch

    async def tune(self, ch, freq=None, mode=None, filter_hz=..., stereo=None):
        f, m = float(ch.freq_hz if freq is None else freq), mode or ch.mode
        self._check(f, m)
        async with self.lock:
            moved, changed = f != ch.freq_hz, m != ch.mode
            ch.freq_hz, ch.mode = f, m
            if changed:
                ch.filter_hz = None
            if filter_hz is not ...:
                ch.filter_hz = tuple(filter_hz) if filter_hz else None
            if stereo is not None:
                ch.stereo = bool(stereo)
            if not self.ctl:
                return ch               # applied when the radio is back
            if ch.parked or not self.audible(f, m):
                await self._place(ch)
                return ch
            if moved:
                await asyncio.to_thread(self.ctl.set_frequency, ch.ssrc, f)
            if changed or (filter_hz is not ... and not filter_hz):
                await self._set_mode(ch)
            elif filter_hz is not ...:
                await asyncio.to_thread(self.ctl.set_filter, ch.ssrc, *ch.filter_hz)
            if stereo is not None and m == "wfm":
                await asyncio.to_thread(self.ctl.set_output_channels, ch.ssrc, 2 if ch.stereo else 1)
        return ch

    async def _set_mode(self, ch):
        preset, rate, _ = MODES[ch.mode]
        await asyncio.to_thread(self.ctl.set_preset, ch.ssrc, preset)
        await asyncio.to_thread(self.ctl.set_sample_rate, ch.ssrc, rate)
        await self._details(ch)

    async def _details(self, ch):
        if ch.mode not in ("nfm", "wfm"):
            await asyncio.to_thread(self.ctl.set_agc, ch.ssrc, True)
        if ch.filter_hz:
            await asyncio.to_thread(self.ctl.set_filter, ch.ssrc, *ch.filter_hz)
        if ch.mode == "wfm":
            await asyncio.to_thread(self.ctl.set_output_channels, ch.ssrc, 2 if ch.stereo else 1)

    async def _place(self, ch):
        """Put a channel into radiod, moving the tuner to it if need be (self.lock is held)."""
        if not self.ctl:
            return
        if not self.audible(ch.freq_hz, ch.mode):
            w = self.window
            target = tuner_for(ch.freq_hz, (w[1] - w[0]) / 2)
            self.center = target
            for other in self.channels.values():
                if not other.parked and not self.audible(other.freq_hz, other.mode):
                    await self._park(other)
            await self._open_streams(target)
        preset, rate, _ = MODES[ch.mode]
        await asyncio.to_thread(self.ctl.create_channel, frequency_hz=ch.freq_hz, preset=preset, sample_rate=rate,
                                agc_enable=1, destination=self.pcm, ssrc=ch.ssrc, lifetime=LIFETIME)
        ch.parked, ch.renewed = False, time.monotonic()
        await self._details(ch)

    async def _park(self, ch):
        ch.parked, ch.power_db, ch.snr_db = True, None, None
        if self.ctl:
            with contextlib.suppress(Exception):
                await asyncio.to_thread(self.ctl.set_channel_lifetime, ch.ssrc, END)

    async def remove(self, ssrc):
        async with self.lock:
            ch = self.channels.pop(ssrc, None)
            if ch and not ch.parked:
                await self._park(ch)

    def subscribe(self, ssrc, client):
        """Send a channel's audio to a client in rxapp's format; returns the call that ends it."""
        def on_pcm(pcm, ts, seq):
            ch = self.channels.get(ssrc)
            if ch:
                stereo = 0x80000000 if self.hub.channels(ssrc) == 2 else 0
                client.put((MODES[ch.mode][1] | stereo).to_bytes(4, "little") + pcm)
        self.hub.subscribe(ssrc, on_pcm)
        return lambda: self.hub.unsubscribe(ssrc, on_pcm)

    async def _tick(self):
        """Once a second: each channel's signal level, and its lease."""
        while True:
            await asyncio.sleep(1)
            for ch in list(self.channels.values()):
                try:
                    async with self.lock:         # never poll a closed channel: radiod would make it anew
                        if ch.parked or not self.ctl or ch.ssrc not in self.channels:
                            continue
                        if time.monotonic() - ch.renewed > RENEW:
                            ch.renewed = time.monotonic()
                            await asyncio.to_thread(self.ctl.set_channel_lifetime, ch.ssrc, LIFETIME)
                        d = (await asyncio.to_thread(self.ctl.poll_status, ch.ssrc, 0.5)).to_dict()
                    p = d.get("baseband_power")
                    ch.power_db, ch.snr_db = p if p is not None and math.isfinite(p) else None, snr_db(d)
                except Exception as e:
                    log.debug("status: %s", e)

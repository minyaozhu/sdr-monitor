# SPDX-License-Identifier: GPL-3.0-or-later
"""The USRP B210's tuner, with the methods rx888-radio has for the RX888's own tuner, for the rest of this copy of sdrapp.

radiod (with RADIOD_HOLD_LO, see patches/) leaves the B210's tuner where this module puts it, and channels are at
their real frequencies: nothing is mixed to an IF or inverted, so to_if and to_rf change nothing.
"""
import asyncio
import logging
import re
import secrets
import time
from typing import Optional

from ka9q import RadiodControl
from ka9q.control import CMD, encode_double, encode_eol, encode_float, encode_int
from ka9q.types import StatusType

from .addr import maddr
from .config import CONFIG, RUNTIME, VHF_MAX_HZ, VHF_MIN_HZ

log = logging.getLogger(__name__)

# usable half-width: 0.46 of the sample rate in radiod/b210.conf (radiod itself stops at 0.47)
WINDOW_HZ = 0.46e6 * float(re.search(r"^samprate = ([\d.]+)m", (CONFIG.radiod_script.parent.parent / "radiod" /
                                                                "b210.conf").read_text(), re.M).group(1))
# Work that must not have the tuner's own centre spike in view (voice windows, scans, TV) puts the tuner this far
# above the middle of what it looks at: up to +-4.4 MHz around that is then clean.
LO_OFFSET_HZ = 4.6e6
# Bands that fit in the window: tuning into one shows all of it. Centres avoid the channels themselves.
BANDS = [(87e6, 109e6, 98e6), (117.5e6, 137.5e6, 127.49e6), (143e6, 149e6, 146.0025e6), (150e6, 172e6, 161.003e6),
         (430e6, 450e6, 440.003e6), (455e6, 475e6, 465.003e6), (904e6, 926e6, 915.003e6)]
GAIN_DB = (0.0, 76.0)
SSRC = 990                    # a silent channel (0 Hz) that carries the tuner's commands
LIFETIME = 3000               # radiod frames, 20 ms each; renewed by check_lock every 5 s



def tuner_for(freq_hz: float) -> float:
    """Where to put the tuner for someone listening at freq_hz: its band's middle, else a little beside it."""
    for lo, hi, centre in BANDS:
        if lo <= freq_hz <= hi and abs(freq_hz - centre) < WINDOW_HZ - 0.15e6:
            return centre
    c = freq_hz + 2.003e6
    return c if c <= VHF_MAX_HZ else freq_hz - 2.003e6


class Vhf:
    def __init__(self):
        self.active = False
        self.center_hz: Optional[float] = None
        self.locked = None
        self.relocks = 0
        self.gain_db = None
        self._ctl: Optional[RadiodControl] = None
        self._lock = asyncio.Lock()

    @property
    def if_hz(self):
        return self.center_hz

    def to_if(self, rf_hz: float) -> float:
        return rf_hz

    def to_rf(self, if_hz: float) -> float:
        return if_hz

    @staticmethod
    def radiod_mode(mode: str) -> str:
        return mode

    def in_window(self, rf_hz: float) -> bool:
        return self.center_hz is not None and abs(rf_hz - self.center_hz) <= WINDOW_HZ

    # -- radiod -------------------------------------------------------------------------------------
    def _send(self, lo_hz=None, gain_db=None):
        if self._ctl is None:
            self._ctl = RadiodControl(maddr(CONFIG.status_name), client_id="b210", interface=CONFIG.iface_addr)
        buf = bytearray([CMD])
        encode_int(buf, StatusType.OUTPUT_SSRC, SSRC)
        encode_int(buf, StatusType.COMMAND_TAG, secrets.randbits(31))
        encode_double(buf, StatusType.RADIO_FREQUENCY, 0.0)
        encode_int(buf, StatusType.LIFETIME, LIFETIME)
        if lo_hz is not None:
            encode_double(buf, StatusType.FIRST_LO_FREQUENCY, lo_hz)
        if gain_db is not None:
            encode_float(buf, StatusType.RF_GAIN, gain_db)
        encode_eol(buf)
        self._ctl.send_command(buf)

    def _frontend(self):
        try:
            return self._ctl.poll_status(SSRC, 0.5).to_dict().get("frontend") or {}
        except Exception:
            return {}

    def _tune(self, hz, gain=None):
        """Move the tuner and wait until radiod reports it there. Commands are UDP: one can be lost."""
        for _ in range(6):
            self._send(hz, gain)
            time.sleep(0.05)
            fe = self._frontend()
            lo = fe.get("first_lo")
            if lo is not None and abs(lo - hz) < 100:
                self.gain_db = fe.get("rf_gain")
                return True
        return False

    async def _set(self, center_hz, gain=None):
        if not VHF_MIN_HZ <= center_hz <= VHF_MAX_HZ:
            raise ValueError(f"the B210 covers {VHF_MIN_HZ / 1e6:.0f}-{VHF_MAX_HZ / 1e6:.0f} MHz")
        async with self._lock:
            self.locked = await asyncio.to_thread(self._tune, float(center_hz), gain)
            self.center_hz = float(center_hz)
        if not self.locked:
            log.warning("the B210 did not confirm %.3f MHz", center_hz / 1e6)

    async def enable(self, center_hz):
        await self._set(center_hz, RUNTIME.b210_gain_db)
        self.active = True
        log.info("B210 at %.3f MHz, gain %s dB", center_hz / 1e6, self.gain_db)

    async def retune(self, center_hz):
        await self._set(center_hz)

    async def disable(self):
        self.active = False

    async def check_lock(self):
        """Every 5 s (supervisor.py): keep the command channel, and put the tuner back if it isn't where it should be."""
        if self.center_hz is None:
            return None
        async with self._lock:
            await asyncio.to_thread(self._send)
            fe = await asyncio.to_thread(self._frontend)
            if fe.get("first_lo") is None:
                return None
            self.gain_db = fe.get("rf_gain")
            self.locked = abs(fe["first_lo"] - self.center_hz) < 100
            if not self.locked:
                self.relocks += 1
                self.locked = await asyncio.to_thread(self._tune, self.center_hz)
        return self.locked

    async def set_gain_db(self, db):
        async with self._lock:
            await asyncio.to_thread(self._send, None, db)
            await asyncio.sleep(0.1)
            self.gain_db = (await asyncio.to_thread(self._frontend)).get("rf_gain", db)

    async def set_vga(self, vga):
        """rx888-radio's gain codes mean nothing here: the B210 has one gain, set_gain_db."""

    async def set_gains(self, lna=None, mixer=None, lna_cap=None, mixer_cap=None):
        pass

    def info(self):
        return {"active": self.active, "center_hz": self.center_hz, "if_hz": self.center_hz, "locked": self.locked,
                "relocks": self.relocks, "window_hz": WINDOW_HZ, "gain_db": self.gain_db, "vga": 0, "lna": 0, "mixer": 0}

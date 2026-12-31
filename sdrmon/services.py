# SPDX-License-Identifier: GPL-3.0-or-later
"""Each radio has a backend, from rx888-radio: an sdrapp, which starts the radio's radiod, and a voice session. The
RX888's (hf/, port 8093) has everything below 64 MHz; the B210's (vhf/, port 8092) everything above. This starts them,
starts them again if they stop, and stops them, and radiod, with the monitor. Their recordings are in data/hf/ and
data/vhf/."""
import asyncio
import contextlib
import json
import logging
import os
import signal
import socket
import sys
import time
from pathlib import Path

import aiohttp

log = logging.getLogger(__name__)
ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "vhf"         # the B210's
# rx888-radio's rotation without its HF window, which stays on the RX888, and with the airband and UHF each whole
# (name:band:centre[/width]:service); there they are split to fit an 8 MHz tuner window. "hold": only while a page holds it there
WINDOWS = ("vhfhigh:vhf:156.5/11.5:safety,airband:vhf:127.5/20:air,aprs:vhf:146.0:aprs,marine:vhf:159.9:marine:hold,"
           "p25:vhf:772.0:p25:hold,uhf:vhf:460.0/20:uhf:hold")
PRELOAD = "135.65,133.175,135.1,134.55,133.7,133.95,134.5,135.275,133.775,120.5,121.8,118.3,121.7"
LOWBAND_TOP = 46.8e6
RETRY = (5, 10, 20, 40, 60)            # s before each new try of a backend that keeps stopping (its radio isn't there), then the last
STEADY = 60                            # s it must have run for the next stop to count as the first
START_SEC = 30                         # until then a radio that doesn't answer yet is starting, not missing
OWNER = f"sdrmon-owner={ROOT}"         # marks the backends' processes as this folder's


async def _pids(pattern):
    p = await asyncio.create_subprocess_exec("pgrep", "-f", pattern, stdout=asyncio.subprocess.PIPE)
    return [int(x) for x in (await p.communicate())[0].split()]


class Backend:
    """One radio's sdrapp and voice session."""

    def __init__(self, name, folder, port, radiod, voice):
        self.name, self.folder, self.port, self.radiod, self.voice = name, folder, port, radiod, voice
        self.data = ROOT / "data" / folder
        self.error = f"Starting the {name}…"
        self.procs, self.tasks, self.idle = {}, [], False       # idle: the voice session was stopped as unneeded
        self.began, self.paused, self.busy, self.switching = -START_SEC, False, False, asyncio.Lock()       # busy: on its way to paused, or back

    async def start(self):
        self.data.mkdir(parents=True, exist_ok=True)
        self.paused = (self.data / "paused").exists()           # it stays so through a restart
        if self.paused:
            self.error = self.paused_text
            return
        self.error, self.idle, self.began = f"Starting the {self.name}…", False, time.monotonic()
        self.settings()
        self.http = aiohttp.ClientSession(f"http://127.0.0.1:{self.port}", timeout=aiohttp.ClientTimeout(total=3))
        self.tasks = [asyncio.create_task(self._keep("backend", ["-m", "sdrapp"])),
                      asyncio.create_task(self._keep("voice", ["voice_session.py", "--dwell", "300", *self.voice], self._ready))]

    def settings(self):
        """First run."""

    def ready(self, health):
        return bool(health.get("ok"))

    async def _ready(self):
        while True:
            with contextlib.suppress(aiohttp.ClientError, asyncio.TimeoutError):
                async with self.http.get("/api/health") as r:
                    if r.status == 200 and self.ready(await r.json()):
                        return
            await asyncio.sleep(1)

    def unneeded(self, health):
        """Has its radio been set so that the voice session has nothing to hear?"""
        return False

    async def _mind(self, p):
        """Stops the voice session once it is unneeded; _keep starts it again when it is ready."""
        while True:
            await asyncio.sleep(2)
            with contextlib.suppress(aiohttp.ClientError, asyncio.TimeoutError):
                async with self.http.get("/api/health") as r:
                    if r.status == 200 and self.unneeded(await r.json()):
                        break
        self.idle = True
        with contextlib.suppress(ProcessLookupError):
            p.send_signal(signal.SIGTERM)           # it finishes its transcriptions
            await asyncio.sleep(60)
            os.killpg(p.pid, signal.SIGKILL)

    async def _keep(self, name, args, after=None):
        fails = 0
        while True:
            if after:
                await after()
            with open(self.data / f"{name}.out", "ab") as f:
                p = self.procs[name] = await asyncio.create_subprocess_exec(
                    sys.executable, "-X", OWNER, *args, cwd=ROOT / self.folder, stdout=f, stderr=f, start_new_session=True)
            began = time.monotonic()
            mind = asyncio.create_task(self._mind(p)) if name == "voice" else None
            try:
                await p.wait()
            finally:
                if mind:
                    mind.cancel()
            if mind and self.idle:
                self.idle, fails = False, 0
                continue
            fails = 1 if time.monotonic() - began >= STEADY else fails + 1
            wait = RETRY[min(fails, len(RETRY)) - 1]
            if fails <= len(RETRY):
                log.warning("the %s's %s stopped (%s); starting it again in %d s%s", self.name, name, p.returncode, wait,
                            ", and so on until it stays; not logged again" if fails == len(RETRY) else "")
            if name == "backend":
                self.error = self.why()
            await asyncio.sleep(wait)

    def silent(self):
        """Why its sdrapp answers but its radio doesn't."""
        return f"Starting the {self.name}…" if time.monotonic() - self.began < START_SEC else self.why()

    def radiod_said(self):
        try:
            return (self.data / "radiod.log").read_bytes()[-6000:].decode(errors="replace")
        except OSError:
            return ""

    def why(self):
        return f"The {self.name} isn't answering. Check that it is plugged in; it will start by itself"

    @property
    def paused_text(self):
        return f"The {self.name} is paused"

    async def pause(self, on):
        """Stops the radio and all that runs on it, or starts it again. Pressed again meanwhile, the last press counts."""
        flag = self.data / "paused"
        flag.touch() if on else flag.unlink(missing_ok=True)
        self.paused, self.busy = on, True
        if on:
            self.error = self.paused_text
        async with self.switching:
            try:
                if self.paused and self.tasks:
                    await self.stop()
                    for _ in range(20):                 # until radiod has let go of the radio: a new one would find it taken
                        if not await _pids(self.radiod):
                            break
                        await asyncio.sleep(0.5)
                elif not self.paused and not self.tasks:
                    await self.start()
            finally:
                self.busy = self.paused != (not self.tasks)     # another press waits its turn

    async def stop(self):
        for t in self.tasks:
            t.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        for name, sec in (("voice", 6), ("backend", 12)):       # the voice session tidies up through the backend
            p = self.procs.get(name)
            if p and p.returncode is None:
                with contextlib.suppress(ProcessLookupError):
                    p.send_signal(signal.SIGTERM)
                try:
                    await asyncio.wait_for(p.wait(), sec)
                except asyncio.TimeoutError:
                    pass
            if p:
                with contextlib.suppress(ProcessLookupError, PermissionError):      # it, if stuck, and its decoders
                    os.killpg(p.pid, signal.SIGKILL)
        for pid in await _pids(self.radiod):
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(os.getpgid(pid), signal.SIGINT)       # radiod and its dns-sd helpers
        if self.tasks:
            await self.http.close()
        self.tasks, self.procs = [], {}


class HF(Backend):
    def __init__(self):         # the voice session: low-band public safety
        super().__init__("RX888", "hf", 8093, "(bin/radiod-rx888[-0-9]*|src/rx888-[0-9]+-radiod) state/rx888-", ["--windows", "lowband:hf:42.6:safety"])

    def ready(self, health):
        """The voice session waits while its window (38.5-46.7 MHz) is out of reach: at 64.8 MS/s the RX888 hears 0-32 MHz."""
        return super().ready(health) and (health.get("adc_rate_hz") or 0) / 2 > LOWBAND_TOP

    def unneeded(self, health):
        return super().ready(health) and not self.ready(health)

    def settings(self):
        f = self.data / "settings.json"
        if not f.exists():
            f.write_text((ROOT / "hf" / "settings.example.json").read_text())

    def why(self):
        with contextlib.suppress(OSError), socket.create_connection(("127.0.0.1", 8090), 0.3):
            return "The RX888 is in use by a separate rx888-radio (port 8090). Stop that program; HF then starts by itself"
        return super().why()


class VHF(Backend):
    def __init__(self):
        super().__init__("B210", "vhf", 8092, "(bin/radiod-b210|src/b210-radiod) state/b210.conf",
                         ["--windows", os.environ.get("SDRMON_WINDOWS", WINDOWS), "--preload", PRELOAD])

    def settings(self):
        """The region and locator set for the RX888, and its map data."""
        f, hf, osm = self.data / "settings.json", ROOT / "data" / "hf", self.data / "osm"
        if not f.exists():
            theirs = json.loads((hf / "settings.json").read_text())
            f.write_text(json.dumps({"vhf_center_hz": 98e6, **{k: theirs[k] for k in ("region", "qth") if k in theirs}}))
        if (hf / "osm").exists() and not osm.exists():
            osm.unlink(missing_ok=True)
            osm.symlink_to("../hf/osm")

    def ready(self, health):
        return bool(health.get("ok") and health["vhf"]["locked"])

    def why(self):
        if "fx3 is in state 5" in self.radiod_said():
            return "The B210 has the wrong FPGA image. Run ./setup.sh to fetch the right one"
        return super().why()


class Services:
    def __init__(self):
        self.hf, self.vhf = HF(), VHF()

    async def start(self):
        for pid in await _pids(OWNER):              # what a monitor that was killed left running
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(os.getpgid(pid), signal.SIGTERM)
        for pid in [p for b in (self.hf, self.vhf) for p in await _pids(b.radiod)]:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(os.getpgid(pid), signal.SIGINT)
                await asyncio.sleep(3)
        await self.hf.start()                       # first: the B210's first settings come from the RX888's
        await self.vhf.start()

    async def stop(self):
        async def one(b):
            async with b.switching:         # not halfway into a pause or its end
                await b.stop()
        await asyncio.gather(one(self.hf), one(self.vhf))

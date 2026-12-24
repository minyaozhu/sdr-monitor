# SPDX-License-Identifier: GPL-3.0-or-later
"""Everything above the RX888's coverage runs on the B210, by a copy of rx888-radio's backend (vhf/): its rxapp on
port 8092, which starts the B210's radiod, and its voice session (airband, public safety, marine, APRS, P25, UHF).
This starts both, starts them again if they stop, and stops them, and radiod, with the monitor.

They run in rx888-radio's Python environment and use its tools (dsd-fme, multimon-ng, AIS-catcher); their recordings
are kept here, in data/vhf/."""
import asyncio
import contextlib
import json
import logging
import os
import signal
from pathlib import Path

import aiohttp

log = logging.getLogger(__name__)
ROOT = Path(__file__).resolve().parent.parent
RX888_DIR = Path(os.environ.get("RX888_DIR", ROOT.parent / "RX888")).resolve()
PYTHON = RX888_DIR / ".venv" / "bin" / "python"
DATA = ROOT / "data" / "vhf"
BASE = "http://127.0.0.1:8092"
# rx888-radio's rotation without its HF window, which stays on the RX888, and with the airband and UHF each whole
# (name:band:centre[/width]:service); there they are split to fit an 8 MHz tuner window. "hold": only while a page holds it there
WINDOWS = ("vhfhigh:vhf:156.5/11.5:safety,airband:vhf:127.5/20:air,aprs:vhf:146.0:aprs,marine:vhf:159.9:marine:hold,"
           "p25:vhf:772.0:p25:hold,uhf:vhf:460.0/20:uhf:hold")
PRELOAD = "135.65,133.175,135.1,134.55,133.7,133.95,134.5,135.275,133.775,120.5,121.8,118.3,121.7"
RADIOD = "src/b210-radiod state/b210.conf"


async def _pids(pattern):
    p = await asyncio.create_subprocess_exec("pgrep", "-f", pattern, stdout=asyncio.subprocess.PIPE)
    return [int(x) for x in (await p.communicate())[0].split()]


class Services:
    def __init__(self):
        self.error = "Starting the B210…"
        self.procs, self.tasks = {}, []

    async def start(self):
        if not PYTHON.exists():
            self.error = f"rx888-radio isn't at {RX888_DIR}. Set RX888_DIR to its folder"
            return
        DATA.mkdir(parents=True, exist_ok=True)
        self._settings()
        await self._clear()
        for link, to in ((ROOT / "vhf" / "tools", RX888_DIR / "tools"), (DATA / "osm", RX888_DIR / "rxapp_data" / "osm")):
            if not link.exists() and to.exists():
                link.unlink(missing_ok=True)
                link.symlink_to(to)
        self.http = aiohttp.ClientSession(BASE, timeout=aiohttp.ClientTimeout(total=3))
        self.tasks = [asyncio.create_task(self._keep("backend", ["-m", "rxapp"])),
                      asyncio.create_task(self._keep("voice", [
                          "voice_session.py", "--dwell", "300",
                          "--windows", os.environ.get("SDRMON_WINDOWS", WINDOWS), "--preload", PRELOAD], after=self._ready))]

    async def _clear(self):
        """Stop what a monitor that was killed left running (its processes only: they are told by this folder)."""
        for pid in [*await _pids(f"sdrmon-owner={ROOT}"), *await _pids(RADIOD)]:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(os.getpgid(pid), signal.SIGTERM)
                await asyncio.sleep(2)

    @staticmethod
    def _settings():
        """First run: the region and locator set in rx888-radio."""
        f = DATA / "settings.json"
        if f.exists():
            return
        try:
            theirs = json.loads((RX888_DIR / "rxapp_data" / "settings.json").read_text())
        except (OSError, ValueError):
            theirs = {}
        f.write_text(json.dumps({"vhf_center_hz": 98e6, **{k: theirs[k] for k in ("region", "qth") if k in theirs}}))

    async def _ready(self):
        while True:
            with contextlib.suppress(aiohttp.ClientError, asyncio.TimeoutError):
                async with self.http.get("/api/health") as r:
                    h = await r.json()
                    if r.status == 200 and h.get("ok") and h["vhf"]["locked"]:
                        return
            await asyncio.sleep(1)

    async def _keep(self, name, args, after=None):
        while True:
            if after:
                await after()
            with open(DATA / f"{name}.out", "ab") as f:
                p = self.procs[name] = await asyncio.create_subprocess_exec(
                    str(PYTHON), "-X", f"sdrmon-owner={ROOT}", *args, cwd=ROOT / "vhf", stdout=f, stderr=f, start_new_session=True)
            await p.wait()
            log.warning("the B210's %s stopped (%s); starting it again", name, p.returncode)
            if name == "backend":
                self.error = self._why()
            await asyncio.sleep(5)

    @staticmethod
    def _why():
        try:
            text = (DATA / "radiod.log").read_bytes()[-6000:].decode(errors="replace")
        except OSError:
            text = ""
        if "fx3 is in state 5" in text:
            return "The B210 has the wrong FPGA image. Run ./setup.sh to fetch the right one"
        return "The B210 isn't answering. Check that it is plugged in; it will start by itself"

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
        for pid in await _pids(RADIOD):
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(os.getpgid(pid), signal.SIGINT)       # radiod and its dns-sd helpers
        if self.tasks:
            await self.http.close()

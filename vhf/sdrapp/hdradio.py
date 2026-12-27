# SPDX-License-Identifier: GPL-3.0-or-later
"""HD Radio (NRSC-5): the digital programs a US FM station sends on both sides of its analog signal, for the Broadcast tab.

radiod --768 kHz IQ, multicast--> hd_dec.py (a process per station, around nrsc5) --> here --> the pages listening to it.
It never moves the tuner: a station outside the B210's window just isn't "live". Optional: without tools/nrsc5 (setup.sh)
there is no HD and nothing else changes.

A page's socket: it is sent the state as JSON whenever that changes, and after {"program": n} (null: none) that program's
sound, framed as /ws/audio's. State: {"hz", "live", "sync", "name", "slogan", "programs": [{"n", "type", "title", "artist"}]}.
"""
import asyncio
import contextlib
import json
import logging
import secrets
import signal
import struct
import sys
import time

from .addr import maddr
from .config import CONFIG, ROOT
from .hd_dec import AUDIO_HZ, FS, LIBRARY
from .zoom import reaches

log = logging.getLogger(__name__)
GROUP = "b210-hd-iq.local"
HALF_HZ = 250e3                 # radiod's filter; the signal ends at 199 kHz
SPAN_HZ = 200e3                 # what the tuner's window has to have, to each side
F32 = 4                         # radiod's encoding: 32-bit float, little-endian
LIFETIME, KEEP_SEC = 1500, 10   # frames of 20 ms: radiod drops the channel 30 s after an sdrapp that just vanished
NO_IQ_SEC = 6                   # radiod restarted: the channel is made again
MOST = 4                        # stations at once
CHECK_SEC, SETTLE_SEC = 9, 1.5  # a check listens this long for a station's programs; and for more, after the first
HEADER = struct.pack("<I", 0x80000000 | AUDIO_HZ)


def available() -> bool:
    return LIBRARY.exists()


def apply(state: dict, d: dict) -> bool:
    """One of hd_dec's messages into a station's state. True when that changed it."""
    before = json.dumps(state)
    programs = {p["n"]: p for p in state["programs"]}
    if "sync" in d:
        state["sync"] = d["sync"]
    elif "program" in d or "song" in d:
        n = d.get("program", d.get("song"))
        p = programs.setdefault(n, {"n": n, "type": "", "title": "", "artist": ""})
        p.update({k: d[k] for k in ("type", "title", "artist") if k in d})
        state["programs"] = [programs[k] for k in sorted(programs)]
    for k in ("name", "slogan"):
        if k in d:
            state[k] = d[k]
    return json.dumps(state) != before


class Station:
    """One frequency being decoded, for everybody who wants it. dab.py's are of the same make."""
    WHAT, DECODER, RATE, FILTER_HZ, SPAN = "HD Radio", "sdrapp.hd_dec", FS, HALF_HZ, SPAN_HZ

    def __init__(self, radio, hz, group=GROUP):
        self.radio, self.hz, self.group, self.listeners, self.process = radio, hz, group, set(), None
        self.state = self.blank()
        self.task = asyncio.create_task(self._run())

    def blank(self):
        return {"hz": self.hz, "live": False, "sync": False, "name": "", "slogan": "", "programs": []}

    def tell(self):
        for q in self.listeners:
            q.state()

    def reached(self) -> bool:
        return reaches(self.radio, self.hz - self.SPAN, self.hz + self.SPAN)

    def take(self, kind: bytes, data: bytes) -> dict:
        """A message of the decoder's; returns it if it is JSON."""
        if kind == b"A":
            for q in self.listeners:
                q.sound(data[0], HEADER + data[1:])
            return {}
        d = json.loads(data)
        if apply(self.state, d):
            self.tell()
        return d

    def started(self):
        """The decoder runs."""

    async def _run(self):
        while True:
            if not self.reached():
                await asyncio.sleep(0.5)
                continue
            try:
                await self._decode()
            except asyncio.CancelledError:
                raise
            except Exception as e:
                log.warning("%s on %.1f MHz: %s", self.WHAT, self.hz / 1e6, e)
            if self.state != self.blank():
                self.state = self.blank()
                self.tell()
            await asyncio.sleep(1)

    async def _decode(self):
        """Until the tuner leaves, radiod stops sending or the decoder ends."""
        ctl, group = self.radio.ctl, maddr(self.group)
        ssrc = secrets.randbelow(0x7FFFFFFF - 1000) + 1000
        p = await asyncio.create_subprocess_exec(sys.executable, "-m", self.DECODER, group, str(CONFIG.rtp_port), str(ssrc), CONFIG.iface_addr,
                                                 cwd=ROOT, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, start_new_session=True)
        try:
            await asyncio.to_thread(ctl.create_channel, frequency_hz=self.radio.vhf.to_if(self.hz), preset="iq", sample_rate=self.RATE, destination=group,
                                    ssrc=ssrc, lifetime=LIFETIME, encoding=F32, low_edge=-self.FILTER_HZ, high_edge=self.FILTER_HZ)
            kept = heard = time.monotonic()
            packets = 0
            self.state["live"], self.process = True, p
            self.started()
            self.tell()
            while self.reached():
                n = struct.unpack("<I", await asyncio.wait_for(p.stdout.readexactly(4), 15))[0]
                body = await p.stdout.readexactly(n)
                now = time.monotonic()
                d = self.take(body[:1], body[1:])
                if d.get("packets", 0) > packets:
                    packets, heard = d["packets"], now
                if now - heard > NO_IQ_SEC:
                    raise RuntimeError("no signal from radiod")
                if now - kept > KEEP_SEC:
                    kept = now
                    await asyncio.to_thread(ctl.set_channel_lifetime, ssrc, LIFETIME)
        except asyncio.IncompleteReadError:
            raise RuntimeError("the decoder stopped") from None
        finally:
            self.process = None
            with contextlib.suppress(ProcessLookupError):
                p.send_signal(signal.SIGKILL)
            with contextlib.suppress(Exception):
                await asyncio.shield(asyncio.to_thread(ctl.remove_channel, ssrc))
            await p.wait()


class Listener:
    """A page (or a check), with what is still to be sent to it."""
    def __init__(self, station):
        self.station, self.program, self.q, self.changed = station, None, asyncio.Queue(100), True
        self.wake = asyncio.Event()
        self.wake.set()

    def state(self):
        self.changed = True
        self.wake.set()

    def sound(self, program, frame):
        if program == self.program:
            with contextlib.suppress(asyncio.QueueFull):       # a slow page: drop rather than fall behind
                self.q.put_nowait(frame)
            self.wake.set()


class HdRadio:
    def __init__(self, radio, known_file):
        self.radio, self.file, self.stations = radio, known_file, {}

    # -- which stations are known to send it: {"<kHz>": {"programs": how many, "name", "t"}}
    def known(self) -> dict:
        try:
            return json.loads(self.file.read_text())
        except (OSError, ValueError):
            return {}

    def _remember(self, st):
        key, n = f"{st['hz'] / 1e3:.0f}", len(st["programs"])
        if not n:
            return
        known = self.known()
        was = known.get(key, {})
        new = {"programs": max(n, was.get("programs", 0)) if time.time() - was.get("t", 0) < 86400 else n, "name": st["name"] or was.get("name", "")}
        if {k: was.get(k) for k in new} != new or time.time() - was.get("t", 0) > 3600:
            known[key] = {**new, "t": time.time()}
            tmp = self.file.with_suffix(".tmp")
            tmp.write_text(json.dumps(known))
            tmp.replace(self.file)

    @contextlib.asynccontextmanager
    async def _listen(self, hz):
        hz = float(round(hz / 1e5) * 1e5)
        s = self.stations.get(hz)
        if s is None:
            if len(self.stations) >= MOST:
                raise ValueError("HD Radio is busy with other stations")
            s = self.stations[hz] = Station(self.radio, hz)
        me = Listener(s)
        s.listeners.add(me)
        try:
            yield me
        finally:
            s.listeners.discard(me)
            if not s.listeners and self.stations.get(hz) is s:
                del self.stations[hz]
                s.task.cancel()
                await asyncio.gather(s.task, return_exceptions=True)

    async def serve(self, ws, hz):
        async with self._listen(hz) as me:
            async def reader():
                while True:
                    d = await ws.receive_json()
                    n = d.get("program") if isinstance(d, dict) else None
                    me.program = n if isinstance(n, int) and 0 <= n < 8 else None
            task = asyncio.create_task(reader())
            task.add_done_callback(lambda _: me.wake.set())
            try:
                while not task.done():
                    await me.wake.wait()
                    me.wake.clear()
                    if me.changed:
                        me.changed = False
                        self._remember(me.station.state)
                        await ws.send_json(me.station.state)
                    while not me.q.empty():
                        await ws.send_bytes(me.q.get_nowait())
                task.result()
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def check(self, freqs, emit=None) -> dict:
        """Which of freqs send HD that decodes here, some at a time, with the tuner where it is."""
        todo = [f for f in sorted({float(round(f / 1e5) * 1e5) for f in freqs})[:60] if reaches(self.radio, f - SPAN_HZ, f + SPAN_HZ)]
        room = asyncio.Semaphore(MOST - 1)                      # one is left for whoever listens

        async def one(hz):
            async with room:
                with contextlib.suppress(ValueError):
                    async with self._listen(hz) as me:
                        end = time.monotonic() + CHECK_SEC
                        while (left := end - time.monotonic()) > 0:
                            with contextlib.suppress(asyncio.TimeoutError):
                                await asyncio.wait_for(me.wake.wait(), left)
                            me.wake.clear()
                            if me.station.state["programs"]:
                                end = min(end, time.monotonic() + SETTLE_SEC)
                        self._remember(me.station.state)
                        if emit and me.station.state["programs"]:
                            key = f"{hz / 1e3:.0f}"
                            emit({key: self.known().get(key)})
        await asyncio.gather(*(one(f) for f in todo))
        return {"known": self.known()}

    async def stop(self):
        tasks = [s.task for s in self.stations.values()]
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

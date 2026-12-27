# SPDX-License-Identifier: GPL-3.0-or-later
"""DAB and DAB+ digital radio (174-240 MHz) for the Broadcast tab: which multiplexes are there, their stations, and their sound.

radiod --2.048 MHz IQ, multicast--> dab_dec.py (a process per multiplex, around welle.io's decoder) --> here --> the pages.
Listening never moves the tuner (the page asks for that, as for FM); a scan does, and puts it back. Optional: without
tools/welle.io (setup.sh) there is no DAB+ and nothing else changes.

A page's socket: it is sent the multiplex's state as JSON whenever that changes, and after {"sid": n} (null: none) that
station's sound, framed as /ws/audio's, and {"picture": data URL or null}. State: {"hz", "channel", "live", "sync", "snr",
"name", "announced", "stations": [{"sid", "name", "type", "kbps", "plus", "sub"}], "text": {"<sid>": what is on}}.
"""
import asyncio
import base64
import contextlib
import json
import struct
import time

from .dab_dec import FS, LIBRARY
from .hdradio import Listener, Station
from .region import REGION
from .vhf import WINDOW_HZ

HALF_HZ = 0.85e6                # radiod's filter: a multiplex takes 1.536 MHz, the next one begins 0.944 from its middle
SPAN_HZ = 0.8e6                 # what the tuner's window has to have, to each side
MOST = 4                        # multiplexes at once
# a scan: no multiplex to lock onto (at 5 dB SNR it takes 1 s); one without a list; all the names should have come; and a little more
EMPTY_SEC, LOCKED_SEC, NAMES_SEC, SETTLE_SEC = 3, 6, 15, 1
STARTS = {5: 174.928, 6: 181.936, 7: 188.928, 8: 195.936, 9: 202.928, 10: 209.936, 11: 216.928, 12: 223.936}
CHANNELS = {f"{n}{c}": round((f + 1.712 * i) * 1e6) for n, f in STARTS.items() for i, c in enumerate("ABCD")}
CHANNELS.update({"13A": 230784000, "13B": 232496000, "13C": 234208000, "13D": 235776000, "13E": 237488000, "13F": 239200000})
NAMES = {hz: c for c, hz in CHANNELS.items()}


def available() -> bool:
    return LIBRARY.exists()


def in_region() -> list:
    """The channels in use where the receiver is; all of them where there are none (the page's "show it anyway")."""
    lo, hi = REGION.dab or (0, 1e9)
    return [c for c, hz in CHANNELS.items() if lo <= hz <= hi]


def windows(channels) -> list:
    """Tuner positions that cover the channels: [(centre, [channel, ...])]. The centre, with its spike, falls between two."""
    out, todo, use = [], sorted(channels, key=CHANNELS.get), 2 * (WINDOW_HZ - 1e6 - SPAN_HZ)        # 1e6: how far the centre moves from the middle, at most
    while todo:
        g = [c for c in todo if CHANNELS[c] - CHANNELS[todo[0]] <= use]
        middle = (CHANNELS[g[0]] + CHANNELS[g[-1]]) / 2
        near = min(CHANNELS.values(), key=lambda f: abs(f - 0.856e6 - middle))
        out.append((near - 0.856e6, g))
        todo = todo[len(g):]
    return out


def complete(state) -> bool:
    return 0 < state["announced"] <= len(state["stations"])


class Multiplex(Station):
    """One channel being decoded, for everybody who wants something on it."""
    WHAT, DECODER, RATE, FILTER_HZ, SPAN = "DAB", "sdrapp.dab_dec", FS, HALF_HZ, SPAN_HZ

    def __init__(self, radio, hz, group):
        self.pictures, self.asked = {}, None                    # by subchannel; what the decoder was last told to play
        super().__init__(radio, hz, group)

    def blank(self):
        return {"hz": self.hz, "channel": NAMES[self.hz], "live": False, "sync": False, "snr": 0, "name": "", "eid": 0, "announced": 0, "stations": [], "text": {}}

    def subs(self) -> dict:
        return {s["sid"]: s["sub"] for s in self.state["stations"]}

    def started(self):
        self.pictures, self.asked = {}, None
        self.ask()

    def ask(self):
        """Tells the decoder which stations are wanted now."""
        want = sorted({q.program for q in self.listeners if q.program})
        if self.process and want != self.asked:
            self.asked = want
            self.process.stdin.write((json.dumps(want) + "\n").encode())

    def take(self, kind, data):
        if kind == b"J":
            d = json.loads(data)
            before = json.dumps(self.state)
            if "stations" in d:
                self.state.update({"name": d["ensemble"], **{k: d[k] for k in ("eid", "announced", "stations", "sync", "snr")}})
            elif "text" in d:
                self.state["text"].update({str(sid): d["text"] for sid, sub in self.subs().items() if sub == d["sub"]})
            if json.dumps(self.state) != before:
                self.tell()
            return d
        sub, x = data[0], struct.unpack_from("<I", data, 1)[0]
        subs = self.subs()
        if kind == b"P":
            self.pictures[sub] = f"data:image/{'png' if x == 3 else 'jpeg'};base64,{base64.b64encode(data[5:]).decode()}"
        for q in self.listeners:
            if q.program is not None and subs.get(q.program) == sub:
                if kind == b"P":
                    q.state()
                else:
                    q.sound(q.program, struct.pack("<I", 0x80000000 | x) + data[5:])
        return {}


class Dab:
    def __init__(self, radio, known_file, lock):
        self.radio, self.file, self.lock, self.on = radio, known_file, lock, {}      # lock: the scanner's, for the tuner

    # -- what was found here: {"<channel>": {"name", "eid", "stations": [...], "t"}}
    def known(self) -> dict:
        try:
            return json.loads(self.file.read_text())
        except (OSError, ValueError):
            return {}

    def _write(self, known):
        tmp = self.file.with_suffix(".tmp")
        tmp.write_text(json.dumps(known))
        tmp.replace(self.file)

    def _remember(self, st):
        """The names come one by one: a list not yet complete doesn't undo a longer one."""
        known, l = self.known(), [{k: s[k] for k in ("sid", "name", "type", "kbps", "plus")} for s in st["stations"]]
        was = known.get(st["channel"], {})
        if not l or not complete(st) and was.get("eid") == st["eid"] and len(was["stations"]) >= len(l):
            return
        new = {"name": st["name"] or was.get("name", ""), "eid": st["eid"], "stations": sorted(l, key=lambda s: s["name"].lower())}
        if {k: was.get(k) for k in new} != new or time.time() - was["t"] > 3600:
            self._write({**known, st["channel"]: {**new, "t": time.time()}})

    @contextlib.asynccontextmanager
    async def _listen(self, hz):
        m = self.on.get(hz)
        if m is None:
            if len(self.on) >= MOST:
                raise ValueError("the DAB decoder is busy with other multiplexes")
            # a multicast group each: at 16 MB/s nobody should have to read past the others' packets
            used = {x.group for x in self.on.values()}
            m = self.on[hz] = Multiplex(self.radio, hz, next(g for i in range(MOST) if (g := f"b210-dab{i}-iq.local") not in used))
        me = Listener(m)
        m.listeners.add(me)
        try:
            yield me
        finally:
            m.listeners.discard(me)
            if m.listeners:
                m.ask()
            elif self.on.get(hz) is m:
                m.task.cancel()
                await asyncio.gather(m.task, return_exceptions=True)
                del self.on[hz]                                 # after its end: its group is free only then

    async def serve(self, ws, hz):
        async with self._listen(hz) as me:
            m, shown = me.station, None

            async def reader():
                while True:
                    d = await ws.receive_json()
                    n = d.get("sid") if isinstance(d, dict) else None
                    me.program = n if isinstance(n, int) and 0 < n < 1 << 32 else None
                    while not me.q.empty():
                        me.q.get_nowait()
                    m.ask()
                    me.state()
            task = asyncio.create_task(reader())
            task.add_done_callback(lambda _: me.wake.set())
            try:
                while not task.done():
                    await me.wake.wait()
                    me.wake.clear()
                    if me.changed:
                        me.changed = False
                        self._remember(m.state)
                        await ws.send_json(m.state)
                        picture = m.pictures.get(m.subs().get(me.program))
                        if picture != shown:
                            shown = picture
                            await ws.send_json({"picture": picture})
                    while not me.q.empty():
                        await ws.send_bytes(me.q.get_nowait())
                task.result()
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def _look(self, channel):
        """Is there a multiplex, and what is on it? Its state, or None if the tuner went elsewhere meanwhile."""
        async with self._listen(CHANNELS[channel]) as me:
            m, start, end = me.station, time.monotonic(), None
            while True:
                now, st = time.monotonic(), m.state
                if not m.reached():
                    return None
                if complete(st) and end is None:
                    end = now + SETTLE_SEC                      # the kinds of program come after the names
                if now - start > (NAMES_SEC if st["eid"] else LOCKED_SEC if st["sync"] else EMPTY_SEC) or end and now > end:
                    return st
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(me.wake.wait(), 0.25)
                me.wake.clear()

    async def scan(self, channels=None, emit=None) -> dict:
        """Every channel, some at a time: {"known": all that is known now, "found": how many multiplexes}. The tuner is put back."""
        todo = [c for c in channels or in_region() if c in CHANNELS]
        done, found, room = 0, 0, asyncio.Semaphore(MOST - 1)   # one is left for whoever listens

        async def one(c):
            nonlocal done, found
            async with room:
                try:
                    st = await self._look(c)
                except ValueError:                              # others listen to that many
                    st = None
            done += 1
            if st and st["stations"]:
                found += 1
                self._remember(st)
            elif st and c in self.known():                      # not there any more
                self._write({k: v for k, v in self.known().items() if k != c})
            if emit:
                emit({"done": done, "total": len(todo), "found": found, "known": self.known()})
        async with self.lock:
            home = self.radio.vhf.center_hz
            try:
                for centre, group in windows(todo):
                    if not all(self.radio.vhf.in_window(CHANNELS[c] + d) for c in group for d in (-SPAN_HZ, SPAN_HZ)):
                        await self.radio.move_tuner(centre)
                    await asyncio.gather(*(one(c) for c in group))
            finally:
                if home and abs((self.radio.vhf.center_hz or 0) - home) > 1:
                    await self.radio.move_tuner(home)
        return {"known": self.known(), "found": found}

    async def stop(self):
        tasks = [m.task for m in self.on.values()]
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

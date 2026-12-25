# SPDX-License-Identifier: GPL-3.0-or-later
"""ADS-B for as long as the B210's window covers 1090 MHz: aircraft heard by this receiver, for the Airband tab's map.

    radiod --2 MS/s IQ multicast--> this file as a process (modes.demodulate, pyModeS) --> data/vhf/adsb/adsb.json

AdsbLive (in sdrapp) starts the process once the tuner has been parked there for PARKED_SEC, and stops it when the
tuner leaves. It never moves the tuner itself. A process of its own, so decoding can't hold up the pages.

Usage: python -m sdrapp.adsb1090 GROUP PORT SSRC OUT.json [INTERFACE]
"""
import asyncio
import json
import logging
import os
import socket
import subprocess
import sys
import threading
import time
from collections import deque
from pathlib import Path

import numpy as np

from .config import CONFIG, RUNTIME
from .region import centre as region_centre
from .tv_iq import F16_SAMPLE, Depacketizer

log = logging.getLogger("adsb1090")

ADSB_HZ = 1090e6
PARK_HZ = 1092e6              # where the page's button puts the tuner: 1090 MHz clear of the tuner's DC spike
FS = 2_000_000
EDGE_HZ = 1_000_000
# reference for decoding positions from one message (anywhere within ~180 NM): the Bay, or the receiver's locator
ADSB_REF = region_centre(RUNTIME.qth, (37.6, -122.2))
GROUP_NAME = "b210-adsb1090.local"
ENCODING_F16 = 6
LIFETIME_FRAMES = 1500        # 20 ms each: 30 s without a renewal and radiod drops the channel
PARKED_SEC = 3.0              # a survey or a hop passing by doesn't start it
SILENT_SEC = 15.0             # no packets this long (radiod restarted): the process ends and is started afresh
BLOCK = FS // 2               # samples decoded at a time
OVERLAP = 240                 # one long frame with its preamble: a frame across two blocks is found in the second


class Tracker:
    """Decoded messages -> aircraft: identity, position, speed, and a trail of positions."""
    KEEP_SEC = 15 * 60
    TRAIL_SEC = 20 * 60

    def __init__(self):
        self.planes = {}                         # icao (lower case) -> state + trail
        self.lock = threading.Lock()
        self.messages = 0

    def feed(self, hx: str, t: float) -> bool:
        """One frame (hex), received at t. False when it isn't a valid ADS-B message."""
        import pyModeS as pms
        with self.lock:
            p = self.planes.get(hx[2:8].lower())
        ref = (p["lat"], p["lon"]) if p and p.get("lat") is not None and t - p["t"] < 600 else ADSB_REF
        try:
            d = pms.decode(hx, reference=ref)
        except Exception:
            return False
        if not d.get("crc_valid") or d.get("df") not in (17, 18):
            return False
        self._ingest(d, t)
        return True

    def _ingest(self, d, t):
        icao = d["icao"].lower()
        with self.lock:
            p = self.planes.setdefault(icao, {"hex": icao, "flight": "", "lat": None, "lon": None, "alt": None, "gs": None,
                                              "track": None, "rate": None, "t": 0.0, "heard": t, "messages": 0, "trail": []})
            p["heard"] = max(p["heard"], t)
            p["messages"] += 1
            if d.get("callsign"):
                p["flight"] = d["callsign"].strip("_ ").strip()
            if d.get("altitude") is not None:
                p["alt"] = d["altitude"]
            if d.get("groundspeed") is not None:
                p["gs"] = round(d["groundspeed"])
            if d.get("track") is not None:
                p["track"] = round(d["track"])
            if d.get("vertical_rate") is not None:
                p["rate"] = d["vertical_rate"]
            lat, lon = d.get("latitude"), d.get("longitude")
            if lat is not None and lon is not None:
                # a reference too far away decodes into the wrong zone: keep only plausible positions
                if abs(lat - ADSB_REF[0]) < 4 and abs(lon - ADSB_REF[1]) < 5:
                    p["lat"], p["lon"], p["t"] = round(lat, 5), round(lon, 5), t
                    tr = p["trail"]
                    if not tr or t - tr[-1][0] >= 1:
                        tr.append([round(t, 1), p["lat"], p["lon"], p["alt"]])

    def aircraft(self, now) -> list:
        """Every aircraft heard within KEEP_SEC, trails cut to TRAIL_SEC."""
        with self.lock:
            for k in [k for k, p in self.planes.items() if now - p["heard"] > self.KEEP_SEC]:
                del self.planes[k]
            for p in self.planes.values():
                p["trail"] = [x for x in p["trail"] if now - x[0] <= self.TRAIL_SEC]
            return [dict(p) for p in self.planes.values()]


class Stream:
    """IQ in, messages into a Tracker. Blocks overlap by one frame, so none is lost at a boundary or counted twice."""
    def __init__(self, tracker: Tracker):
        self.tracker = tracker
        self.tail = np.zeros(0, np.complex64)
        self.times = deque()                     # messages in the last minute

    def feed(self, iq: np.ndarray, t_end: float) -> int:
        """iq's last sample was received at t_end."""
        from . import modes
        x = np.concatenate([self.tail, iq])
        self.tail = x[-OVERLAP:].copy()
        n = 0
        for idx, hx in modes.demodulate(x):      # it leaves the last OVERLAP samples' starts to the next block
            t = t_end - (len(x) - idx) / FS
            if self.tracker.feed(hx, t):
                n += 1
                self.times.append(t)
        self.tracker.messages += n
        while self.times and t_end - self.times[0] > 60:
            self.times.popleft()
        return n


def save(path: Path, snap: dict):
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(snap))
    tmp.replace(path)


def main():
    group, port, ssrc, out = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), Path(sys.argv[4])
    iface = sys.argv[5] if len(sys.argv) > 5 else "127.0.0.1"
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 8 << 20)      # macOS's ceiling: 1 s here
    s.bind((group, port))
    s.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, socket.inet_aton(group) + socket.inet_aton(iface))
    s.settimeout(1.0)
    tracker, dp = Tracker(), Depacketizer(ssrc, F16_SAMPLE)
    try:                                          # back after a short absence: the trails carry on
        old = json.loads(out.read_text())
        tracker.planes = {p["hex"]: p for p in old["aircraft"]}
        tracker.aircraft(time.time())
    except (OSError, ValueError, KeyError, TypeError):
        pass
    stream, lock, ready = Stream(tracker), threading.Lock(), threading.Event()
    pending, last, parent, started = bytearray(), [time.time()], os.getppid(), time.time()

    def receive():
        buf = bytearray(65536)
        while True:
            try:
                n = s.recv_into(buf)
            except socket.timeout:
                continue
            with lock:
                had = dp.packets
                dp.feed(buf, n, pending)
                if dp.packets != had:
                    last[0] = time.time()
                if len(pending) > 10 * FS * F16_SAMPLE:              # 10 s behind: give up the oldest, whole samples
                    del pending[:len(pending) - FS * F16_SAMPLE]
                if len(pending) >= BLOCK * F16_SAMPLE:
                    ready.set()
    threading.Thread(target=receive, daemon=True).start()
    wrote = 0.0
    while os.getppid() == parent and time.time() - last[0] < SILENT_SEC:
        if ready.wait(1.0):
            with lock:
                raw, behind = bytes(pending[:BLOCK * F16_SAMPLE]), len(pending) // F16_SAMPLE - BLOCK
                del pending[:BLOCK * F16_SAMPLE]
                if len(pending) < BLOCK * F16_SAMPLE:
                    ready.clear()
                t_end = last[0] - behind / FS
            iq = np.nan_to_num(np.frombuffer(raw, "<f2").astype(np.float32)).view(np.complex64)
            stream.feed(iq, t_end)
        now = time.time()
        if now - wrote >= 1:
            wrote = now
            save(out, {"t": now, "live": True, "since": started, "messages": tracker.messages, "per_min": len(stream.times),
                       "packets": dp.packets, "lost": dp.lost, "aircraft": tracker.aircraft(now)})


class AdsbLive:
    """Runs the decoder process while the B210 is parked with 1090 MHz in its window."""
    def __init__(self, radio, out_dir: Path, busy=lambda: False):
        self.radio, self.out, self.busy = radio, out_dir / "adsb.json", busy    # busy: a survey or the TV has the tuner
        self.proc = self.task = self.parked = None
        self.ssrc = int(time.time()) % 1_000_000 + 11_000_000
        self.renewed = 0.0

    def covered(self) -> bool:
        r, v = self.radio, self.radio.vhf
        return bool(r.band == "vhf" and not r.vhf_paused and v.locked and not self.busy()
                    and v.in_window(ADSB_HZ - EDGE_HZ) and v.in_window(ADSB_HZ + EDGE_HZ))

    def start(self):
        self.task = asyncio.create_task(self._loop())

    async def _loop(self):
        while True:
            try:
                await self.tick(time.time())
            except Exception as e:                # radiod restarting: tried again in a second
                log.warning("ADS-B: %s", e)
            await asyncio.sleep(1)

    async def tick(self, now):
        if not self.covered():
            self.parked = None
            if self.proc:
                await asyncio.to_thread(self._stop)
            return
        self.parked = self.parked or now
        if self.proc and self.proc.poll() is not None:
            log.warning("ADS-B: the decoder ended (%s); starting it again", self.proc.returncode)
            await asyncio.to_thread(self._stop)
            self.parked = now                     # PARKED_SEC between tries
        elif not self.proc and now - self.parked >= PARKED_SEC:
            await asyncio.to_thread(self._open)
            self.renewed = now
        elif self.proc and now - self.renewed >= 10:
            self.renewed = now
            await asyncio.to_thread(self.radio.ctl.set_channel_lifetime, self.ssrc, LIFETIME_FRAMES)

    def _open(self):
        from .addr import maddr
        self.out.parent.mkdir(parents=True, exist_ok=True)
        self.ssrc += 1                            # a fresh channel each time: radiod reaps the old one
        group = maddr(GROUP_NAME)
        self.radio.ctl.create_channel(frequency_hz=self.radio.vhf.to_if(ADSB_HZ), preset="iq", sample_rate=FS, destination=group,
                                      ssrc=self.ssrc, lifetime=LIFETIME_FRAMES, encoding=ENCODING_F16,
                                      low_edge=-EDGE_HZ, high_edge=EDGE_HZ)
        self.proc = subprocess.Popen([sys.executable, "-m", "sdrapp.adsb1090", group, str(CONFIG.rtp_port), str(self.ssrc),
                                      str(self.out), CONFIG.iface_addr], cwd=Path(__file__).resolve().parent.parent,
                                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        log.info("ADS-B: decoding 1090 MHz")

    def _stop(self):
        p, self.proc = self.proc, None
        try:
            self.radio.ctl.remove_channel(self.ssrc)
        except Exception as e:
            log.debug("ADS-B: remove channel: %s", e)
        if p and p.poll() is None:
            p.terminate()
            try:
                p.wait(3)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
            log.info("ADS-B: stopped")

    async def stop(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        if self.proc:
            await asyncio.to_thread(self._stop)


if __name__ == "__main__":
    main()

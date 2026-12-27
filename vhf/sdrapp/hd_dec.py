# SPDX-License-Identifier: GPL-3.0-or-later
"""One FM station's IQ from radiod -> its HD Radio programs, on stdout. A process of its own, started by hdradio.py: should
the decoder (nrsc5, in tools/) crash on a bad signal, sdrapp goes on.

A signal just strong enough to lock onto arrives with packets broken, and nrsc5 puts silence in their place. A program
chopped up like that isn't sent at all (Whole), so that the page plays the FM, as car radios do.

Out: u32 length (LE) of what follows, one byte of kind, the rest. "A": u8 program (0 is HD1), then stereo int16 at 44.1 kHz.
"J": JSON, one of {"sync": bool}, {"program": n, "type"}, {"song": n, "title", "artist"}, {"name"}, {"slogan"}; and every
second {"packets", "lost"}, of the IQ so far.

Usage: python -m sdrapp.hd_dec GROUP PORT SSRC [INTERFACE]
"""
import ctypes
import json
import queue
import socket
import struct
import sys
import threading
import time
from collections import deque

import numpy as np
from scipy.signal import firwin, upfirdn

from .config import ROOT
from .tv_iq import Depacketizer

FS = 768_000                    # from radiod, whose FFTs want a round number
UP, DOWN = 3969, 4096           # to nrsc5's 744,187.5
REACH = 16                      # input samples under the filter
CUTOFF_HZ = 300e3               # the digital sidebands end at 199 kHz
AUDIO_HZ = 44100
LEVEL = 0.1                     # rms given to nrsc5: the B210's IQ arrives at 0.0001-0.001
NRSC5 = ROOT.parent / "tools" / "nrsc5"
LIBRARY = NRSC5 / "build" / "src" / "libnrsc5.dylib"


class Resampler:
    """768 -> 744.1875 kHz, block by block: the same output as in one go."""
    FIRST = -(-REACH * UP // DOWN)                             # the first output with the whole filter on the input

    def __init__(self):
        self.h = (firwin(REACH * UP + 1, CUTOFF_HZ / (FS * UP / 2), window=("kaiser", 7)) * UP).astype(np.float32)
        self.x = np.zeros(REACH, np.complex64)

    def feed(self, x: np.ndarray) -> np.ndarray:
        self.x = np.concatenate((self.x, x))
        n = (len(self.x) - REACH) // DOWN
        if n < 1:
            return self.x[:0]
        y = upfirdn(self.h, self.x[:n * DOWN + REACH], UP, DOWN)[self.FIRST:self.FIRST + n * UP]
        self.x = self.x[n * DOWN:]
        return y.astype(np.complex64)


class Whole:
    """Whether one program arrives whole enough to listen to: told of each frame (46 ms), broken or not."""
    WINDOW, MOST, FIRST, AGAIN = 108, 5, 22, 108               # 5 s, of which 5% may be broken; 1 s without any to begin, 5 s to go on

    def __init__(self):
        self.last, self.run, self.need, self.ok = deque(maxlen=self.WINDOW), 0, self.FIRST, False

    def add(self, broken) -> bool:
        self.last.append(bool(broken))
        self.run = 0 if broken else self.run + 1
        if self.ok and sum(self.last) > self.MOST:
            self.ok, self.need = False, self.AGAIN
        elif not self.ok and self.run >= self.need:
            self.ok = True
            self.last.clear()
        return self.ok


class Decoder:
    """complex64 at 768 kHz in; out(kind, bytes) for each message."""
    def __init__(self, out):
        sys.path.insert(0, str(NRSC5 / "support"))
        import nrsc5
        nrsc5.NRSC5.libnrsc5 = ctypes.CDLL(str(LIBRARY))
        self.out, self.k, self.said, self.resample = out, 0.0, {}, Resampler()
        self.whole = {}                                         # program -> Whole
        self.radio = nrsc5.NRSC5(self._event)
        self.radio.open_pipe()
        self.radio.set_mode(nrsc5.Mode.FM)
        self.radio.start()

    def feed(self, iq: np.ndarray):
        y = self.resample.feed(iq)
        if not len(y):
            return
        rms = float(np.sqrt(np.mean(np.abs(y) ** 2)))
        if rms > 0 and not 0.25 < rms * self.k / LEVEL < 4:     # one fixed factor, but for a new tuner gain
            self.k = LEVEL / rms
        self.radio.pipe_samples_cf32((y * np.float32(self.k)).tobytes())

    def say(self, about, d):
        if self.said.get(about) != d:
            self.said[about] = d
            self.out(b"J", json.dumps(d).encode())

    def _event(self, kind, e):
        kind = kind.name
        if kind == "AUDIO":
            if self.whole.setdefault(e.program, Whole()).add(e.flags):     # flags: silence, for a broken packet or no signal
                self.out(b"A", bytes([e.program]) + e.data)
        elif kind in ("SYNC", "LOST_SYNC"):
            self.say("sync", {"sync": kind == "SYNC"})
        elif kind == "AUDIO_SERVICE":
            t = e.type.name
            self.say(("program", e.program), {"program": e.program, "type": "" if t == "UNDEFINED" else t.replace("_", " ").capitalize()})
        elif kind == "ID3":
            self.say(("song", e.program), {"song": e.program, "title": (e.title or "").strip(), "artist": (e.artist or "").strip()})
        elif kind == "STATION_NAME":
            self.say("name", {"name": (e.name or "").strip()})
        elif kind == "STATION_SLOGAN":
            self.say("slogan", {"slogan": (e.slogan or "").strip()})


def main():
    group, port, ssrc = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
    iface = sys.argv[4] if len(sys.argv) > 4 else "127.0.0.1"
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 << 20)
    s.bind((group, port))
    s.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, socket.inet_aton(group) + socket.inet_aton(iface))
    q, dp = queue.Queue(200), Depacketizer(ssrc)                # 200 blocks: some 4 s, should the decoder be held up

    def receive():
        buf, pending = bytearray(65536), bytearray()
        while True:
            dp.feed(buf, s.recv_into(buf), pending)
            if len(pending) >= 1 << 17:
                try:
                    q.put_nowait(bytes(pending))
                except queue.Full:
                    pass
                pending.clear()

    def out(kind, data):
        sys.stdout.buffer.write(struct.pack("<I", 1 + len(data)) + kind + data)
        sys.stdout.buffer.flush()
    threading.Thread(target=receive, daemon=True).start()
    dec, told = Decoder(out), 0.0
    while True:
        try:
            dec.feed(np.nan_to_num(np.frombuffer(q.get(timeout=1), np.complex64)))
        except queue.Empty:
            pass
        if time.monotonic() - told >= 1:                        # also how it notices that sdrapp is gone: the pipe breaks
            told = time.monotonic()
            out(b"J", json.dumps({"packets": dp.packets, "lost": dp.lost}).encode())


if __name__ == "__main__":
    try:
        main()
    except (BrokenPipeError, KeyboardInterrupt):
        pass

# SPDX-License-Identifier: GPL-3.0-or-later
"""One DAB / DAB+ multiplex's IQ from radiod -> its stations, and the sound, text and pictures of those asked for, on stdout. A
process of its own, started by dab.py: should the decoder (welle.io's, in tools/ with vhf/dab) crash on a bad signal, sdrapp goes on.

In: a line of JSON, the service ids to play: [4097, ...].
Out: u32 length (LE) of what follows, one byte of kind, the rest. "A": u8 subchannel, u32 rate, stereo int16. "P": u8 subchannel,
u32 kind (1 JPEG, 3 PNG), the file. "J": JSON, one of {"ensemble", "eid", "announced", "stations": [{"sid", "name", "type", "kbps",
"plus", "sub"}], "sync", "snr"}, {"sub", "text"}, and every second {"packets", "lost"}, of the IQ so far.

Usage: python -m sdrapp.dab_dec GROUP PORT SSRC [INTERFACE]
"""
import ctypes
import json
import os
import queue
import struct
import sys
import threading
import time

import numpy as np

from .config import ROOT
from .tv_iq import blocks

FS = 2_048_000
LEVEL = 0.1                     # rms given to the decoder: the B210's IQ arrives at 0.0001-0.001
POLL_SEC = 0.25
LIBRARY = ROOT.parent / "tools" / "welle.io" / "build-sdrmon" / "libdab.dylib"
CALLBACK = ctypes.CFUNCTYPE(None, ctypes.c_char, ctypes.POINTER(ctypes.c_uint8), ctypes.c_size_t)


class Decoder:
    """complex64 at 2.048 MHz in; out(kind, bytes) for each message, from several threads."""
    def __init__(self, out):
        lib = self.lib = ctypes.CDLL(str(LIBRARY))
        lib.dab_open.restype, lib.dab_open.argtypes = ctypes.c_void_p, [CALLBACK]
        lib.dab_feed.restype, lib.dab_feed.argtypes = None, [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t]
        lib.dab_play.restype, lib.dab_play.argtypes = None, [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32), ctypes.c_size_t]
        for f in (lib.dab_poll, lib.dab_close):
            f.restype, f.argtypes = None, [ctypes.c_void_p]
        self.k, self.fed, self.said, self.out = 0.0, 0, None, out
        self.callback = CALLBACK(self._message)                 # kept: the library goes on calling it
        self.h = lib.dab_open(self.callback)

    def _message(self, kind, data, n):
        data = ctypes.string_at(data, n)
        if kind == b"J" and data.startswith(b'{"announced"'):   # poll()'s, only when something changed
            if data == self.said:
                return
            self.said = data
        self.out(kind, data)

    def feed(self, iq: np.ndarray):
        rms = float(np.sqrt(np.mean(np.abs(iq) ** 2))) if len(iq) else 0
        if rms > 0 and not 0.25 < rms * self.k / LEVEL < 4:     # one fixed factor, but for a new tuner gain
            self.k = LEVEL / rms
        x = np.ascontiguousarray(iq * np.float32(self.k), np.complex64)
        self.lib.dab_feed(self.h, x.ctypes.data, len(x))
        self.fed += len(x)
        if self.fed >= POLL_SEC * FS:
            self.fed = 0
            self.lib.dab_poll(self.h)

    def play(self, sids):
        self.lib.dab_play(self.h, (ctypes.c_uint32 * len(sids))(*sids), len(sids))

    def close(self):
        self.lib.dab_close(self.h)


def main():
    group, port, ssrc = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
    iface = sys.argv[4] if len(sys.argv) > 4 else "127.0.0.1"
    q, dp = blocks(group, port, ssrc, iface, 1 << 18, 250)      # some 4 s
    lock = threading.Lock()
    # the decoder writes to stdout itself, about its progress: its lines go to stderr
    pipe = open(os.dup(1), "wb")
    os.dup2(2, 1)

    def out(kind, data):
        with lock:
            pipe.write(struct.pack("<I", 1 + len(data)) + kind + data)
            pipe.flush()
    dec, told = Decoder(out), 0.0

    def commands():
        for line in sys.stdin:
            dec.play(json.loads(line))
    threading.Thread(target=commands, daemon=True).start()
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
        os._exit(0)                               # the decoder's threads don't end by themselves

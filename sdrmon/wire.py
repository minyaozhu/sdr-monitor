# SPDX-License-Identifier: GPL-3.0-or-later
"""Shared by both radios: rx888-radio's panel frame format, and a client that drops rather than lags."""
import asyncio
import json
import struct

import numpy as np

HEAD = struct.Struct("<IdfId")        # feed id, first bin Hz, bin width Hz, bins, time; then f32 dB values


def panel_frame(fid: int, first_hz: float, bin_hz: float, db, t: float) -> bytes:
    return HEAD.pack(fid, first_hz, bin_hz, len(db), t) + np.asarray(db, "<f4").tobytes()


class Client:
    """One browser WebSocket. A slow browser loses the oldest frames instead of falling behind."""

    def __init__(self, ws, depth: int):
        self.ws, self.q = ws, asyncio.Queue(maxsize=depth)

    def put(self, item):
        if self.q.full():
            self.q.get_nowait()
        self.q.put_nowait(item)

    async def pump(self):
        while True:
            item = await self.q.get()
            if isinstance(item, (bytes, bytearray)):
                await self.ws.send_bytes(item)
            else:
                await self.ws.send_str(json.dumps(item))

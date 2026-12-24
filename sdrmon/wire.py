# SPDX-License-Identifier: GPL-3.0-or-later
"""A page's socket that drops rather than lags."""
import asyncio
import json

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

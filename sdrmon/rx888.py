# SPDX-License-Identifier: GPL-3.0-or-later
"""The RX-888, through rx888-radio's own API (rxapp). rxapp owns the receiver. This asks it only for a panel feed and
for listening channels of our own, labelled so they can be told from other pages' and cleaned up after a crash. It
never changes the input, gain, coverage or voice session."""
import asyncio
import contextlib
import json
import logging

import aiohttp

log = logging.getLogger(__name__)
LABEL = "SDR_Monitor"
MODES = ["am", "sam", "usb", "lsb", "cwu", "cwl", "nfm"]
OFFLINE = "rxapp isn't running. Start it with run_rxapp.sh in the RX888 folder"
ON_VHF = "rxapp is using the RX888's VHF input. Switch it to HF there"


class Refused(ValueError):
    """rxapp answered no; status is its HTTP status."""

    def __init__(self, status, detail):
        super().__init__(detail)
        self.status = status


class RX888:
    def __init__(self, base="http://127.0.0.1:8090"):
        self.base = base
        self.channels = {}                  # ssrc -> rxapp's description, only ours
        self.coverage = 64.8e6
        self.last = {"ok": False, "error": "Connecting to rxapp"}

    async def start(self):
        self.http = aiohttp.ClientSession(self.base, timeout=aiohttp.ClientTimeout(total=8))
        with contextlib.suppress(Exception):
            for c in await self.call("GET", "/api/channels"):
                if c.get("kind") == "listen" and c.get("label") == LABEL:
                    await self.call("DELETE", f"/api/channels/{c['ssrc']}")
        self.task = asyncio.create_task(self._watch())

    async def stop(self):
        self.task.cancel()
        await asyncio.gather(self.task, return_exceptions=True)
        for ssrc in list(self.channels):
            with contextlib.suppress(Exception):
                await self.remove(ssrc)
        await self.http.close()

    async def call(self, method, path, body=None):
        try:
            async with self.http.request(method, path, json=body) as r:
                d = await r.json(content_type=None)
                if r.status >= 400:
                    detail = d.get("detail") if isinstance(d, dict) else None
                    raise Refused(r.status, detail if isinstance(detail, str) else f"rxapp refused this ({r.status})")
                return d
        except (aiohttp.ClientError, asyncio.TimeoutError) as e:
            raise ConnectionError(OFFLINE) from e

    async def region_js(self):
        async with self.http.get("/api/region.js") as r:
            r.raise_for_status()
            return await r.text()

    async def _watch(self):
        """Once a second: rxapp's health and our channels' levels. A channel rxapp has forgotten (it restarted) is
        dropped here too, and the page makes a new one."""
        while True:
            try:
                h = await self.call("GET", "/api/health")
                hf = h.get("band") == "hf"
                self.coverage = (h.get("adc_rate_hz") or 2 * self.coverage) / 2
                self.last = {"ok": bool(h.get("ok")) and hf, "samprate": h.get("input_samprate"),
                             "error": ON_VHF if not hf else None if h.get("ok") else "rxapp's radiod isn't answering",
                             "if_power_db": h.get("if_power_db"), "rf_gain_db": h.get("rf_gain_db"),
                             "overloads": h.get("overloads_recent")}
                for ssrc in list(self.channels):
                    try:
                        d = await self.call("GET", f"/api/channels/{ssrc}/status")
                        if ssrc in self.channels:
                            self.channels[ssrc] = d
                    except Refused as e:
                        if e.status == 404:
                            self.channels.pop(ssrc, None)
            except ConnectionError as e:
                self.last = {"ok": False, "error": str(e)}
            except Exception:
                log.exception("rxapp")
            await asyncio.sleep(1)

    # -- channels -------------------------------------------------------------------------------------
    async def create(self, freq, mode):
        if not self.last["ok"]:
            raise ConnectionError(self.last["error"])
        d = await self.call("POST", "/api/channels", {"freq_hz": freq, "mode": mode, "label": LABEL, "band": "hf",
                                                      "keep_tuner": True})
        self.channels[d["ssrc"]] = d
        return d

    async def tune(self, ssrc, body):
        d = await self.call("PATCH", f"/api/channels/{ssrc}", body)
        self.channels[ssrc] = d
        return d

    async def remove(self, ssrc):
        self.channels.pop(ssrc, None)
        await self.call("DELETE", f"/api/channels/{ssrc}")

    async def audio(self, ssrc, client):
        """Relay a channel's audio until rxapp closes it."""
        async with self.http.ws_connect(f"/ws/audio/{ssrc}", max_msg_size=0) as up:
            async for m in up:
                if m.type == aiohttp.WSMsgType.BINARY:
                    client.put(m.data)

    async def panels(self, wanted: asyncio.Queue, on_info, on_frame):
        """Relay one page's HF panel feeds. `wanted` carries its list of ranges. Reconnects when rxapp is back."""
        ranges = []
        while True:
            with contextlib.suppress(aiohttp.ClientError, asyncio.TimeoutError):
                async with self.http.ws_connect("/ws/panels", max_msg_size=0) as up:
                    async def ask():
                        nonlocal ranges
                        await up.send_json({"ranges": ranges})
                        while True:
                            ranges = await wanted.get()
                            await up.send_json({"ranges": ranges})
                    task = asyncio.create_task(ask())
                    try:
                        async for m in up:
                            if m.type == aiohttp.WSMsgType.TEXT:
                                on_info(json.loads(m.data).get("feeds", []))
                            elif m.type == aiohttp.WSMsgType.BINARY and m.data[:4] != bytes(4):   # 0: its VHF tuner
                                on_frame(m.data)
                    finally:
                        task.cancel()
            on_info([])
            await asyncio.sleep(3)

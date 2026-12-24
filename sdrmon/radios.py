# SPDX-License-Identifier: GPL-3.0-or-later
"""The two radios. Each is run by an rxapp and used here through its API: the RX-888's is rx888-radio itself (port
8090), the B210's the copy in vhf/ (port 8092, services.py). For the RX888 + B210 page this keeps one listening
channel per open use on each, labelled so that it can be cleaned up after a crash."""
import asyncio
import contextlib
import json
import logging

import aiohttp

log = logging.getLogger(__name__)
LABEL = "SDR_Monitor"
HF_LIMIT = 64.8e6                   # above this the B210 listens, whatever coverage the RX888 is set to
HF_MODES = ["am", "sam", "usb", "lsb", "cwu", "cwl", "nfm"]
VHF_MODES = ["am", "usb", "lsb", "cwu", "nfm", "wfm"]
VHF_RANGE, GAIN = (50e6, 6000e6), (0.0, 76.0)


class Refused(ValueError):
    """rxapp answered no; status is its HTTP status."""

    def __init__(self, status, detail):
        super().__init__(detail)
        self.status = status


class Radio:
    band, base, offline = "", "", ""

    def __init__(self, base=None):
        self.base = base or self.base
        self.channels = {}                  # ssrc -> rxapp's description, only ours
        self.last = {"ok": False, "error": "Connecting"}
        self.health = {}

    async def start(self):
        self.http = aiohttp.ClientSession(self.base, timeout=aiohttp.ClientTimeout(total=15))
        self.tidy = True
        self.task = asyncio.create_task(self._watch())

    async def stop(self):
        self.task.cancel()
        await asyncio.gather(self.task, return_exceptions=True)
        for ssrc in list(self.channels):
            with contextlib.suppress(Exception):
                await self.call("DELETE", f"/api/channels/{ssrc}")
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
            raise ConnectionError(self.offline) from e

    def state(self, h):
        """rxapp's health -> what the page shows."""
        return {"ok": bool(h.get("ok")), "samprate": h.get("input_samprate"), "if_power_db": h.get("if_power_db"),
                "rf_gain_db": h.get("rf_gain_db"), "overloads": h.get("overloads_recent"),
                "error": None if h.get("ok") else "its radiod isn't answering"}

    async def _watch(self):
        """Once a second: rxapp's health and our channels' levels. A channel rxapp has forgotten (it restarted) is
        dropped here too, and the page makes a new one."""
        while True:
            try:
                self.health = await self.call("GET", "/api/health")
                self.last = self.state(self.health)
                if self.tidy:               # channels a crashed monitor left behind
                    for c in await self.call("GET", "/api/channels"):
                        if c.get("kind") == "listen" and c.get("label") == LABEL and c["ssrc"] not in self.channels:
                            await self.call("DELETE", f"/api/channels/{c['ssrc']}")
                    self.tidy = False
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

    # -- our channels ---------------------------------------------------------------------------------
    async def create(self, freq, mode):
        if not self.last["ok"]:
            raise ConnectionError(self.last["error"])
        d = await self.call("POST", "/api/channels", {"freq_hz": freq, "mode": mode, "label": LABEL, "band": self.band})
        self.channels[d["ssrc"]] = d
        return d

    async def tune(self, ssrc, body):
        d = self.channels[ssrc] = await self.call("PATCH", f"/api/channels/{ssrc}", body)
        return d

    async def owns(self, ssrc):
        """Is this one of this rxapp's channels (any page's)?"""
        with contextlib.suppress(ConnectionError, Refused):
            return any(c["ssrc"] == ssrc for c in await self.call("GET", "/api/channels"))
        return False

    async def panels(self, wanted: asyncio.Queue, on_info, on_frame):
        """Relay one page's panel feeds. `wanted` carries its list of HF ranges. Reconnects when rxapp is back."""
        ranges = None
        while True:
            with contextlib.suppress(aiohttp.ClientError, asyncio.TimeoutError):
                async with self.http.ws_connect("/ws/panels", max_msg_size=0) as up:
                    async def ask():
                        nonlocal ranges
                        if ranges is not None:
                            await up.send_json({"ranges": ranges})
                        while True:
                            ranges = await wanted.get()
                            await up.send_json({"ranges": ranges})
                    task = asyncio.create_task(ask())
                    try:
                        async for m in up:
                            if m.type == aiohttp.WSMsgType.TEXT:
                                on_info(json.loads(m.data))
                            elif m.type == aiohttp.WSMsgType.BINARY and (m.data[:4] == bytes(4)) == (self.band == "vhf"):
                                on_frame(m.data)            # feed 0 is an rxapp's VHF tuner: only the B210's counts
                    finally:
                        task.cancel()
            on_info({})
            await asyncio.sleep(3)


class RX888(Radio):
    band, base = "hf", "http://127.0.0.1:8090"
    offline = "rxapp isn't running. Start it with run_rxapp.sh in the RX888 folder"

    @property
    def coverage(self):
        return min(HF_LIMIT, (self.health.get("adc_rate_hz") or 2 * HF_LIMIT) / 2)

    def state(self, h):
        d = super().state(h)
        if h.get("band") != "hf":
            d.update(ok=False, error="on its VHF input. “Switch receiver here” in an HF tab brings it back")
        return d


class B210(Radio):
    band, base = "vhf", "http://127.0.0.1:8092"

    def __init__(self, base=None, services=None):
        self.services = services
        super().__init__(base)

    @property
    def offline(self):
        return self.services.error if self.services else "The B210's backend isn't running"

    def state(self, h):
        d = super().state(h)
        if d["ok"] and not (h.get("vhf") or {}).get("locked"):
            d.update(ok=False, error="its tuner isn't answering")
        return d

    def info(self):
        """The page's "vhf" tuner."""
        v = self.health.get("vhf") or {}
        return {"id": 0, "center_hz": v.get("center_hz"), "span_hz": 2 * v.get("window_hz", 11.04e6), "gain_db": v.get("gain_db")}

    async def hold(self, freq):
        """Someone tunes by hand: keep the voice session from moving the tuner away, unless a page already holds it
        where this station can be heard."""
        f = (await self.call("GET", "/api/voice/focus"))["focus"]
        v = self.health.get("vhf") or {}
        near = abs(freq - (v.get("center_hz") or 0)) < v.get("window_hz", 0)
        if f != "pause" and not (f and near):
            await self.call("POST", "/api/voice/focus", {"focus": "pause"})
            await asyncio.sleep(1.5)            # it looks once a second

    async def create(self, freq, mode):
        if not VHF_RANGE[0] <= freq <= VHF_RANGE[1]:
            raise ValueError("the B210 covers 50 MHz to 6 GHz")
        if self.last["ok"]:
            await self.hold(freq)
        return await super().create(freq, mode)

    async def tune(self, ssrc, body):
        if body.get("freq_hz"):
            await self.hold(body["freq_hz"])
        return await super().tune(ssrc, body)

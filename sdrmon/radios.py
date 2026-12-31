# SPDX-License-Identifier: GPL-3.0-or-later
"""The two radios. Each is run by an sdrapp and used here through its API: the RX888's is hf/ (port 8093), the B210's
vhf/ (port 8092); services.py starts them. For Explore this keeps one listening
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
LISTEN_HZ = 0.15e6                  # what a channel needs either side of its frequency


class Refused(ValueError):
    """sdrapp answered no; status is its HTTP status."""

    def __init__(self, status, detail):
        super().__init__(detail)
        self.status = status


class Radio:
    band, base = "", ""

    def __init__(self, base=None, backend=None):
        self.backend = backend
        self.base = base or self.base
        self.channels = {}                  # ssrc -> sdrapp's description, only ours
        self.last = {"ok": False, "error": "Connecting"}
        self.health = {}

    @property
    def offline(self):
        return self.backend.error if self.backend else "This radio's backend isn't running"

    @property
    def paused(self):
        return bool(self.backend and self.backend.paused)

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
                    raise Refused(r.status, detail if isinstance(detail, str) else f"sdrapp refused this ({r.status})")
                return d
        except (aiohttp.ClientError, asyncio.TimeoutError) as e:
            raise ConnectionError(self.offline) from e

    def state(self, h):
        """sdrapp's health -> what the page shows."""
        return {"ok": bool(h.get("ok")), "samprate": h.get("input_samprate"), "if_power_db": h.get("if_power_db"),
                "rf_gain_db": h.get("rf_gain_db"), "overloads": h.get("overloads_recent"),
                "error": None if h.get("ok") else self.backend.silent() if self.backend else "its radiod isn't answering"}

    async def _watch(self):
        """Once a second: sdrapp's health and our channels' levels. A channel sdrapp has forgotten (it restarted) is
        dropped here too, and the page makes a new one."""
        while True:
            try:
                self.health = await self.call("GET", "/api/health")
                self.last = self.state(self.health) if not self.paused else {"ok": False, "error": self.offline}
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
                log.exception("sdrapp")
            await asyncio.sleep(1)

    # -- our channels ---------------------------------------------------------------------------------
    # auto: Explore puts back a channel a restart lost. Nobody clicked, so the radio stays with the tab that has it.
    async def claim(self, freq):
        """Explore was clicked: this radio is its now (sdrapp/ownership.py)."""
        await self.call("POST", "/api/voice/focus", {"focus": "hf", "owner": "explore"})

    async def create(self, freq, mode, auto=False):
        if not self.last["ok"]:
            raise ConnectionError(self.last["error"])
        if not auto:
            await self.claim(freq)
        d = await self.call("POST", "/api/channels", {"freq_hz": freq, "mode": mode, "label": LABEL, "band": self.band, "keep_tuner": auto})
        self.channels[d["ssrc"]] = d
        return d

    async def tune(self, ssrc, body):
        if body.get("freq_hz"):
            await self.claim(body["freq_hz"])
        d = self.channels[ssrc] = await self.call("PATCH", f"/api/channels/{ssrc}", body)
        return d

    async def owns(self, ssrc):
        """Is this one of this sdrapp's channels (any page's)?"""
        with contextlib.suppress(ConnectionError, Refused):
            return any(c["ssrc"] == ssrc for c in await self.call("GET", "/api/channels"))
        return False

    async def panels(self, wanted: asyncio.Queue, on_info, on_frame):
        """Relay one page's panel feeds. `wanted` carries its list of HF ranges. Reconnects when sdrapp is back."""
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
                                on_frame(m.data)            # feed 0 is an sdrapp's tuner window: only the B210's counts
                    finally:
                        task.cancel()
            on_info({})
            await asyncio.sleep(3)


class RX888(Radio):
    band, base = "hf", "http://127.0.0.1:8093"

    @property
    def coverage(self):
        return min(HF_LIMIT, (self.health.get("adc_rate_hz") or 2 * HF_LIMIT) / 2)


class B210(Radio):
    band, base = "vhf", "http://127.0.0.1:8092"

    def state(self, h):
        d = super().state(h)
        if d["ok"] and not (h.get("vhf") or {}).get("locked"):
            d.update(ok=False, error="its tuner isn't answering")
        return d

    def info(self):
        """The page's "vhf" tuner."""
        v = self.health.get("vhf") or {}
        return {"id": 0, "center_hz": v.get("center_hz"), "span_hz": 2 * v.get("window_hz", 11.04e6), "gain_db": v.get("gain_db")}

    async def claim(self, freq):
        """The tuner goes to freq unless it hears it already, and keeps what it can of what other tabs use. The voice session
        carries on with the windows still in view."""
        await self.call("POST", "/api/voice/focus", {"focus": "pause", "owner": "explore", "need": [freq - LISTEN_HZ, freq + LISTEN_HZ]})

    async def create(self, freq, mode, auto=False):
        if not VHF_RANGE[0] + LISTEN_HZ <= freq <= VHF_RANGE[1] - LISTEN_HZ:
            raise ValueError("the B210 covers 50 MHz to 6 GHz")
        return await super().create(freq, mode, auto)

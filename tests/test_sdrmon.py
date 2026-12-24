# SPDX-License-Identifier: GPL-3.0-or-later
"""No radio needed: .venv/bin/python -m unittest discover tests"""
import struct
import unittest

import numpy as np
from aiohttp.test_utils import TestClient, TestServer

from sdrmon.b210 import BANDS, HIGH, LOW, MODES, B210, tuner_for
from sdrmon.rx888 import RX888
from sdrmon.server import make_app
from sdrmon.wire import panel_frame


class Offline(B210):
    """A B210 that isn't there."""
    async def start(self):
        self.error = "not connected"

    async def stop(self):
        pass


class Pure(unittest.TestCase):
    def test_frame_is_what_the_page_reads(self):
        b = panel_frame(7, 88e6, 3500.0, np.array([-90, -80]), 12.5)      # offsets as in web/panels.js
        self.assertEqual((struct.unpack_from("<I", b, 0)[0], struct.unpack_from("<d", b, 4)[0],
                          struct.unpack_from("<f", b, 12)[0], struct.unpack_from("<I", b, 16)[0],
                          struct.unpack_from("<d", b, 20)[0]), (7, 88e6, 3500.0, 2, 12.5))
        self.assertEqual(list(np.frombuffer(b[28:], "<f4")), [-90, -80])

    def test_tuner_always_hears_the_station(self):
        b = B210()
        half = (b.window[1] - b.window[0]) / 2
        stations = [f for lo, hi, _ in BANDS for f in (lo, hi)] + [98.5e6, LOW + 0.2e6, HIGH - 0.2e6, 2.45e9]
        for f in stations:
            b.center = tuner_for(f, half)
            for mode in MODES:
                self.assertTrue(b.audible(f, mode), (f, mode))


class NoRadios(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.c = TestClient(TestServer(make_app(Offline(), RX888("http://127.0.0.1:9"))))
        await self.c.start_server()

    async def asyncTearDown(self):
        await self.c.close()

    async def test_page_and_state_without_either_radio(self):
        for path in ("/", "/app.js", "/panels.js", "/api/info", "/api/region.js", "/api/channels"):
            self.assertEqual((await self.c.get(path)).status, 200, path)
        r = (await (await self.c.get("/api/info")).json())["radios"]
        self.assertFalse(r["hf"]["ok"] or r["vhf"]["ok"])
        ws = await self.c.ws_connect("/ws/panels")
        await ws.send_json({"ranges": [[0, 2e6], [88e6, 108e6]]})
        self.assertEqual((await ws.receive_json())["coverage_hz"], 64.8e6)
        await ws.close()

    async def test_errors_are_readable(self):
        r = await self.c.post("/api/channels", json={"band": "hf", "freq_hz": 1e6, "mode": "am"})
        self.assertEqual(r.status, 503)
        self.assertIn("rxapp", (await r.json())["detail"])
        r = await self.c.post("/api/channels", json={"band": "vhf", "freq_hz": 1e6, "mode": "am"})
        self.assertEqual(r.status, 400)
        r = await self.c.patch("/api/channels/12345", json={"freq_hz": 1e6})        # not ours
        self.assertEqual(r.status, 404)

    async def test_other_sites_are_refused(self):
        self.assertEqual((await self.c.get("/", headers={"Host": "evil.example"})).status, 403)
        self.assertEqual((await self.c.get("/ws/panels", headers={"Origin": "http://evil.example"})).status, 403)


if __name__ == "__main__":
    unittest.main()

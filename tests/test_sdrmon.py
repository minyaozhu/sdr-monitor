# SPDX-License-Identifier: GPL-3.0-or-later
"""No radio needed: .venv/bin/python -m unittest discover tests"""
import asyncio
import re
import unittest
from pathlib import Path

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from sdrmon.radios import B210, RX888
from sdrmon.server import make_app

ROOT = Path(__file__).resolve().parent.parent


class NoBackend:
    def __init__(self, name):
        self.error = f"The {name} isn't connected"

    def why(self):
        return self.error


class NoServices:
    hf, vhf = NoBackend("RX888"), NoBackend("B210")

    async def start(self):
        pass

    async def stop(self):
        pass


def monitor(rx, b):
    s = NoServices()
    return TestClient(TestServer(make_app(B210(b, s.vhf), RX888(rx, s.hf), s)))


class NoRadios(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.c = monitor("http://127.0.0.1:9", "http://127.0.0.1:9")
        await self.c.start_server()

    async def asyncTearDown(self):
        await self.c.close()

    async def test_page_and_state_without_either_radio(self):
        for path in ("/", "/p25.html", "/both/index.html", "/both/panels.js", "/both/api/info", "/both/api/channels"):
            self.assertEqual((await self.c.get(path)).status, 200, path)
        r = (await (await self.c.get("/both/api/info")).json())["radios"]
        self.assertFalse(r["hf"]["ok"] or r["vhf"]["ok"])
        ws = await self.c.ws_connect("/both/ws/panels")
        await ws.send_json({"ranges": [[0, 2e6], [88e6, 108e6]]})
        self.assertEqual((await ws.receive_json(timeout=3))["coverage_hz"], 64.8e6)
        await ws.close()

    async def test_errors_are_readable(self):
        for path, body, status, text in (("/both/api/channels", {"band": "hf", "freq_hz": 1e6, "mode": "am"}, 503, "RX888"),
                                         ("/both/api/channels", {"band": "vhf", "freq_hz": 1e6, "mode": "am"}, 400, "50 MHz"),
                                         ("/api/tv/start", {"channel": 20}, 503, "B210")):
            r = await self.c.post(path, json=body)
            self.assertEqual(r.status, status)
            self.assertIn(text, (await r.json())["detail"])
        self.assertEqual((await self.c.patch("/both/api/channels/12345", json={"freq_hz": 1e6})).status, 404)   # not ours

    async def test_other_sites_are_refused(self):
        self.assertEqual((await self.c.get("/", headers={"Host": "evil.example"})).status, 403)
        self.assertEqual((await self.c.get("/both/ws/panels", headers={"Origin": "http://evil.example"})).status, 403)


class Routing(unittest.IsolatedAsyncioTestCase):
    """Which sdrapp gets a call. Two stand-ins answer with their name."""
    async def stand_in(self, name, ssrc):
        app = web.Application()

        async def anything(request):
            self.seen.append((name, request.raw_path, dict(request.headers), await request.read()))
            if request.path == "/api/channels" and request.method == "GET":
                return web.json_response([{"ssrc": ssrc, "kind": "air"}])
            if request.path == "/api/stream":
                r = web.StreamResponse()
                await r.prepare(request)
                await r.write(b"one\n")
                await self.go.wait()
                await r.write(b"two\n")
                return r
            if request.path.startswith("/ws/audio"):
                ws = web.WebSocketResponse()
                await ws.prepare(request)
                await ws.send_str(name)
                await ws.send_bytes(b"\x01" + await ws.receive_bytes())
                await ws.close(code=4404)
                return ws
            return web.json_response({"radio": name, "sessions": [name], "focus": "pause"})
        app.router.add_route("*", "/{p:.*}", anything)
        s = TestServer(app)
        await s.start_server()
        self.addAsyncCleanup(s.close)
        return str(s.make_url("/")).rstrip("/")

    async def asyncSetUp(self):
        self.seen, self.go = [], asyncio.Event()
        self.c = monitor(await self.stand_in("rx888", 1), await self.stand_in("b210", 2))
        await self.c.start_server()

    async def asyncTearDown(self):
        await self.c.close()

    async def who(self, path, page="", method="GET", **kw):
        r = await self.c.request(method, path, headers={"Referer": f"http://127.0.0.1/{page}"} if page else {}, **kw)
        return (await r.json())["radio"]

    async def test_above_64_mhz_is_the_b210(self):
        for path in ("/api/airband", "/api/marine/vessels", "/api/aprs/stations", "/api/p25/trunk", "/api/uhf",
                     "/api/safety/incidents", "/api/tv", "/api/survey/last", "/api/scan/fm/stream",
                     "/api/broadcast/fm/stereo"):
            self.assertEqual(await self.who(path), "b210", path)
        for page in ("airband.html", "aprs.html", "marine.html", "p25.html?x=1", "uhfvoice.html", "tv.html", "uhf.html",
                     "survey.html?range=lband", "safety.html", "both/index.html"):
            for path in ("/api/voice/focus", "/api/health", "/api/stats/reset"):
                self.assertEqual(await self.who(path, page), "b210", (page, path))

    async def test_hf_stays_on_the_rx888(self):
        for path in ("/api/ft8", "/api/wspr/spots", "/api/sstv", "/api/ssb/channels", "/api/scans/stream",
                     "/api/scan/am/stream", "/api/broadcast/stations", "/api/region.js", "/api/safety?radio=rx888"):
            self.assertEqual(await self.who(path), "rx888", path)
        for page in ("ft8.html?proto=ft4", "wspr.html", "cw.html", "sstv.html", "ssb.html", ""):
            self.assertEqual(await self.who("/api/voice/focus", page), "rx888", page)
        self.assertEqual(await self.who("/api/survey/last?page=hf&radio=rx888", "survey.html?range=hf"), "rx888")

    async def test_pages_with_both(self):
        self.assertEqual(await self.who("/api/voice/focus?radio=b210", "broadcast.html"), "b210")
        self.assertEqual(await self.who("/api/voice/focus?radio=rx888", "safety.html"), "rx888")
        for band, name in (("vhf", "b210"), ("hf", "rx888")):
            self.assertEqual(await self.who("/api/channels", "broadcast.html", "POST", json={"band": band}), name)
            self.assertEqual(self.seen[-1][3], b'{"band": "%s"}' % band.encode())       # read to choose, still sent on
        self.assertEqual(await self.who("/api/channels/1", method="PATCH", json={}), "rx888")
        self.assertEqual(await self.who("/api/channels/2", method="PATCH", json={}), "b210")

    async def test_old_recordings_stay_reachable(self):
        self.assertEqual(await self.who("/api/airband/clip/20200101-000000/a.wav"), "rx888")       # not in data/vhf
        self.assertEqual(await self.who("/api/airband/transmissions?session=20200101-000000"), "rx888")
        self.assertEqual((await (await self.c.get("/api/airband")).json())["sessions"], ["rx888", "b210"])

    async def test_audio_socket_finds_its_radio(self):
        for ssrc, name in ((1, "rx888"), (2, "b210")):
            ws = await self.c.ws_connect(f"/ws/audio/{ssrc}?since=1.5")
            self.assertEqual(await ws.receive_str(), name)
            await ws.send_bytes(b"\x02")
            self.assertEqual(await ws.receive_bytes(), b"\x01\x02")
            await ws.receive()
            self.assertEqual(ws.close_code, 4404)

    async def test_a_call_arrives_unchanged_and_streams(self):
        await self.c.post("/api/echo/a%2Fb?x=1%202", data=b"{}", headers={"X-Forwarded-For": "9.9.9.9"})
        _, path, headers, body = next(x for x in self.seen if "echo" in x[1])
        self.assertEqual((path, body, headers["X-Forwarded-For"]), ("/api/echo/a%2Fb?x=1%202", b"{}", "9.9.9.9"))
        r = await self.c.post("/api/stream")
        self.assertEqual(await asyncio.wait_for(r.content.readline(), 2), b"one\n")
        self.go.set()
        self.assertEqual(await r.content.read(), b"two\n")

    async def test_other_sites_cannot_reach_either(self):
        r = await self.c.post("/api/echo/x", headers={"Origin": "http://evil.example"})
        self.assertEqual((r.status, [x for x in self.seen if "echo" in x[1]]), (403, []))


class Names(unittest.TestCase):
    def test_nothing_shared_with_rx888_radio(self):
        """Multicast groups, ports and process names: the two backends' differ, and from a separate rx888-radio's."""
        text = "".join(p.read_text() for p in [*(ROOT / "vhf" / "sdrapp").glob("*.py"), ROOT / "vhf" / "voice_session.py"])
        hf = "".join((ROOT / "hf" / "sdrapp" / f"{n}.py").read_text() for n in ("config", "supervisor"))
        for name in ("rx888-status.local", "rxapp-pcm.local", '"8090"', '"8092"', "b210-", '"ka9q-radio/src/radiod"'):
            self.assertNotIn(name, hf)
        for name in ("voice-ais.local", "voice-aprs.local", "voice-adsb.local", "voice-p25.local", '"tv-iq.local"',
                     "rx888-status.local", "rxapp-pcm.local", '"8090"', "17355, 23471"):
            self.assertNotIn(name, text)
        match = re.search(r'RADIOD_MATCH = "([^"]+)"', text).group(1)
        self.assertNotIn("ka9q-radio/src/radiod", match)
        self.assertNotIn("ka9q-radio/src/radiod", "../tools/ka9q-radio/src/b210-radiod state/b210.conf")

    def test_self_contained(self):
        """Nothing in the code reaches for a file outside this folder."""
        for p in [*(ROOT / "sdrmon").glob("*.py"), *(ROOT / "hf").rglob("*.py"), *(ROOT / "vhf").rglob("*.py"),
                  *(ROOT / "scripts").iterdir(), ROOT / "setup.sh", ROOT / "run.sh"]:
            if p.is_file():
                self.assertNotRegex(p.read_text(), r"RX888_DIR|\.\./RX888|/Users/", p)
        for p in [*(ROOT / "hf").rglob("*"), *(ROOT / "vhf").rglob("*")]:
            if p.is_symlink():
                self.assertTrue(p.resolve().is_relative_to(ROOT), p)


if __name__ == "__main__":
    unittest.main()

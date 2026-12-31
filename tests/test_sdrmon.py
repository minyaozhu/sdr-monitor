# SPDX-License-Identifier: GPL-3.0-or-later
"""No radio needed: .venv/bin/python -m unittest discover tests"""
import asyncio
import json
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from sdrmon import services
from sdrmon.login import Gate
from sdrmon.radios import B210, RX888
from sdrmon.server import B, R, make_app, radio_for

ROOT = Path(__file__).resolve().parent.parent


class FakeCall:
    def __init__(self, app, path):
        self.app, self.path, self.query, self.headers, self.method = app, path, {}, {}, "GET"


class NoBackend:
    paused = busy = False

    def __init__(self, name):
        self.error = f"The {name} isn't connected"

    def silent(self):
        return self.error


class NoServices:
    hf, vhf = NoBackend("RX888"), NoBackend("B210")

    async def start(self):
        pass

    async def stop(self):
        pass


def monitor(rx, b, gate=None):
    s = NoServices()
    return TestClient(TestServer(make_app(B210(b, s.vhf), RX888(rx, s.hf), s, gate or Gate())))


class NoRadios(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.c = monitor("http://127.0.0.1:9", "http://127.0.0.1:9")
        await self.c.start_server()

    async def asyncTearDown(self):
        await self.c.close()

    async def test_page_and_state_without_either_radio(self):
        for path in ("/", "/p25.html", "/explore.html", "/explore.js", "/both/api/info", "/both/api/channels"):
            self.assertEqual((await self.c.get(path)).status, 200, path)
        r = (await (await self.c.get("/both/api/info")).json())["radios"]
        self.assertFalse(r["hf"]["ok"] or r["vhf"]["ok"])
        ws = await self.c.ws_connect("/both/ws/panels")
        await ws.send_json({"ranges": [[0, 2e6], [88e6, 108e6]]})
        self.assertEqual((await ws.receive_json(timeout=3))["coverage_hz"], 64.8e6)
        await ws.close()

    async def test_an_hf_page_leaves_the_b210_alone(self):
        """Its displays cost about half a core, and SSB, Weak Signal and shortwave throw them away."""
        for says, dialled in (({"vhf": False}, []), ({}, ["/ws/panels"])):
            got, up = [], web.Application()

            async def panels(request):
                got.append(request.path)
                ws = web.WebSocketResponse()
                await ws.prepare(request)
                async for _ in ws:
                    pass
                return ws
            up.router.add_get("/ws/panels", panels)
            b210 = TestServer(up)
            await b210.start_server()
            c = monitor("http://127.0.0.1:9", str(b210.make_url("")).rstrip("/"))
            await c.start_server()
            ws = await c.ws_connect("/ws/panels")
            await ws.send_json({"ranges": [[3.5e6, 4e6]], **says})
            self.assertEqual((await ws.receive_json(timeout=3))["coverage_hz"], 64.8e6)
            await asyncio.sleep(0.3)
            self.assertEqual(got, dialled)
            await ws.close()
            await c.close()
            await b210.close()

    async def test_bookmarks_of_the_removed_pages_open_explore(self):
        for path, to in (("/both/index.html", "/#explore"), ("/both/", "/#explore"), ("/uhf.html", "/#uhf"), ("/survey.html", "/#explore"),
                         ("/survey.html?range=lband", "/#lband"), ("/survey.html?range=//evil.example", "/#explore")):
            r = await self.c.get(path, allow_redirects=False)
            self.assertEqual((r.status, r.headers["Location"]), (302, to), path)

    async def test_errors_are_readable(self):
        for path, body, status, text in (("/both/api/channels", {"band": "hf", "freq_hz": 1e6, "mode": "am"}, 503, "RX888"),
                                         ("/both/api/channels", {"band": "vhf", "freq_hz": 1e6, "mode": "am"}, 400, "50 MHz"),
                                         ("/api/tv/start", {"channel": 20}, 503, "B210")):
            r = await self.c.post(path, json=body)
            self.assertEqual(r.status, status)
            self.assertIn(text, (await r.json())["detail"])
        self.assertEqual((await self.c.patch("/both/api/channels/12345", json={"freq_hz": 1e6})).status, 404)   # not ours

    async def test_other_sites_are_refused(self):
        r = await self.c.get("/", headers={"Host": "evil.example"}, allow_redirects=False)
        self.assertEqual((r.status, r.headers["Location"]), (303, "/login?next=%2F"))
        self.assertEqual((await self.c.get("/both/ws/panels", headers={"Origin": "http://evil.example"})).status, 403)


class Routing(unittest.IsolatedAsyncioTestCase):
    """Which sdrapp gets a call. Two stand-ins answer with their name."""
    async def stand_in(self, name, ssrc):
        app = web.Application()

        async def anything(request):
            self.seen.append((name, request.raw_path, dict(request.headers), await request.read()))
            if request.path == "/api/channels" and request.method == "POST" and b"freq_hz" in self.seen[-1][3]:
                return web.json_response({"ssrc": ssrc, "kind": "listen", **await request.json()})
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
            return web.json_response({"radio": name, "sessions": [name], "focus": "pause", "ok": True, "vhf": {"locked": True}})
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
        for page in ("airband.html", "aprs.html", "marine.html", "p25.html?x=1", "uhfvoice.html", "tv.html", "safety.html"):
            for path in ("/api/voice/focus", "/api/health", "/api/stats/reset"):
                self.assertEqual(await self.who(path, page), "b210", (page, path))

    async def test_hf_stays_on_the_rx888(self):
        for path in ("/api/ft8", "/api/wspr/spots", "/api/sstv", "/api/ssb/channels", "/api/scans/stream",
                     "/api/scan/am/stream", "/api/broadcast/stations", "/api/region.js", "/api/safety?radio=rx888"):
            self.assertEqual(await self.who(path), "rx888", path)
        for page in ("ft8.html?proto=ft4", "wspr.html", "cw.html", "sstv.html", "ssb.html", ""):
            self.assertEqual(await self.who("/api/voice/focus", page), "rx888", page)
        self.assertEqual(await self.who("/api/survey/last?page=hf&radio=rx888", "explore.html"), "rx888")
        self.assertEqual(await self.who("/api/voice/focus?radio=b210", "explore.html"), "b210")

    async def test_pages_with_both(self):
        self.assertEqual(await self.who("/api/voice/focus?radio=b210", "broadcast.html"), "b210")
        self.assertEqual(await self.who("/api/voice/focus?radio=rx888", "safety.html"), "rx888")
        for band, name in (("vhf", "b210"), ("hf", "rx888")):
            self.assertEqual(await self.who("/api/channels", "broadcast.html", "POST", json={"band": band}), name)
            self.assertEqual(self.seen[-1][3], b'{"band": "%s"}' % band.encode())       # read to choose, still sent on
        for radio in ("rx888", "b210"):                # the Explore tab always says which
            for path in ("/api/zoom/find?near_hz=1e7&", "/api/health?", "/api/survey/last?page=hf&"):
                self.assertEqual(await self.who(f"{path}radio={radio}", "explore.html"), radio, path)
        self.assertEqual(await self.who("/api/channels/1", method="PATCH", json={}), "rx888")
        self.assertEqual(await self.who("/api/channels/2", method="PATCH", json={}), "b210")

    async def test_a_click_on_explore_takes_the_radio_a_restart_does_not(self):
        async with asyncio.timeout(5):
            while not all(x["ok"] for x in (await (await self.c.get("/both/api/info")).json())["radios"].values()):
                await asyncio.sleep(0.05)
        for band, f, auto, calls in (
                ("vhf", 931.7e6, False, [{"focus": "pause", "owner": "explore", "need": [931.55e6, 931.85e6]}, False]),
                ("hf", 7.2e6, False, [{"focus": "hf", "owner": "explore"}, False]),
                ("vhf", 931.7e6, True, [True]), ("hf", 7.2e6, True, [True])):
            self.seen.clear()
            r = await self.c.post("/both/api/channels", json={"band": band, "freq_hz": f, "mode": "am", "auto": auto})
            self.assertEqual(r.status, 200, await r.text())
            sent = [(p, json.loads(b)) for _, p, _, b in self.seen if b]
            self.assertEqual([d if p == "/api/voice/focus" else d["keep_tuner"] for p, d in sent], calls)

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

    async def test_what_both_know_comes_from_the_one_plugged_in(self):
        app = self.c.server.app
        for hf, vhf, name in ((True, True, "rx888"), (False, True, "b210"), (False, False, "rx888")):
            app[R].last, app[B].last = {"ok": hf}, {"ok": vhf}
            for path in ("/api/broadcast/stations", "/api/region.js"):
                self.assertIs(await radio_for(FakeCall(app, path)), app[R if name == "rx888" else B], (hf, vhf, path))
            self.assertIs(await radio_for(FakeCall(app, "/api/ssb/channels")), app[R])

    async def test_a_call_arrives_unchanged_and_streams(self):
        await self.c.post("/api/echo/a%2Fb?x=1%202", data=b"{}", headers={"X-Test": "9.9.9.9"})
        _, path, headers, body = next(x for x in self.seen if "echo" in x[1])
        self.assertEqual((path, body, headers["X-Test"]), ("/api/echo/a%2Fb?x=1%202", b"{}", "9.9.9.9"))
        r = await self.c.post("/api/stream")
        self.assertEqual(await asyncio.wait_for(r.content.readline(), 2), b"one\n")
        self.go.set()
        self.assertEqual(await r.content.read(), b"two\n")

    async def test_pausing_a_radio(self):
        """One call for every page, for either radio. It asks before it cuts a recording short; what both know then comes from the other."""
        for name, key, kept, other in (("b210", B, "/api/adsb/aircraft", "rx888"), ("rx888", R, "/api/region", "b210")):
            asked, radio = [], self.c.app[key]
            radio.backend = b = mock.Mock(paused=False, busy=False, error=f"The {name} is paused")

            async def pause(on):
                asked.append(on)
                b.paused = on
            b.pause = pause
            says, call = {"/api/tv": {"recording": None}, "/api/channels": [{"ssrc": 5, "recording": False}]}, radio.call

            async def calls(method, path, body=None):
                return says[path] if path in says else await call(method, path, body)
            radio.call = calls

            async def press(**d):
                return (await self.c.post(f"/both/api/{name}/pause", json=d)).status
            self.assertEqual(await press(paused="no"), 400)
            says["/api/tv"]["recording"] = "x.ts"
            self.assertEqual((await press(paused=True), asked), (409, []))
            says["/api/tv"]["recording"], says["/api/channels"][0]["recording"] = None, True
            self.assertEqual((await press(paused=True), asked), (409, []))
            self.assertEqual((await press(paused=True, force=True), asked), (200, [True]))
            info = await (await self.c.get("/both/api/info")).json()
            self.assertEqual({k: info[k]["paused"] for k in ("b210", "rx888")}, {"b210": name == "b210", "rx888": name == "rx888"})
            for _ in range(60):
                if not radio.last["ok"]:
                    break
                await asyncio.sleep(0.05)
            self.assertEqual(await self.who(kept), other)
            self.assertEqual((await press(paused=False), asked), (200, [True, False]))
            says["/api/channels"][0]["recording"] = False
            self.assertEqual((await press(paused=True), asked[-1]), (200, True))
            b.paused = False
            for _ in range(60):
                if radio.last["ok"]:
                    break
                await asyncio.sleep(0.05)

    async def test_other_sites_cannot_reach_either(self):
        r = await self.c.post("/api/echo/x", headers={"Origin": "http://evil.example"})
        self.assertEqual((r.status, [x for x in self.seen if "echo" in x[1]]), (403, []))


class FromElsewhere(Routing):
    """Another device, through tailscale serve on this Mac."""
    NAME = "my-mac.tail1234.ts.net"
    VIA = {"Host": NAME, "X-Forwarded-For": "100.64.0.9", "X-Forwarded-Proto": "https"}

    async def asyncSetUp(self):
        self.seen, self.go = [], asyncio.Event()
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.gate = Gate(Path(d.name) / "auth.json")
        self.c = monitor(await self.stand_in("rx888", 1), await self.stand_in("b210", 2), self.gate)
        await self.c.start_server()

    async def ask(self, path, method="GET", cookie=None, **headers):
        h = self.VIA | {k.replace("_", "-"): v for k, v in headers.items()} | ({"Cookie": cookie} if cookie else {})
        return await self.c.request(method, path, headers=h, allow_redirects=False)

    async def sign_in(self, password, go="/"):
        r = await self.c.post("/login", data={"password": password, "next": go}, allow_redirects=False,
                              headers=self.VIA | {"Origin": f"https://{self.NAME}"})
        return r, r.headers.get("Set-Cookie", "").split(";")[0]

    async def test_nothing_without_the_password(self):
        async def refused(**kw):
            for path, status in (("/", 303), ("/tv.html", 303), ("/both/index.html", 303), ("/explore.js", 303), ("/api/tv", 401),
                                 ("/api/voice/focus", 401), ("/both/api/info", 401), ("/ws/audio/1", 401), ("/both/ws/panels", 401)):
                self.assertEqual((await self.ask(path, **kw)).status, status, path)
            self.assertEqual((await self.ask("/api/tv/start", "POST", **kw)).status, 401)
        await refused()                                                       # no password set yet
        self.assertEqual((await self.sign_in(""))[0].status, 200)
        self.gate.auth.set_password("correct horse")
        await refused()
        await refused(cookie="sdrapp_session=99999999999.00")
        r, cookie = await self.sign_in("wrong horse")
        self.assertEqual((r.status, cookie), (200, ""))
        self.assertEqual([x for x in self.seen if "X-Forwarded-For" in x[2]], [])   # neither radio heard of it
        self.assertEqual((await self.c.get("/api/tv", headers={"Tailscale-User-Login": "x"})).status, 401)

    async def test_one_sign_in_for_both_radios(self):
        self.gate.auth.set_password("correct horse")
        r, cookie = await self.sign_in("correct horse", "/tv.html?x=1")
        self.assertEqual((r.status, r.headers["Location"]), (303, "/tv.html?x=1"))
        for part in ("Secure", "HttpOnly", "SameSite=Lax"):
            self.assertIn(part, r.headers["Set-Cookie"])
        self.assertEqual((await self.ask("/tv.html", cookie=cookie)).status, 200)
        for path, name in (("/api/tv", "b210"), ("/api/ft8", "rx888")):
            self.assertEqual((await (await self.ask(path, cookie=cookie)).json())["radio"], name)
            self.assertIn(cookie, self.seen[-1][2]["Cookie"])                 # the sdrapps check it again
            self.assertEqual(self.seen[-1][2]["X-Forwarded-For"], "100.64.0.9")
        ws = await self.c.ws_connect("/ws/audio/2", headers=self.VIA | {"Cookie": cookie, "Origin": f"https://{self.NAME}"})
        self.assertEqual(await ws.receive_str(), "b210")
        await ws.send_bytes(b"\x02")
        self.assertEqual(await ws.receive_bytes(), b"\x01\x02")
        await ws.close()
        r = await self.ask("/logout", cookie=cookie)
        self.assertEqual((r.status, r.headers["Location"]), (303, "/login"))
        self.assertRegex(r.headers["Set-Cookie"], r'^sdrapp_session="";.*Max-Age=0')
        self.gate.auth.set_password("a new password")                         # signs every device out
        self.gate.auth._mtime = None
        self.assertEqual((await self.ask("/api/tv", cookie=cookie)).status, 401)

    async def test_other_sites_get_nothing(self):
        self.gate.auth.set_password("correct horse")
        _, cookie = await self.sign_in("correct horse")
        self.assertEqual((await self.c.get("/api/tv", headers={"Host": "evil.example"})).status, 401)     # a rebound name
        self.assertEqual((await self.ask("/api/tv", cookie=cookie, Origin="https://evil.example")).status, 403)
        for go in ("//evil.example", "/\\evil.example", "https://evil.example", "/\r\nX: y"):
            self.assertEqual((await self.sign_in("correct horse", go))[0].headers["Location"], "/", go)
        for _ in range(10):
            await self.sign_in("wrong horse")
        self.assertEqual((await self.sign_in("correct horse"))[0].status, 200)    # locked for ten minutes


class Backends(unittest.IsolatedAsyncioTestCase):
    async def tries(self, lives):
        """The waits between starts of a backend that lives so many seconds each time."""
        waits, clock, lives = [], [0.0], iter(lives)

        class P:
            returncode = 1

            async def wait(self):
                clock[0] += next(lives)

        async def start(*a, **k):
            return P()

        async def sleep(s):
            waits.append(s)

        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(services.asyncio, "create_subprocess_exec", start), \
                mock.patch.object(services.asyncio, "sleep", sleep), \
                mock.patch.object(services.time, "monotonic", lambda: clock[0]), \
                self.assertLogs(services.log, "WARNING") as logged:
            b = services.VHF()
            b.data = Path(d)
            with self.assertRaises(RuntimeError):         # out of lives
                await b._keep("backend", [])
        return waits, len(logged.output)

    async def test_a_radio_that_is_not_there(self):
        """Tried less and less often, at most a minute apart, and the log goes quiet."""
        self.assertEqual(await self.tries([1] * 8), ([5, 10, 20, 40, 60, 60, 60, 60], 5))

    async def test_a_radio_that_ran_is_started_again_soon(self):
        self.assertEqual((await self.tries([1, 1, 1, 3600, 1]))[0], [5, 10, 20, 5, 10])

    def test_low_band_only_within_reach(self):
        hf = services.HF()
        self.assertFalse(hf.ready({"ok": True, "adc_rate_hz": 64.8e6}))
        self.assertFalse(hf.ready({"ok": True}))
        self.assertTrue(hf.ready({"ok": True, "adc_rate_hz": 129.6e6}))
        self.assertTrue(services.VHF().ready({"ok": True, "vhf": {"locked": True}}))
        self.assertTrue(hf.unneeded({"ok": True, "adc_rate_hz": 64.8e6}))
        self.assertFalse(hf.unneeded({"ok": True, "adc_rate_hz": 129.6e6}))
        self.assertFalse(hf.unneeded({"ok": False, "adc_rate_hz": 64.8e6}))        # radiod is restarting: wait and see
        self.assertFalse(services.VHF().unneeded({"ok": True, "vhf": {"locked": False}}))

    async def test_pause_stops_everything_and_lasts(self):
        """Its programs and radiod stop, a restarted monitor leaves it so, and resuming starts them; the last press counts."""
        async def nobody(pattern):
            return []

        def backend(d):
            class Sleeper(services.VHF):
                async def start(self):
                    self.settings = lambda: None
                    await super().start()

                def _keep(self, name, args, after=None):
                    return super()._keep(name, ["-c", "import time; time.sleep(60)"])
            b = Sleeper()
            b.data, b.folder = Path(d), "."
            return b

        async def running(b):
            for _ in range(200):
                if len(b.procs) == 2:
                    return list(b.procs.values())
                await asyncio.sleep(0.02)
            self.fail("not started")

        with tempfile.TemporaryDirectory() as d, mock.patch.object(services, "_pids", nobody):
            b = backend(d)
            await b.start()
            first = await running(b)
            await b.pause(True)
            self.assertTrue(all(p.returncode is not None for p in first))
            self.assertEqual((b.paused, b.busy, b.tasks, b.error), (True, False, [], "The B210 is paused"))
            await b.pause(True)                                     # from a second device: no harm
            again = backend(d)                                      # the monitor was restarted
            await again.start()
            self.assertEqual((again.paused, again.tasks), (True, []))
            await again.stop()
            await b.pause(False)
            second = await running(b)
            self.assertEqual((b.paused, b.busy, b.error), (False, False, "Starting the B210…"))
            self.assertEqual(b.silent(), "Starting the B210…")       # its radio takes some seconds more
            b.began -= services.START_SEC
            self.assertIn("plugged in", b.silent())
            self.assertFalse((Path(d) / "paused").exists())
            await asyncio.gather(b.pause(True), b.pause(False))     # changed their mind
            self.assertEqual((b.paused, b.busy), (False, False))
            await running(b)
            await asyncio.gather(b.pause(False), b.pause(True))
            self.assertEqual((b.paused, b.busy, b.tasks), (True, False, []))
            self.assertTrue(all(p.returncode is not None for p in second))

    async def test_the_low_band_session_follows_the_range(self):
        """Stopped at 0-32 MHz, without a warning, and started again at 0-64."""
        health, real, up = {"ok": True, "adc_rate_hz": 129.6e6}, asyncio.sleep, web.Application()

        async def answer(request):
            return web.json_response(health)

        async def until(what):
            for _ in range(500):
                if what():
                    return
                await real(0.02)
            self.fail("nothing happened")

        up.router.add_get("/api/health", answer)
        async with TestClient(TestServer(up)) as c:
            with tempfile.TemporaryDirectory() as d, \
                    mock.patch.object(services.asyncio, "sleep", lambda s: real(60 if s == 60 else 0.02)), \
                    self.assertNoLogs(services.log, "WARNING"):
                hf = services.HF()
                hf.data, hf.http, hf.folder = Path(d), c, "."
                task = asyncio.create_task(hf._keep("voice", ["-c", "import time; time.sleep(60)"], hf._ready))
                try:
                    await until(lambda: "voice" in hf.procs)
                    first = hf.procs["voice"]
                    await real(0.2)
                    self.assertIsNone(first.returncode)
                    health["adc_rate_hz"] = 64.8e6
                    await until(lambda: first.returncode is not None)
                    await real(0.2)
                    self.assertIs(hf.procs["voice"], first)            # not started again
                    health["adc_rate_hz"] = 129.6e6
                    await until(lambda: hf.procs["voice"] is not first)
                finally:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                    for p in (first, hf.procs["voice"]):
                        if p.returncode is None:
                            p.kill()
                            await p.wait()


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
        for old, new, pattern in (("src/b210-radiod", "bin/radiod-b210", match), ("src/rx888-129-radiod", "bin/radiod-rx888",
                                  re.search(r'RADIOD_MATCH = "([^"]+)"', hf).group(1))):
            conf = "b210" if "b210" in new else "rx888-129"
            for name in (old, new):                       # one started before the names changed is still known
                line = f"../tools/ka9q-radio/{name} state/{conf}.conf"
                self.assertNotIn("ka9q-radio/src/radiod", line)
                self.assertRegex(line, pattern)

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

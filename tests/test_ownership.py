# SPDX-License-Identifier: GPL-3.0-or-later
"""Who has the B210, and what the other tabs keep. No radio needed: a stand-in tuner, sdrapp's real rules."""
import asyncio
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "vhf"))
from fastapi import HTTPException  # noqa: E402

import voice_session as vs  # noqa: E402
from sdrapp import radio as rd, server, tv as tvmod  # noqa: E402
from sdrapp.ownership import Control, plan_centre, reaches  # noqa: E402
from sdrapp.vhf import WINDOW_HZ  # noqa: E402
from sdrmon.services import WINDOWS  # noqa: E402

ALL = vs.parse_windows(WINDOWS)
SPAN = {w.name: w.span for w in ALL}
TOGETHER = {"vhfhigh", "airband", "aprs", "marine"}


class Plan(unittest.TestCase):
    def test_the_vhf_windows_fit_together(self):
        for name in TOGETHER:
            c, _ = plan_centre(SPAN[name], list(SPAN.values()), WINDOW_HZ, None, SPAN[name][1])
            self.assertEqual({n for n, s in SPAN.items() if reaches(c, s, WINDOW_HZ)}, TOGETHER, name)
            self.assertTrue(all(not a < c < b for n, (a, b) in SPAN.items()), "its spike is between the windows")

    def test_it_stays_where_it_is_if_that_will_do(self):
        others = [SPAN[n] for n in TOGETHER]
        c, _ = plan_centre(SPAN["airband"], others, WINDOW_HZ, None, 138.5e6)
        self.assertEqual(plan_centre((162.4e6, 162.7e6), others, WINDOW_HZ, c, 161e6)[0], c)

    def test_the_owner_comes_first_then_the_most_important(self):
        c, kept = plan_centre((97.9e6, 98.2e6), [SPAN["airband"], SPAN["vhfhigh"]], WINDOW_HZ, 140.2e6, 98e6)
        self.assertTrue(reaches(c, (97.9e6, 98.2e6), WINDOW_HZ))
        self.assertEqual(kept, [SPAN["airband"]])
        c, kept = plan_centre((931.6e6, 931.9e6), [SPAN["airband"]], WINDOW_HZ, 140.2e6, 933.75e6)
        self.assertEqual((c, kept), (933.75e6, []))


class Tuner:
    """radio.vhf without a radio."""
    active, locked, gain_db = True, True, 30

    def __init__(self, centre):
        self.center_hz, self.moves = centre, []

    def in_window(self, f):
        return abs(f - self.center_hz) <= WINDOW_HZ

    def to_if(self, f):
        return f

    def info(self):
        return {"center_hz": self.center_hz, "window_hz": WINDOW_HZ, "locked": True}

    async def retune(self, hz):
        await asyncio.sleep(0)
        self.center_hz = hz
        self.moves.append(hz)

    async def set_gains(self, *a):
        pass


class NoSpectrum(vs.Session):
    """A window whose spectrum, recordings and decoders are left out: only whether it is received."""
    def _open_spectrum(self, freq, tiles=1):
        self.spec_freq = (freq, tiles)

    def finish(self, f, t0, t1):
        self.n_tx += 1


class Tabs(unittest.TestCase):
    """The real focus calls and the real voice crew, around a stand-in tuner."""

    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.dir = Path(d.name)
        self.radio = rd.Radio()
        self.radio.band, self.radio.vhf = "vhf", Tuner(98e6)
        self.radio._open, self.radio._close = self.opened, self.closed
        self.radio.ctl = mock.Mock()
        self.radio.others = server._in_use
        self.scan = asyncio.Lock()
        control = Control(self.dir / "voice_control.json")
        self.tv = tvmod.Tv(self.radio, SimpleNamespace(sweeping=False), self.dir, control=control, set_focus=server._write_focus)
        self.tv._start_pipeline = self.tv._stop_pipeline = lambda: None
        self.radio.on_takeover = self.tv.taken_over
        S = SimpleNamespace(radio=self.radio, tv=self.tv, rtp=SimpleNamespace(subs={}), p25live=SimpleNamespace(subs=set()),
                            scanner=SimpleNamespace(lock=self.scan), spectrum=SimpleNamespace(sweeping=False),
                            store=SimpleNamespace(event=lambda *a, **k: None))
        conf = SimpleNamespace(data_dir=self.dir, rtp_port=5004, iface_addr="127.0.0.1")
        for p in (mock.patch.object(server, "S", S), mock.patch.object(server, "CONFIG", conf), mock.patch.object(vs, "CONFIG", conf),
                  mock.patch.object(server, "FOCUS_FILE", control.path), mock.patch.object(vs, "call", self.call),
                  mock.patch.object(vs, "Session", NoSpectrum), mock.patch.object(rd.RUNTIME, "save", lambda: None),
                  mock.patch.object(rd.RUNTIME, "vhf_center_hz", 98e6), mock.patch.object(tvmod, "missing_tools", lambda: [])):
            p.start()
            self.addCleanup(p.stop)
        self.crew = vs.Crew(ALL, 0, "20260101-000000")
        for s in self.crew.sessions:
            s.ctl, s.audio, s.tx = mock.Mock(), SimpleNamespace(wanted=set()), SimpleNamespace(dmr_hz=set())
            for x in ("ais", "aprs", "p25"):
                if getattr(s, x) is not None:
                    m = mock.Mock(running=False, error=None, packets=0)
                    m.stations = SimpleNamespace(packets=0, s={})
                    m.vessels = SimpleNamespace(messages=0, v={})
                    setattr(s, x, m)
        self.now = time.time()

    async def opened(self, ch):
        ch.parked = False

    async def closed(self, ch):
        ch.parked = True

    def call(self, method, path, body=None, timeout=0):
        """The voice session's calls, answered by the real server functions."""
        if path == "/info":
            return {"band": "vhf", "vhf": {**self.radio.vhf.info(), "busy": server._tuner_busy()}}
        if path == "/voice/aim":
            try:
                return asyncio.run(server.voice_aim(server.Aim(**body)))
            except HTTPException as e:
                raise ValueError(e.detail)
        if path == "/channels" and method == "POST":
            self.assertTrue(body["keep_tuner"])
            return asyncio.run(server.S.radio.create(body["freq_hz"], body["mode"], kind=body["kind"], band="vhf", move_tuner=False)).to_dict()
        return []

    def look(self, sec=1.0):
        self.now += sec
        self.crew.look(self.now)
        self.crew.write_state(time.time())
        return {s.win.name for s in self.crew.sessions if s.on}

    def click(self, owner, focus="pause", mhz=None, **kw):
        need = [mhz * 1e6 - 15e4, mhz * 1e6 + 15e4] if mhz else None
        d = asyncio.run(server.set_focus(server.Focus(focus=focus, owner=owner, need=need, **kw)))
        self.look()
        return d

    def on(self):
        return self.look()

    def test_no_owner_everything_that_fits_is_received_without_rounds(self):
        self.assertEqual(self.on(), TOGETHER)
        moves = list(self.radio.vhf.moves)
        self.assertEqual(self.look(1000), TOGETHER)
        self.assertEqual(self.radio.vhf.moves, moves)

    def test_a_click_that_needs_no_move_disturbs_nobody(self):
        self.on()
        moves, since = len(self.radio.vhf.moves), {s.win.name: s.window_since for s in self.crew.sessions}
        for owner, focus, mhz in (("marine", "marine", None), ("explore", "pause", 162.55), ("airband", "air", None), ("explore", "pause", 121.5)):
            d = self.click(owner, focus, mhz)
            self.assertEqual((d["owner"], self.on()), (owner, TOGETHER))
        self.assertEqual(len(self.radio.vhf.moves), moves)
        self.assertEqual({s.win.name: s.window_since for s in self.crew.sessions}, since, "no window was reopened")
        d = asyncio.run(server.get_focus())
        self.assertEqual((d["label"], d["live"]), ("the Explore tab", ["air", "aprs", "marine", "safety"]))

    def test_the_last_click_wins_and_nothing_takes_it_back(self):
        self.on()
        self.click("explore", mhz=931.7)
        self.assertTrue(self.radio.vhf.in_window(931.7e6))
        self.assertEqual(self.on(), set())
        moves = len(self.radio.vhf.moves)
        for _ in range(5):
            self.look(400)
        self.assertEqual(len(self.radio.vhf.moves), moves, "the voice session never moves it while it is Explore's")
        with self.assertRaises(HTTPException):                      # not even with a call that was already on its way
            asyncio.run(server.voice_aim(server.Aim(need=list(SPAN["airband"]))))
        self.click("p25", "p25")
        self.assertEqual(self.on(), {"p25"})
        self.click("uhf", "uhf")
        self.assertEqual(self.on(), {"uhf"})

    def test_a_move_keeps_what_someone_listens_to(self):
        self.on()
        ch = next(s for s in self.crew.sessions if s.win.name == "airband")
        ch.ensure_channel(120.5e6)
        server.S.rtp.subs[ch.channels[120.5e6]["ssrc"]] = ["a page"]
        self.click("broadcast", mhz=98.1)
        self.assertIn("airband", self.on())
        self.assertTrue(self.radio.vhf.in_window(98.1e6))
        self.assertFalse(self.radio.channels[ch.channels[120.5e6]["ssrc"]].parked)

    def test_releasing_cannot_undo_a_later_click(self):
        self.on()
        self.click("broadcast", mhz=98.1)
        self.click("p25", "p25")
        d = self.click(None, None, if_owner="broadcast")
        self.assertEqual((d["focus"], d["owner"], self.on()), ("p25", "p25", {"p25"}))
        self.click(None, None, if_owner="p25")
        self.assertEqual(self.on(), TOGETHER)

    def test_changing_the_mode_of_a_parked_channel_does_not_take_the_tuner(self):
        async def go():
            ch = await self.radio.create(98.1e6, "wfm", band="vhf")
            await self.radio.move_tuner(933e6)
            await self.radio.tune(ch.ssrc, mode="nfm")
            self.assertEqual((ch.parked, ch.mode, self.radio.vhf.center_hz), (True, "nfm", 933e6))
            await self.radio.tune(ch.ssrc, freq_hz=98.3e6)
            self.assertFalse(ch.parked)
        asyncio.run(go())

    def test_a_survey_is_left_alone(self):
        self.on()
        self.click("explore", mhz=121.5)
        asyncio.run(self.scan.acquire())
        self.assertEqual(self.on(), set())
        with self.assertRaises(HTTPException) as e:
            self.click("broadcast", mhz=98.1)
        self.assertEqual((e.exception.status_code, server._focus_now()), (409, "pause"))
        with self.assertRaises(HTTPException):                      # nor by a voice page, which names no frequency
            self.click("p25", "p25")
        self.assertEqual(asyncio.run(server.get_focus())["busy"], "a survey or scan is running")
        self.assertEqual(Control(server.FOCUS_FILE).read()["owner"], "explore")
        self.scan.release()
        self.assertIsNone(asyncio.run(server.get_focus())["busy"])
        self.assertEqual(self.on(), TOGETHER)

    def test_tv(self):
        self.on()
        self.click("uhf", "uhf")

        async def watch(n):
            await self.tv.start(n)
        asyncio.run(watch(20))
        self.look()
        self.assertEqual((Control(server.FOCUS_FILE).read()["owner"], self.on()), ("tv", set()))
        centre = self.radio.vhf.center_hz
        self.tv.lock = None                                         # (each asyncio.run is a loop of its own)
        self.click("explore", mhz=518.4)                             # inside what the TV has in view: it plays on
        self.assertEqual((self.tv.state, self.radio.vhf.center_hz), ("searching", centre))
        self.tv.lock = None
        self.click("p25", "p25")
        self.assertEqual((self.tv.state, self.on()), ("off", {"p25"}))
        self.tv.lock = None
        asyncio.run(watch(20))
        self.tv.lock = None
        asyncio.run(self.tv.stop())                                  # Stop gives it back to the tab that had it
        self.assertEqual((Control(server.FOCUS_FILE).read()["owner"], self.on()), ("p25", {"p25"}))

    def test_a_window_that_fails_to_open_is_tried_again_without_hammering(self):
        s = next(s for s in self.crew.sessions if s.win.name == "airband")
        tries = []

        def broken(tuner_hz):
            tries.append(self.now)
            raise OSError("radiod is restarting")
        with mock.patch.object(s, "watch", broken):
            for _ in range(8):
                self.assertEqual(self.look(), TOGETHER - {"airband"})
        self.assertEqual(len(tries), 2)
        self.look(6)
        self.assertEqual(self.on(), TOGETHER)

    def test_an_old_frame_does_not_reopen_a_window_back_in_view(self):
        self.on()
        s = next(s for s in self.crew.sessions if s.win.name == "vhfhigh")
        self.click("p25", "p25")
        s.frames.put((time.time() - 60, None))              # was still queued when the tuner left
        self.click("airband", "air")
        s.settle_until = time.time() + 60
        with mock.patch.object(s, "_open_spectrum") as reopen:
            self.assertTrue(s.pump())
            self.assertFalse(s.pump())
        reopen.assert_not_called()

    def test_status_says_where_the_radio_is(self):
        self.on()
        self.crew.write_status(time.time())
        st = {s: json.loads((self.dir / d / "20260101-000000" / "status.json").read_text()) for s, d in
              (("air", "airband"), ("safety", "safety"), ("uhf", "uhf"))}
        self.assertEqual([(x["listening"], x["next_switch"]) for x in st.values()], [(True, None), (True, None), (False, None)])
        self.assertEqual((st["air"]["window"], st["safety"]["window"]), ("airband", "vhfhigh"))
        self.click("explore", mhz=931.7)
        self.crew.write_status(time.time())
        x = json.loads((self.dir / "airband" / "20260101-000000" / "status.json").read_text())
        self.assertEqual((x["listening"], x["window"]), (False, "Explore"))


if __name__ == "__main__":
    unittest.main()

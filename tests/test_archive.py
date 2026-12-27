# SPDX-License-Identifier: GPL-3.0-or-later
"""No radio needed: .venv/bin/python -m unittest discover tests"""
import asyncio
import contextlib
import json
import sqlite3
import struct
import tempfile
import time
import unittest
from pathlib import Path

import numpy as np
from aiohttp import ClientSession, web
from aiohttp.test_utils import TestServer

from sdrmon import archive
from sdrmon.archive import LIVE, Export, Recorder, day_of, on_grid, pack, unpack

NOW = time.time()
DAY = 86400


class Folder(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.data = Path(t.name)

    def say(self, session, *recs, name="transmissions.jsonl", service="safety", folder="vhf"):
        d = self.data / folder / service / session
        d.mkdir(parents=True, exist_ok=True)
        (d / name).write_text("".join(json.dumps({"t1": r["t0"] + 2, "freq_hz": 155e6, "wav": str(d / f"{i}.wav"), **r}) + "\n" for i, r in enumerate(recs)))
        return d / name

    def rows(self, kind, t):
        return Export(self.data).read(kind, day_of(t))


class Transcripts(Folder):
    def test_they_stay_after_the_monitor_deletes_its_own(self):
        old, new = NOW - 6 * DAY, NOW - 2 * DAY
        f = self.say("a", {"t0": old, "text": "first"}, {"t0": new, "text": "second"}, {"t0": NOW, "text": "today"})
        Export(self.data).run()
        self.assertEqual([r["text"] for t in (old, new) for r in self.rows("transmissions", t)], ["first", "second"])
        self.assertEqual(self.rows("transmissions", NOW), [])                 # not over yet
        self.assertEqual(self.rows("transmissions", old)[0]["wav"], "vhf/safety/a/0.wav")
        f.write_text("")
        Export(self.data).run()
        self.assertEqual([r["text"] for r in self.rows("transmissions", old)], ["first"])

    def test_part_of_a_day_deleted_and_a_late_transcript(self):
        t = archive.day_start(day_of(NOW - 3 * DAY)) + 40000
        self.say("a", {"t0": t, "text": "one", "wav": "0.wav"}, {"t0": t + 60, "text": "", "wav": "1.wav"})
        Export(self.data).run()
        self.say("a", {"t0": t + 60, "text": "two", "wav": "1.wav"})
        Export(self.data).run()
        self.assertEqual([r["text"] for r in self.rows("transmissions", t)], ["one", "two"])

    def test_a_corrected_transcript_wins_and_a_cut_line_is_left_out(self):
        t = NOW - 2 * DAY
        f = self.say("a", {"t0": t, "text": "thank you"})
        f.write_text(f.read_text() + '{"t0": 17')
        self.say("a", {"t0": t, "text": ""}, name="transcripts.jsonl")
        Export(self.data).run()
        self.assertEqual([r["text"] for r in self.rows("transmissions", t)], [""])

    def test_only_the_transcripts(self):
        self.say("a", {"t0": NOW - DAY, "text": "x"})
        self.assertEqual(Export(self.data).run(transcripts_only=True), {"transmissions": 1})
        self.assertNotIn("through", Export(self.data).state)


class Tables(Folder):
    def test_both_radios_by_day_and_nothing_twice(self):
        for folder in ("hf", "vhf"):
            (self.data / folder).mkdir()
            with contextlib.closing(sqlite3.connect(self.data / folder / "sdrapp.sqlite")) as db:
                db.execute("CREATE TABLE events (t REAL, kind TEXT, detail TEXT)")
                db.execute("CREATE TABLE scans (id INTEGER, t REAL, band TEXT, start_hz REAL, stop_hz REAL, step_hz REAL, bin_hz REAL, frames INTEGER, floor_db REAL)")
                db.execute("CREATE TABLE detections (scan_id INTEGER, freq_hz REAL, snr_db REAL)")
                db.executemany("INSERT INTO events VALUES (?,?,?)", [(NOW - d * DAY, folder, "{}") for d in (3, 2, 1, 0)])
                db.execute("INSERT INTO scans VALUES (7,?,'40m',7e6,7.3e6,0,50,10,-120)", (NOW - DAY,))
                db.execute("INSERT INTO detections VALUES (7,7.2e6,20)")
                db.commit()
        for _ in range(2):
            Export(self.data).run()
            self.assertEqual(self.rows("detections", NOW - DAY)[0]["band"], "40m")
            for d in (3, 2, 1):
                self.assertEqual(sorted(r["radio"] for r in self.rows("events", NOW - d * DAY)), ["b210", "rx888"])
        self.assertEqual(self.rows("events", NOW), [])

    def test_the_day_the_clocks_change_is_whole(self):
        (self.data / "hf").mkdir()
        noon = archive.day_start("2026-03-07") + 12 * 3600
        with contextlib.closing(sqlite3.connect(self.data / "hf" / "sdrapp.sqlite")) as db:
            db.execute("CREATE TABLE events (t REAL, kind TEXT, detail TEXT)")
            db.executemany("INSERT INTO events VALUES (?,'x','')", [(noon + h * 3600,) for h in range(-11, 80)])
            db.commit()
        for h in (24, 48, 72):
            Export(self.data, now=noon + h * 3600).run()
        self.assertEqual([len(self.rows("events", noon + d * DAY)) for d in (0, 1, 2)], [23, 23 if archive.day_start("2026-03-09") - archive.day_start("2026-03-08") < DAY else 24, 24])



class Levels(unittest.TestCase):
    def test_a_carrier_lands_in_its_step_and_noise_keeps_its_level(self):
        a, b = np.full(2048, 1e-12), np.full(2048, 1e-12)
        b[1000] = 1e-6
        db = on_grid([(0, 4500.0, a), (9.1e6, 4500.0, b)], 3700)
        self.assertTrue(np.allclose(db[1:1500], -120 + 10 * np.log10(5000 / 4500), atol=0.01))
        self.assertLessEqual(abs(int(np.nanargmax(db)) - int((9.1e6 + 1000 * 4500) // 5000)), 1)
        self.assertTrue(np.isnan(db[-1]))                                        # above what was measured

    def test_pack(self):
        self.assertEqual(unpack(pack(np.array([-120.2, np.nan, 3.5]))), [-120.0, None, 3.5])


class FakeRadio:
    def __init__(self):
        self.last, self.coverage, self.owner = {"ok": True}, 64.8e6, "ssb"
        self.health = {"rf_gain_db": 34.2, "if_power_db": -20, "vhf": {"center_hz": 100e6, "window_hz": 25e6}}

    async def call(self, method, path):
        if "focus" in path:
            return {"owner": self.owner, "focus": "hf", "live": ["hf"]}
        return {"running": True, "bands": [{"band": "40m"}, {"band": "6m", "parked": True}]}


class Running(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.data = Path(t.name)
        self.hf, self.vhf = FakeRadio(), FakeRadio()
        self.r = Recorder(self.hf, self.vhf, self.data)

    def live(self, q):
        with contextlib.closing(self.r.db()) as db:
            return db.execute(q).fetchall()

    def begin(self):
        self.r.out.mkdir()
        with contextlib.closing(self.r.db()) as db:
            db.executescript(LIVE)

    async def test_off_without_the_folder(self):
        await self.r.rescue()
        self.r.start()
        self.assertEqual((self.r.tasks, list(self.data.iterdir())), ([], []))

    async def test_start_and_stop(self):
        self.r.out.mkdir()
        self.r.start()
        self.assertEqual(len(self.r.tasks), 3)
        await self.r.stop()
        self.assertEqual(self.live("SELECT * FROM coverage"), [])

    async def test_coverage_is_one_row_until_something_changes(self):
        self.begin()
        for owner in ("ssb", "ssb", "tv"):
            self.vhf.owner = owner
            await self.r.cover()
        rows = [json.loads(s) for (s,) in self.live("SELECT state FROM coverage WHERE radio = 'b210' ORDER BY id")]
        self.assertEqual([x["owner"] for x in rows], ["ssb", "tv"])
        self.assertEqual((rows[0]["lo_hz"], rows[0]["hi_hz"]), (75e6, 125e6))
        ((state,),) = self.live("SELECT state FROM coverage WHERE radio = 'rx888'")
        self.assertIn("wspr 40m", json.loads(state)["decoders"])
        self.assertNotIn("wspr 6m", json.loads(state)["decoders"])

    async def test_a_pause_of_the_monitor_is_a_gap(self):
        self.begin()
        for t in (0, 10, 500):
            self.r.note("b210", "{}", archive.day_start("2026-12-01") + 1000 + t)
        self.assertEqual([round(b - a) for a, b in self.live("SELECT t, t_end FROM coverage")], [10, 0])

    async def test_picture_leaves_out_remembered_frames(self):
        async def panels(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            ranges = (await ws.receive_json())["ranges"]
            await ws.send_json({"feeds": [{"id": i + 1, "lo": a, "hi": b} for i, (a, b) in enumerate(ranges)]})

            async def send(level, t):
                for i, (a, b) in enumerate(ranges):
                    await ws.send_bytes(struct.pack("<IdfId", i + 1, a, (b - a) / 2048, 2048, t) + np.full(2048, level, "<f4").tobytes())
            await send(0, time.time() - 1000)
            await asyncio.sleep(0.3)
            await send(-120, time.time())
            await asyncio.sleep(1)
            return ws
        app = web.Application()
        app.router.add_get("/ws/panels", panels)
        server = TestServer(app)
        await server.start_server()
        self.begin()
        was = archive.SETTLE, archive.LISTEN
        archive.SETTLE, archive.LISTEN = 0.1, 0.6
        try:
            async with ClientSession(server.make_url("/")) as self.hf.http:
                await self.r.picture()
        finally:
            archive.SETTLE, archive.LISTEN = was
            await server.close()
        ((n, blob),) = self.live("SELECT frames, db FROM spectrum")
        db = np.array([x for x in unpack(blob) if x is not None])
        self.assertEqual(n, 1)
        self.assertGreater(len(db), 12900)
        self.assertTrue(((db[1:] > -121) & (db[1:] < -118)).all())

    async def test_exported_and_then_cleared(self):
        self.begin()
        new, old = NOW - 2 * DAY, NOW - 30 * DAY
        with contextlib.closing(self.r.db()) as db:
            for x in (new, old):
                db.execute("INSERT INTO spectrum (t, lo_hz, step_hz, frames, db) VALUES (?,0,5000,9,?)", (x, pack(np.array([-100, np.nan]))))
                db.execute("INSERT INTO coverage (t, t_end, radio, state) VALUES (?,?,'b210','{\"ok\": true, \"voice\": [\"air\"]}')", (x, x + 5))
            db.commit()
        Export(self.data).run()
        self.assertEqual(len(self.live("SELECT 1 FROM spectrum")), 2)
        for x in (new, old):
            self.assertEqual(Export(self.data).read("spectrum", day_of(x))[0]["db"], [-100.0, None])
            self.assertEqual(Export(self.data).read("coverage", day_of(x))[0]["voice"], ["air"])
        Export(self.data).run()
        self.assertEqual(len(self.live("SELECT 1 FROM spectrum")), 1)           # the old one is only in the archive now
        self.assertEqual(len(Export(self.data).read("spectrum", day_of(old))), 1)

    async def test_the_export_runs_when_it_is_behind(self):
        self.begin()
        runs = []

        async def export(*a, **k):
            runs.append(a)
        self.r.export = export

        def state(days):
            (self.r.out / "state.json").write_text(json.dumps({"through": day_of(NOW - days * DAY), "transcripts": NOW - days * DAY}))
        await self.r.nightly()
        state(1)
        await self.r.nightly()
        await self.r.rescue()
        state(9)
        await self.r.rescue()
        self.assertEqual(runs, [(), ("--transcripts",)])


if __name__ == "__main__":
    unittest.main()

# SPDX-License-Identifier: GPL-3.0-or-later
"""The SSB tab's analysis mode (sdrmon/ssbrecord.py), with a stand-in for the recorder: no radio, no model."""
import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from sdrmon import ssbrecord
from tests.test_sdrmon import monitor

REC = "/both/api/ssb/record"
STAND_IN = '''import json, os, signal, sys, time
from pathlib import Path
d = Path(sys.argv[0]).parent / "20261230_120000"
if sys.argv[1] == "summary":
    (d / "summary-last.md").write_text("## Digest " + sys.argv[3]); sys.exit()
d.mkdir(exist_ok=True)
def say(state):
    (d / "status.json").write_text(json.dumps({"pid": os.getpid(), "state": state, "began": 1, "ends": time.time() + 99, "bands": "20m", "slots": 16,
      "clips": 0, "words": 0, "waiting_clips": 0, "missed_now": 0, "receivers": [], "t": 1, "args": sys.argv[1:]}))
signal.signal(signal.SIGTERM, lambda *a: (say("done"), sys.exit()))
say("recording")
time.sleep(30)
'''


class Analysis(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.script = ssbrecord.SCRIPT
        (self.dir / "ssb_trial.py").write_text(STAND_IN)
        for k, v in (("BASE", self.dir), ("SCRIPT", self.dir / "ssb_trial.py"), ("PEOPLE", self.dir / "people.py"), ("_who", {"p": None, "error": None}), ("_trial", None), ("_read", {}), ("_job", {"p": None, "error": None}),
                     ("_one", asyncio.Lock()), ("_reading", asyncio.Lock())):
            p = mock.patch.object(ssbrecord, k, v)
            p.start()
            self.addCleanup(p.stop)
        self.c = monitor("http://127.0.0.1:9", "http://127.0.0.1:9")
        await self.c.start_server()

    async def asyncTearDown(self):
        if (await self.get())["on"]:
            os.kill(self.status()["pid"], 9)
        await self.c.close()
        self.tmp.cleanup()

    def status(self):
        return json.loads((self.dir / "20261230_120000" / "status.json").read_text())

    async def get(self, path=""):
        return await (await self.c.get(REC + path)).json()

    async def post(self, body, path=""):
        return (await self.c.post(REC + path, json=body)).status

    async def until(self, what):
        for _ in range(50):
            if what(x := await self.get()):
                return x
            await asyncio.sleep(0.1)
        self.fail(str(x))

    async def test_start_once_stop_and_resume(self):
        self.assertEqual((await self.get())["state"], "none")
        for bad in ({"on": True, "hours": 5}, {"on": "yes"}, {"on": True, "resume": True}, {}):
            self.assertEqual(await self.post(bad), 400, bad)
        self.assertEqual(await asyncio.gather(self.post({"on": True, "hours": 8}), self.post({"on": True, "hours": 8})), [200, 409])
        self.assertEqual(self.status()["args"], ["run", "--hours", "8"])
        os.kill(self.status()["pid"], 9)
        self.assertTrue((await self.until(lambda s: not s["on"]))["resumable"])
        self.assertEqual(await self.post({"on": True, "resume": True}), 200)
        self.assertEqual(self.status()["args"], ["run", "--resume"])
        self.assertEqual(await self.post({"on": False}), 200)
        s = await self.until(lambda s: not s["on"])
        self.assertFalse(s["interrupted"] or s["resumable"])

    async def test_a_reused_process_number_is_left_alone(self):
        d = self.dir / "20261230_120000"
        d.mkdir()
        (d / "status.json").write_text(json.dumps({"pid": os.getpid(), "state": "recording", "ends": 9e12, "receivers": []}))
        self.assertFalse((await self.get())["on"])
        self.assertEqual(await self.post({"on": False}), 200)          # this very process, still here

    async def test_conversations_clips_and_digest(self):
        d = self.dir / "20261230_120000"
        (d / "clips").mkdir(parents=True)
        row = lambda t, khz, text: json.dumps({"t0": t, "t1": t + 5, "freq_hz": khz * 1e3, "mode": "usb", "band": "20m", "text": text, "clip": f"1230_{120000 + t}_{int(khz * 10)}.wav"})
        (d / "clips" / "1230_120060_142500.wav").write_bytes(b"RIFF")
        f = d / "transcripts.jsonl"
        f.write_text("\n".join([row(0, 14250, "hello there"), row(5, 14300, ""), row(60, 14250, "good day")]) + "\n" + '{"t0": 7')
        with mock.patch.object(ssbrecord, "SCRIPT", self.script):       # the real one's grouping
            l = await self.get("/conversations")
            self.assertEqual([(c["freq_hz"], c["clips"], c["words"], c["last"]) for c in l], [(14250e3, 2, 4, "good day")])
            c = await self.get("/conversations/" + l[0]["id"])
            self.assertEqual([x["clip"] for x in c], [None, "1230_120060_142500.wav"])
            f.write_text(f.read_text()[:-8] + row(90, 14250, "and more") + "\n")      # the half-written line, now whole
            self.assertEqual((await self.get("/conversations"))[0]["words"], 6)
            (d / "translations.jsonl").write_text(json.dumps({"clip": "1230_120060_142500.wav", "text": "a fine good day", "orig": "good day"}) + "\n")
            self.assertEqual((await self.get("/conversations"))[0]["words"], 8)
            c = await self.get("/conversations/" + l[0]["id"])
            self.assertEqual((c[1]["text"], c[1]["orig"]), ("a fine good day", "good day"))
        self.assertEqual((await self.c.get(REC + "/clip/1230_120060_142500.wav")).status, 200)
        for bad in ("..%2Fstatus.json", "1230_120000_142500.wav", "x.wav"):
            self.assertEqual((await self.c.get(f"{REC}/clip/{bad}")).status, 404, bad)
        self.assertEqual(await self.post({"minutes": 7}, "/digest"), 400)
        self.assertEqual(await self.post({"minutes": 60}, "/digest"), 200)
        for _ in range(50):
            g = await self.get("/digest")
            if not g["busy"]:
                break
            await asyncio.sleep(0.1)
        self.assertEqual((g["text"], g["error"]), ("## Digest 60", None))

    async def test_people(self):
        self.assertEqual(await self.post({}, "/people"), 400)            # nothing recorded
        (self.dir / "20261230_120000").mkdir()
        x = await self.get("/people")
        self.assertEqual((x["busy"], x["t"], "data" in x), (False, None, False))
        (self.dir / "people.py").write_text("""import fcntl, time
from pathlib import Path
d = Path(__file__).parent
with open(d / "people.lock", "w") as f:
    fcntl.flock(f, fcntl.LOCK_EX)
    (d / "people-progress.json").write_text('{"done": 1, "of": 2}')
    time.sleep(1)
    (d / "people.json").write_text('{"people": []}')
""")
        self.assertEqual(await self.post({}, "/people"), 200)
        self.assertEqual(await self.post({}, "/people"), 409)
        for _ in range(50):
            x = await self.get("/people")
            if not x["busy"]:
                break
            last = x
            await asyncio.sleep(0.1)
        self.assertEqual((last["done"], last["of"]), (1, 2))
        self.assertEqual((x["data"], x["error"]), ({"people": []}, None))
        self.assertNotIn("data", await self.get(f"/people?since={x['t']}"))
        (self.dir / "people.py").write_text("raise SystemExit(1)")
        self.assertEqual(await self.post({}, "/people"), 200)
        for _ in range(50):
            x = await self.get("/people")
            if not x["busy"]:
                break
            await asyncio.sleep(0.1)
        self.assertIn("failed", x["error"])

# SPDX-License-Identifier: GPL-3.0-or-later
"""The B210 backend's own parts; no radio needed."""
import asyncio
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace as NS

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "vhf"))
from sdrapp import dmr, incidents, jobs, panels, sessions, tv  # noqa: E402


class Survey(unittest.TestCase):
    def sweep(self, lo, hi, noise_db=None):
        """A survey of noise at -124 dB with a 60 MHz wide signal, 20 dB above it, from 1930 (or 130) MHz."""
        async def move(c):
            vhf.center_hz = c
            self.tuned.append(c)
        vhf, self.tuned, self.parts = NS(center_hz=98e6, gain_db=34.0), [], []
        sc = jobs.Scanner(NS(radio=NS(band="vhf", vhf=vhf, move_tuner=move), bins=2048, sweeping=False), None)

        async def capture(center, bin_hz, secs):
            f = center + (np.arange(2048) - 1024) * bin_hz
            a = np.where(((f >= 1930e6) & (f < 1990e6)) | ((f >= 130e6) & (f < 190e6)), -104.0, -124.0)
            return f, a, a + 3
        sc._capture_peak, sc.SETTLE_SEC = capture, 0
        return asyncio.run(sc.survey(lo, hi, 0.5, on_window=self.parts.append, noise_db=noise_db))

    def test_a_signal_wider_than_8_mhz_stands_above_the_floor(self):
        r = self.sweep(1700e6, 2700e6)
        self.assertEqual((r["av"][100], r["av"][2600], r["noise_db"]), (0.0, 20.0, -124.0))
        self.assertEqual(self.tuned[-1], 98e6)
        # a sweep all inside the signal needs the floor an earlier one found
        self.assertEqual(self.sweep(1940e6, 1980e6)["av"][50], 0.0)
        self.assertEqual(self.sweep(1940e6, 1980e6, -124.0)["av"][50], 20.0)

    def test_the_whole_range_can_be_swept(self):
        for lo, hi, n in ((64e6, 200e6, 3), (2700e6, 6000e6, 69)):
            r = self.sweep(lo, hi)
            self.assertEqual((len(self.parts), len(r["mx"])), (n, round((hi - lo) / 1e5)))
            self.assertNotIn(None, r["mx"])
            self.assertTrue(70e6 <= min(self.tuned) and max(self.tuned) <= 6000e6)     # what the B210's chip is made for
        self.assertRaises(ValueError, self.sweep, 5990e6, 6010e6)


class Panels(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.addCleanup(setattr, panels, "HISTORY_FILE", panels.HISTORY_FILE)
        panels.HISTORY_FILE = Path(self.dir.name) / "history.npz"
        self.hub = panels.PanelHub(NS(band="vhf", vhf_paused=False), NS(sweeping=False))
        self.tile = self.hub.tiles[0]
        self.tile.radiod_center, self.tile.bin = 500e6, 8e3

    def test_a_blank_frame_never_replaces_a_picture(self):
        real = np.linspace(-120, -90, panels.BINS, dtype=np.float32)
        self.hub._publish(self.tile, 500e6, real)
        self.hub._publish(self.tile, 500e6, np.full(panels.BINS, -122, np.float32))
        self.assertIs(self.hub.vhf_history[500000][2], real)

    def test_blank_frames_saved_earlier_are_not_loaded(self):
        real = np.linspace(-120, -90, panels.BINS, dtype=np.float32)
        now = time.time()
        self.hub.save([("v", 500000, (492e6, 8e3, real, now)), ("v", 540000, (532e6, 8e3, real * 0 - 125, now))])
        self.assertEqual(list(panels.PanelHub(self.hub.radio, self.hub.spectrum).vhf_history), [500000])


class TvNames(unittest.TestCase):
    def test_station_names_are_kept_for_the_band_strip(self):
        with tempfile.TemporaryDirectory() as d:
            t = tv.Tv(None, None, Path(d), lambda: None, lambda f: None)
            t.channel = 36
            t._remember([{"program": 3, "name": "", "major": None, "minor": None, "kind": "tv"}])
            self.assertEqual(t.names, {})
            t._remember([{"program": 3, "name": "KABC-DT", "major": 7, "minor": 1, "kind": "tv"}])
            again = tv.Tv(None, None, Path(d), lambda: None, lambda f: None)
            self.assertEqual(again.info()["names"], {"36": [{"major": 7, "minor": 1, "name": "KABC-DT"}]})


class Places(unittest.TestCase):
    def test_uhf_calls_are_placed_by_what_they_name(self):
        rec = {"clip": "a.wav", "t0": 5.0, "freq_hz": 452e6, "kind": "voice", "text": "Bus 12 is heading over to Fremont."}
        got = incidents.places([rec, {**rec, "clip": "b.wav", "text": "Copy, on my way."}, {**rec, "clip": "c.wav", "kind": "digital"}], None)
        self.assertEqual([(p["clip"], p["kind"], p["label"]) for p in got], [("a.wav", "city", "Fremont")])


class Dmr(unittest.TestCase):
    """UHF's DMR: only calls known to be in the clear are kept as speech."""
    VOICE = "01:02:03 Sync: +DMR  [SLOT1]  slot2  | Color Code=01 | VC1\n" * 12
    NAMED = " SLOT 1 TGT=100 SRC=200 Group Call   {RAS Skip}\n"

    def fm(self, words):
        rng, level = np.random.default_rng(1), {0: 1, 1: 3, 2: -1, 3: -3}
        sym = []
        for _ in range(12):
            sym += list(rng.choice([-3, -1, 1, 3], 120))
            sym += [level[(int(words, 16) >> i) & 3] for i in range(46, -1, -2)]
        return (np.repeat(sym, 5) * 3000 + rng.normal(0, 300, len(sym) * 5)).astype(np.int16)

    def test_dmr_is_told_from_other_signals(self):
        self.assertTrue(dmr.is_dmr(self.fm("755FD7DF75F7"), 24000))
        self.assertFalse(dmr.is_dmr(self.fm("5575F5FF77FF"), 24000))      # P25
        self.assertFalse(dmr.is_dmr(np.random.default_rng(2).normal(0, 3000, 72000).astype(np.int16), 24000))

    def test_what_counts_as_in_the_clear(self):
        s = dmr.read_log(self.VOICE + self.NAMED)[1]
        self.assertEqual((s["voice"], s["clear"], s["enc"], s["tg"], s["src"]), (12, True, False, 100, 200))
        for sign in (" SLOT 1 TGT=100 SRC=200 Group Encrypted Call", " Slot 1 DMR PI H- ALG ID: 21; KEY ID: 01;", " EMB LC Encrypted;"):
            self.assertTrue(dmr.read_log(self.VOICE + self.NAMED + sign)[1]["enc"], sign)
        self.assertFalse(dmr.read_log(self.VOICE + self.NAMED + " Slot 2 DMR PI H- ALG ID: 21;")[1]["enc"])
        self.assertFalse(dmr.read_log(self.VOICE + " SLOT 1 TGT=1 SRC=2 Group Call (CRC ERR)")[1]["clear"])

    def rows(self, got):
        import wave

        import voice_session as vs
        with tempfile.TemporaryDirectory() as d:
            wav = Path(d) / "120000_451975.wav"
            with wave.open(str(wav), "wb") as w:
                w.setparams((1, 2, 24000, 0, "NONE", ""))
                w.writeframes(bytes(4800))
            old = dmr.is_dmr, dmr.decode
            dmr.is_dmr, dmr.decode = lambda a, r: True, lambda a, r: {"calls": [], "encrypted": [], "unknown": [], **got}
            try:
                rows = vs.Transcriber().dmr({"t0": 1.0, "t1": 3.0, "freq_hz": 451.975e6, "peak_db": 20, "wav": str(wav)}, None, 24000, vs.UHF)
            finally:
                dmr.is_dmr, dmr.decode = old
            for r in rows:
                with open(Path(d) / "transmissions.jsonl", "a") as f:
                    f.write(__import__("json").dumps(r) + "\n")
            return rows, sorted(p.name for p in Path(d).glob("*.wav")), sessions.transmissions(Path(d))

    def test_a_control_channel_leaves_nothing(self):
        self.assertEqual(self.rows({}), ([], [], []))

    def test_an_encrypted_call_is_logged_without_its_recording(self):
        for key, enc in (("encrypted", True), ("unknown", False)):
            rows, wavs, page = self.rows({key: [1]})
            self.assertEqual((wavs, rows[0]["kind"], page[0]["enc"], page[0]["mode"]), ([], "digital", enc, "DMR"))

    def test_two_calls_at_once_are_two_recordings(self):
        quiet = np.zeros(8000, np.int16)
        rows, wavs, page = self.rows({"calls": [{"slot": s, "tg": 10 * s, "src": 5, "audio": quiet} for s in (1, 2)]})
        self.assertEqual(wavs, ["120000_451975.wav", "120000_451975_s2.wav"])
        self.assertEqual([(p["tg"], p["kind"], p["voice_sec"]) for p in page], [(10, "voice", 1.0), (20, "voice", 1.0)])


if __name__ == "__main__":
    unittest.main()

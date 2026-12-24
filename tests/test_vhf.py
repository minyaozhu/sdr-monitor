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
from sdrapp import jobs, panels, tv  # noqa: E402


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


if __name__ == "__main__":
    unittest.main()

# SPDX-License-Identifier: GPL-3.0-or-later
"""The B210 backend's own parts; no radio needed."""
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace as NS

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "vhf"))
from sdrapp import panels, tv  # noqa: E402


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

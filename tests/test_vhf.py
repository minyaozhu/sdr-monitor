# SPDX-License-Identifier: GPL-3.0-or-later
"""The B210 backend's own parts; no radio needed."""
import asyncio
import json
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace as NS

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "vhf"))
from sdrapp import adsb1090, dab, dab_dec, dmr, fftsize, hd_dec, hdradio, incidents, iqscope, jobs, nxdn, p25, panels, region, sessions, tv, zoom  # noqa: E402


class P25Fallback(unittest.TestCase):
    """The usual P25 system out of reach: the receiver goes on to the other systems heard here."""
    def receiver(self, d):
        rx = p25.P25Receiver(Path(d))
        rx.tuner_hz, rx.running, rx._net, self.opened = 772e6, True, (None, 0, ""), []

        def start(*a):
            rx.started = self.now
            self.opened.append(rx.cc_hz)
        rx.start, rx.ctl, rx.if_hz = start, None, 0.0
        return rx

    def test_other_systems_are_tried(self):
        with tempfile.TemporaryDirectory() as d:
            rx = self.receiver(d)
            self.now = rx.started = 1000.0
            home, first = rx.trunk, p25.OTHER_SITES_HZ[0][0]
            home.enc_calls.append((990.0, 42))
            while rx.cc_hz != first and self.now < 1100:
                self.now += 1
                rx.watchdog(self.now)
            self.assertEqual(self.opened, [771.85625e6, 772.15625e6, 772.45625e6, first])
            self.assertLess(self.now, 1045)
            self.assertIsNot(rx.trunk, home)               # its own talkgroups and channel plan
            self.assertEqual(rx.trunk.on_grant, rx._on_grant)
            self.assertEqual(list(rx.trunk.enc_calls), [(990.0, 42)])
            rx.trunk.last_sync = self.now + 5              # heard: it stays, through a fade shorter than 30 s
            for _ in range(30):
                self.now += 1
                rx.watchdog(self.now)
            self.assertEqual(rx.cc_hz, first)

    def test_every_candidate_comes_round(self):
        with tempfile.TemporaryDirectory() as d:
            rx, seen = self.receiver(d), []
            for _ in range(40):
                rx.cc_hz = rx.next_cc()
                seen.append(rx.cc_hz)
            for f in (p25.CC_HZ, *p25.SECONDARY_CC_HZ, *(cc for cc, _ in p25.OTHER_SITES_HZ)):
                self.assertIn(round(f), [round(x) for x in seen])


class Adsb(unittest.TestCase):
    """Aircraft while the B210 is parked at 1090 MHz."""
    IDENT = "8D4840D6202CC371C32CE0576098"                 # KLM1023: a published example frame

    def frame(self):
        half = np.zeros(16 + 224, np.float32)
        half[[0, 2, 7, 9]] = 1
        for i in range(112):
            half[16 + 2 * i + (0 if int(self.IDENT, 16) >> (111 - i) & 1 else 1)] = 1
        return half

    def test_every_frame_once_across_blocks(self):
        rng = np.random.default_rng(1)
        n = 40_000
        x = (rng.normal(0, 0.02, 3 * n) + 1j * rng.normal(0, 0.02, 3 * n)).astype(np.complex64)
        at = [5_000, n - 241, n + 9_000, 2 * n - 100, 2 * n + 7_000]      # two of them across a block's end
        for k in at:
            x[k:k + 240] += self.frame()
        tr = adsb1090.Tracker()
        st = adsb1090.Stream(tr)
        for b in range(3):
            st.feed(x[b * n:(b + 1) * n], 1000.0 + (b + 1) * n / adsb1090.FS)
        self.assertEqual(tr.messages, len(at))
        self.assertEqual((tr.planes["4840d6"]["flight"], tr.planes["4840d6"]["messages"]), ("KLM1023", len(at)))
        self.assertAlmostEqual(st.times[0], 1000.0 + at[0] / adsb1090.FS, places=4)

    def test_a_damaged_frame_is_refused(self):
        self.assertFalse(adsb1090.Tracker().feed("8D4840D6202CC371C32CE0576099", 1000.0))

    def test_runs_only_while_parked_there(self):
        class Proc:
            def poll(self):
                return None
        vhf = NS(locked=True, center_hz=1092e6)
        vhf.in_window = lambda f: abs(f - vhf.center_hz) <= 25.76e6
        radio, log, busy = NS(band="vhf", vhf_paused=False, vhf=vhf, ctl=NS(set_channel_lifetime=lambda *a: log.append("renew"))), [], [False]
        with tempfile.TemporaryDirectory() as d:
            a = adsb1090.AdsbLive(radio, Path(d), busy=lambda: busy[0])
            a._open = lambda: (log.append("open"), setattr(a, "proc", Proc()))
            a._stop = lambda: (log.append("stop"), setattr(a, "proc", None))

            def run(*ts):
                for t in ts:
                    asyncio.run(a.tick(t))
            run(100, 101)
            self.assertEqual(log, [])                       # passing by
            run(103, 104, 114)
            self.assertEqual(log, ["open", "renew"])
            vhf.center_hz = 127.5e6                         # back to voice
            run(115, 116)
            self.assertEqual(log, ["open", "renew", "stop"])
            vhf.center_hz, busy[0] = 1092e6, True           # a survey has the tuner
            run(117, 125)
            self.assertEqual(len(log), 3)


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

    def test_each_cell_says_where_its_peak_was(self):
        r = self.sweep(1940e6, 1980e6)
        self.assertEqual(len(r["pf"]), len(r["mx"]))
        self.assertTrue(all(0 <= v < 100 for v in r["pf"]))


class FftSize(unittest.TestCase):
    def test_every_width_gets_a_good_length(self):
        for rate in (129.6e6, 64.8e6, 56e6):
            for b in np.geomspace(200.01, rate / 4096, 3000):
                w = fftsize.good_bin(b, rate)
                self.assertTrue(fftsize.good(round(rate / float(np.float32(w)))), (rate, b))     # as radiod works it out
                self.assertTrue(b * (1 - 1e-6) <= w <= b * 1.045, (rate, b, w))

    def test_narrow_bins_are_left_to_radiod(self):
        self.assertEqual(fftsize.good_bin(97.65625, 56e6), 97.65625)

    def test_an_hf_view_is_covered_and_stays_inside_the_range(self):
        top = 64.8e6
        for lo, hi in ((0, 5e6), (0.1e6, 0.65e6), (60.3e6, top), (0, top), (0, 64.7e6), (7e6, 7.3e6)):
            c, b = fftsize.fit(lo, hi, 2048, 2 * top, top)
            a, z = c - 1024 * b, c + 1024 * b
            self.assertTrue(-1e-3 <= a <= lo + 1e-3 and hi - 1e-3 <= z <= top + 1e-3, (lo, hi, a, z))


class Zoom(unittest.TestCase):
    """The Explore tab's view: a channel wherever the tuner's window reaches, never outside it."""
    def setUp(self):
        self.addCleanup(setattr, zoom, "LeasedSpectrumStream", zoom.LeasedSpectrumStream)
        made = self.made = []

        class Stream:
            def __init__(self, control, frequency_hz, bin_count, resolution_bw, on_spectrum):
                self.f, self.bin, self.send, self.open = frequency_hz, resolution_bw, on_spectrum, None
                made.append(self)

            def start(self):
                self.open = True

            def stop(self):
                self.open = False

            def set_frequency(self, f):
                self.f = f

            def frame(self, f=None, level=None):
                db = np.linspace(-120, -100, zoom.BINS) if level is None else np.full(zoom.BINS, level)
                self.send(NS(frequency=self.f if f is None else f, spectrum=NS(bin_power_db=db)))
        zoom.LeasedSpectrumStream = Stream
        self.vhf = NS(center_hz=138.5e6)
        self.vhf.in_window = lambda f: abs(f - self.vhf.center_hz) <= 25.76e6
        self.radio = NS(band="vhf", vhf_paused=False, vhf=self.vhf, ctl=None)

    def run_page(self, steps):
        class Ws:
            def __init__(self):
                self.asks, self.said, self.frames = asyncio.Queue(), [], []

            async def receive_json(self):
                d = await self.asks.get()
                if d is None:
                    raise RuntimeError("the page left")
                return d

            async def send_json(self, d):
                self.said.append(d)

            async def send_bytes(self, b):
                self.frames.append(b)

        async def go():
            ws = Ws()
            task = asyncio.create_task(zoom.serve(ws, self.radio))
            for step in steps:
                r = step(ws)
                if r is not None:
                    ws.asks.put_nowait(r)
                await asyncio.sleep(0.12)
            ws.asks.put_nowait(None)
            await asyncio.gather(task, return_exceptions=True)
            return ws
        return asyncio.run(go())

    def test_frames_are_exactly_the_view(self):
        ws = self.run_page([lambda ws: {"lo": 162.3e6, "hi": 162.5e6}, lambda ws: self.made[0].frame()])
        self.assertEqual(len(ws.frames), 1)
        first, = np.frombuffer(ws.frames[0], "<f8", 1, 4)
        self.assertEqual(first, 162.3e6)
        self.assertEqual(len(ws.frames[0]), 28 + 4 * zoom.BINS)
        self.assertFalse(self.made[0].open)                    # the page left: its channel went too

    def test_a_slow_length_is_avoided_and_the_frame_says_so(self):
        """550 kHz on HF asked radiod for 482,583 samples, 12 times slower than the good length beside it."""
        self.radio.band = "hf"
        self.addCleanup(setattr, zoom.CONFIG.__class__, "max_freq_hz", zoom.CONFIG.__class__.max_freq_hz)
        zoom.CONFIG.__class__.max_freq_hz = 64.8e6
        lo, hi = 14e6, 14e6 + 2048 * 129.6e6 / 482583
        ws = self.run_page([lambda ws: {"lo": lo, "hi": hi}, lambda ws: self.made[0].frame()])
        first, = np.frombuffer(ws.frames[0], "<f8", 1, 4)
        bin_hz, = np.frombuffer(ws.frames[0], "<f4", 1, 12)
        self.assertEqual(round(129.6e6 / self.made[0].bin), 480200)
        self.assertAlmostEqual(float(bin_hz), self.made[0].bin, places=3)
        self.assertAlmostEqual(first, self.made[0].f - 1024 * self.made[0].bin, places=2)
        self.assertTrue(first <= lo and first + 2048 * bin_hz >= hi - 1)

    def test_old_and_empty_frames_are_dropped(self):
        ws = self.run_page([lambda ws: {"lo": 162.3e6, "hi": 162.5e6}, lambda ws: self.made[0].frame(f=150e6),
                            lambda ws: self.made[0].frame(level=-100.0)])
        self.assertEqual(ws.frames, [])

    def test_panning_keeps_the_channel_and_zooming_replaces_it(self):
        self.run_page([lambda ws: {"lo": 162.3e6, "hi": 162.5e6}, lambda ws: {"lo": 162.4e6, "hi": 162.6e6},
                       lambda ws: {"lo": 162.4e6, "hi": 162.5e6}])
        self.assertEqual(len(self.made), 2)
        self.assertEqual((round(self.made[0].f), self.made[0].open, self.made[1].open), (162500000, False, False))

    def test_it_stops_when_the_tuner_leaves_and_comes_back_with_it(self):
        def away(ws):
            self.vhf.center_hz = 460e6

        def back(ws):
            self.assertFalse(self.made[0].open)
            self.vhf.center_hz = 138.5e6
        ws = self.run_page([lambda ws: {"lo": 162.3e6, "hi": 162.5e6}, away, back, lambda ws: self.made[1].frame()])
        self.assertEqual([d["live"] for d in ws.said], [True, False, True])
        self.assertEqual(len(ws.frames), 1)

    def test_a_bad_request_changes_nothing(self):
        self.run_page([lambda ws: {"lo": 162.3e6, "hi": 162.5e6}, lambda ws: {"lo": 5}, lambda ws: {"lo": 9, "hi": 1},
                       lambda ws: {"lo": float("nan"), "hi": 1e6}, lambda ws: [1, 2]])
        self.assertEqual(len(self.made), 1)

    def spectrum(self, lo, hi, level=-90.0):
        """200 kHz around 162.5 MHz: noise, and a signal over [lo, hi] kHz from its start."""
        db = np.random.default_rng(1).normal(-120, 1, 2048)
        b = 200e3 / 2048
        db[int(lo * 1e3 / b):int(hi * 1e3 / b)] = level
        return db, 162.4e6, b

    def test_measure_finds_centre_and_width(self):
        m = zoom.measure(*self.spectrum(140, 152.5), 162.5e6, 50e3)
        self.assertAlmostEqual(m["center_hz"], 162.54625e6, delta=1e3)
        self.assertAlmostEqual(m["width_hz"], 12.5e3, delta=3e3)

    def test_measure_ignores_what_is_out_of_reach_or_quiet(self):
        self.assertIsNone(zoom.measure(*self.spectrum(5, 15), 162.5e6, 50e3))
        self.assertIsNone(zoom.measure(*self.spectrum(100, 110, -120.0), 162.5e6, 50e3))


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


class TvSound(unittest.TestCase):
    """The sound tracks a program offers, and the one picked."""
    @staticmethod
    def pmt(program, streams):
        body = b"".join(bytes([kind, 0xE0 | pid >> 8, pid & 255, 0xF0, len(d)]) + d for kind, pid, d in streams)
        head = program.to_bytes(2, "big") + b"\xC1\0\0\xE0\x31\xF0\0"
        return b"\x02" + (0xB000 | len(head) + len(body) + 4).to_bytes(2, "big") + head + body + b"CRC!"

    def test_languages_and_kinds(self):
        iso = lambda lang, kind=0: b"\x0A\x04" + lang + bytes([kind])                                    # noqa: E731
        ac3 = lambda bsmod, lang: b"\x81\x0A" + bytes([8, 40, bsmod << 5 | 4, 255, 0, 1, 0xBF]) + lang   # noqa: E731
        cc = b"\x86\x0D\xC2" + b"eng\xC1\x3F\xFF" + b"spa\xC2\x3F\xFF"
        s = self.pmt(3, [(2, 0x31, cc), (0x81, 0x34, iso(b"eng")), (0x81, 0x35, ac3(0, b"spa")), (0x81, 0x36, iso(b"eng") + ac3(2, b"eng")),
                         (0x81, 0x37, iso(b"und")), (0x05, 0x38, b"")])
        program, got = tv.parse_pmt(s)
        self.assertEqual((program, got["captions"]), (3, ["eng", "spa"]))
        self.assertEqual([(t["pid"], t["lang"], t["kind"]) for t in got["tracks"]],
                         [(0x34, "eng", ""), (0x35, "spa", ""), (0x36, "eng", "description"), (0x37, "", "")])
        m = tv.TsMonitor()
        m.pat, m.vct = [3], {3: {"langs": {0x37: "vie", 0x34: "fra"}}}
        m._table(s)
        self.assertEqual([t["lang"] for t in m.tracks(3)], ["eng", "spa", "eng", "vie"])     # the VCT only where the map is silent
        self.assertEqual((m.tracks(9), m.tracks(None)), ([], []))
        for n in range(len(s)):                                                              # cut short anywhere: no error
            tv.parse_pmt(s[:n])

    @unittest.skipUnless(tv.ffmpeg_path(), "needs ffmpeg")
    def test_the_track_picked_is_the_one_heard(self):
        ff = tv.ffmpeg_path()
        make = [ff, "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=320x240:r=30:d=4"]
        for hz in (400, 1000, 2500):
            make += ["-f", "lavfi", "-i", f"sine=f={hz}:r=48000:d=4"]
        ts = subprocess.run(make + ["-map", "0", "-map", "1", "-map", "2", "-map", "0", "-map", "3", "-c:v", "mpeg2video", "-c:a", "ac3",
                                    "-metadata:s:a:0", "language=eng", "-metadata:s:a:1", "language=spa", "-metadata:s:a:2", "language=vie",
                                    "-program", "program_num=1:st=0:st=1:st=2", "-program", "program_num=2:st=3:st=4", "-f", "mpegts", "-"],
                            capture_output=True, check=True).stdout
        m = tv.TsMonitor()
        for i in range(0, len(ts), 50000):
            m.feed(ts[i:i + 50000])
        one, two = m.tracks(1), m.tracks(2)
        self.assertEqual(([t["lang"] for t in one], [t["lang"] for t in two]), (["eng", "spa"], ["vie"]))

        def heard(program, pid):
            cmd = tv.video_args(program, ff, pid)
            cmd = cmd[:cmd.index("-vf")] + ["-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"]
            a = np.frombuffer(subprocess.run(cmd, input=ts, capture_output=True, check=True).stdout, np.int16)[8000:16000]
            return int(np.abs(np.fft.rfft(a)).argmax())
        self.assertEqual([heard(1, None), heard(1, one[0]["pid"]), heard(1, one[1]["pid"]), heard(2, None)], [400, 400, 1000, 2500])

    def test_picking(self):
        with tempfile.TemporaryDirectory() as d:
            t = tv.Tv(None, None, Path(d), lambda: None, lambda f: None)
            begun = []
            t._restart_live = lambda: begun.append(t.audio)
            t.state, t.channel, t.program = "live", 20, 1
            t.ts.pat, t.ts.vct = [1, 2], {1: {"name": "A"}, 2: {"name": "B"}}
            t.ts.pmt = {1: {"tracks": [{"pid": 52, "lang": "eng", "kind": ""}, {"pid": 53, "lang": "spa", "kind": ""}], "captions": []}}
            self.assertEqual(t.info()["audio"], 52)
            asyncio.run(t.set_audio(52))                       # playing already
            self.assertEqual(begun, [])
            asyncio.run(t.set_audio(53))
            self.assertEqual((begun, t.info()["audio"]), ([53], 53))
            with self.assertRaises(ValueError):
                asyncio.run(t.set_audio(99))
            t.rate = {"packets_s": 1, "bad_pct": 0.0, "mbps": 1}
            t._on_tick()
            self.assertEqual(t.audio, 53)
            t.ts.pmt[1]["tracks"].pop()                        # the show with a second language is over
            t._on_tick()
            for x in threading.enumerate():
                if x.name == "tv-sound":
                    x.join()
            self.assertEqual((begun, t.info()["audio"]), ([53, None], 52))
            asyncio.run(t.set_audio(52))
            asyncio.run(t.select(2))
            self.assertIsNone(t.audio)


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
            dmr.is_dmr, dmr.decode = lambda a, r, m=0: True, lambda a, r: {"calls": [], "encrypted": [], "unknown": [], **got}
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

    def test_a_likely_match_without_a_call_keeps_the_recording(self):
        import voice_session as vs
        with tempfile.TemporaryDirectory() as d:
            wav = Path(d) / "a.wav"
            wav.write_bytes(b"x")
            old = dmr.is_dmr, dmr.decode, nxdn.decode, vs.looks_digital
            none = {"calls": [], "encrypted": [], "unknown": []}
            dmr.is_dmr, dmr.decode = lambda a, r, m=dmr.SYNC_MATCH: m < dmr.SYNC_MATCH, lambda a, r: none
            nxdn.decode, vs.looks_digital = lambda a, r: none, lambda a, r: True
            rec, t = {"t0": 1.0, "t1": 3.0, "freq_hz": 452.26875e6, "peak_db": 20, "wav": str(wav)}, vs.Transcriber()
            try:
                self.assertIsNone(t.dmr(rec, None, 24000, vs.UHF))
                self.assertTrue(wav.exists() and not t.dmr_hz)
                nxdn.decode = lambda a, r: {**none, "encrypted": [None]}        # the same recording as an encrypted NXDN call
                (row,) = t.dmr(rec, None, 24000, vs.UHF)
                self.assertEqual((row["mode"], row["kind"], row["enc"], wav.exists()), ("NXDN", "digital", True, False))
                self.assertIn(452.26875e6, t.dmr_hz)
            finally:
                dmr.is_dmr, dmr.decode, nxdn.decode, vs.looks_digital = old

    def test_nxdn_counts_as_clear_only_when_the_call_message_says_so(self):
        voice = "15:25:04 Sync: NXDN48  RTCH Voice  RAN 51 PF 1/4\n" * 12
        call = " Group Call - Half Duplex 4800bps/EHR (00) - Src=51254 - Dst/TG=51210 \n"
        s = nxdn.read_log(voice + call)
        self.assertEqual((s["voice"], s["clear"], s["enc"], s["tg"], s["src"]), (12, True, False, 51210, 51254))
        self.assertFalse(nxdn.read_log(voice)["clear"])                                     # no call message: unknown
        self.assertFalse(nxdn.read_log(voice + " Group Call - Transmission Release Ex - Src=1 - Dst/TG=2 \n")["clear"])
        for cipher in ("Scrambler", "DES", "AES", "Unknown Cipher Type"):
            s = nxdn.read_log(voice + call + f"  \x1b[33m{cipher} - Key ID: 1\n" + call)
            self.assertEqual((s["enc"], s["clear"]), (True, False), cipher)

    def test_two_calls_at_once_are_two_recordings(self):
        quiet = np.zeros(8000, np.int16)
        rows, wavs, page = self.rows({"calls": [{"slot": s, "tg": 10 * s, "src": 5, "audio": quiet} for s in (1, 2)]})
        self.assertEqual(wavs, ["120000_451975.wav", "120000_451975_s2.wav"])
        self.assertEqual([(p["tg"], p["kind"], p["voice_sec"]) for p in page], [(10, "voice", 1.0), (20, "voice", 1.0)])


class HdRadio(unittest.TestCase):
    def test_resampling_in_blocks_loses_nothing(self):
        x = np.exp(2j * np.pi * 199e3 * np.arange(60000) / hd_dec.FS).astype(np.complex64)
        whole, r = hd_dec.Resampler().feed(x), hd_dec.Resampler()
        parts = np.concatenate([r.feed(p) for p in np.array_split(x, 23)])
        np.testing.assert_allclose(parts, whole, atol=1e-6)
        got = whole[100:] * np.exp(-2j * np.pi * 199e3 * np.arange(len(whole) - 100) / 744187.5)
        self.assertLess(np.abs(got - got[0]).max(), 0.01)          # the outermost carrier: its frequency, whole
        self.assertAlmostEqual(abs(got[0]), 1, places=2)

    def test_a_chopped_program_is_left_out_until_it_is_whole_again(self):
        w = hd_dec.Whole()
        self.assertEqual([w.add(False) for _ in range(22)], [False] * 21 + [True])         # a second to begin
        self.assertTrue(all(w.add(n % 40 == 0) for n in range(400)))                       # a click now and then: go on
        self.assertFalse([w.add(n % 6 == 0) for n in range(108)][-1])                      # 16% missing: 93.3 HD2 on 2026-12-26
        self.assertFalse(any(w.add(n % 30 == 0) for n in range(300)))                      # not back and forth
        self.assertEqual([w.add(False) for _ in range(108)][-1], True)

    def test_messages_become_the_state(self):
        s = {"hz": 98.5e6, "live": True, "sync": False, "name": "", "slogan": "", "programs": []}
        self.assertTrue(hdradio.apply(s, {"sync": True}))
        self.assertTrue(hdradio.apply(s, {"song": 1, "title": "T", "artist": "A"}))
        self.assertTrue(hdradio.apply(s, {"program": 0, "type": "Rock"}))
        self.assertFalse(hdradio.apply(s, {"packets": 5, "lost": 0}))
        self.assertEqual([(p["n"], p["type"], p["title"]) for p in s["programs"]], [(0, "Rock", ""), (1, "", "T")])

    @unittest.skipUnless(hd_dec.LIBRARY.exists() and (hd_dec.NRSC5 / "support" / "sample.xz").exists(), "nrsc5 isn't built")
    def test_a_real_station(self):
        """nrsc5's own sample, at the B210's rate and level, breaking off after 9 s."""
        import lzma
        from scipy.signal import resample_poly
        with lzma.open(hd_dec.NRSC5 / "support" / "sample.xz") as f:
            d = np.frombuffer(f.read(9 * 2 * 1488375 // 4 * 4), np.uint8).astype(np.float32) - 127.5
        iq = (resample_poly((d[::2] + 1j * d[1::2]).astype(np.complex64), 2048, 3969) * 1e-6).astype(np.complex64)
        iq = np.concatenate((iq, np.zeros(4 * hd_dec.FS, np.complex64)))
        at, sound, state = 0, [], {"sync": False, "name": "", "slogan": "", "programs": []}

        def out(kind, data):
            if kind == b"A":
                sound.append((at / hd_dec.FS, data[0], len(data)))
            else:
                hdradio.apply(state, json.loads(data))
        dec = hd_dec.Decoder(out)
        for at in range(0, len(iq), 16384):
            dec.feed(iq[at:at + 16384])
        self.assertEqual((state["name"], [p["n"] for p in state["programs"]], state["sync"]), ("KUT", [0, 1], False))
        self.assertIn("Jian Ghomeshi", state["programs"][0]["title"])
        self.assertGreater(len(sound), 60)
        self.assertLess(sound[-1][0], 11)                         # no endless silence: the page goes back to the FM

    def test_a_station_ends_with_its_last_listener_and_a_window_away_is_never_opened(self):
        async def go():
            made = []
            radio = NS(band="vhf", vhf_paused=False, ctl=NS(create_channel=lambda **k: made.append(k)), vhf=NS(in_window=lambda f: False))
            with tempfile.TemporaryDirectory() as d:
                hd = hdradio.HdRadio(radio, Path(d) / "hd.json")
                async with hd._listen(98.5e6) as a, hd._listen(98.51e6) as b:
                    self.assertIs(a.station, b.station)
                    await asyncio.sleep(0.05)
                self.assertEqual((hd.stations, made), ({}, []))
                self.assertEqual(await hd.check([98.5e6]), {"known": {}})
                for name, n in (("KFOX", 2), ("", 1)):            # a check cut short doesn't undo a longer one
                    hd._remember({"hz": 98.5e6, "name": name, "programs": [{}] * n})
                self.assertEqual({k: v for k, v in hd.known()["98500"].items() if k != "t"}, {"programs": 2, "name": "KFOX"})
        asyncio.run(go())


class DabRadio(unittest.TestCase):
    STATIONS = [{"sid": 0x3201, "name": "One", "type": "News", "kbps": 72, "plus": True, "sub": 1},
                {"sid": 0x3202, "name": "Two", "type": "", "kbps": 96, "plus": True, "sub": 2},
                {"sid": 0x3203, "name": "One regional", "type": "", "kbps": 72, "plus": True, "sub": 1}]

    def radio(self, centre=dab.CHANNELS["9A"]):
        r = NS(band="vhf", vhf_paused=False, moves=[])
        r.vhf = NS(center_hz=centre, in_window=lambda f: abs(f - r.vhf.center_hz) <= dab.WINDOW_HZ)

        async def move(f):
            r.moves.append(f)
            r.vhf.center_hz = f
        r.move_tuner = move
        return r

    def says(self, stations, announced):
        return json.dumps({"ensemble": "MUX", "eid": 5, "announced": announced, "stations": stations, "sync": True, "snr": 9}).encode()

    def test_the_channels_and_the_tuner_positions_that_cover_them(self):
        self.assertEqual((len(dab.CHANNELS), dab.CHANNELS["5A"], dab.CHANNELS["11D"], dab.CHANNELS["13F"]), (38, 174928000, 222064000, 239200000))
        got = dab.windows(dab.CHANNELS)
        self.assertEqual([c for _, g in got for c in g], list(dab.CHANNELS))
        self.assertEqual(len(got), 2)
        for centre, g in got:
            for c in g:
                self.assertLessEqual(abs(dab.CHANNELS[c] - centre) + dab.SPAN_HZ, dab.WINDOW_HZ)
                self.assertGreater(abs(dab.CHANNELS[c] - centre), 0.768e6)          # the tuner's own spike is in no multiplex

    def test_where_it_is_used(self):
        self.assertEqual({k for k, r in region.REGIONS.items() if r.dab}, {"iaru1", "uk", "au"})

    def test_a_station_is_heard_by_those_who_asked_for_it(self):
        async def go():
            m = dab.Multiplex(self.radio(100e6), dab.CHANNELS["9B"], "g")
            a, b, c = (hdradio.Listener(m) for _ in range(3))
            m.listeners |= {a, b, c}
            a.program, b.program = 0x3201, 0x3203                                  # both on subchannel 1
            sent = []
            m.process = NS(stdin=NS(write=sent.append))
            m.ask()
            m.ask()
            self.assertEqual(sent, [b"[12801, 12803]\n"])                          # told once
            m.take(b"J", self.says(self.STATIONS, 3))
            m.take(b"J", b'{"sub": 1, "text": "a song"}')
            m.take(b"A", struct.pack("<BI", 1, 48000) + b"abcd")
            m.take(b"A", struct.pack("<BI", 2, 48000) + b"efgh")
            m.take(b"P", struct.pack("<BI", 1, 1) + b"\xff\xd8")
            self.assertEqual([q.q.qsize() for q in (a, b, c)], [1, 1, 0])
            self.assertEqual(a.q.get_nowait(), struct.pack("<I", 0x80000000 | 48000) + b"abcd")
            self.assertEqual(m.state["text"], {"12801": "a song", "12803": "a song"})
            self.assertEqual(m.pictures, {1: "data:image/jpeg;base64,/9g="})
            m.task.cancel()
        asyncio.run(go())

    def test_a_scan_lists_what_is_there_forgets_what_is_not_and_puts_the_tuner_back(self):
        async def go():
            radio, looked = self.radio(100e6), []
            with tempfile.TemporaryDirectory() as d:
                x = dab.Dab(radio, Path(d) / "dab.json", asyncio.Lock())

                async def look(c):
                    looked.append(c)
                    there = {"9B": self.STATIONS}.get(c, [])
                    return {"channel": c, "name": "MUX", "eid": 5, "announced": len(there), "stations": there}
                x._look = look
                x._write({"9C": {"name": "gone", "eid": 1, "stations": [{}], "t": 0}})
                told = []
                r = await x.scan(["12D", "9B", "9C", "bad"], told.append)
                self.assertEqual((r["found"], list(r["known"]), sorted(looked)), (1, ["9B"], ["12D", "9B", "9C"]))
                self.assertEqual([s["name"] for s in r["known"]["9B"]["stations"]], ["One", "One regional", "Two"])
                self.assertEqual((told[-1]["done"], told[-1]["total"], radio.moves[-1], len(radio.moves)), (3, 3, 100e6, 2))
                x._remember({"channel": "9B", "name": "", "eid": 5, "announced": 3, "stations": self.STATIONS[:1]})      # the names just begin to come
                self.assertEqual(len(x.known()["9B"]["stations"]), 3)
        asyncio.run(go())

    @unittest.skipUnless(dab_dec.LIBRARY.exists(), "welle.io isn't built")
    def test_the_decoder_starts_hears_nothing_in_noise_and_ends(self):
        got = []
        d = dab_dec.Decoder(lambda kind, data: got.append(json.loads(data)))
        x = (np.random.default_rng(3).normal(size=(dab_dec.FS, 2)) @ [1, 1j] * 1e-4).astype(np.complex64)
        d.play([0x3201])
        for _ in range(3):
            d.feed(x)
        d.close()
        self.assertEqual({(m["eid"], len(m["stations"])) for m in got}, {(0, 0)})


class ExploreConstellation(unittest.TestCase):
    """The symbols of the tuned P25 signal: an IQ channel of the page's own, never a tuner move."""
    HZ = 772.30625e6

    @staticmethod
    def iq(rate, secs=0.5):
        sps, n = 48000 // rate, int(rate * secs)
        up = np.zeros(n * sps, complex)
        up[::sps] = np.exp(1j * np.cumsum(np.random.default_rng(1).choice([-3, -1, 1, 3], n)) * np.pi / 4)
        return np.convolve(up, p25.rrc_taps(sps), mode="same").astype(np.complex64)

    def test_the_symbol_rate_is_found(self):
        for rate in (4800, 6000):
            got = iqscope.picture(self.iq(rate), 1.0)
            self.assertEqual((got["rate"], got["locked"]), (rate, True))
        off = self.iq(4800) * np.exp(2j * np.pi * 300 * np.arange(24000) / 48000)
        got = iqscope.picture(off.astype(np.complex64), 1.0)
        self.assertAlmostEqual(got["error_hz"], 300, delta=10)
        a = np.degrees(np.arctan2(*np.array(got["points"]).T[::-1]))
        self.assertLess(np.abs(np.abs(np.abs(a) - 90) - 45).max(), 25)
        self.assertEqual(len(set(np.floor(a / 90))), 4)
        rng = np.random.default_rng(3)
        self.assertFalse(iqscope.picture((rng.standard_normal(19200) + 1j * rng.standard_normal(19200)).astype(np.complex64), 1.0)["locked"])

    def test_raw_shapes(self):
        rng, t = np.random.default_rng(4), np.arange(4800) / 48000
        noise = 0.05 * (rng.standard_normal(4800) + 1j * rng.standard_normal(4800))
        voice = np.sin(2 * np.pi * 310 * t) + 0.5 * np.sin(2 * np.pi * 870 * t)
        off = np.exp(2j * np.pi * (137.3 * t + 0.2))                # a tuning error must not smear the line
        for shape, z in (("dot", off), ("ring", np.exp(2j * np.pi * 2500 * np.cumsum(voice) / 48000) * off),
                         ("line", (1 + 0.6 * voice) * off), ("cloud", 20 * noise)):
            got = iqscope.raw(z + noise, 48000, 1.0)
            self.assertEqual(got["shape"], shape)
            if shape in ("dot", "line"):
                self.assertAlmostEqual(got["offset_hz"], 137, delta=2)
        self.assertAlmostEqual(got["varies"], 0.52, delta=0.03)
        self.assertNotIn("offset_hz", got)
        self.assertEqual(iqscope.raw(np.zeros(4800, complex), 48000, 1.0)["points"], [])

    def test_what_the_page_asks(self):
        self.assertEqual(iqscope.wanted({"hz": 772e6}), (772e6, "symbols", 12e3))
        self.assertEqual(iqscope.wanted({"hz": 101e6, "view": "iq", "half": 9e9}), (101e6, "iq", 110e3))
        for bad in (None, [], {"hz": None}, {"hz": "x"}, {"hz": float("nan")}):
            self.assertIsNone(iqscope.wanted(bad))

    def test_it_follows_the_page_and_leaves_nothing(self):
        log, subs, said = [], {}, []
        ctl = NS(create_channel=lambda **k: log.append(("open", k["frequency_hz"], k["sample_rate"])), set_frequency=lambda s, f: log.append(("move", f)),
                 set_channel_lifetime=lambda *a: None, remove_channel=lambda s: log.append(("close",)))

        async def join(group):
            pass
        rtp = NS(join=join, subscribe=lambda s, cb: subs.update({s: cb}), unsubscribe=lambda s, cb: subs.pop(s))
        vhf = NS(center_hz=772e6, to_if=lambda f: f, in_window=lambda f: abs(f - vhf.center_hz) < 25e6)
        radio, asks = NS(band="vhf", vhf_paused=False, vhf=vhf, ctl=ctl), asyncio.Queue()
        wire = np.frombuffer(self.iq(4800, 1.0).tobytes(), ">i2").astype("<i2").tobytes()       # as the hub hands it out

        async def receive():
            d = await asks.get()
            if d is None:
                raise RuntimeError("the page left")
            return d

        async def send(d):
            said.append(d)

        async def go():
            task = asyncio.create_task(iqscope.serve(NS(receive_json=receive, send_json=send), radio, rtp))
            asks.put_nowait({"hz": self.HZ})
            await asyncio.sleep(0.4)
            for i in range(0, len(wire), 7680):
                next(iter(subs.values()))(wire[i:i + 7680], 0, 0)
            await asyncio.sleep(0.6)
            asks.put_nowait({"hz": self.HZ + 3e5})
            await asyncio.sleep(0.2)
            asks.put_nowait({"hz": self.HZ, "view": "iq", "half": 110e3})
            await asyncio.sleep(0.2)
            vhf.center_hz = 140e6                            # another tab took the tuner
            await asyncio.sleep(0.2)
            asks.put_nowait(None)
            await asyncio.gather(task, return_exceptions=True)
        asyncio.run(go())
        self.assertEqual(log, [("open", self.HZ, 48000), ("move", self.HZ + 3e5), ("close",), ("open", self.HZ, 240000), ("close",)])
        self.assertEqual(subs, {})
        pics = [d for d in said if d["points"]]
        self.assertTrue(pics and pics[0]["locked"] and pics[0]["hz"] == self.HZ)
        self.assertFalse(said[-1]["live"])


if __name__ == "__main__":
    unittest.main()

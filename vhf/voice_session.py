# SPDX-License-Identifier: GPL-3.0-or-later
"""Record and transcribe every voice channel the B210's tuner covers, window by window.

Runs next to sdrapp (which must be running). Each *window* is a piece of spectrum the B210 can see at
once: a slice of its window, up to about 24 MHz. (CHP's 39-46 MHz low band is on the RX888: hf/voice_session.py.) Every window
that lies wholly in the tuner's 51 MHz is received at the same time (airband, APRS, VHF-high and marine fit together); the
tuner goes round the ones that don't fit. While another tab has the tuner (sdrapp/ownership.py), this session never moves it
and keeps the windows still in view. In each window it:

  * watches radiod's spectrum of the window (a private spectrum stream; the page's view is untouched)
    for carriers keying up on the window's channel grid;
  * gives each channel that keys up its own sdrapp channel (AM for airband, FM for public safety), and
    records its audio;
  * cuts out each transmission by its carrier, saves it as a WAV, and transcribes it on-device with
    Whisper (mlx-whisper, large-v3-turbo). Transmissions that look digital (P25, DMR) are logged but not
    transcribed, except UHF's DMR and NXDN: calls sent in the clear are decoded (sdrapp/dmr.py, nxdn.py), encrypted ones only
    logged, and control channels and idle repeaters not kept;
  * drops channels whose carrier never goes away (receiver spurs, not voice), and never opens --ignore ones.

Output per service: data/vhf/airband/<stamp>/ and data/vhf/safety/<stamp>/ (one WAV per transmission,
transmissions.jsonl, status.json for the live pages). Public-safety recordings and transcripts are deleted
after SAFETY_KEEP_DAYS. At the end the session removes its channels and puts sdrapp back on its input.

    .venv/bin/python voice_session.py --windows airband:vhf:127.5/20:air,vhfhigh:vhf:155.0:safety
    .venv/bin/python voice_session.py --windows approach:135.7 --minutes 60        # one airband window
    .venv/bin/python voice_session.py --retranscribe data/vhf/airband/<stamp>

Window syntax: name:band:centre_MHz[:service[:hold]], band = vhf | hf, service = air (default) | safety | marine | aprs | p25 | uhf;
"hold" = don't go round to this window; the tuner goes there only when its page asks (it is received whenever it is in view).
(The older name:centre_MHz means a VHF airband window.) Live pages: /airband.html, /safety.html.
"""

import argparse
import json
import logging
import math
import queue
import re
import signal
import socket
import struct
import threading
import time
import urllib.error
import urllib.request
import wave
from collections import defaultdict, deque
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
from ka9q import RadiodControl

from sdrapp.addr import maddr
from sdrapp.adsb1090 import Tracker
from sdrapp.config import CONFIG, RUNTIME
from sdrapp.ownership import OWNERS, Control, reaches
from sdrapp.region import REGION
from sdrapp.spectrum import LeasedSpectrumStream
from sdrapp.vhf import LO_OFFSET_HZ, WINDOW_HZ
from sdrapp.speech import (COMPRESSION_MAX, HALLUCINATIONS, VOICED_MIN, WHISPER, prepare,  # noqa: F401
                          transcribe, voiced_share)

log = logging.getLogger("voice")
API = f"http://{CONFIG.host}:{CONFIG.port}/api"

BIN_HZ = 2050.0
BINS = 4096                      # 8.4 MHz, the most one spectrum channel sends; a wider window uses several
OPEN_DB = 12.0                   # carrier this far above the window's median floor = keyed
HANG_SEC = 0.7                   # carrier gone this long = transmission over
MIN_TX_SEC = 0.6
PRE_SEC, POST_SEC = 0.4, 0.4
SPUR_FRACTION = 0.9              # keyed this much of the last SPUR_WINDOW s = a spur, not voice
SPUR_WINDOW = 60.0
DIGITAL_FROM_HZ = 100e6          # the digital check runs from here up: CHP's low band (39-46 MHz) is analog, and its
                                 # weak, hissy speech can look steady and flat enough to pass for DMR (Dec 2026)
SPUR_RETRY = 600.0               # a spur is looked at again after this long: a busy channel (a long CHP call, a data
                                 # station) or a burst of local noise can look like one for a minute, and a spur
                                 # kept for the whole session silenced the low band for two days (Dec 2026)
MAX_CHANNELS = 128               # (64 in rx888-radio, whose windows are 8.4 MHz)
SAFETY_KEEP_DAYS = 7

ATC_PROMPT = ("Air traffic control radio, Northern California. NorCal Approach, Oakland Center, San Francisco "
              "tower. United, Southwest, Alaska, SkyWest, Delta, American, JetBlue. Descend and maintain, "
              "climb and maintain, turn left heading, reduce speed to 210, cleared visual approach runway "
              "two eight left, contact tower, traffic twelve o'clock, altimeter, roger, wilco.")
SAFETY_PROMPT = ("Police and CHP dispatch radio, San Francisco Bay Area. 10-4, 10-97, 11-80, 11-79, 11-83, "
                 "11-25, 10-15, 1125, Code 3, Code 4, copy, en route, on scene, northbound 101 at Tully, "
                 "southbound 280, 880, 680, 17, 85, 87, Highway 1, units, San Jose, Redwood City, Oakland, "
                 "Hayward, Gilroy, plate, DUI, collision, traffic break, BOLO, ambulance, fire.")


@dataclass(frozen=True)
class Profile:
    """How one kind of radio service is found, demodulated and transcribed."""
    service: str                 # air | safety: output folder, page, sdrapp channel kind
    mode: str                    # sdrapp mode
    grid: float                  # channel raster to look on (Hz)
    neighbours: int              # grid points either side a carrier can spill into (only the strongest counts)
    wide_min: int                # this many grid points lit with no clear peak = a wide non-voice signal
    wide_peak_db: float          # ...unless the strongest stands this far above the next one
    snap: float                  # a carrier within this of a known channel is that channel (FM wanders on a fine grid)
    ranges: Tuple[Tuple[float, float], ...]
    prompt: str
    label: str
    digital_check: bool          # classify digital transmissions and skip their transcription
    min_frames: int = 1          # spectrum frames (~0.1 s each) a carrier must last before it counts
    sideband_hz: float = 0.0     # a carrier this close to one sideband_db stronger is that one's sideband
    sideband_db: float = 10.0
    voiced_check: bool = False   # skip Whisper when too little of it is voiced (digital_check does this too)
    dmr: bool = False            # decode DMR and NXDN calls that aren't encrypted (sdrapp/dmr.py, nxdn.py)


# Airband AM on the region's raster: 25 kHz in the US, 8.33 kHz (25 / 3: every 25 kHz channel is on it too) in
# Europe (sdrapp/region.py). The spill and wide-signal spans stay 75 kHz whatever the raster (3 points on the
# 25 kHz grid, 9 on the 8.33 one), so a carrier's spill is judged the same way in both.
# Known limit of the 8.33 grid: an offset carrier on a 25 kHz channel (climax, remote transmitters +-5 / +-7.5
# kHz off, on en-route sectors) is 0.8 kHz from the next 8.33 point, finer than the 2 kHz bins tell apart, so it
# opens there. On US traffic (Dec 2026) about half the channels opened on 8.33-only points, nearly all one step
# from a busy 25 kHz channel; how it does on real European 8.33 traffic is untested.
_AIR_SPAN = round(75e3 / REGION.air_grid_hz)
AIR = Profile("air", "am", REGION.air_grid_hz, _AIR_SPAN, _AIR_SPAN, 10.0, 0.0, ((118.0e6, 136.975e6),), ATC_PROMPT,
              "AIR", False, min_frames=2)
# Public-safety FM: 12.5 kHz channels on a 2.5 kHz raster (154.0025, 158.4375; 42.500, 42.280).
# A voice FM signal lights ~4-5 grid points, so "wide" needs much more; NOAA weather (162.4-162.55) excluded.
# The 2.5 kHz grid means ~3,300 points per window: single-frame noise peaks would open dozens of channels
# a minute (seen on the HF low band), so a carrier must hold for 3 frames.
# A strong FM signal (+30 dB) also shows sidebands 17.5-20 kHz either side (seen around 41.100 MHz).
SAFETY = Profile("safety", "nfm", 2.5e3, 5, 10, 10.0, 6e3,
                 ((30.0e6, 50.0e6), (150.8e6, 162.0e6), (450.0e6, 470.0e6)), SAFETY_PROMPT, "PS", True,
                 min_frames=3, sideband_hz=25e3)
MARINE_PROMPT = ("Marine VHF radio, San Francisco Bay. Coast Guard Sector San Francisco, San Francisco Traffic, "
                 "Vessel Traffic Service, channel one six, channel two two alpha, securite, pan pan, mayday, "
                 "tug, ferry, container ship, pilot boat, Golden Gate, Bay Bridge, Alcatraz, Oakland harbor, "
                 "Richmond, Carquinez, inbound, outbound, over, out, roger.")
# Marine voice on 25 kHz channels: 156.0-157.45 (ship and coast, minus channel 70, 156.525, which is digital
# DSC) and the coast side of the duplex channels; AIS (161.975 / 162.025) and NOAA weather are handled apart.
MARINE = Profile("marine", "nfm", 25e3, 1, 3, 10.0, 0.0,
                 ((156.0e6, 156.5e6), (156.55e6, 157.45e6), (160.6e6, 161.95e6)), MARINE_PROMPT, "MAR", False,
                 min_frames=2)
# APRS: data only (no voice channels); the window's work is AprsReceiver on the region's APRS frequency
APRS = Profile("aprs", "nfm", 25e3, 1, 3, 10.0, 0.0, (), "", "APRS", False)
UHF_PROMPT = ("Business and industrial two-way radio, San Francisco Bay Area: security, maintenance, facilities, "
              "school bus, transit, construction, utilities, hospital, hotel, warehouse, parking, event staff. "
              "Copy, ten-four, on my way, go ahead, standby, base, dispatch, unit, gate, dock, loading, over.")
# UHF business and public safety: 12.5 kHz FM channels on the 6.25 kHz raster, 450-470 MHz. FRS/GMRS
# (462.5500-462.7250, 467.5500-467.7250) are personal radios, so left out. A 12.5 kHz FM signal lights ~2 grid
# points; a 25 kHz-wide one (4+) is data.
UHF = Profile("uhf", "nfm", 6.25e3, 2, 5, 10.0, 3e3,
              ((450.0e6, 462.53e6), (462.74e6, 467.53e6), (467.74e6, 470.0e6)), UHF_PROMPT, "UHF", True,
              min_frames=3, sideband_hz=25e3, dmr=True)
# P25: the 700 MHz trunked system, decoded by dsd-fme (sdrapp/p25.py); no spectrum-found voice channels either
P25_PROMPT = ("Police, fire and EMS dispatch, San Francisco Bay Area. Engine, Medic, Truck, Battalion, unit, "
              "copy, 10-4, en route, on scene, medical aid, welfare check, cross streets, Boulevard, Avenue.")
P25 = Profile("p25", "nfm", 25e3, 1, 3, 10.0, 0.0, (), P25_PROMPT, "P25", False, voiced_check=True)
P25_MIN_SEC = 0.8                # recorded calls shorter than this aren't transcribed
PROFILES = {"air": AIR, "safety": SAFETY, "marine": MARINE, "aprs": APRS, "p25": P25, "uhf": UHF}
APRS_HZ = REGION.aprs_hz      # 144.390 MHz in the US, 144.800 in Europe
MULTIMON = Path(__file__).resolve().parent / "tools" / "multimon-ng" / "build" / "multimon-ng"
NOAA_HZ = list(REGION.weather_hz)   # NOAA weather radio: US only
# ADS-B: short hops of the B210 to 1090 MHz in the middle of any VHF window (see AdsbHopper)
ADSB_HZ = 1090e6
ADSB_TUNE_OFFSET = 1.0e6      # tune 1 MHz above, so 1090 MHz sits away from the tuner's DC spike
ADSB_PLAN = "off"             # no hops unless --adsb-plan asks: each one takes the tuner off the window
AIS_CENTRE = 162.000e6        # AIS channel A 161.975, B 162.025: both in a 96 kHz IQ channel here
AIS_RATE = 96000
AIS_CATCHER = Path(__file__).resolve().parent / "tools" / "AIS-catcher" / "build" / "AIS-catcher"


@dataclass(frozen=True)
class Window:
    name: str
    band: str                    # vhf | hf
    centre: float                # Hz
    profile: Profile
    on_demand: bool = False      # visited only while the receiver is held on this window's service
    width: float = 0.0           # Hz to watch; 0 = one spectrum channel's 8.4 MHz

    @property
    def tiles(self) -> int:
        """Spectrum channels side by side that cover the window."""
        return max(1, math.ceil(self.width / (BINS * BIN_HZ * 0.98)))

    @property
    def half(self) -> float:
        return self.tiles * BINS * BIN_HZ / 2 * 0.98

    @property
    def span(self) -> Tuple[float, float]:
        """What the tuner has to cover for this window."""
        half = self.tiles * BINS * BIN_HZ / 2
        return self.centre - half, self.centre + half

    @property
    def tuner(self) -> float:
        """Where the B210's tuner goes: above what is watched, so that its own centre spike isn't in it."""
        return self.centre + max(LO_OFFSET_HZ, self.width / 2 + 1e6)


def parse_windows(spec: str) -> List[Window]:
    out = []
    for w in (x.strip() for x in spec.split(",")):
        if not w:
            continue
        p = w.split(":")
        if len(p) == 2:                                   # old form: name:centre (VHF airband)
            p = [p[0], "vhf", p[1]]
        name, band = p[0], p[1].lower()
        centre, width = (float(x) * 1e6 for x in (p[2].split("/") + ["0"])[:2])      # "127.5" or "127.5/20" (MHz wide)
        prof = PROFILES[p[3].lower()] if len(p) > 3 else AIR
        if band not in ("vhf", "hf"):
            raise ValueError(f"window {w!r}: band is vhf or hf")
        win = Window(name, band, centre, prof, on_demand=len(p) > 4 and p[4].lower() == "hold", width=width)
        if win.tuner - centre + win.tiles * BINS * BIN_HZ / 2 > WINDOW_HZ:
            raise ValueError(f"window {w!r} is too wide for the sample rate in radiod/b210.conf")
        out.append(win)
    return out


def call(method, path, body=None, timeout=60):
    req = urllib.request.Request(API + path, method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json"} if body is not None else {})
    return json.loads(urllib.request.urlopen(req, timeout=timeout).read() or b"null")


class Audio:
    """sdrapp's RTP audio for our channels: per SSRC, recent (arrival time, samples)."""

    def __init__(self, group, keep_sec=60.0):
        self.keep = keep_sec
        self.buf = defaultdict(deque)
        self.lock = threading.Lock()
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 8 << 20)
        s.bind((group, CONFIG.rtp_port))
        s.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, socket.inet_aton(group) + socket.inet_aton(CONFIG.iface_addr))
        s.settimeout(1.0)
        self.sock = s
        self.wanted = set()
        self.running = True
        threading.Thread(target=self._rx, daemon=True).start()

    def _rx(self):
        while self.running:
            try:
                d, _ = self.sock.recvfrom(65536)
            except socket.timeout:
                continue
            if len(d) < 12:
                continue
            ssrc = struct.unpack("!I", d[8:12])[0]
            if ssrc not in self.wanted:
                continue
            h = 12 + 4 * (d[0] & 15)
            if d[0] & 0x10:
                h += 4 + 4 * struct.unpack("!H", d[h + 2:h + 4])[0]
            a = np.frombuffer(d[h:], ">i2").astype("<i2")
            now = time.time()
            with self.lock:
                q = self.buf[ssrc]
                q.append((now, a))
                while q and now - q[0][0] > self.keep:
                    q.popleft()

    def cut(self, ssrc, t0, t1, rate):
        """Samples whose packets arrived in [t0, t1] (packet arrival ~ end of its samples)."""
        with self.lock:
            parts = [a for t, a in self.buf.get(ssrc, ()) if t0 <= t <= t1 + len(a) / rate]
        return np.concatenate(parts) if parts else np.zeros(0, np.int16)


# ---- audio analysis ---------------------------------------------------------------------

def looks_digital(a: np.ndarray, rate: int) -> bool:
    """FM-demodulated P25/DMR/NXDN: a continuous, noise-like signal with a steady level, unlike speech,
    whose level rises and falls with syllables. Heuristic: steady 20 ms power (low variation) AND a flat
    spectrum in the 300-2400 Hz band where the symbols sit.

    The spectrum is averaged over 40 ms segments (Welch): one FFT of the whole clip resolves the 33 Hz comb a
    DMR repeater puts out (sync words and idle bursts sent again every 30 ms slot), which scores as tonal, and
    two thirds of the Bay's 150-154 MHz DMR traffic passed as "voice" with no speech (Dec 2026). Measured on
    saved clips: speech 0 of 400 above 0.6, already-classified digital 97%, the missed DMR 0.73-0.98."""
    from scipy.signal import welch
    x = a.astype(np.float64)
    x = x - x.mean()
    n = int(0.02 * rate)
    if len(x) < 25 * n:
        return False
    frames = x[: len(x) // n * n].reshape(-1, n)
    p = np.sqrt((frames ** 2).mean(1))
    p = p[len(p) // 10: -len(p) // 10 or None]           # skip key-up and key-down
    cv = p.std() / (p.mean() + 1e-9)
    f, spec = welch(x, rate, nperseg=int(0.04 * rate))
    band = spec[(f >= 300) & (f <= 2400)] + 1e-12
    flat = np.exp(np.log(band).mean()) / band.mean()       # 1 = white, ~0 = tonal / formants
    return cv < 0.3 and flat > 0.6




class Transcriber(threading.Thread):
    def __init__(self):
        super().__init__(daemon=True)
        self.q = queue.Queue()
        self.done = 0
        self.dmr_hz = set()           # channels whose last transmission was DMR or NXDN (the pages don't play their raw buzz)

    def dmr(self, rec, a, rate, prof):
        """A DMR or NXDN recording -> the rows to log for it, one per call; None if it is neither. The recording becomes
        the decoded speech. An encrypted call keeps its row but not its recording; with no voice in it (a DMR control
        channel, an idle repeater) neither is kept. Where the match is only likely, no call found = None: the
        recording stays, logged as any other."""
        from sdrapp import dmr, nxdn
        wav = Path(rec["wav"])
        mode, sure = "DMR", dmr.is_dmr(a, rate)
        got = dmr.decode(a, rate) if sure or dmr.is_dmr(a, rate, dmr.SYNC_MAYBE) else {}
        if not sure and not any(got.values()):
            mode, got = "NXDN", nxdn.decode(a, rate) if looks_digital(a, rate) else {}
            if not any(got.values()):
                self.dmr_hz.discard(rec["freq_hz"])
                return None
        self.dmr_hz.add(rec["freq_hz"])
        rows = []
        for c in got["calls"]:
            speech = c["audio"]
            path = wav if not rows else wav.with_name(f"{wav.stem}_s{c['slot']}.wav")
            row = {**rec, "wav": str(path), "rate": dmr.RATE, "kind": "voice", "mode": mode, "slot": c["slot"],
                   "tg": c["tg"], "src": c["src"], "voice_sec": round(len(speech) / dmr.RATE, 1), "text": "", "text_atc": ""}
            if voiced_share(speech, dmr.RATE) >= VOICED_MIN:
                row.update(transcribe(speech, dmr.RATE, prof.prompt))
            with wave.open(str(path), "wb") as w:
                w.setparams((1, 2, dmr.RATE, 0, "NONE", ""))
                w.writeframes(speech.tobytes())
            rows.append(row)
        if not rows:
            if got["encrypted"] or got["unknown"]:
                rows = [{**rec, "kind": "digital", "mode": mode, "enc": bool(got["encrypted"]), "text": "", "text_atc": ""}]
            wav.unlink(missing_ok=True)
        return rows

    def run(self):
        while True:
            job = self.q.get()
            if job is None:
                return
            rec, out, prof, rate = job
            rows = None
            try:
                with wave.open(rec["wav"]) as w:
                    a = np.frombuffer(w.readframes(w.getnframes()), "<i2")
                if prof.dmr and (rows := self.dmr(rec, a, rate, prof)) is not None:
                    pass
                elif prof.digital_check and rec["freq_hz"] >= DIGITAL_FROM_HZ and looks_digital(a, rate):
                    rec.update(kind="digital", text="", text_atc="")
                elif (prof.digital_check or prof.voiced_check) and (v := voiced_share(a, rate)) < VOICED_MIN:
                    rec.update(kind="voice", text="", text_atc="", voiced=round(v, 3))   # no speech: Whisper would invent some
                else:
                    rec.update(kind="voice", **transcribe(a, rate, prof.prompt))
            except Exception as e:
                rec["text"], rec["error"] = "", str(e)
                if prof.dmr and rec["freq_hz"] in self.dmr_hz:    # dsd-fme missing or stuck: still a digital one
                    rec["kind"] = "digital"
            for rec in ([rec] if rows is None else rows):
                with open(out, "a") as f:
                    f.write(json.dumps(rec) + "\n")
                log.info("[%s] %s %.4f %4.1fs %+.0fdB  %s", time.strftime("%H:%M:%S", time.localtime(rec["t0"])),
                         prof.label, rec["freq_hz"] / 1e6, rec["t1"] - rec["t0"], rec["peak_db"],
                         "(encrypted)" if rec.get("enc") else "(digital)" if rec.get("kind") == "digital"
                         else rec["text"] or "(no speech)")
            self.done += 1


# ---- retention ---------------------------------------------------------------------------
def prune_p25(days: float, now: float = None):
    """P25 call recordings (data/vhf/p25/<session>/calls/) older than `days`: the same retention as the
    public-safety recordings."""
    cut = (now or time.time()) - days * 86400
    gone = 0
    for wav in [*(CONFIG.data_dir / "p25").glob("*/calls/*.wav"), *(CONFIG.data_dir / "p25").glob("*/input.raw"),
                *(CONFIG.data_dir / "p25").glob("*/iq.raw")]:
        if wav.stat().st_mtime < cut:
            wav.unlink(missing_ok=True)
            gone += 1
    return gone


def prune(base: Path, days: float, now: float = None):
    """Delete recordings and transcript lines older than `days` under base/<session>/."""
    now = now or time.time()
    cut = now - days * 86400
    if not base.exists():
        return 0
    gone = 0
    for d in base.iterdir():
        if not d.is_dir():
            continue
        for wav in d.glob("*.wav"):
            if wav.stat().st_mtime < cut:
                wav.unlink(missing_ok=True)
                gone += 1
        for jl in ("transmissions.jsonl", "transcripts.jsonl"):
            p = d / jl
            if not p.exists():
                continue
            keep = []
            for line in p.read_text().splitlines():
                try:
                    if json.loads(line).get("t0", now) >= cut:
                        keep.append(line)
                except ValueError:
                    pass
            p.write_text("".join(l + "\n" for l in keep))
        # an emptied session folder goes too, but only an old one (a session that just started is empty)
        if d.stat().st_mtime < cut and not any(d.glob("*.wav")) and not (d / "status.json").exists() and \
                all(not (d / jl).exists() or not (d / jl).read_text().strip() for jl in ("transmissions.jsonl", "transcripts.jsonl")):
            for f in d.iterdir():
                f.unlink(missing_ok=True)
            d.rmdir()
    return gone


# ---- AIS ----------------------------------------------------------------------------------
class AisReceiver:
    """While the marine window is on: a 96 kHz float IQ channel around 162.000 MHz from radiod, piped into
    AIS-catcher (-r CF32 . -o 5); its JSON messages update the vessel list."""

    def __init__(self, out_dir: Path):
        from sdrapp.ais import Vessels
        self.out = out_dir
        self.vessels = Vessels()
        self.proc = None
        self.ssrc = None
        self.running = False
        self.error = None
        self.last_write = 0.0
        self.lock = threading.Lock()

    def start(self, ctl, f_if: float):
        if self.running:
            # Back in the window (after a pause, or the tuner moved): the old channel may sit at a stale IF
            # or have expired in radiod, so start over with a fresh one.
            self.stop()
        if not AIS_CATCHER.exists():
            self.error = f"AIS-catcher not built ({AIS_CATCHER}); see README"
            log.warning(self.error)
            return
        import subprocess
        self.ctl = ctl
        group = maddr("b210-ais.local")
        self.ssrc = int(time.time()) % 1_000_000_000 + 7_000_000
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 16 << 20)
        s.bind((group, CONFIG.rtp_port))
        s.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, socket.inet_aton(group) + socket.inet_aton(CONFIG.iface_addr))
        s.settimeout(1.0)
        self.sock = s
        # float output must be chosen when the channel is created (switching it later mixes formats)
        ctl.create_channel(frequency_hz=f_if, preset="iq", sample_rate=AIS_RATE, destination=group, ssrc=self.ssrc,
                           lifetime=1500, encoding=4, low_edge=-46000, high_edge=46000)
        self.proc = subprocess.Popen([str(AIS_CATCHER), "-r", "CF32", ".", "-s", str(AIS_RATE), "-o", "5"],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.running = True
        self.error = None
        threading.Thread(target=self._pump, daemon=True).start()
        threading.Thread(target=self._read, args=(self.proc,), daemon=True).start()
        log.info("AIS: receiving around %.3f MHz", AIS_CENTRE / 1e6)

    def _pump(self):
        rms, last_keep = None, time.time()
        proc = self.proc
        while self.running:
            if time.time() - last_keep > 10:         # radiod drops the channel when its lifetime runs out
                try:
                    self.ctl.set_channel_lifetime(self.ssrc, 1500)
                except Exception:
                    pass
                last_keep = time.time()
            try:
                d, _ = self.sock.recvfrom(65536)
            except socket.timeout:
                continue
            except OSError:
                break
            if len(d) < 12 or struct.unpack("!I", d[8:12])[0] != self.ssrc:
                continue
            h = 12 + 4 * (d[0] & 15)
            if d[0] & 0x10:
                h += 4 + 4 * struct.unpack("!H", d[h + 2:h + 4])[0]
            a = np.frombuffer(d[h:], "<f4").reshape(-1, 2).copy()
            r = float(np.sqrt((a ** 2).mean())) + 1e-12
            rms = r if rms is None else 0.999 * rms + 0.001 * r     # slow level control: AIS-catcher likes ~0.1
            try:
                proc.stdin.write((a * (0.1 / rms)).astype("<f4").tobytes())
            except (BrokenPipeError, ValueError, OSError):
                break

    def _read(self, proc):
        out = self.out / "ais.jsonl"
        for line in proc.stdout:
            try:
                m = json.loads(line)
            except ValueError:
                continue
            if m.get("class") != "AIS" or not m.get("mmsi"):
                continue
            now = time.time()
            with self.lock:
                self.vessels.ingest(m, now)
            keep = {k: m[k] for k in ("type", "mmsi", "lat", "lon", "speed", "course", "heading", "shipname", "shiptype",
                                      "destination", "status_text", "channel", "signalpower") if k in m}
            with open(out, "a") as f:
                f.write(json.dumps({"t": round(now, 2), **keep}) + "\n")

    def write(self, now):
        if now - self.last_write < 2:
            return
        self.last_write = now
        with self.lock:
            self.vessels.prune(now)
            snap = self.vessels.snapshot()
        snap.update(running=self.running, error=self.error)
        tmp = self.out / "vessels.json.tmp"
        tmp.write_text(json.dumps(snap))
        tmp.replace(self.out / "vessels.json")

    def stop(self):
        if not self.running:
            return
        self.running = False
        try:
            self.ctl.remove_channel(self.ssrc)
        except Exception:
            pass
        try:
            self.proc.stdin.close()
            self.proc.terminate()
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass
        log.info("AIS: stopped")
        self.write(time.time() + 3)


# ---- APRS ---------------------------------------------------------------------------------
class AprsReceiver:
    """While the APRS window is on: radiod FM audio on APRS_HZ, resampled to 22,050 Hz and piped into
    multimon-ng (AFSK1200, -A); its TNC2 lines are parsed with aprslib into stations."""

    def __init__(self, out_dir: Path):
        from sdrapp.aprs import Stations
        self.out = out_dir
        self.stations = Stations()
        self.packets = 0                          # decoded this run (the session's "done" line)
        self.running = False
        self.error = None
        self.last_write = 0.0
        self.lock = threading.Lock()

    def start(self, ctl, f_if: float):
        if self.running:
            # Back in the window (after a pause, or the tuner moved): the old channel may sit at a stale IF
            # or have expired in radiod, so start over with a fresh one.
            self.stop()
        if not MULTIMON.exists():
            self.error = f"multimon-ng not built ({MULTIMON}); see README"
            log.warning(self.error)
            return
        import subprocess
        self.ctl = ctl
        group = maddr("b210-aprs.local")
        self.ssrc = int(time.time()) % 1_000_000_000 + 9_000_000
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 8 << 20)
        s.bind((group, CONFIG.rtp_port))
        s.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, socket.inet_aton(group) + socket.inet_aton(CONFIG.iface_addr))
        s.settimeout(1.0)
        self.sock = s
        ctl.create_channel(frequency_hz=f_if, preset="nfm", sample_rate=24000, destination=group, ssrc=self.ssrc, lifetime=1500)
        self.proc = subprocess.Popen([str(MULTIMON), "-t", "raw", "-a", "AFSK1200", "-A", "-"],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.running, self.error = True, None
        threading.Thread(target=self._pump, daemon=True).start()
        threading.Thread(target=self._read, args=(self.proc,), daemon=True).start()
        log.info("APRS: receiving on %.3f MHz", APRS_HZ / 1e6)

    def _pump(self):
        from scipy.signal import resample_poly
        proc, last_keep, carry = self.proc, time.time(), np.zeros(0, np.float32)
        while self.running:
            # The FM squelch sends nothing between packets, so this can't wait for audio: radiod drops a
            # channel whose lifetime isn't renewed (30 s), and APRS would go deaf after the first quiet spell.
            if time.time() - last_keep > 10:
                try:
                    self.ctl.set_channel_lifetime(self.ssrc, 1500)
                except Exception:
                    pass
                last_keep = time.time()
            try:
                d, _ = self.sock.recvfrom(65536)
            except socket.timeout:
                continue
            except OSError:
                break
            if len(d) < 12 or struct.unpack("!I", d[8:12])[0] != self.ssrc:
                continue
            h = 12 + 4 * (d[0] & 15)
            if d[0] & 0x10:
                h += 4 + 4 * struct.unpack("!H", d[h + 2:h + 4])[0]
            carry = np.concatenate([carry, np.frombuffer(d[h:], ">i2").astype(np.float32)])
            if len(carry) < 2400:                 # resample in 0.1 s blocks (24 kHz -> 22.05 kHz = 147/160)
                continue
            n = len(carry) // 160 * 160
            y = resample_poly(carry[:n], 147, 160)
            carry = carry[n:]
            try:
                proc.stdin.write(np.clip(y, -32767, 32767).astype("<i2").tobytes())
                proc.stdin.flush()
            except (BrokenPipeError, ValueError, OSError):
                break

    def _read(self, proc):
        import aprslib
        out = self.out / "packets.jsonl"
        for raw in proc.stdout:
            line = raw.decode("latin-1", "replace").strip()
            if not line.startswith("APRS: "):
                continue
            tnc2 = line[6:]
            now = time.time()
            try:
                p = aprslib.parse(tnc2)
            except Exception as e:                # unparseable or unsupported: keep the raw packet
                p = {"raw": tnc2, "from": tnc2.split(">", 1)[0], "error": str(e)[:80]}
            with self.lock:
                self.stations.ingest(p, now)
                self.packets += 1
            keep = {k: p[k] for k in ("from", "to", "format", "latitude", "longitude", "symbol", "symbol_table", "comment",
                                      "object_name", "speed", "course", "altitude", "weather", "status", "error") if k in p}
            with open(out, "a") as f:
                f.write(json.dumps({"t": round(now, 2), "raw": tnc2, **keep}) + "\n")
            log.info("APRS %s", tnc2[:120])

    def write(self, now):
        if now - self.last_write < 2:
            return
        self.last_write = now
        with self.lock:
            self.stations.prune(now)
            snap = self.stations.snapshot()
        snap.update(running=self.running, error=self.error)
        tmp = self.out / "stations.json.tmp"
        tmp.write_text(json.dumps(snap))
        tmp.replace(self.out / "stations.json")

    def stop(self):
        if not self.running:
            return
        self.running = False
        for f in (lambda: self.ctl.remove_channel(self.ssrc), lambda: self.proc.stdin.close(),
                  lambda: self.proc.terminate(), lambda: self.sock.close()):
            try:
                f()
            except Exception:
                pass
        log.info("APRS: stopped")
        self.write(time.time() + 3)


class AdsbHopper(Tracker):
    """ADS-B from the B210, in hops: during a VHF window the tuner goes to 1090 MHz for a few seconds, a
    2 MS/s IQ channel records it, and the tuner comes back. Decoding (sdrapp.modes + pyModeS) runs on a thread;
    aircraft go to adsb.json in the airband session, which sdrapp merges into /api/adsb.

    The hops adapt to how busy voice is (plan()): the quieter the window has been over the last two minutes,
    the longer and more often they are. `points` is [(busy share, hop seconds, interval seconds)], interpolated
    in between and held beyond the ends (DEFAULT_PLAN).

    Positions come from single messages with a reference point (the aircraft's last position, or adsb1090.ADSB_REF),
    which suits short hops: the even/odd message pair a global decode needs may not arrive in one hop."""
    FS = 2_000_000

    DEFAULT_PLAN = [(0.0, 5.0, 10.0), (0.15, 3.0, 20.0), (0.30, 2.0, 30.0)]   # silent: 5 s every 10 s; busy: 2 s every 30 s

    def __init__(self, out_dir: Path, points=None):
        super().__init__()                       # the aircraft (sdrapp/adsb1090.py)
        self.out = out_dir
        self.points = sorted(points or self.DEFAULT_PLAN)
        self.secs, self.every = self.points[-1][1], self.points[-1][2]      # the current plan: start as if busy
        self.busy = None
        self.last = time.time()                  # first hop one interval in
        self.hops = 0
        self.work = queue.Queue(maxsize=2)
        self.sock = None
        self.ssrc = int(time.time()) % 1_000_000 + 8_000_000

    def plan(self, busy: float):
        """Hop length and interval for a window whose voice channels were on the air `busy` of the time."""
        p = self.points
        self.busy = round(busy, 3)
        x = min(max(busy, p[0][0]), p[-1][0])
        k = next((i for i in range(1, len(p)) if x <= p[i][0]), len(p) - 1)
        (b0, s0, e0), (b1, s1, e1) = p[max(k - 1, 0)], p[k]
        u = 0.0 if b1 == b0 else (x - b0) / (b1 - b0)
        self.secs = round(s0 + (s1 - s0) * u, 1)
        self.every = round(e0 + (e1 - e0) * u)
        return self.secs, self.every

    def due(self, now) -> bool:
        return now - self.last >= self.every

    def _socket(self):
        group = maddr("b210-adsb.local")
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 64 << 20)
        s.bind((group, CONFIG.rtp_port))
        s.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, socket.inet_aton(group) + socket.inet_aton(CONFIG.iface_addr))
        s.settimeout(0.3)
        self.sock, self.group = s, group
        threading.Thread(target=self._decode_loop, daemon=True).start()

    def hop(self, ctl, home_hz: float):
        """Tuner to 1090 MHz, record, tuner back to home_hz. Returns when the tuner is home."""
        self.last = time.time()
        if self.sock is None:
            self._socket()
        self.ssrc += 1                           # a fresh channel each hop: radiod reaps the old one
        t_start, chunks = None, []
        try:
            call("POST", "/band", {"band": "vhf", "center_hz": ADSB_HZ + ADSB_TUNE_OFFSET})
            f_if = ADSB_HZ
            ctl.create_channel(frequency_hz=f_if, preset="iq", sample_rate=self.FS, destination=self.group, ssrc=self.ssrc,
                               lifetime=int((self.secs + 2) * 50), encoding=4, low_edge=-1_000_000, high_edge=1_000_000)
            t0 = time.time()
            while time.time() - t0 < self.secs + 1.0:
                try:
                    d, _ = self.sock.recvfrom(65536)
                except socket.timeout:
                    continue
                if len(d) < 12 or struct.unpack("!I", d[8:12])[0] != self.ssrc:
                    continue
                h = 12 + 4 * (d[0] & 15)
                if d[0] & 0x10:
                    h += 4 + 4 * struct.unpack("!H", d[h + 2:h + 4])[0]
                if t_start is None:
                    t_start = time.time()
                chunks.append(d[h:])
                if time.time() - t_start >= self.secs:
                    break
        except Exception as e:
            log.warning("ADS-B hop: %s", e)
        finally:
            try:
                ctl.set_channel_lifetime(self.ssrc, 1)
                ctl.remove_channel(self.ssrc)
            except Exception:
                pass
            try:
                call("POST", "/band", {"band": "vhf", "center_hz": home_hz + LO_OFFSET_HZ})
            except Exception as e:                   # sdrapp restarting: heal() puts the tuner back
                log.warning("ADS-B hop: tuner not returned (%s)", e)
        self.hops += 1
        if chunks and t_start:
            try:
                self.work.put_nowait((t_start, b"".join(chunks)))
            except queue.Full:
                log.warning("ADS-B: decoder behind; dropping a hop")

    def _decode_loop(self):
        from sdrapp import modes
        while True:
            t_start, raw = self.work.get()
            a = np.frombuffer(raw, "<f4")
            iq = (a[0::2] + 1j * a[1::2]).astype(np.complex64)
            n = 0
            for idx, hx in modes.demodulate(iq):
                n += self.feed(hx, t_start + idx / self.FS)
            with self.lock:
                self.messages += n
            self.write(time.time())

    def write(self, now):
        snap = {"t": now, "hops": self.hops, "every": self.every, "secs": self.secs, "busy": self.busy,
                "plan": self.points, "messages": self.messages, "aircraft": self.aircraft(now)}
        tmp = self.out / "adsb.json.tmp"
        tmp.write_text(json.dumps(snap))
        tmp.replace(self.out / "adsb.json")


# ---- the session -------------------------------------------------------------------------
class Session:
    """One window: its carriers, channels and recordings. The Crew says when it is in the tuner's view."""

    def __init__(self, win: Window, stamp, preload=(), adsb_plan=None, ignore=()):
        self.win = win
        self.on = False               # in view and receiving
        self.again = 0.0              # opening it failed: not before this
        self.preload = list(preload)
        self.outs = {}
        d = CONFIG.data_dir / ("airband" if win.profile.service == "air" else win.profile.service) / stamp
        d.mkdir(parents=True, exist_ok=True)
        self.outs[win.profile.service] = d
        self.window_since = time.time()
        self.settle_until = 0.0
        self.last_frame = time.time()
        self.lo = self.hi = 0.0
        self.grid = np.zeros(0)
        self.channels = {}            # freq -> {"ssrc", "rate", "profile", "band"}
        self.cli_ignored = ignored_set(ignore)   # --ignore: never opened, like a spur
        self.spurs = set(self.cli_ignored)
        self.spur_t = {}              # freq -> when it was found to be a spur (not the --ignore / page ones)
        self.spur_logged = set()      # said once per session, not again at every recheck
        self.ignored, self.ignore_checked = set(), 0.0   # the pages' ignore list (read_ignored)
        self.keyed_since = {}         # freq -> start time of the current transmission
        self.last_keyed = {}
        self.peak = {}
        self.history = defaultdict(deque)   # freq -> (t, keyed) for spur detection
        self.spur_frames = deque()          # (t, lo, hi) of each frame in SPUR_WINDOW: what was in view (duty)
        self.pending = {}             # freq -> (first frame time, consecutive frames) before it counts
        self.frames = queue.Queue()
        self.n_tx = 0
        self.streams = []
        self.spec_freq = None
        self.ais = AisReceiver(self.outs["marine"]) if "marine" in self.outs else None
        self.aprs = AprsReceiver(self.outs["aprs"]) if "aprs" in self.outs else None
        from sdrapp.p25 import P25Receiver
        self.p25 = P25Receiver(self.outs["p25"]) if "p25" in self.outs else None
        self.weather = {}             # NOAA weather radio frequency -> sdrapp channel (listen only)
        self.adsb = AdsbHopper(d, adsb_plan) if adsb_plan and "air" in self.outs else None
        self.activity = deque()       # (frame time, any voice channel on the air) over the last ACTIVITY_SEC
        self.wx_bin = {}              # NOAA frequency -> spectrum bin, while the window covers it
        self.wx_db = {}               # NOAA frequency -> carrier above the floor (dB, smoothed)
        self.healed = 0.0

    def transcribe_p25(self, now):
        """Queue each finished, unencrypted P25 call for Whisper (data/vhf/p25/<stamp>/transcripts.jsonl, by
        clip name; sdrapp's /api/p25/calls adds the text). Encrypted ones decode to noise: skipped."""
        if now - getattr(self, "_p25_scan", 0) < 2:
            return
        self._p25_scan = now
        from sdrapp.p25 import list_calls
        out = self.p25.out / "transcripts.jsonl"
        if not hasattr(self, "_p25_seen"):
            self._p25_seen = set()
            try:
                self._p25_seen = {json.loads(line)["clip"] for line in out.read_text().splitlines() if line.strip()}
            except (OSError, ValueError, KeyError):
                pass
        with self.p25.lock:
            snap = self.p25.trunk.snapshot(now)
        for c in list_calls(self.p25.calls, now=now, enc_calls=snap["enc_calls"], enc_tgs=set(snap["enc_tgs"])):
            if c["clip"] in self._p25_seen:
                continue
            self._p25_seen.add(c["clip"])
            if c["enc"] or c["secs"] < P25_MIN_SEC:
                continue
            tg = next((g for g in snap["talkgroups"] if g["tg"] == c["tg"]), {})
            rec = {"t0": c["t"], "t1": c["t"] + c["secs"], "freq_hz": tg.get("hz") or 0.0, "peak_db": 0.0,
                   "wav": str(self.p25.calls / c["clip"]), "clip": c["clip"], "tg": c["tg"], "src": c["src"]}
            self.tx.q.put((rec, out, P25, 8000))

    # -- in and out of view ----------------------------------------------------------
    def watch(self, tuner_hz: float):
        """The tuner covers this window: receive it. (Again after sdrapp restarted: everything is opened afresh.)"""
        now, win = time.time(), self.win
        self.cut_off(now)
        self.activity.clear()                             # busyness is per visit
        self.tuner_hz, spec_f = win.centre, win.centre    # tuner_hz: the middle of the window watched, wherever the tuner is
        self.on, self.window_since = True, now
        self.last_frame = now                             # none came while it was out of view
        n, half = win.tiles * BINS, win.half
        rf_of_bin = win.centre + (np.arange(n) - n // 2) * BIN_HZ
        lo, hi = self.tuner_hz - half, self.tuner_hz + half
        prof = win.profile
        rng = [(max(lo, a), min(hi, b)) for a, b in prof.ranges if a < hi and b > lo]
        self.lo, self.hi = (rng[0][0], rng[-1][1]) if rng else (lo, lo)
        grid = [np.arange(math.ceil(a / prof.grid) * prof.grid, b + 1, prof.grid) for a, b in rng]
        self.grid = np.round(np.concatenate(grid)) if grid else np.zeros(0)
        self.bin_of = {f: int(np.argmin(np.abs(rf_of_bin - f))) for f in self.grid}
        self.wx_bin = ({f: int(np.argmin(np.abs(rf_of_bin - f))) for f in NOAA_HZ if lo <= f <= hi}
                       if prof.service == "marine" else {})
        self.wx_db = {}
        if (spec_f, win.tiles) != self.spec_freq:
            self._open_spectrum(spec_f, win.tiles)
        if self.ais is not None:
            if prof.service == "marine" and win.band == "vhf" and lo <= AIS_CENTRE <= hi:
                self.ais.start(self.ctl, AIS_CENTRE)
                for f in NOAA_HZ:                         # weather radio: listen only, never transcribed
                    if lo <= f <= hi and f not in self.weather:
                        try:
                            ch = call("POST", "/channels", {"freq_hz": f, "mode": "nfm", "band": "vhf", "keep_tuner": True,
                                                            "label": f"NOAA {f / 1e6:.3f}", "kind": "marine"})
                            self.weather[f] = ch["ssrc"]
                        except Exception as e:
                            log.warning("weather channel %.3f: %s", f / 1e6, e)
            else:
                self.ais.stop()
        if self.aprs is not None:
            if prof.service == "aprs" and win.band == "vhf" and lo <= APRS_HZ <= hi:
                self.aprs.start(self.ctl, APRS_HZ)
            else:
                self.aprs.stop()
        if self.p25 is not None:
            from sdrapp.p25 import CC_HZ
            if prof.service == "p25" and win.band == "vhf" and lo <= CC_HZ <= hi:
                self.p25.start(self.ctl, self.tuner_hz, tuner_hz, maddr, CONFIG.rtp_port, CONFIG.iface_addr)
            else:
                self.p25.stop()
        self.settle_until = time.time() + 1.0       # spectrum frames from before the move, PLL settling
        log.info("window %s (%s, %s): watching %.4f-%.4f MHz, %d channels on the %.1f kHz grid",
                 win.name, win.band, prof.service, self.lo / 1e6, self.hi / 1e6, len(self.grid), prof.grid / 1e3)
        for f in self.preload:                      # channels known to be busy: ready before they key up
            g = round(f / prof.grid) * prof.grid
            if any(a <= g <= b for a, b in rng):
                self.ensure_channel(g)

    def cut_off(self, now):
        """End the transmissions in progress here."""
        for f in list(self.keyed_since):
            self.finish(f, self.keyed_since.pop(f), self.last_keyed.get(f, now))
        self.pending.clear()

    def rest(self):
        """The tuner no longer covers this window: stop until it does. sdrapp parks the channels out of its reach."""
        self.cut_off(time.time())
        self.on = False
        self._close_spectrum()
        self.spec_freq = None
        for x in (self.ais, self.aprs, self.p25):
            if x is not None:
                x.stop()
        log.info("window %s: out of the tuner's view", self.win.name)

    def pump(self) -> bool:
        """Take one spectrum frame, if there is one."""
        now = time.time()
        try:
            t, db = self.frames.get_nowait()
        except queue.Empty:
            if now - self.last_frame > 10:
                log.warning("window %s: no spectrum for 10 s (radiod restarted?); reopening", self.win.name)
                self.last_frame = now
                self._open_spectrum(*self.spec_freq)
            return False
        self.last_frame = max(self.last_frame, t)         # (one queued before the window left view is old)
        self.read_ignored(t)
        self.retry_spurs(t)
        self.heal(t)
        if self.on and t >= self.settle_until and len(self.grid):
            self.step(t, db)
        return True

    def read_ignored(self, now):
        """sdrapp's ignore list (voice_ignore.json, the pages' "Ignore this frequency" button); checked once a
        second. A newly ignored frequency loses its channel and any transmission in progress (not saved); one
        taken off the list can be heard again (unless --ignore names it)."""
        if now - getattr(self, "ignore_checked", 0.0) < 1.0:
            return
        self.ignore_checked = now
        try:
            hz = ignored_set(json.loads(IGNORE_FILE.read_text()).get("hz", []))
        except (OSError, ValueError, TypeError, AttributeError):
            hz = set()
        was = getattr(self, "ignored", set())
        if hz == was:
            return
        self.ignored = hz
        for f in hz - was:
            self.keyed_since.pop(f, None)
            self.peak.pop(f, None)
            self.pending.pop(f, None)
            self.history.pop(f, None)
            self.spurs.add(f)
            ch = self.channels.pop(f, None)
            if ch:
                call("DELETE", f"/channels/{ch['ssrc']}")
            log.info("%.4f MHz ignored (from the page)", f / 1e6)
        for f in was - hz:
            if f not in getattr(self, "cli_ignored", set()):
                self.spurs.discard(f)
                log.info("%.4f MHz no longer ignored", f / 1e6)

    ACTIVITY_SEC = 120.0
    MIN_HISTORY_SEC = 30.0
    GAP_SEC = 3.0                 # a reply usually comes within this of a transmission's end: don't hop into it

    def busy(self, now) -> float:
        """Share of the last ACTIVITY_SEC (in this window) that any voice channel was on the air. Under
        MIN_HISTORY_SEC of history (a window just started, or re-aimed after an sdrapp restart) it counts as busy:
        long hops wait until the window is known to be quiet."""
        a = self.activity
        while a and now - a[0][0] > self.ACTIVITY_SEC:
            a.popleft()
        if not a or a[-1][0] - a[0][0] < self.MIN_HISTORY_SEC:
            return 1.0
        return sum(k for _, k in a) / len(a)

    def maybe_adsb(self, now):
        """An ADS-B hop (AdsbHopper) during a VHF window: longer and more often while voice is quiet. It waits
        for a gap (nothing on the air for GAP_SEC), or goes regardless once half an interval overdue."""
        a = self.adsb
        if a is None:
            return
        a.plan(self.busy(now))
        if not a.due(now):
            return
        last_voice = max((t for t in self.last_keyed.values() if t), default=0.0)
        quiet = not self.keyed_since and now - last_voice >= self.GAP_SEC
        if not quiet and now - a.last < a.every * 1.5:
            return
        for f in list(self.keyed_since):                  # cut cleanly: the rest arrives as a new transmission
            self.finish(f, self.keyed_since.pop(f), self.last_keyed.get(f, now))
        a.hop(self.ctl, self.win.tuner - LO_OFFSET_HZ)
        self.settle_until = time.time() + 0.5             # spectrum frames from the hop and the retune: skip

    def _close_spectrum(self):
        for st in self.streams:
            try:
                st.stop()
            except Exception:
                pass
        self.streams = []

    def _open_spectrum(self, freq, tiles=1):
        """Watch tiles * 8.4 MHz around freq. A frame is the tiles joined, once each has a new one; every tile is
        levelled to its own noise floor first, so a slope across the band doesn't favour one end."""
        self._close_spectrum()
        latest, lock = {}, threading.Lock()

        def on(k):
            def cb(st):
                db = st.spectrum.bin_power_db
                if db is None or len(db) != BINS:
                    return
                db = np.asarray(db, float)
                with lock:
                    latest[k] = db - np.median(db) if tiles > 1 else db
                    if len(latest) < tiles:
                        return
                    frame = np.concatenate([latest[i] for i in range(tiles)])
                    latest.clear()
                self.frames.put((time.time(), frame))
            return cb
        for k in range(tiles):
            st = LeasedSpectrumStream(control=self.ctl, frequency_hz=freq + (k - (tiles - 1) / 2) * BINS * BIN_HZ,
                                      bin_count=BINS, resolution_bw=BIN_HZ, on_spectrum=on(k))
            st.start()
            self.streams.append(st)
        self.spec_freq = (freq, tiles)

    def close(self):
        for d in self.outs.values():
            (d / "status.json").unlink(missing_ok=True)
        self.cut_off(time.time())
        self._close_spectrum()
        for x in (self.ais, self.aprs, self.p25):
            if x is not None:
                x.stop()
        for f, ssrc in [*self.weather.items(), *((f, c["ssrc"]) for f, c in self.channels.items())]:
            try:
                call("DELETE", f"/channels/{ssrc}")
            except Exception as e:
                log.warning("remove %.4f: %s", f / 1e6, e)

    # -- channels ----------------------------------------------------------------------
    def canonical(self, f):
        """FM on a fine raster: a carrier near a channel we already have (or were told about) is that one."""
        snap = self.win.profile.snap
        if snap <= 0:
            return f
        cands = list(self.channels) + self.preload
        near = min(cands, key=lambda c: abs(c - f), default=None)
        return near if near is not None and abs(near - f) <= snap else f

    def ensure_channel(self, f):
        if f in self.channels or f in self.spurs:
            return
        if not self.lo <= f <= self.hi:
            return
        if len(self.channels) >= MAX_CHANNELS and not self.close_quietest():
            return
        prof, win = self.win.profile, self.win
        try:
            body = {"freq_hz": float(f), "mode": prof.mode, "band": win.band, "keep_tuner": True,
                    "label": f"{prof.label} {f / 1e6:.4f}", "kind": prof.service}
            if prof.mode in ("nfm", "fm"):
                body["squelch_db"] = list(FM_SQUELCH_DB)
            ch = call("POST", "/channels", body)
        except Exception as e:
            log.warning("channel %.4f: %s", f / 1e6, e)
            return
        self.channels[f] = {"ssrc": ch["ssrc"], "rate": ch.get("sample_rate") or 12000, "profile": prof, "band": win.band,
                            "opened": time.time()}
        self.audio.wanted.add(ch["ssrc"])
        log.info("new %s channel %.4f MHz (%d)", prof.service, f / 1e6, len(self.channels))

    def close_quietest(self) -> bool:
        """At MAX_CHANNELS: close the idle channel heard longest ago (or never), so a new one can open. Without
        this a full session refused every new channel until it ended (64 shortwave signals opened as airband
        channels did it once, issue #1). False if every channel is keyed right now."""
        idle = [f for f in self.channels if f not in self.keyed_since]
        if not idle:
            return False
        f = min(idle, key=lambda g: self.last_keyed.get(g, self.channels[g].get("opened", 0.0)))
        ch = self.channels.pop(f)
        self.audio.wanted.discard(ch["ssrc"])
        try:
            call("DELETE", f"/channels/{ch['ssrc']}")
        except Exception as e:
            log.warning("closing %.4f MHz: %s", f / 1e6, e)
        log.info("%d channels open: closed %.4f MHz, the quietest", MAX_CHANNELS, f / 1e6)
        return True

    def heal(self, now):
        """sdrapp restarted and forgot every channel: put back what this window needs. Checked every 10 s; quietly
        skipped while sdrapp itself is down."""
        if now - self.healed < 10:
            return
        self.healed = now
        try:
            have = {c["ssrc"] for c in call("GET", "/channels")}
        except Exception:
            return                                         # sdrapp restarting: try again in 10 s
        lost = [f for f, c in self.channels.items() if c["ssrc"] not in have]
        for f in lost:
            ch = self.channels.pop(f)
            self.audio.wanted.discard(ch["ssrc"])
            self.keyed_since.pop(f, None)
        gone = [f for f, ssrc in self.weather.items() if ssrc not in have]
        for f in gone:
            del self.weather[f]
        if lost or gone:
            log.info("window %s: sdrapp lost %d channel(s): restoring", self.win.name, len(lost) + len(gone))
            try:
                self.watch(self.win.tuner)
            except Exception as e:                         # it is still starting: the Crew opens the window again
                log.warning("window %s: %s", self.win.name, e)
                return self.rest()
            for f in lost:
                self.ensure_channel(f)                     # the ones heard here before

    def drop_spur(self, f):
        self.spurs.add(f)
        self.spur_t[f] = time.time()
        ch = self.channels.pop(f, None)
        if ch:
            call("DELETE", f"/channels/{ch['ssrc']}")
        if f not in self.spur_logged:
            self.spur_logged.add(f)
            log.info("%.4f MHz is on all the time: a spur, ignoring it for %.0f min", f / 1e6, SPUR_RETRY / 60)

    def retry_spurs(self, now):
        """Spurs found SPUR_RETRY ago go back to being channels; a real one is found again within a minute."""
        for f in [f for f, t in self.spur_t.items() if now - t >= SPUR_RETRY]:
            del self.spur_t[f]
            self.history.pop(f, None)
            if f not in self.cli_ignored and f not in self.ignored:
                self.spurs.discard(f)

    def step(self, t, db):
        if hasattr(self, "activity"):
            self.activity.append((t, bool(self.keyed_since)))
        prof = self.win.profile
        frames = self.__dict__.setdefault("spur_frames", deque())   # (t, lo, hi) of every frame, for the spur check
        frames.append((t, self.lo, self.hi))
        while frames and t - frames[0][0] > SPUR_WINDOW:
            frames.popleft()
        floor = float(np.median(db))
        bins = np.array([self.bin_of[f] for f in self.grid], dtype=int)
        levels = np.array([float(db[max(0, b - 1):b + 2].max()) for b in bins]) - floor
        # Each grid point takes the max over +-1 bin, so neighbours tie on one peak: break ties by the
        # grid point's own bin, so exactly one grid point wins.
        score = levels + 1e-3 * (db[bins] - floor)
        wx_db = getattr(self, "wx_db", {})
        for f, b in getattr(self, "wx_bin", {}).items():   # weather radio: a steady carrier; how strong is each?
            x = float(db[max(0, b - 1):b + 2].max()) - floor
            wx_db[f] = x if f not in wx_db else 0.8 * wx_db[f] + 0.2 * x
        nb = prof.neighbours
        # pass 1: which channels have a carrier this frame (grid points snapped to channels)
        hits = {}
        for k, g in enumerate(self.grid):
            level = levels[k]
            lo = max(0, k - nb)
            # A strong carrier spills into neighbouring grid points; only the strongest within +-nb counts,
            # or one transmission turns into several.
            if level < OPEN_DB or lo + int(np.argmax(score[lo:k + nb + 1])) != k:
                continue
            near = np.sort(levels[lo:k + nb + 1])
            # Lit across many grid points at once with no clear peak: a wide non-voice signal (data,
            # interference). Voice strong enough to spill stands well above its neighbours.
            if (near >= OPEN_DB).sum() >= prof.wide_min and level - near[-2] < prof.wide_peak_db:
                continue
            if prof.sideband_hz:                          # a much stronger signal close by: its sideband
                sb = int(prof.sideband_hz / prof.grid)
                if levels[max(0, k - sb):k + sb + 1].max() - level >= prof.sideband_db:
                    continue
            f = self.canonical(g)
            if f not in self.spurs:
                hits[f] = max(hits.get(f, -99.0), level)
        # pass 2: per channel, once per frame
        for f in list(self.pending):
            if f not in hits:
                self.pending.pop(f)                       # must be consecutive frames
        # every channel in view gets a sample every frame (quiet ones too), or a busy channel would look
        # "on all the time" to the spur check
        in_view = {f for f in self.channels if self.lo <= f <= self.hi}
        for f in set(hits) | set(self.keyed_since) | in_view:
            keyed = f in hits
            h = self.history[f]
            h.append((t, keyed))
            while h and t - h[0][0] > SPUR_WINDOW:
                h.popleft()
            if not keyed:
                continue
            if f not in self.keyed_since:                 # must hold for min_frames before it counts
                first, n = self.pending.get(f, (t, 0))
                self.pending[f] = (first, n + 1)
                if n + 1 < prof.min_frames:
                    continue
                self.keyed_since[f] = self.pending.pop(f)[0]
                self.ensure_channel(f)
            self.last_keyed[f] = t
            self.peak[f] = max(self.peak.get(f, -99), hits[f])
            if t - h[0][0] > SPUR_WINDOW * 0.9 and self.duty(f, h) > SPUR_FRACTION:
                self.keyed_since.pop(f, None)
                self.drop_spur(f)
        for f in list(self.keyed_since):
            if t - self.last_keyed.get(f, t) >= HANG_SEC:
                self.finish(f, self.keyed_since.pop(f), self.last_keyed[f])

    def duty(self, f, h) -> float:
        """How much of the time f was keyed, over the frames since its first sample in which it was in view. A
        frequency with no channel gets a sample only when keyed, so its own samples alone would read 100%: one
        blip, then an ordinary call a minute later, and a busy channel was dropped as a spur (issue #1). Frames
        of other windows don't count, so a spur is still caught across the airband windows' rotation."""
        t0 = h[0][0]
        seen = sum(1 for t, lo, hi in getattr(self, "spur_frames", ()) if t >= t0 and lo <= f <= hi)
        return sum(x for _, x in h) / max(len(h), seen)

    def finish(self, f, t0, t1):
        peak = self.peak.pop(f, 0.0)
        ch = self.channels.get(f)
        if t1 - t0 < MIN_TX_SEC or ch is None:
            return
        rate = int(ch["rate"])
        a = self.audio.cut(ch["ssrc"], t0 - PRE_SEC, t1 + POST_SEC, rate)
        if len(a) < 0.3 * rate:
            return
        self.n_tx += 1
        prof = ch["profile"]
        out = self.outs[prof.service]
        path = out / f"{time.strftime('%H%M%S', time.localtime(t0))}_{f / 1e3:.1f}.wav".replace(".0.wav", ".wav")
        with wave.open(str(path), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(rate)
            w.writeframes(a.tobytes())
        rec = {"t0": t0, "t1": t1, "freq_hz": float(f), "peak_db": round(peak, 1), "wav": str(path),
               "service": prof.service, "band": ch["band"], "rate": rate}
        self.tx.q.put((rec, out / "transmissions.jsonl", prof, rate))


class Crew:
    """Every window, and the tuner. Which windows are received follows from where the tuner is; where it goes is decided here
    only while the B210 is the voice session's (the focus is not "pause"), and then through sdrapp, which knows what the
    other tabs use (POST /api/voice/aim)."""
    LOOK_SEC = 0.5                # how often it looks where the tuner is

    def __init__(self, windows: List[Window], minutes, stamp, dwell_sec=300.0, preload=(), adsb_plan=None, ignore=(),
                 service_dwell=None):
        self.windows = windows
        self.sessions = [Session(w, stamp, preload, adsb_plan, ignore) for w in windows]
        self.minutes, self.dwell = minutes, dwell_sec
        self.service_dwell = dict(service_dwell or {})   # e.g. {"air": 60}: that service's windows switch sooner
        self.focus = self.owner = None
        self.target = 0                                  # the window the tuner was last sent to
        self.target_since = time.time()
        self.centre = None                               # the tuner now (None: not known, or a survey is stepping it)
        self.looked = self.retry_at = self.last_prune = 0.0
        self.aimed = False                               # sent there since the focus last changed
        self.end = None

    # -- the tuner ---------------------------------------------------------------------
    def allowed(self, w: Window) -> bool:
        """May the tuner be sent to w? A window in view is received whether or not it may."""
        if self.focus in ("pause", "hf"):
            return False
        if self.focus and self.focus.startswith("window:"):
            return w.name == self.focus[7:]
        return w.profile.service == self.focus if self.focus else not w.on_demand

    def sees(self, w: Window) -> bool:
        return reaches(self.centre, w.span, WINDOW_HZ)

    def dwell_of(self, w: Window) -> float:
        return self.service_dwell.get(w.profile.service, self.dwell)

    def choose(self, now) -> Optional[int]:
        """The window to send the tuner to now, or None to leave it. A held window at once; the round moves on after the dwell
        time, in a quiet moment (or a minute later regardless), and only to windows that aren't in view already."""
        ok = [i for i, w in enumerate(self.windows) if self.allowed(w)]
        if not ok:
            return None
        if not self.aimed:                               # just given to us: keep what is in view, if any of it will do
            return self.target if self.target in ok and self.focus is None else ok[0]
        if self.target not in ok or not self.sees(self.windows[self.target]):
            return self.target if self.target in ok else ok[0]                     # moved away (a scan, a restart)
        n = len(self.windows)
        unseen = [i for i in ((self.target + k) % n for k in range(1, n)) if i in ok and not self.sees(self.windows[i])]
        dwell = self.dwell_of(self.windows[self.target])
        if not unseen or now - self.target_since < dwell:
            return None
        on = [s for s in self.sessions if s.on]
        quiet = not any(s.keyed_since for s in on) and all(now - t >= 3.0 for s in on for t in s.last_keyed.values() if t)
        return unseen[0] if quiet or now - self.target_since >= dwell + 60 else None

    def look(self, now):
        """Read who has the B210 and where its tuner is, move it if it is ours, then start and stop windows to match."""
        if now - self.looked < self.LOOK_SEC:
            return
        self.looked = now
        c = Control(CONFIG.data_dir / "voice_control.json").read()
        if (c["focus"], c["owner"]) != (self.focus, self.owner):
            log.info("the B210: %s -> %s (%s)", self.focus or "all windows", c["focus"] or "all windows", c["owner"] or "no tab")
            self.aimed = self.aimed and c["focus"] == self.focus
            self.focus, self.owner = c["focus"], c["owner"]
            self.retry_at = 0.0
        try:
            info = call("GET", "/info", timeout=5)
        except Exception:
            return                                       # sdrapp restarting
        v = info["vhf"]
        self.place(None if v.get("busy") or info["band"] != "vhf" else v["center_hz"], now)
        go = None if v.get("busy") or now < self.retry_at else self.choose(now)
        if go is not None:
            try:
                self.write_state(now)                    # sdrapp plans the move from the windows in it
                centre = call("POST", "/voice/aim", {"need": list(self.windows[go].span)})["center_hz"]
            except (urllib.error.URLError, OSError, ValueError, KeyError) as e:       # HTTPError is a URLError
                log.warning("window %s: the tuner didn't go there (%s); trying again in 5 s", self.windows[go].name, e)
                self.retry_at = now + 5
                return
            self.aimed, self.target, self.target_since = True, go, now
            self.place(centre, now)

    def place(self, centre: Optional[float], now):
        """The tuner is at centre: receive the windows it covers, and no others."""
        moved, self.centre = centre != self.centre, centre
        for s in self.sessions:
            if s.on and not self.sees(s.win):
                s.rest()
        for s in self.sessions:
            if s.on:
                if moved:
                    s.cut_off(now)
                    s.settle_until = now + 1.0           # frames from before the move, the PLL settling
            elif self.sees(s.win) and now >= s.again:
                try:
                    s.watch(centre)
                except Exception as e:                   # sdrapp or radiod restarting
                    log.warning("window %s: %s; trying again in 5 s", s.win.name, e)
                    s.rest()
                    s.again = now + 5

    # -- what the pages show -------------------------------------------------------------
    def write_state(self, now):
        """voice_state.json: for sdrapp's planning and the pages' "also live here"."""
        path = CONFIG.data_dir / "voice_state.json"
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_text(json.dumps({"t": now, "live": [s.win.name for s in self.sessions if s.on], "windows": [
            {"name": w.name, "service": w.profile.service, "lo": w.span[0], "hi": w.span[1]} for w in self.windows]}))
        tmp.replace(path)

    def write_status(self, now):
        """status.json per service: what the live pages show (channels, who is on the air, windows)."""
        on = [s for s in self.sessions if s.on]
        round_ = [i for i, w in enumerate(self.windows) if self.allowed(w) and not self.sees(w)]
        nxt = self.target_since + self.dwell_of(self.windows[self.target]) if round_ and self.aimed else None
        windows = [{"name": w.name, "band": w.band, "service": w.profile.service, "on_demand": w.on_demand,
                    "lo": max(w.profile.ranges[0][0], w.centre - w.half) if w.profile.ranges else w.centre - w.half,
                    "hi": min(w.profile.ranges[-1][1], w.centre + w.half) if w.profile.ranges else w.centre + w.half}
                   for w in self.windows]
        for service in {w.profile.service for w in self.windows}:
            mine = [s for s in self.sessions if s.win.profile.service == service]
            here = [s for s in mine if s.on]
            shown = (here or on or [self.sessions[self.target]])[0]      # this page's window, else one that is being received
            st = {"t": now, "tuner_hz": shown.win.centre, "lo": min(s.lo for s in here) if here else None,
                  "hi": max(s.hi for s in here) if here else None, "transmissions": sum(s.n_tx for s in self.sessions),
                  "window": shown.win.name, "window_service": shown.win.profile.service, "window_since": shown.window_since,
                  "next_switch": nxt, "listening": bool(here), "live": [s.win.name for s in on],
                  "focus": self.focus, "owner": self.owner, "windows": windows,
                  "channels": {f"{f:.0f}": c["ssrc"] for s in here for f, c in s.channels.items() if s.lo <= f <= s.hi},
                  "known": sorted(f"{f:.0f}" for s in mine for f in s.channels),
                  "keyed": {f"{f:.0f}": round(s.peak.get(f, 0), 1) for s in here for f in s.keyed_since},
                  "keyed_t0": {f"{f:.0f}": round(t0, 2) for s in here for f, t0 in s.keyed_since.items()},
                  "spurs": sorted({f"{f:.0f}" for s in mine for f in s.spurs}), "end": self.end}
            if not on and self.focus == "pause" and self.owner:            # "away on Explore (tuning by hand)"
                st.update(window=OWNERS.get(self.owner, self.owner), window_service="tuning by hand")
            s = mine[0]
            if service == "uhf":
                st["dmr"] = [f"{f:.0f}" for f in list(s.tx.dmr_hz)]
            if service == "aprs":
                st["aprs"] = {"running": bool(s.aprs.running), "error": s.aprs.error,
                              "packets": s.aprs.stations.packets, "stations": len(s.aprs.stations.s)}
            if service == "p25":
                st["p25"] = {"running": bool(s.p25.running), "error": s.p25.error}
            if service == "marine":
                st["weather"] = {f"{f:.0f}": ssrc for f, ssrc in s.weather.items()} if here else {}
                st["weather_db"] = {f"{f:.0f}": round(x, 1) for f, x in s.wx_db.items()} if here else {}
                st["ais"] = {"running": bool(s.ais.running), "error": s.ais.error,
                             "messages": s.ais.vessels.messages, "vessels": len(s.ais.vessels.v)}
            d = s.outs[service]
            d.mkdir(parents=True, exist_ok=True)
            tmp = d / "status.json.tmp"
            tmp.write_text(json.dumps(st))
            tmp.replace(d / "status.json")

    # -- running -------------------------------------------------------------------------
    def start(self):
        ctl = RadiodControl(maddr(CONFIG.status_name), client_id="voice", interface=CONFIG.iface_addr)
        self.audio, self.tx = Audio(maddr(CONFIG.pcm_name)), Transcriber()
        self.tx.start()
        for s in self.sessions:
            s.ctl, s.audio, s.tx = ctl, self.audio, self.tx

    def run(self):
        self.end = time.time() + self.minutes * 60 if self.minutes > 0 else None
        last_status = last_state = 0.0
        while self.end is None or time.time() < self.end:
            now = time.time()
            self.look(now)
            if now - last_state >= 1:
                self.write_state(now)
                last_state = now
            if now - last_status >= 0.25:                 # the pages follow who's on the air from this
                last_status = now
                self.write_status(now)
                for s in self.sessions:
                    for x in (s.ais, s.aprs, s.p25):
                        if x is not None and x.running:
                            x.write(now)
                    if s.p25 is not None and s.p25.running:
                        s.transcribe_p25(now)
            if now - self.last_prune > 3600:
                self.last_prune = now
                n = (prune(CONFIG.data_dir / "safety", SAFETY_KEEP_DAYS) + prune(CONFIG.data_dir / "uhf", SAFETY_KEEP_DAYS)
                     + prune_p25(SAFETY_KEEP_DAYS))
                if n:
                    log.info("retention: deleted %d public-safety recordings older than %d days", n, SAFETY_KEEP_DAYS)
            on = [s for s in self.sessions if s.on]
            took = [s.pump() for s in on]
            if len(on) == 1 and self.focus != "pause":    # an ADS-B hop takes the tuner off every window
                on[0].maybe_adsb(now)
            if not any(took):
                time.sleep(0.03)

    def stop(self):
        for s in self.sessions:
            s.close()
        (CONFIG.data_dir / "voice_state.json").unlink(missing_ok=True)
        self.audio.running = False
        self.tx.q.put(None)
        log.info("waiting for %d transcriptions", self.tx.q.qsize())
        self.tx.join()


def retranscribe(session_dir: Path):
    """Transcribe a session's WAVs again (e.g. after improving prepare()) into transcripts.jsonl."""
    prof = PROFILES.get(session_dir.parent.name, AIR)
    recs = [json.loads(l) for l in open(session_dir / "transmissions.jsonl")]
    out = session_dir / "transcripts.jsonl"
    done = {json.loads(l)["wav"] for l in open(out)} if out.exists() else set()
    with open(out, "a") as f:
        for i, rec in enumerate(sorted(recs, key=lambda r: r["t0"])):
            if rec["wav"] in done or not Path(rec["wav"]).exists():
                continue
            with wave.open(rec["wav"]) as w:
                rate = w.getframerate()
                a = np.frombuffer(w.readframes(w.getnframes()), "<i2")
            if prof.digital_check and rec["freq_hz"] >= DIGITAL_FROM_HZ and looks_digital(a, rate):
                rec.update(kind="digital", text="", text_atc="")
            elif prof.digital_check and (v := voiced_share(a, rate)) < VOICED_MIN:
                rec.update(kind="voice", text="", text_atc="", voiced=round(v, 3))
            else:
                rec.update(kind="voice", **transcribe(a, rate, prof.prompt))
            f.write(json.dumps(rec) + "\n")
            f.flush()
            print(f"{i + 1}/{len(recs)} {rec['freq_hz'] / 1e6:.4f} {rec['text']}", flush=True)


def clean_noise(session_dir: Path) -> int:
    """Clear the text of a session's transmissions that aren't speech (voiced share below VOICED_MIN) or are a
    stock hallucination, without running Whisper again: the corrected records go to transcripts.jsonl, which
    the pages read over transmissions.jsonl. Returns how many were cleared."""
    recs = [json.loads(l) for l in open(session_dir / "transmissions.jsonl")]
    out = session_dir / "transcripts.jsonl"
    latest = {}
    if out.exists():
        for l in open(out):
            r = json.loads(l)
            latest[r["wav"]] = r
    n = 0
    with open(out, "a") as f:
        for rec in recs:
            rec = latest.get(rec["wav"], rec)
            if rec.get("kind") != "voice" or not (rec.get("text") or rec.get("text_atc")) or not Path(rec["wav"]).exists():
                continue
            with wave.open(rec["wav"]) as w:
                rate = w.getframerate()
                a = np.frombuffer(w.readframes(w.getnframes()), "<i2")
            v = voiced_share(a, rate)
            stock = (rec.get("text") or "").strip().lower() in HALLUCINATIONS
            if v < VOICED_MIN or stock:
                rec.update(text="", text_atc="", voiced=round(v, 3), cleaned="no speech" if v < VOICED_MIN else "stock phrase")
                f.write(json.dumps(rec) + "\n")
                n += 1
    return n


def plan_points(text: str):
    """"0:5:10,15:3:20,30:2:30" -> [(0.0, 5.0, 10.0), (0.15, 3.0, 20.0), (0.3, 2.0, 30.0)]; "off" -> None."""
    if str(text).strip().lower() in ("off", "0", "none", ""):
        return None
    pts = []
    for part in str(text).split(","):
        busy, secs, every = (float(x) for x in part.split(":"))
        if secs <= 0 or every < secs:
            raise ValueError(f"--adsb-plan {part}: the hop must be positive and fit in its interval")
        pts.append((busy / 100.0, secs, every))
    return sorted(pts)


# radiod's FM squelch opens at 8 dB SNR over the 12.5 kHz channel; this session counts a key-up at +12 dB in a
# spectrum bin, which is only ~5-7 dB over the channel: about half the key-ups on the low band came with no
# audio at all (live or recorded), and the rest 0.2-0.6 s late. At 3 / 1 dB every key-up had audio, from
# ~0.4 s before the key-up was seen (Dec 2026).
FM_SQUELCH_DB = (3.0, 1.0)

IGNORE_FILE = CONFIG.data_dir / "voice_ignore.json"   # written by sdrapp (POST /api/voice/ignore)


def ignored_set(hz) -> set:
    """--ignore frequencies (Hz) as the spur set's keys: whole Hz, as the channel grid has them."""
    return {float(round(f)) for f in hz}


def parse_service_dwell(spec: str) -> Dict[str, float]:
    """"air=60,safety=300" -> {"air": 60.0, "safety": 300.0}."""
    out = {}
    for part in filter(None, (p.strip() for p in spec.split(","))):
        k, _, v = part.partition("=")
        if not k or not v or float(v) <= 0:
            raise SystemExit(f"--service-dwell: expected SERVICE=SECONDS, got {part!r}")
        out[k.strip()] = float(v)
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--center", type=float, default=135.7e6, help="one VHF airband window at this centre (Hz)")
    ap.add_argument("--windows", default="", help="windows to rotate through, name:band:centre_MHz[:service],...")
    ap.add_argument("--dwell", type=float, default=300, help="seconds on each window before switching")
    ap.add_argument("--service-dwell", default="",
                    help="per-service dwell overriding --dwell, SERVICE=SECONDS,... (e.g. air=60)")
    ap.add_argument("--minutes", type=float, default=0, help="0 (default): until stopped (Ctrl-C / SIGTERM)")
    ap.add_argument("--preload", default="", help="comma-separated MHz to open channels on as soon as they're in view")
    ap.add_argument("--ignore", default="", help="comma-separated MHz never to open (e.g. a local carrier with no voice)")
    ap.add_argument("--retranscribe", type=Path, help="transcribe this session directory's WAVs again")
    ap.add_argument("--clean-noise", type=Path, help="clear the text of this session directory's non-speech transmissions")
    ap.add_argument("--adsb-plan", default=ADSB_PLAN,
                    help="ADS-B hops to 1090 MHz during VHF windows, by how busy voice is: BUSY%%:HOP_S:EVERY_S,... "
                         "(interpolated; e.g. 0:5:10,15:3:20,30:2:30 = silent 5 s every 10 s, 15%% 3 s every 20 s, "
                         "30%%+ 2 s every 30 s; default off: each hop takes the tuner away from the window)")
    args = ap.parse_args()
    if args.clean_noise:
        print(f"cleared {clean_noise(args.clean_noise)} transmissions")
        return
    if args.retranscribe:
        logging.getLogger("httpx").setLevel(logging.WARNING)
        return retranscribe(args.retranscribe)
    windows = parse_windows(args.windows) or [Window("window", "vhf", args.center, AIR)]
    stamp = time.strftime("%Y%m%d-%H%M%S")
    s = Crew(windows, args.minutes, stamp, args.dwell, [float(x) * 1e6 for x in args.preload.split(",") if x.strip()],
                adsb_plan=plan_points(args.adsb_plan), ignore=[float(x) * 1e6 for x in args.ignore.split(",") if x.strip()], service_dwell=parse_service_dwell(args.service_dwell))
    first = next(iter(s.sessions[0].outs.values()))
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S",
                        handlers=[logging.StreamHandler(), logging.FileHandler(first / "session.log")])
    for noisy in ("ka9q", "httpx", "huggingface_hub"):     # ka9q logs every spectrum poll at INFO
        logging.getLogger(noisy).setLevel(logging.WARNING)
    signal.signal(signal.SIGTERM, lambda *a: (_ for _ in ()).throw(KeyboardInterrupt()))
    s.start()
    try:
        s.run()
    except KeyboardInterrupt:
        pass
    finally:
        s.stop()
    log.info("done: %d transmissions", sum(x.n_tx for x in s.sessions))


if __name__ == "__main__":
    main()

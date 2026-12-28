# SPDX-License-Identifier: GPL-3.0-or-later
"""Broadcast TV (ATSC 1.0) from the VHF/UHF tuner: watch a channel in the browser and record it.

A TV channel is 6 MHz wide and fits in the B210's window, so the whole channel comes out of radiod as one
8 MS/s IQ channel centred on it. The chain, one process each:

    radiod --IQ multicast--> tv_iq.py --stdout--> tv_atsc.py (GNU Radio's 8VSB receiver) --MPEG-TS-->
        sdrapp (this module: reads the station names, counts errors, hands the stream on)
            --> ffmpeg -> H.264 HLS in data/vhf/tv/live (what the page plays)
            --> ffmpeg -> an MP4 in data/vhf/tv/recordings (while recording)

A channel carries several programs (its "sub-channels", 26.1, 26.2...). Their names come from the station's PSIP
virtual-channel table, read here; the page picks one to watch and that one is recorded.

The TV holds the tuner: the voice session is paused (and put back to what it was doing afterwards), and nothing
else in sdrapp may move the tuner meanwhile (Radio.held_by). Needs radiod with the estimate_noise fix in
ka9q-radio-macos.patch (an unpatched radiod crashes on a channel this wide), Homebrew's gnuradio and ffmpeg.
"""
import asyncio
import base64
import json
import logging
import os
import queue
import re
import shutil
import sys
import signal
import subprocess
import threading
import time
from pathlib import Path
from typing import Callable, Dict, List, Optional

import numpy as np

from .addr import maddr
from .config import ROOT, RUNTIME
from .ownership import Control
from .spectrum import LeasedSpectrumStream
from .vhf import LO_OFFSET_HZ, WINDOW_HZ

log = logging.getLogger("tv")

FS = 8_000_000               # IQ rate: the 5.38 MHz signal with room for the receive filter's skirts
EDGE_HZ = 3.2e6              # radiod's channel filter, each side of the centre
SSRC = 7_710_001
RTP_PORT = 5004              # radiod's data port
GROUP_NAME = "b210-tv-iq.local"
LIFETIME_FRAMES = 1500       # radiod drops the channel 30 s after sdrapp stops renewing it (a crash leaves no orphan)
BAD_PCT = 95.0               # a second with this share of bad packets is garbage...
BAD_RESTART_SEC = 15.0      # ...and this long of it restarts the demodulator
MAX_DEMOD_RESTARTS = 5
NO_DATA_SEC = 10.0           # no transport stream for this long: radiod restarted, so the channel is made again
TS = 188
PILOT_OFFSET_HZ = 309_441    # the 8VSB pilot: this far above the channel's lower edge
ENCODING_F16 = 6              # radiod's F16LE: half the bytes of F32LE, same decoding offline (tv_iq.to_f32)
TUNER_LNA_CODE = 0            # a gain code of rx888-radio's tuner: the B210 ignores it (sdrapp/vhf.py set_gains), and keeps
                              # its one gain (b210_gain_db) for TV too
ENCODING = 4                  # F32LE. F16LE is kept as an option but not used: TV lost lock far more often
                              # the evening it was tried (see README, CPU)

DEMOD = Path(__file__).resolve().parent / "tv_atsc.py"


# ---------------------------------------------------------------- channels
def channel_low_hz(n: int) -> float:
    """US broadcast TV channel n (2-36) -> its lower edge. 2-4 and 5-6 sit either side of 72-76 MHz; 7-13 are
    VHF high; 14-36 UHF (37 up went to the 600 MHz auction)."""
    if 2 <= n <= 4:
        return 54e6 + (n - 2) * 6e6
    if 5 <= n <= 6:
        return 76e6 + (n - 5) * 6e6
    if 7 <= n <= 13:
        return 174e6 + (n - 7) * 6e6
    if 14 <= n <= 36:
        return 470e6 + (n - 14) * 6e6
    raise ValueError("TV channels are 2 to 36")


def channel_center_hz(n: int) -> float:
    return channel_low_hz(n) + 3e6


CHANNELS = list(range(2, 37))


# ---------------------------------------------------------------- the transport stream
class TsMonitor:
    """Reads what the page needs from the transport stream: packet and error counts, the programs (PAT) and their
    names and channel numbers (ATSC PSIP's virtual channel table, PID 0x1FFB)."""
    PSIP_PID = 0x1FFB

    def __init__(self):
        self.packets = 0
        self.bad = 0
        self.skipped = 0                             # bytes dropped to find the packet boundaries
        self.pat: List[int] = []
        self.vct: Dict[int, dict] = {}
        self.pmt: Dict[int, dict] = {}               # program -> its sound tracks and captions (parse_pmt)
        self._pmt_pids: Dict[int, int] = {}          # PID -> the program whose map it carries
        self._sec: Dict[int, bytearray] = {}
        self._rest = b""

    def feed(self, data: bytes) -> bytes:
        """Take the next bytes of the stream; returns the whole packets among them, aligned on their sync bytes
        (what goes on to the encoders). The demodulator's output doesn't start on a packet boundary."""
        data = self._rest + data
        if len(data) < 3 * TS and data[:1] != b"\x47":
            self._rest = data                         # not enough yet to find the boundaries
            return b""
        data = self._align(data)
        n = len(data) // TS
        self._rest = data[n * TS:]
        if not n:
            return b""
        out = data[: n * TS]
        a = np.frombuffer(out, np.uint8).reshape(n, TS)
        self.packets += n
        ok = (a[:, 0] == 0x47) & ((a[:, 1] & 0x80) == 0)   # sync byte there, and no uncorrectable error
        self.bad += int(n - ok.sum())
        pid = ((a[:, 1].astype(np.uint16) & 0x1F) << 8) | a[:, 2]
        for i in np.nonzero(np.isin(pid, [0, self.PSIP_PID, *self._pmt_pids]) & ok)[0]:
            self._packet(int(pid[i]), bytes(a[i]))
        return out

    def _align(self, data: bytes) -> bytes:
        """Drop bytes up to the first place where three sync bytes follow each other a packet apart."""
        if len(data) < 3 * TS or (data[0] == 0x47 and data[TS] == 0x47 and data[2 * TS] == 0x47):
            return data
        for k in range(1, min(TS, len(data) - 2 * TS)):
            if data[k] == 0x47 and data[k + TS] == 0x47 and data[k + 2 * TS] == 0x47:
                self.skipped += k
                return data[k:]
        return data

    def _packet(self, pid: int, p: bytes):
        afc = (p[3] >> 4) & 3
        if afc not in (1, 3):
            return
        off = 4 if afc == 1 else 5 + p[4]
        if off >= TS:
            return
        payload = p[off:]
        if p[1] & 0x40:                              # a section starts in this packet, after `pointer` bytes
            ptr = payload[0]
            if pid in self._sec:
                self._sec[pid] += payload[1:1 + ptr]
                self._sections(pid)
            self._sec[pid] = bytearray(payload[1 + ptr:])
        elif pid in self._sec:
            self._sec[pid] += payload
        self._sections(pid)

    def _sections(self, pid: int):
        buf = self._sec.get(pid)
        while buf and len(buf) >= 3 and buf[0] != 0xFF:
            ln = 3 + (((buf[1] & 0x0F) << 8) | buf[2])
            if len(buf) < ln:
                return
            self._table(bytes(buf[:ln]))
            del buf[:ln]
        if buf and buf[0] == 0xFF:                   # stuffing: the rest of this packet is padding
            buf.clear()

    def _table(self, s: bytes):
        tid = s[0]
        if tid == 0x00:                              # PAT: program numbers (0 is the network table, not a program)
            body = s[8:-4]
            progs = [int.from_bytes(body[i:i + 2], "big") for i in range(0, len(body) - 3, 4)]
            self.pat = sorted(p for p in progs if p)
            self._pmt_pids = {((body[i + 2] & 0x1F) << 8) | body[i + 3]: p for i, p in zip(range(0, len(body) - 3, 4), progs) if p}
            self.pmt = {p: m for p, m in self.pmt.items() if p in self.pat}
        elif tid == 0x02:                            # PMT: one program's picture and sound
            program, m = parse_pmt(s)
            if program in self.pat:
                self.pmt[program] = m
        elif tid in (0xC8, 0xC9):                    # terrestrial / cable virtual channel table
            self.vct.update(parse_vct(s))

    def tracks(self, program: Optional[int]) -> List[dict]:
        """A program's sound tracks: {pid, lang (ISO 639-2, "" if the station doesn't say), kind}, the usual one first."""
        said = self.vct.get(program, {}).get("langs", {})      # stations may name the language in the VCT only
        return [{**t, "lang": t["lang"] or said.get(t["pid"], "")} for t in self.pmt.get(program, {}).get("tracks", [])]

    @property
    def programs(self) -> List[dict]:
        """The programs, named from the VCT where it lists them, in channel-number order."""
        out = []
        for p in sorted(set(self.pat) | set(self.vct)):
            v = self.vct.get(p, {})
            if v.get("hidden"):
                continue
            out.append({"program": p, "name": v.get("name", ""), "major": v.get("major"), "minor": v.get("minor"),
                        "kind": {2: "tv", 3: "radio", 4: "data"}.get(v.get("service_type"), "tv" if not v else "other")})
        return sorted(out, key=lambda x: (x["major"] is None, x["major"] or 0, x["minor"] or 0, x["program"]))


def strip_bad(packets: bytes) -> bytes:
    """Aligned transport-stream packets -> only those the demodulator could correct. An uncorrectable packet is
    random bytes: kept, a hit on a PES header gives the encoder a wrong timestamp, and ffmpeg then drops several
    seconds of good audio after it (5 s from a moment of 1-4% errors on a 100 s dump of channel 20); dropped, ffmpeg
    sees a gap in the continuity counter and loses only what was in that packet."""
    a = np.frombuffer(packets, np.uint8).reshape(-1, TS)
    ok = (a[:, 0] == 0x47) & ((a[:, 1] & 0x80) == 0)
    return packets if ok.all() else a[ok].tobytes()


AUDIO_TYPES = {0x03, 0x04, 0x0F, 0x11, 0x81, 0x87}       # MPEG, AAC, AC-3 (what US stations send), E-AC-3
KINDS = {2: "description", 3: "clear speech"}            # AC-3's bsmod: for blind and for hard-of-hearing viewers


def _descriptors(d: bytes):
    while len(d) >= 2 and len(d) >= 2 + d[1]:
        yield d[0], d[2:2 + d[1]]
        d = d[2 + d[1]:]


def _lang(b: bytes) -> str:
    """Three letters, or "" for none and for ISO 639's "undetermined", "no language" and the like."""
    t = b.decode("latin-1").lower()
    return t if len(t) == 3 and t.isascii() and t.isalpha() and t not in ("und", "zxx", "mul", "mis") else ""


def _ac3(d: bytes) -> tuple:
    """ATSC A/52's AC-3 audio descriptor -> (language, kind)."""
    if len(d) < 3:
        return "", ""
    bsmod, channels = d[2] >> 5, (d[2] >> 1) & 0x0F
    i = 5 + (channels == 0)                         # after langcod (two for 1+1 sound) and mainid / asvcflags
    if len(d) <= i:
        return "", KINDS.get(bsmod, "")
    i += 1 + (d[i] >> 1)                            # the text
    return _lang(d[i + 1:i + 4]) if len(d) > i and d[i] & 0x80 else "", KINDS.get(bsmod, "")


def parse_pmt(s: bytes) -> tuple:
    """A program map section -> (program number, {tracks: [{pid, lang, kind}], captions: [language of each service]})."""
    program, tracks, captions = int.from_bytes(s[3:5], "big"), [], []
    i = 12 + (((s[10] & 0x0F) << 8) | s[11]) if len(s) >= 16 else len(s)
    while i + 5 <= len(s) - 4:
        kind, pid, n = s[i], ((s[i + 1] & 0x1F) << 8) | s[i + 2], ((s[i + 3] & 0x0F) << 8) | s[i + 4]
        t = {"pid": pid, "lang": "", "kind": ""}
        said = ""
        for tag, d in _descriptors(s[i + 5:min(i + 5 + n, len(s) - 4)]):
            if tag == 0x0A and len(d) >= 4:          # ISO 639 language, and what the track is for
                t["lang"] = _lang(d[:3])
                t["kind"] = t["kind"] or {2: KINDS[3], 3: KINDS[2]}.get(d[3], "")
            elif tag == 0x81:
                said, k = _ac3(d)
                t["kind"] = t["kind"] or k
            elif tag == 0x86 and d:                  # caption services, in the video's
                captions = [_lang(d[j:j + 3]) for j in range(1, 1 + 6 * (d[0] & 0x1F), 6) if len(d) >= j + 6 and d[j + 3] & 0x80]
        t["lang"] = t["lang"] or said
        if kind in AUDIO_TYPES:
            tracks.append(t)
        i += 5 + n
    return program, {"tracks": tracks, "captions": captions}


def parse_vct(s: bytes) -> Dict[int, dict]:
    """ATSC A/65 virtual channel table section -> {program_number: {name, major, minor, service_type, hidden,
    langs: {PID: language} of its sound (the service location descriptor)}}."""
    out = {}
    if len(s) < 14:
        return out
    n, i = s[9], 10
    for _ in range(n):
        if i + 32 > len(s) - 4:
            break
        name = s[i:i + 14].decode("utf-16-be", "replace").rstrip("\x00 ")
        b = int.from_bytes(s[i + 14:i + 18], "big")
        major, minor = (b >> 18) & 0x3FF, (b >> 8) & 0x3FF
        prog = int.from_bytes(s[i + 24:i + 26], "big")
        flags = int.from_bytes(s[i + 26:i + 28], "big")
        dlen = int.from_bytes(s[i + 30:i + 32], "big") & 0x3FF
        langs = {}
        for tag, d in _descriptors(s[i + 32:min(i + 32 + dlen, len(s) - 4)]):
            if tag == 0xA1:
                for j in range(3, len(d) - 5, 6):
                    if d[j] in AUDIO_TYPES:
                        langs[((d[j + 1] & 0x1F) << 8) | d[j + 2]] = _lang(d[j + 3:j + 6])
        out[prog] = {"name": name, "major": major, "minor": minor, "service_type": flags & 0x3F,
                     "hidden": bool(flags & 0x1000), "langs": langs}
        i += 32 + dlen
    return out


# ---------------------------------------------------------------- tools
def gnuradio_python() -> Optional[str]:
    """Homebrew's gnuradio runs from a venv of its own; its scripts' first line names that Python."""
    env = os.environ.get("SDRAPP_GR_PYTHON")
    if env:
        return env
    for d in (shutil.which("gnuradio-companion"), "/opt/homebrew/bin/gnuradio-companion"):
        try:
            line = Path(d).read_text(errors="replace").split("\n", 1)[0] if d else ""
        except OSError:
            continue
        if line.startswith("#!") and Path(line[2:].strip()).exists():
            return line[2:].strip()
    return None


def ffmpeg_path() -> Optional[str]:
    return shutil.which("ffmpeg") or next((p for p in ("/opt/homebrew/bin/ffmpeg",) if Path(p).exists()), None)


def missing_tools() -> List[str]:
    out = []
    if not gnuradio_python():
        out.append("GNU Radio (brew install gnuradio)")
    if not ffmpeg_path():
        out.append("ffmpeg (brew install ffmpeg)")
    return out


def video_args(program: int, ff: str, audio: Optional[int] = None) -> List[str]:
    """ffmpeg reading the transport stream on stdin and keeping one program, deinterlaced, as H.264 + AAC. audio: the
    PID of the sound track, else the program's first. Captions stay in the picture's data, where the page finds them."""
    # Not +discardcorrupt: a PES packet with a gap in it (strip_bad took out a packet) would be thrown away whole,
    # i.e. a whole picture or a few hundred ms of sound; kept, the MPEG-2 decoder patches the picture from its
    # neighbours and the AC-3 decoder loses only the frame that was hit (on a 58 s dump of channel 20: 3243
    # pictures and 54.0 s of sound, against 3031 and 51.5 s with +discardcorrupt)
    return [ff, "-hide_banner", "-loglevel", "error", "-fflags", "+genpts", "-err_detect", "ignore_err",
            "-f", "mpegts", "-i", "pipe:0", "-map", f"0:p:{program}:v:0", "-map", f"0:i:{audio}?" if audio else f"0:p:{program}:a:0?",
            "-vf", "yadif=deint=interlaced,scale=-2:'min(720,ih)'", "-c:v", "libx264", "-preset", "veryfast",
            "-force_key_frames", "expr:gte(t,n_forced*2)",
            # an AC-3 frame lost to reception leaves a hole in the sound's timeline; Chrome plays sound back to back
            # regardless, so each hole would put the sound 32 ms further ahead of the picture (8.5 s over a 100 s
            # test with a fade). Fill holes over 10 ms with silence: every sample stays at its own time.
            "-af", "aresample=async=1:min_hard_comp=0.01",
            "-c:a", "aac", "-b:a", "160k", "-ac", "2"]


def _stop_proc(p: Optional[subprocess.Popen], wait: float = 3.0):
    if p is None or p.poll() is not None:
        return
    try:
        p.terminate()
        p.wait(wait)
    except subprocess.TimeoutExpired:
        p.kill()
    except OSError:
        pass


class Encoder:
    """An ffmpeg fed the transport stream through a queue of its own. A slow or starting encoder drops chunks
    rather than holding up the reader (see Tv._read)."""
    def __init__(self, cmd: List[str], max_bytes: int = 64 << 20):   # ~25 s of stream: ffmpeg's start-up fits
        self.proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, start_new_session=True)
        self.q: queue.Queue = queue.Queue()
        self.max_bytes, self.queued = max_bytes, 0
        self._qlock = threading.Lock()                # queued is changed by the reader and the writer thread
        self.dropped = 0
        threading.Thread(target=self._write, daemon=True, name="tv-enc").start()

    def put(self, data: bytes):
        with self._qlock:
            if self.queued + len(data) > self.max_bytes:
                self.dropped += 1
                return
            self.queued += len(data)
        self.q.put_nowait(data)

    def alive(self) -> bool:
        return self.proc.poll() is None

    def _write(self):
        while (d := self.q.get()) is not None:
            with self._qlock:
                self.queued -= len(d)
            try:
                self.proc.stdin.write(d)
            except (BrokenPipeError, OSError, ValueError):
                break
        try:
            self.proc.stdin.close()                   # end of input: ffmpeg finishes the file
        except (BrokenPipeError, OSError, ValueError):
            pass

    def _end_input(self):
        self.q.put_nowait(None)

    def finish(self, wait: float = 20.0):
        """Let ffmpeg write out what it has and close the file."""
        self._end_input()
        try:
            self.proc.wait(wait)
        except subprocess.TimeoutExpired:
            self.proc.send_signal(signal.SIGINT)
            try:
                self.proc.wait(5)
            except subprocess.TimeoutExpired:
                self.proc.kill()

    def kill(self):
        self._end_input()
        _stop_proc(self.proc)


# ---------------------------------------------------------------- the TV
class Tv:
    def __init__(self, radio, spectrum, data_dir: Path, control: Control,
                 set_focus: Callable[[Optional[str], Optional[str]], None], event: Callable = lambda kind, **kw: None):
        self.radio, self.spectrum = radio, spectrum
        self.dir = Path(data_dir) / "tv"
        self.live_dir = self.dir / "live"
        self.rec_dir = self.dir / "recordings"
        self.stations_file = self.dir / "stations.json"
        self.names_file = self.dir / "names.json"     # RF channel -> its programs, as last decoded
        try:
            self.names: Dict[str, List[dict]] = json.loads(self.names_file.read_text())
        except (OSError, ValueError):
            self.names = {}
        self.control, self.set_focus, self.event = control, set_focus, event
        self._loop = None                             # the event loop, for the keeper thread to give the tuner back
        self.lock = None                              # asyncio.Lock, made on first use (needs the running loop)
        self.state = "off"                            # off | tuning | searching | live | scanning | error
        self.error = None
        self.channel: Optional[int] = None
        self.program: Optional[int] = None
        self.audio: Optional[int] = None              # the sound track picked (its PID); None: the program's first
        self.home = None                              # (band, tuner centre) to go back to
        self.prev = (None, None)                      # the focus and owner to go back to
        self.held = False
        self.started = None
        self.ts = TsMonitor()
        self.rate = {"packets_s": 0, "bad_pct": None, "mbps": 0.0}
        self.recording = None                         # {file, program, name, started}
        self.scan = None                              # {done, total, found} while scanning
        self._pcm = self._gr = None
        self._live: Optional[Encoder] = None
        self._rec: Optional[Encoder] = None
        self._gen = 0
        self._last_data = 0.0
        self._live_lock = threading.Lock()            # one picture encoder at a time
        self._bad_since = None
        self._dump = None                             # (file, until) while dumping the raw stream
        self.iq = {"packets": 0, "lost_ms": 0, "gaps": 0}
        self.spec = None                              # (time, dB per bin) from tv_iq, lowest RF first

    def _lock(self):
        if self.lock is None:
            self.lock = asyncio.Lock()
        return self.lock

    # ---- what the page shows
    def info(self) -> dict:
        progs = self.ts.programs if self.state in ("searching", "live") else []
        return {"state": self.state, "error": self.error, "channel": self.channel,
                "center_hz": channel_center_hz(self.channel) if self.channel else None,
                "program": self.program, "programs": progs, **self._sound(), "since": self.started, **self.rate,
                "recording": self.recording, "scan": self.scan, "missing": missing_tools(),
                "live": (self.live_dir / "live.m3u8").exists() and self.state == "live",
                "stations": self.stations(), "names": self.names,
                "iq": self.iq,
                "dropped": {"live": self._live.dropped if self._live else 0,
                            "rec": self._rec.dropped if self._rec else 0}}

    def _sound(self) -> dict:
        """The program's sound tracks, the one playing, and the languages of its captions where the station says."""
        on = self.state in ("searching", "live")
        tracks = self.ts.tracks(self.program) if on else []
        return {"tracks": tracks, "audio": self.audio or (tracks[0]["pid"] if tracks else None),
                "captions": self.ts.pmt.get(self.program, {}).get("captions", []) if on else []}

    def channel_spectrum(self) -> Optional[dict]:
        """The channel's latest power spectrum from tv_iq (1024 bins over 8 MHz around center_hz, lowest RF first,
        dB), or None when there is none from the last 2 s."""
        if not self.spec or time.time() - self.spec[0] > 2 or not self.channel:
            return None
        t, db = self.spec
        low = channel_low_hz(self.channel)
        return {"t": t, "center_hz": channel_center_hz(self.channel), "span_hz": FS,
                "channel_hz": [low, low + 6e6], "pilot_hz": low + PILOT_OFFSET_HZ,
                "db": [round(float(x), 1) for x in db]}

    def dump(self, seconds: float) -> Path:
        """The next `seconds` of the transport stream exactly as it comes out of the demodulator (every program,
        errors and all) into data/vhf/tv/dumps: for looking at reception problems, and plays in VLC."""
        if self.state != "live":
            raise ValueError("start watching first")
        d = self.dir / "dumps"
        d.mkdir(parents=True, exist_ok=True)
        f = d / f"{time.strftime('%Y%m%d-%H%M%S')}-ch{self.channel}.ts"
        self._dump = (open(f, "wb"), time.time() + min(float(seconds), 600.0))
        return f

    def stations(self) -> List[dict]:
        try:
            return json.loads(self.stations_file.read_text()).get("stations", [])
        except (OSError, ValueError):
            return []

    # ---- the tuner
    async def _take_tuner(self, center_hz: float):
        """Pause the voice session, hold the tuner and put center_hz in its window."""
        if not self.held:
            self.home = (self.radio.band, self.radio.vhf.center_hz)
            c = self.control.read()
            self.prev = (None, None) if c["focus"] == "pause" else (c["focus"], c["owner"])
            if self.spectrum.sweeping:
                await self.spectrum.ensure_live(center_hz)
            self.radio.held_by = "tv"
            self.held = True
        self.set_focus("pause", "tv")                 # from here on only this tab moves the tuner
        if self.radio.band != "vhf":
            await self.radio.switch_band("vhf", center_hz + LO_OFFSET_HZ, by="tv")
        else:
            await self.radio.move_tuner(center_hz + LO_OFFSET_HZ, by="tv")
        await self._tuner_gain(TUNER_LNA_CODE)

    async def _tuner_gain(self, lna):
        try:
            await self.radio.vhf.set_gains(lna, None, None, 0)        # mixer: its AGC from code 0, as usual
        except Exception as e:
            log.warning("tv: tuner gain: %s", e)

    async def _give_back(self, restore_focus: bool = True):
        if not self.held:
            return
        self.radio.held_by = None
        self.held = False
        band, center = self.home or ("vhf", None)
        mine = self.control.read()["owner"] == "tv"     # else another tab has the tuner by now: leave it where that needs it
        await self._tuner_gain(RUNTIME.vhf_lna)         # the tuner's usual setting, for the voice session
        try:
            if band == "hf":
                await self.radio.switch_band("hf")
            elif center and mine:
                await self.radio.move_tuner(center)
        except Exception as e:
            log.warning("tv: tuner back to %s: %s", center, e)
        if restore_focus and mine:
            self.set_focus(*self.prev)

    # ---- watching
    async def start(self, channel: int, program: Optional[int] = None):
        miss = missing_tools()
        if miss:
            raise ValueError("missing: " + "; ".join(miss))
        center = channel_center_hz(channel)           # ValueError for a channel that doesn't exist
        async with self._lock():
            if self.state == "scanning":
                raise ValueError("a station search is running")
            await asyncio.to_thread(self._stop_pipeline)
            self.state, self.error, self.channel, self.program, self.audio = "tuning", None, channel, program, None
            self.started = time.time()
            try:
                await self._take_tuner(center)
                await asyncio.to_thread(self._start_pipeline)
            except Exception as e:
                self.state, self.error = "error", str(e)
                await asyncio.to_thread(self._stop_pipeline)
                await self._give_back()
                raise
            self.state = "searching"
            self._loop = asyncio.get_running_loop()
            self.event("tv_start", channel=channel)
            log.info("tv: channel %d (%.1f MHz)", channel, center / 1e6)

    async def stop(self):
        async with self._lock():
            await asyncio.to_thread(self._stop_pipeline)
            await self._give_back()
            if self.state != "scanning":
                self.state, self.channel, self.program, self.error = "off", None, None, None
            self.event("tv_stop")

    async def taken_over(self):
        """Another tab wants the tuner (Radio page tuning, a voice focus): stop watching and let go, leaving the
        voice focus to that tab. A station search finishes first (it refuses instead)."""
        if not self.held or self.state == "scanning":
            return
        async with self._lock():
            if not self.held or self.state == "scanning":
                return
            await asyncio.to_thread(self._stop_pipeline)
            await self._give_back(restore_focus=False)
            self.state, self.channel, self.program = "off", None, None
            self.error = "stopped: another tab took the tuner"
            self.event("tv_stop")
            log.info("tv: stopped, another tab took the tuner")

    async def _give_up(self, g: int):
        """The demodulator kept failing: stop it and give the tuner back, but leave the error showing."""
        async with self._lock():
            if g != self._gen or self.state != "error":
                return                                  # stopped or restarted meanwhile
            await asyncio.to_thread(self._stop_pipeline)
            await self._give_back()
            self.event("tv_stop")

    async def select(self, program: int):
        if self.state not in ("searching", "live"):
            raise ValueError("the TV is off")
        if program not in {p["program"] for p in self.ts.programs}:
            raise ValueError(f"program {program} isn't on channel {self.channel}")
        self.program, self.audio = program, None
        await asyncio.to_thread(self._restart_live)

    async def set_audio(self, pid: int):
        """Another sound track. A recording under way keeps the one it began with."""
        if self.state != "live":
            raise ValueError("start watching first")
        tracks = self.ts.tracks(self.program)
        if pid not in {t["pid"] for t in tracks}:
            raise ValueError("this program doesn't have that sound track now")
        if pid != (self.audio or tracks[0]["pid"]):
            self.audio = pid
            await asyncio.to_thread(self._restart_live)

    async def set_recording(self, on: bool):
        if on:
            if self.state != "live" or self.program is None:
                raise ValueError("start watching first")
            if self.recording is None:
                await asyncio.to_thread(self._start_recording)
        elif self.recording is not None:
            await asyncio.to_thread(self._stop_recording)

    # ---- the pipeline (blocking; run in threads)
    def _create_channel(self):
        self.radio.ctl.create_channel(frequency_hz=channel_center_hz(self.channel), preset="iq", sample_rate=FS,
                                      destination=maddr(GROUP_NAME), ssrc=SSRC, lifetime=LIFETIME_FRAMES,
                                      encoding=ENCODING, low_edge=-EDGE_HZ, high_edge=EDGE_HZ)

    def _start_pipeline(self):
        self._gen += 1
        g = self._gen
        self.ts = TsMonitor()
        self.rate = {"packets_s": 0, "bad_pct": None, "mbps": 0.0}
        shutil.rmtree(self.live_dir, ignore_errors=True)
        self.live_dir.mkdir(parents=True, exist_ok=True)
        self._create_channel()
        self._start_demod(g)
        threading.Thread(target=self._keep, args=(g,), daemon=True, name="tv-keep").start()

    def _start_demod(self, g: int):
        """tv_iq.py (the IQ, from radiod's multicast) into the demodulator, and threads reading what comes out.
        (Not pcmrecord: after lost packets it could leave the IQ shifted by part of a sample, for good.)"""
        self._pcm = subprocess.Popen([sys.executable, "-m", "sdrapp.tv_iq", maddr(GROUP_NAME), str(RTP_PORT), str(SSRC)]
                                     + (["--f16"] if ENCODING == ENCODING_F16 else []),
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=str(ROOT),
                                     start_new_session=True)
        threading.Thread(target=self._iq_stats, args=(self._pcm,), daemon=True, name="tv-iq").start()
        self._gr = subprocess.Popen([gnuradio_python(), "-I", str(DEMOD), str(FS)],
                                    stdin=self._pcm.stdout, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    start_new_session=True)
        self._pcm.stdout.close()                       # gr owns the pipe now: tv_iq sees it close if gr dies
        self.ts = TsMonitor()
        self._last_data = time.time()
        self._bad_since = None
        threading.Thread(target=self._read, args=(g, self._gr), daemon=True, name="tv-read").start()

    def _iq_stats(self, p: subprocess.Popen):
        """tv_iq's `stats <packets> <lost samples> <gaps>` lines: what the page shows as lost IQ."""
        for line in p.stderr:
            if line.startswith(b"spec "):
                try:
                    db = np.frombuffer(base64.b64decode(line[5:].strip()), "<f2").astype(np.float32)
                except ValueError:
                    continue
                self.spec = (time.time(), db)
                continue
            f = line.decode(errors="replace").split()
            if len(f) == 4 and f[0] == "stats":
                n = tuple(int(x) for x in f[1:])
                self.iq = {"packets": n[0], "lost_ms": round(n[1] / FS * 1000), "gaps": n[2]}

    def _stop_demod(self):
        gr, pcm, self._gr, self._pcm = self._gr, self._pcm, None, None
        for p in (gr, pcm):
            _stop_proc(p)

    def _stop_pipeline(self):
        self._gen += 1
        self._stop_recording()
        with self._live_lock:
            live, self._live = self._live, None
        if live:
            live.kill()
        self._stop_demod()
        if self.radio.ctl is not None:
            try:
                self.radio.ctl.remove_channel(SSRC)
            except Exception as e:
                log.debug("tv: remove channel: %s", e)
        shutil.rmtree(self.live_dir, ignore_errors=True)

    def _read(self, g: int, gr: subprocess.Popen):
        """The transport stream: counted, its tables read, and queued for the encoders. Never blocks on them: a
        stalled reader backs up through the demodulator into the IQ receiver, which then loses packets."""
        t0, n0, b0 = time.time(), self.ts.packets, self.ts.bad
        while g == self._gen and gr is self._gr:
            data = gr.stdout.read1(TS * 512)
            if not data:
                break
            self._last_data = time.time()
            data = self.ts.feed(data)
            now = time.time()
            if now - t0 >= 1.0:
                n, b = self.ts.packets - n0, self.ts.bad - b0
                self.rate = {"packets_s": round(n / (now - t0)), "bad_pct": round(100 * b / n, 2) if n else None,
                             "mbps": round(n * TS * 8 / (now - t0) / 1e6, 2)}
                t0, n0, b0 = now, self.ts.packets, self.ts.bad
                self._on_tick()
            if data:
                clean = strip_bad(data)
                for enc in (self._live, self._rec):
                    if enc is not None and clean:
                        enc.put(clean)
                dump = self._dump                     # the dump keeps everything, errors included
                if dump is not None:
                    if time.time() < dump[1]:
                        dump[0].write(data)
                    else:
                        self._dump = None
                        dump[0].close()

    def _on_tick(self):
        """Once a second: once the programs are known and the stream is clean, start the picture."""
        bad = self.rate["bad_pct"]
        self._bad_since = (self._bad_since or time.time()) if bad is not None and bad >= BAD_PCT else None
        progs = [p for p in self.ts.programs if p["kind"] == "tv"]
        self._remember(progs)
        tracks = self.ts.tracks(self.program)
        if self.state == "live" and self.audio and tracks and self.audio not in {t["pid"] for t in tracks}:
            log.info("tv: the sound track picked has ended; back to the usual one")
            self.audio = None
            threading.Thread(target=self._restart_live, daemon=True, name="tv-sound").start()    # not here: it waits for ffmpeg
        if self.state != "searching" or not progs or (bad if bad is not None else 100) > 20:
            return
        if self.program not in {p["program"] for p in progs}:
            self.program = progs[0]["program"]
        self._restart_live()
        self.state = "live"

    def _remember(self, progs: List[dict]):
        """Keep the channel's station names for the page's band strip."""
        named = [{k: p[k] for k in ("major", "minor", "name")} for p in progs if p["name"]]
        if named and self.channel and self.names.get(str(self.channel)) != named:
            self.names = {**self.names, str(self.channel): named}
            self.dir.mkdir(parents=True, exist_ok=True)
            self.names_file.write_text(json.dumps(self.names))

    def _restart_live(self):
        with self._live_lock:
            old, self._live = self._live, None
            if old:
                old.kill()
            for f in self.live_dir.glob("*"):
                f.unlink(missing_ok=True)
            # Fragmented-MP4 segments, not MPEG-TS: from TS, hls.js rebuilds the AAC header itself and labels plain
            # AAC as HE-AAC (mp4a.40.5) for Chrome, whose decoder a few seconds in then plays every frame an octave
            # low, i.e. muffled, unintelligible speech. In fMP4 hls.js passes ffmpeg's own header (mp4a.40.2) through.
            cmd = video_args(self.program, ffmpeg_path(), self.audio) + [
                "-b:v", "3500k", "-maxrate", "4500k", "-bufsize", "9000k",
                "-f", "hls", "-hls_time", "2", "-hls_list_size", "8",
                "-hls_flags", "delete_segments+independent_segments+omit_endlist",
                "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4",
                "-hls_segment_filename", str(self.live_dir / "seg%05d.m4s"), str(self.live_dir / "live.m3u8")]
            self._live = Encoder(cmd)

    def _start_recording(self):
        self.rec_dir.mkdir(parents=True, exist_ok=True)
        prog = next((p for p in self.ts.programs if p["program"] == self.program), {})
        label = f"{prog['major']}.{prog['minor']}" if prog.get("major") is not None else f"p{self.program}"
        stamp = time.strftime("%Y%m%d-%H%M%S")
        f = self.rec_dir / f"{stamp}-ch{self.channel}-{label}.mp4"
        # fragmented MP4: a recording cut short (sdrapp killed, power) still plays up to where it stopped
        cmd = video_args(self.program, ffmpeg_path(), self.audio) + [
            "-crf", "21", "-movflags", "+frag_keyframe+empty_moov+default_base_moof", str(f)]
        meta = {"file": f.name, "channel": self.channel, "program": self.program, "label": label,
                "name": prog.get("name", ""), "started": time.time()}
        f.with_suffix(".json").write_text(json.dumps(meta))
        self._rec = Encoder(cmd)
        self.recording = meta
        self.event("tv_record", file=f.name)
        log.info("tv: recording %s", f.name)

    def _stop_recording(self):
        enc, self._rec = self._rec, None
        meta, self.recording = self.recording, None
        if enc is None:
            return
        enc.finish()
        if meta:
            f = self.rec_dir / meta["file"]
            meta.update(ended=time.time(), bytes=f.stat().st_size if f.exists() else 0)
            f.with_suffix(".json").write_text(json.dumps(meta))
        log.info("tv: recording ended (%s dropped chunks)", enc.dropped)

    def _keep(self, g: int):
        """Every 2 s: renew the channel's lease, make it again if radiod restarted (no data), restart the
        demodulator if it died or its output stays garbage, and the picture's encoder if it died."""
        renewed = time.time()
        restarts, last_restart = 0, 0.0
        while g == self._gen:
            time.sleep(2)
            if g != self._gen:
                return
            now = time.time()
            if now - self._last_data > 3:
                self.rate = {"packets_s": 0, "bad_pct": None, "mbps": 0.0}   # nothing coming: don't show old figures
            stalled = now - self._last_data > NO_DATA_SEC
            try:
                if stalled:
                    # radiod restarted (the channel went with it) or the demodulator lost the signal for good:
                    # make the channel again and start the demodulator afresh
                    log.warning("tv: no transport stream for %.0f s; making the channel again", now - self._last_data)
                    self._create_channel()
                    renewed = now
                elif now - renewed > 10:
                    self.radio.ctl.set_channel_lifetime(SSRC, LIFETIME_FRAMES)
                    renewed = now
            except Exception as e:
                log.warning("tv: channel: %s", e)
            died = self._gr is not None and self._gr.poll() is not None
            garbage = self._bad_since is not None and now - self._bad_since > BAD_RESTART_SEC
            if died or garbage or stalled:
                if now - last_restart > 120:
                    restarts = 0                      # an occasional fade over a long evening isn't "keeps failing"
                restarts, last_restart = restarts + 1, now
                if restarts > MAX_DEMOD_RESTARTS:
                    self.state, self.error = "error", "the demodulator keeps failing"
                    log.warning("tv: giving up after %d demodulator restarts", restarts - 1)
                    if self._loop is not None:            # and let go of the tuner, so the voice session goes on
                        asyncio.run_coroutine_threadsafe(self._give_up(g), self._loop)
                    return
                log.warning("tv: %s; restarting the demodulator", "demodulator exited" if died else
                            "no transport stream" if stalled else f"no clean packets for {now - self._bad_since:.0f} s")
                self._stop_demod()
                if g == self._gen:
                    self._start_demod(g)
                continue
            if self.state == "live":
                with self._live_lock:
                    dead = self._live is None or not self._live.alive()
                if dead and g == self._gen:
                    log.warning("tv: video encoder exited; starting it again")
                    self._restart_live()

    # ---- finding the stations
    async def find_stations(self, channels: Optional[List[int]] = None, on_progress=None) -> List[dict]:
        """Look at every channel's spectrum, as many at once as the tuner's window holds: an ATSC 1.0 station shows its pilot (a carrier
        309 kHz above the lower edge) over a flat 6 MHz block; an ATSC 3.0 one the block without a pilot (it can't
        be decoded here)."""
        chans = channels or CHANNELS
        async with self._lock():
            if self.state not in ("off", "error"):
                raise ValueError("stop the TV first")
            self.state, self.error = "scanning", None
            self.scan = {"done": 0, "total": len(chans), "found": []}
        found = []
        try:
            for group in tuner_groups(chans):
                # half a MHz off the middle channel's centre: the tuner's own spike is clear of every pilot
                mid = channel_center_hz(group[len(group) // 2]) + 0.5e6
                await self._take_tuner(mid - LO_OFFSET_HZ)
                await asyncio.sleep(0.4)
                lock = asyncio.Lock()
                for r in await asyncio.gather(*(self._measure(n, lock) for n in group)):
                    if r:
                        found.append(r)
                self.scan = {"done": self.scan["done"] + len(group), "total": len(chans), "found": list(found)}
                if on_progress:
                    on_progress(self.scan)
            self.dir.mkdir(parents=True, exist_ok=True)
            self.stations_file.write_text(json.dumps({"t": time.time(), "stations": found}))
            self.event("tv_scan", stations=len(found))
        finally:
            await self._give_back()
            self.state, self.scan = "off", None
        return found

    async def _measure(self, n: int, lock: asyncio.Lock, frames: int = 8) -> Optional[dict]:
        """Average a few frames of one channel (8.4 MHz: its 6 and some of the noise either side) and classify it."""
        center, bins = channel_center_hz(n), 2048
        bin_hz = 8.4e6 / bins
        loop = asyncio.get_running_loop()
        q: asyncio.Queue = asyncio.Queue()

        def on_frame(st):
            db = st.spectrum.bin_power_db
            if db is not None and len(db) == bins:
                loop.call_soon_threadsafe(q.put_nowait, np.asarray(db, np.float64))
        stream = LeasedSpectrumStream(control=self.radio.ctl, frequency_hz=center, bin_count=bins,
                                      resolution_bw=bin_hz, on_spectrum=on_frame)
        got = []
        try:
            async with lock:                     # radiod's control socket: one channel set up at a time
                await asyncio.to_thread(stream.start)
            for _ in range(2 + frames):          # the first two can predate the full configuration
                got.append(await asyncio.wait_for(q.get(), 5))
        except asyncio.TimeoutError:
            pass
        finally:
            async with lock:
                await asyncio.to_thread(stream.stop)
        if len(got) <= 2:
            return None
        return classify(np.mean(got[2:], 0), center + (np.arange(bins) - bins // 2) * bin_hz, channel_low_hz(n), n)


def tuner_groups(chans: List[int]) -> List[List[int]]:
    """Channels split into runs that one tuner position shows whole."""
    out: List[List[int]] = []
    for n in sorted(chans, key=channel_center_hz):
        if out and channel_center_hz(n) - channel_center_hz(out[-1][0]) <= 2 * (WINDOW_HZ - 7.8e6):
            out[-1].append(n)
        else:
            out.append([n])
    return out


def classify(db: np.ndarray, freqs: np.ndarray, low_hz: float, n: int) -> Optional[dict]:
    """One channel's averaged spectrum (dB per bin) -> {channel, kind, level_db, pilot_db} or None (nothing there).
    level: the channel's middle 4 MHz over the noise outside it; pilot: the pilot bin over that flat level."""
    inside = (freqs > low_hz + 1e6) & (freqs < low_hz + 5e6)
    outside = (freqs < low_hz - 0.3e6) | (freqs > low_hz + 6.3e6)
    if inside.sum() < 10 or outside.sum() < 10:
        return None
    flat = float(np.median(db[inside]))
    noise = float(np.percentile(db[outside], 30))
    level = flat - noise
    near = np.abs(freqs - (low_hz + PILOT_OFFSET_HZ)) < 12e3
    pilot = float(db[near].max() - flat) if near.any() else 0.0
    if level >= 3 and pilot >= 6:
        kind = "atsc1"
    elif level >= 6:
        kind = "atsc3"
    else:
        return None
    return {"channel": n, "kind": kind, "level_db": round(level, 1), "pilot_db": round(pilot, 1)}


def recordings(rec_dir: Path) -> List[dict]:
    out = []
    for j in sorted(Path(rec_dir).glob("*.json"), reverse=True):
        try:
            m = json.loads(j.read_text())
        except (OSError, ValueError):
            continue
        f = j.with_suffix(".mp4")
        if f.exists():
            m["bytes"] = f.stat().st_size
            out.append(m)
    return out


RECORDING_NAME = re.compile(r"\d{8}-\d{6}-ch\d{1,2}-[\w.]{1,12}\.mp4")
LIVE_NAME = re.compile(r"live\.m3u8|init\.mp4|seg\d{5}\.m4s")

# SPDX-License-Identifier: GPL-3.0-or-later
"""The long-term archive, for looking back over months: data/archive/<kind>/date=YYYY-MM-DD/part.parquet, by local date,
times in UTC. It is kept while the folder data/archive exists (docs/how-it-works.md, "The archive").
  transmissions   every logged transmission's text; public safety, UHF and SSB delete theirs after 7 days
  ft8 ... health  the tables of both backends' sdrapp.sqlite
  coverage        what each radio was hearing, from when to when: tells "nothing heard" from "not listening"
  spectrum        all of HF every 5 minutes: the mean level in 5 kHz steps
The last two are written by the running monitor (Recorder) to live.sqlite; the export of the days gone by is a process of its
own, each night or by hand: .venv/bin/python -m sdrmon.archive"""
import asyncio
import contextlib
import datetime as dt
import fcntl
import heapq
import json
import logging
import os
import shutil
import sqlite3
import struct
import sys
import tempfile
import time
from pathlib import Path

import aiohttp
import numpy as np

log = logging.getLogger(__name__)
ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
RADIOS = {"hf": "rx888", "vhf": "b210"}
STEP_HZ, SNAP_EVERY, SETTLE, LISTEN = 5000, 300, 3.0, 8.0     # the spectrum: Hz, s between pictures, s left out at first, s averaged
FEED_HZ = 9.4e6                     # one feed is 2048 bins: bins a little narrower than a step
MIN_FREE = 5e9                      # bytes: with less disk than this left, no pictures
LIVE_DAYS = 10                      # exported rows stay in live.sqlite this long
LIVE = """
CREATE TABLE IF NOT EXISTS coverage (id INTEGER PRIMARY KEY, t REAL NOT NULL, t_end REAL NOT NULL, radio TEXT NOT NULL, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS spectrum (id INTEGER PRIMARY KEY, t REAL NOT NULL, lo_hz REAL, step_hz REAL, frames INTEGER,
  rf_gain_db REAL, if_power_db REAL, db BLOB NOT NULL);
"""
S, F, I = "string", "double", "int64"
# kind -> its columns; "t" and "t_end" are times
TABLES = {
    "ft8": dict(t=F, band=S, dial_hz=F, hz=F, score=F, dt=F, msg=S, to_call=S, from_call=S, extra=S),
    "ft4": dict(t=F, band=S, dial_hz=F, hz=F, score=F, dt=F, msg=S, to_call=S, from_call=S, extra=S),
    "wspr": dict(t=F, band=S, freq_hz=F, snr=F, dt=F, drift=F, call=S, grid=S, dbm=F, km=F, msg=S),
    "cw_spots": dict(t=F, band=S, freq_hz=F, call=S, wpm=F, snr=F),
    "cw_text": dict(t=F, t_end=F, band=S, freq_hz=F, wpm=F, snr=F, text=S),
    "sstv": dict(t=F, band=S, freq_hz=F, mode=S, complete=I, width=I, height=I, png=S, wav=S),
    "scans": dict(t=F, id=I, band=S, start_hz=F, stop_hz=F, step_hz=F, bin_hz=F, frames=I, floor_db=F),
    "detections": dict(t=F, scan_id=I, band=S, freq_hz=F, snr_db=F),
    "events": dict(t=F, kind=S, detail=S),
    "health": dict(t=F, if_power_db=F, rf_gain_db=F, ad_over=I, input_samples=I, spectrum_fps=F, channels=I),
}
QUERY = {"detections": "SELECT s.t, d.scan_id, s.band, d.freq_hz, d.snr_db FROM detections d JOIN scans s ON s.id = d.scan_id WHERE s.t >= ? AND s.t < ? ORDER BY s.t"}
SAID = dict(t=F, t_end=F, seconds=F, service=S, session=S, freq_hz=F, mode=S, peak_db=F, voiced=F, kind=S, text=S, text_alt=S,
            lang=S, orig=S, talkgroup=S, unit=S, page=S, wav=S)
COVERAGE = dict(t=F, t_end=F, ok="bool", error=S, owner=S, focus=S, center_hz=F, lo_hz=F, hi_hz=F, rf_gain_db=F, voice="list", decoders="list")
SPECTRUM = dict(t=F, lo_hz=F, step_hz=F, frames=I, rf_gain_db=F, if_power_db=F, db="levels")


def day_of(t):
    return time.strftime("%Y-%m-%d", time.localtime(t))


def day_start(day):
    return dt.datetime.fromisoformat(day).timestamp()


def add_days(day, n):                   # by the calendar: a day can have 23 or 25 hours
    return (dt.date.fromisoformat(day) + dt.timedelta(days=n)).isoformat()


# ------------------------------------------------------------------ the export
class Export:
    def __init__(self, data=DATA, now=None):
        self.data, self.out = Path(data), Path(data) / "archive"
        self.today = day_of(now or time.time())
        self.state_file = self.out / "state.json"
        try:
            self.state = json.loads(self.state_file.read_text())
        except (OSError, ValueError):
            self.state = {}
        self.wrote = {}

    def run(self, transcripts_only=False):
        """Every day before today that isn't in the archive yet. The last days are done again: transcripts can come late."""
        self.out.mkdir(parents=True, exist_ok=True)
        os.chmod(self.out, 0o700)           # what people said on the radio: for this user only
        with open(self.out / ".lock", "w") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise SystemExit("another export is running")
            began = time.time()
            self.transmissions()
            if not transcripts_only:
                since = self.state.get("through")
                since = 0 if since is None else day_start(add_days(since, -1))
                with tempfile.TemporaryDirectory(dir=self.out) as tmp:      # copies: reading the originals would hold up the decoders
                    for folder in RADIOS:
                        p = self.data / folder / "sdrapp.sqlite"
                        if p.exists():
                            with contextlib.closing(sqlite3.connect(f"file:{p}?mode=ro", uri=True, timeout=30)) as db, \
                                    contextlib.closing(sqlite3.connect(f"{tmp}/{folder}.sqlite")) as copy:
                                db.backup(copy)
                    for kind in TABLES:
                        self.table(kind, since, Path(tmp))
                self.live(since)
                self.state["through"] = add_days(self.today, -1)
            self.state["transcripts"] = began
            tmp = self.state_file.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.state))
            tmp.replace(self.state_file)
        return self.wrote

    # -- files
    def path(self, kind, day):
        return self.out / kind / f"date={day}" / "part.parquet"

    @staticmethod
    def schema(cols):
        import pyarrow as pa
        kinds = {S: pa.string(), F: pa.float64(), I: pa.int64(), "bool": pa.bool_(), "list": pa.list_(pa.string()), "levels": pa.list_(pa.float32())}
        return pa.schema([("radio", pa.string()), *((k, pa.timestamp("ms", "UTC") if k in ("t", "t_end") else kinds[v]) for k, v in cols.items())])

    def write(self, kind, day, rows, cols):
        """rows: dicts, times in seconds. A whole file at once, read back before it replaces the old one."""
        import pyarrow as pa
        import pyarrow.parquet as pq
        cast = {S: lambda v: v if isinstance(v, str) else json.dumps(v), F: float, I: int, "bool": bool}

        def val(k, v):
            if v is None:
                return None
            if k in ("t", "t_end"):
                return int(round(v * 1000))
            return cast[cols[k]](v) if cols.get(k) in cast else v
        names = ["radio", *cols]
        schema = self.schema(cols)
        table = pa.table([pa.array([val(k, r.get(k)) for r in rows], schema.field(k).type) for k in names], schema=schema)
        p = self.path(kind, day)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name("part.tmp")
        pq.write_table(table, tmp, compression="zstd")
        if pq.read_metadata(tmp).num_rows != len(rows):
            raise OSError(f"{tmp} did not read back whole")
        tmp.replace(p)
        self.wrote[kind] = self.wrote.get(kind, 0) + len(rows)

    def read(self, kind, day):
        """A day's rows as dicts, times in seconds."""
        import pyarrow.parquet as pq
        p = self.path(kind, day)
        if not p.exists():
            return []
        rows = pq.ParquetFile(p).read().to_pylist()
        for r in rows:
            for k in ("t", "t_end"):
                if r.get(k) is not None:
                    r[k] = r[k].timestamp()
        return rows

    # -- what was said: from the sessions' .jsonl files, before they are cleared
    def transmissions(self):
        since, days = self.state.get("transcripts", 0) - 2 * 86400, {}
        files = [p for folder in RADIOS for p in (self.data / folder).glob("*/*/trans*.jsonl")
                 if p.name in ("transmissions.jsonl", "transcripts.jsonl") and p.stat().st_mtime >= since]
        for p in sorted(files, key=lambda p: (p.parent, p.name == "transcripts.jsonl")):          # a transcript made later wins
            folder, service, session = p.relative_to(self.data).parts[:3]
            for line in p.read_text(errors="replace").splitlines():
                try:
                    r = json.loads(line)
                    t = float(r["t0"])
                except (ValueError, KeyError, TypeError):
                    continue                # cut short as the monitor stopped
                if day_of(t) >= self.today:
                    continue
                t1 = r.get("t1") or t
                wav = r.get("wav") or r.get("clip")
                with contextlib.suppress(ValueError):
                    wav = str(Path(wav).relative_to(self.data)) if wav and wav.startswith("/") else wav
                row = {"radio": RADIOS[folder], "t": t, "t_end": t1, "seconds": round(t1 - t, 2), "service": service, "session": session,
                       "talkgroup": r.get("tg"), "unit": r.get("src"), "text_alt": r.get("text_atc") or r.get("text_hint"), "wav": wav,
                       **{k: r.get(k) for k in ("freq_hz", "mode", "peak_db", "voiced", "kind", "text", "lang", "orig", "page")}}
                days.setdefault(day_of(t), {})[self.key(row)] = row
        for day, new in sorted(days.items()):
            old = {self.key(r): r for r in self.read("transmissions", day)}
            if all(k in old and (old[k].get("text") or "") == (r.get("text") or "") for k, r in new.items()):
                continue
            self.write("transmissions", day, sorted({**old, **new}.values(), key=lambda r: r["t"]), SAID)      # what is gone from the .jsonl stays here

    @staticmethod
    def key(r):
        return r["radio"], r["service"], r["session"], int(round(r["t"] * 1000)), r["freq_hz"] and round(r["freq_hz"]), Path(r["wav"] or "").name

    # -- the decoders' tables
    def table(self, kind, since, copies):
        cols, dbs = TABLES[kind], []
        for folder, radio in RADIOS.items():
            p = copies / f"{folder}.sqlite"
            if p.exists():
                db = sqlite3.connect(p)
                if db.execute("SELECT 1 FROM sqlite_master WHERE name = ?", (kind,)).fetchone():
                    dbs.append((radio, db))
        q = QUERY.get(kind) or f"SELECT {', '.join(cols)} FROM {kind} WHERE t >= ? AND t < ? ORDER BY t"
        end, day, rows = day_start(self.today), None, []
        for r in heapq.merge(*(self.rows(radio, db, q, (since, end)) for radio, db in dbs), key=lambda r: r["t"]):
            d = day_of(r["t"])
            if d != day:
                if rows:
                    self.write(kind, day, rows, cols)
                day, rows = d, []
            rows.append(r)
        if rows:
            self.write(kind, day, rows, cols)
        for _, db in dbs:
            db.close()

    @staticmethod
    def rows(radio, db, q, args):
        cur = db.execute(q, args)
        names = [c[0] for c in cur.description]
        for r in cur:
            yield {"radio": radio, **dict(zip(names, r))}

    # -- the monitor's own: coverage and spectrum
    def live(self, since):
        p = self.out / "live.sqlite"
        if not p.exists():
            return
        db = sqlite3.connect(p, timeout=30)
        end = day_start(self.today)
        days = {}
        for t, t_end, radio, state in db.execute("SELECT t, t_end, radio, state FROM coverage WHERE t >= ? AND t < ? ORDER BY t", (since, end)):
            days.setdefault(day_of(t), []).append({"radio": radio, "t": t, "t_end": t_end, **json.loads(state)})
        for day, rows in days.items():
            self.write("coverage", day, rows, COVERAGE)
        for (day,) in db.execute("SELECT DISTINCT date(t, 'unixepoch', 'localtime') FROM spectrum WHERE t >= ? AND t < ?", (since, end)).fetchall():
            rows = [{"radio": "rx888", "t": t, "lo_hz": lo, "step_hz": step, "frames": n, "rf_gain_db": g, "if_power_db": p_, "db": unpack(b)}
                    for t, lo, step, n, g, p_, b in db.execute("SELECT t, lo_hz, step_hz, frames, rf_gain_db, if_power_db, db FROM spectrum WHERE t >= ? AND t < ? ORDER BY t",
                                                               (day_start(day), day_start(add_days(day, 1))))]
            self.write("spectrum", day, rows, SPECTRUM)
        old = since - LIVE_DAYS * 86400           # exported at least once, on an earlier night
        for t in ("coverage", "spectrum"):
            db.execute(f"DELETE FROM {t} WHERE t < ?", (old,))
        db.commit()
        db.close()


# ------------------------------------------------------------------ levels: half dB steps in two bytes; -32768 is "not measured"
def pack(db):
    return np.where(np.isnan(db), -32768, np.round(np.nan_to_num(db) * 2)).astype("<i2").tobytes()


def unpack(b):
    a = np.frombuffer(b, "<i2")
    return [None if x == -32768 else x / 2 for x in a.tolist()]


def on_grid(feeds, n):
    """feeds: (first bin's Hz, bin Hz, mean power per bin). -> dB in each step from 0 Hz, the power shared out by overlap."""
    edges, out = np.arange(n + 1) * STEP_HZ, np.full(n, np.nan)
    for first, width, p in sorted(feeds, key=lambda f: f[0]):
        at = first - width / 2 + np.arange(len(p) + 1) * width
        total = np.interp(edges, at, np.concatenate([[0], np.cumsum(p)]))
        whole = (edges[:-1] >= at[0]) & (edges[1:] <= at[-1]) & np.isnan(out)
        out[whole] = 10 * np.log10(np.diff(total)[whole] + 1e-30)
    return out


# ------------------------------------------------------------------ in the running monitor
class Recorder:
    """The coverage log, the HF pictures and the nightly export."""

    def __init__(self, rx888, b210, data=DATA):
        self.radios, self.data, self.out = {"hf": rx888, "vhf": b210}, Path(data), Path(data) / "archive"
        self.open, self.tasks, self.tight = {}, [], False

    @property
    def on(self):
        return self.out.is_dir()

    async def rescue(self):
        """Before the voice sessions start: after a long pause they would clear transcripts that aren't in the archive yet."""
        if self.on and time.time() - self.state().get("transcripts", 0) > 5 * 86400:
            await self.export("--transcripts", limit=120)

    def start(self):
        if self.on:
            with contextlib.closing(self.db()) as db:
                db.execute("PRAGMA journal_mode=WAL")
                db.executescript(LIVE)
            self.tasks = [asyncio.create_task(self.every(*x)) for x in ((10, 10, self.cover), (SNAP_EVERY, 60, self.picture), (300, 120, self.nightly))]

    async def stop(self):
        for t in self.tasks:
            t.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)

    async def every(self, sec, first, work):
        await asyncio.sleep(first)
        while True:
            t = time.time()
            try:
                await work()
            except Exception as e:
                log.warning("archive, %s: %s", work.__name__, e or type(e).__name__)
            await asyncio.sleep(max(1, sec - (time.time() - t)))

    def db(self):
        return sqlite3.connect(self.out / "live.sqlite", timeout=20)

    # -- coverage: a row for as long as nothing changes, and a new one each day
    async def hearing(self, band, radio):
        h, last = radio.health, radio.last
        d = {"ok": bool(last.get("ok")), "error": last.get("error") if not last.get("ok") else None}
        if not d["ok"]:
            return d
        async def get(path):
            try:
                return await radio.call("GET", path)
            except Exception:
                return {}
        focus = await get("/api/voice/focus")
        d.update(owner=focus.get("owner"), focus=focus.get("focus"), voice=sorted(focus.get("live") or []))
        gain = h.get("rf_gain_db")
        d["rf_gain_db"] = None if gain is None else round(gain)
        if band == "vhf":
            v = h.get("vhf") or {}
            c, w = v.get("center_hz"), v.get("window_hz")
            if c and w:
                d.update(center_hz=c, lo_hz=c - w, hi_hz=c + w)
        else:
            d.update(lo_hz=0, hi_hz=radio.coverage)
            got = await asyncio.gather(*(get(f"/api/{k}") for k in ("ft8", "ft4", "wspr", "cw", "sstv")))
            d["decoders"] = [f"{k} {b['band']}" for k, g in zip(("ft8", "ft4", "wspr", "cw", "sstv"), got) if g.get("running")
                             for b in g.get("bands") or g.get("channels") or [] if not b.get("parked")]
        return d

    async def cover(self):
        for band, radio in self.radios.items():
            state, now = json.dumps(await self.hearing(band, radio), sort_keys=True), time.time()
            await asyncio.to_thread(self.note, RADIOS[band], state, now)

    def note(self, radio, state, now):
        with contextlib.closing(self.db()) as db:
            was = self.open.get(radio)      # its row, what it says, when last seen
            near = was and now - was[2] < 60 and day_of(was[2]) == day_of(now)
            if near:                        # up to this moment what it was, then what it is
                db.execute("UPDATE coverage SET t_end = ? WHERE id = ?", (now, was[0]))
            if near and was[1] == state:
                self.open[radio] = (was[0], state, now)
            else:
                self.open[radio] = (db.execute("INSERT INTO coverage (t, t_end, radio, state) VALUES (?,?,?,?)", (now, now, radio, state)).lastrowid, state, now)
            db.commit()

    # -- all of HF
    async def picture(self):
        r = self.radios["hf"]
        if not r.last.get("ok"):
            return
        tight = shutil.disk_usage(self.out).free < MIN_FREE
        if tight and not self.tight:
            log.warning("archive: less than %d GB of disk left, no spectrum until there is more", MIN_FREE / 1e9)
        self.tight = tight
        if tight:
            return
        top = r.coverage
        k = int(np.ceil(top / FEED_HZ))
        ranges = [[max(0, top * i / k - 5e4), min(top, top * (i + 1) / k + 5e4)] for i in range(k)]
        got, began, ids = {}, time.time(), set()
        async with r.http.ws_connect("/ws/panels", max_msg_size=0) as ws:
            await ws.send_json({"ranges": ranges})
            while (left := began + SETTLE + LISTEN - time.time()) > 0:
                try:
                    m = await ws.receive(timeout=left)
                except asyncio.TimeoutError:
                    break
                if m.type == aiohttp.WSMsgType.TEXT:
                    ids = {f["id"] for f in json.loads(m.data).get("feeds", [])}
                elif m.type == aiohttp.WSMsgType.BINARY:
                    i, first, width, n, t = struct.unpack_from("<IdfId", m.data)
                    if i in ids and t > began + SETTLE:           # not a remembered picture, nor one while the levels settle
                        p = 10 ** (np.frombuffer(m.data, "<f4", n, 28).astype(float) / 10)
                        q = got.get(i)
                        if q is None or q[:2] != [first, width]:
                            q = got[i] = [first, width, 0, 0]
                        q[2], q[3] = q[2] + p, q[3] + 1
                else:
                    break
        if not got:
            raise OSError("no spectrum came")
        db = on_grid([(f, w, p / n) for f, w, p, n in got.values()], int(top // STEP_HZ))
        h = r.health
        await asyncio.to_thread(self.keep, (began + SETTLE + LISTEN / 2, 0, STEP_HZ, min(q[3] for q in got.values()), h.get("rf_gain_db"), h.get("if_power_db"), pack(db)))

    def keep(self, row):
        with contextlib.closing(self.db()) as db:
            db.execute("INSERT INTO spectrum (t, lo_hz, step_hz, frames, rf_gain_db, if_power_db, db) VALUES (?,?,?,?,?,?,?)", row)
            db.commit()

    # -- the export
    def state(self):
        try:
            return json.loads((self.out / "state.json").read_text())
        except (OSError, ValueError):
            return {}

    async def nightly(self):
        """Some minutes past midnight, or as soon as the monitor runs again."""
        if self.state().get("through", "") < add_days(day_of(time.time() - 1200), -1):
            await self.export()

    async def export(self, *args, limit=1800):
        p = await asyncio.create_subprocess_exec("nice", "-n", "15", sys.executable, "-m", "sdrmon.archive", *args, cwd=ROOT,
                                                 stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
        try:
            _, err = await asyncio.wait_for(p.communicate(), limit)
        except BaseException as e:
            with contextlib.suppress(ProcessLookupError):
                p.kill()
            if isinstance(e, asyncio.TimeoutError):
                log.warning("archive: the export took over %d s", limit)
                return
            raise
        if p.returncode:
            log.warning("archive: the export failed: %s", err.decode(errors="replace").strip()[-500:])


if __name__ == "__main__":
    t0 = time.time()
    done = Export().run(transcripts_only="--transcripts" in sys.argv)
    print(", ".join(f"{k} {n:,}" for k, n in done.items()) or "nothing new", f"({time.time() - t0:.0f} s)")

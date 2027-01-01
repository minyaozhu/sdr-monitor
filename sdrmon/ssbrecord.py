# SPDX-License-Identifier: GPL-3.0-or-later
"""The SSB tab's analysis mode: starts and stops hf/ssb_trial.py, which records, transcribes and summarizes every
conversation it can, and shows what it got. That is a program of its own: it goes on when the page closes or this monitor restarts."""
import asyncio
import fcntl
import importlib.util
import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

from aiohttp import web

ROOT = Path(__file__).resolve().parent.parent
BASE = ROOT / "data" / "hf" / "ssb_trial"
SCRIPT = ROOT / "hf" / "ssb_trial.py"
PEOPLE = ROOT / "hf" / "ssb_people.py"
HOURS = (1, 8, 24, 168)
SPANS = (60, 480, 0)              # minutes a digest may cover; 0: all of it
routes = web.RouteTableDef()
_one = asyncio.Lock()             # two presses at once start one


def _last():
    l = sorted(p for p in BASE.glob("[0-9]*_[0-9]*") if p.is_dir())
    return l[-1] if l else None


def _is_trial(pid: int) -> bool:
    return "ssb_trial.py run" in subprocess.run(["ps", "-ww", "-o", "command=", "-p", str(pid)], capture_output=True, text=True).stdout


def status() -> dict:
    """{"on", "state", ...}: on while the program is there; interrupted if it went before its time."""
    d = _last()
    try:
        s = json.loads((d / "status.json").read_text())
    except (TypeError, OSError, ValueError):       # no trial yet, or its status is not there
        return {"on": False, "state": "none", "digest": False}
    on = _is_trial(s["pid"])
    out = {k: s.get(k) for k in ("began", "ends", "bands", "slots", "clips", "words", "waiting_clips", "missed_now", "state", "t")}
    return {**out, "on": on, "receivers": len(s["receivers"]) if on else 0, "digest": (d / "summary.md").exists(),
            "interrupted": not on and s["state"] != "done", "resumable": not on and s["state"] == "recording" and s["ends"] > time.time()}


def _start(*args, script=None):
    BASE.mkdir(parents=True, exist_ok=True)
    with open(BASE / "trial.log", "a") as log:
        return subprocess.Popen([sys.executable, str(script or SCRIPT), *args], cwd=ROOT, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)


@routes.get("/both/api/ssb/record")
async def get(request):
    return web.json_response(await asyncio.to_thread(status))


@routes.post("/both/api/ssb/record")
async def post(request):
    """{"on": true, "hours": 24}, {"on": true, "resume": true} or {"on": false}."""
    d = await request.json()
    if type(d.get("on")) is not bool:
        raise ValueError("on is true or false")
    async with _one:
        s = await asyncio.to_thread(status)
        if not d["on"]:
            if s["on"]:
                pid = json.loads((_last() / "status.json").read_text())["pid"]
                os.kill(pid, signal.SIGTERM)             # it reads the clips it has, then writes the digest
            return web.json_response({"ok": True})
        if s["on"]:
            return web.json_response({"detail": "It is recording already, or writing the last digest"}, status=409)
        if d.get("resume"):
            if not s.get("resumable"):
                raise ValueError("there is nothing to go on with")
            args = ["--resume"]
        elif d.get("hours") in HOURS:
            args = ["--hours", str(d["hours"])]
        else:
            raise ValueError(f"hours is one of {HOURS}")
        p = await asyncio.to_thread(_start, "run", *args)
        for _ in range(50):                              # until it says so itself, or has ended
            await asyncio.sleep(0.2)
            if p.poll() is not None:
                return web.json_response({"detail": "The recorder didn't start: see data/hf/ssb_trial/trial.log"}, status=500)
            s = await asyncio.to_thread(status)
            if s["on"]:
                break
        return web.json_response(s)


# -- what it heard --------------------------------------------------------------------------------------
_trial = None
_read = {}                        # one trial's lines read so far: {"dir", "at", "rows"}


def _conversations() -> list:
    """The last trial's conversations that gave words, oldest first (ssb_trial.py's own grouping)."""
    global _trial
    d = _last()
    if d is None:
        return []
    if _trial is None:
        spec = importlib.util.spec_from_file_location("ssb_trial", SCRIPT)
        _trial = importlib.util.module_from_spec(spec)
        path = list(sys.path)
        spec.loader.exec_module(_trial)
        sys.path[:] = path                               # it adds hf/ for its own use
    if _read.get("dir") != d:
        _read.clear()
        _read.update(dir=d, at=0, rows=[], convs=[])
    f = d / "transcripts.jsonl"
    if f.exists() and f.stat().st_size > _read["at"]:    # only what is new; a line still being written waits
        with open(f, "rb") as h:
            h.seek(_read["at"])
            new = h.read()
        new = new[:new.rfind(b"\n") + 1]
        _read["at"] += len(new)
        _read["rows"] += [json.loads(x) for x in new.splitlines()]
        _read["late"] = None
    g = d / "translations.jsonl"
    late = g.stat().st_size if g.exists() else 0
    if _read.get("late") != late:                        # new lines, or translations that came later
        _read["late"] = late
        _trial.merge(_read["rows"], d)
        _read["convs"] = [c for c in _trial.conversations(_read["rows"]) if any(r["text"] for r in c["rows"])]
    return _read["convs"]


_reading = asyncio.Lock()


@routes.get("/both/api/ssb/record/conversations")
async def conversations(request):
    async with _reading:
        l = await asyncio.to_thread(_conversations)
    now = time.time()
    return web.json_response([{"id": c["rows"][0]["clip"], **{k: c[k] for k in ("freq_hz", "mode", "band", "t0", "t1")}, "live": now - c["t1"] < 120,
                               "clips": sum(1 for r in c["rows"] if r["text"]), "words": _trial.words(c),
                               "last": next(r["text"] for r in reversed(c["rows"]) if r["text"])[:140]} for c in l])


CLIP = re.compile(r"\d{4}_\d{6}_\d+\.wav")


@routes.get("/both/api/ssb/record/conversations/{id}")
async def conversation(request):
    async with _reading:
        l = await asyncio.to_thread(_conversations)
    c = next((c for c in l if c["rows"][0]["clip"] == request.match_info["id"]), None)
    if c is None:
        raise web.HTTPNotFound()
    clips = _read["dir"] / "clips"
    return web.json_response([{"t0": r["t0"], "text": r["text"], "lang": r.get("lang"), "orig": r.get("orig"), "clip": r["clip"] if (clips / r["clip"]).exists() else None}
                              for r in c["rows"] if r["text"]])


@routes.get("/both/api/ssb/record/clip/{name}")
async def clip(request):
    d, name = _last(), request.match_info["name"]
    if not d or not CLIP.fullmatch(name) or not (d / "clips" / name).exists():
        raise web.HTTPNotFound()
    return web.FileResponse(d / "clips" / name)


_job = {"p": None, "error": None}


@routes.get("/both/api/ssb/record/digest")
async def digest(request):
    """The newest digest, and whether one is being written."""
    d, p = _last(), _job["p"]
    if p is not None and p.poll() is not None:
        _job.update(p=None, error=None if p.returncode == 0 else "The digest failed: is LM Studio installed? See data/hf/ssb_trial/trial.log")
    f = max((x for x in (d / "summary.md", d / "summary-last.md") if x.exists()), key=lambda x: x.stat().st_mtime, default=None) if d else None
    return web.json_response({"busy": _job["p"] is not None, "error": _job["error"], "t": f.stat().st_mtime if f else None,
                              "text": await asyncio.to_thread(f.read_text) if f else ""})


@routes.post("/both/api/ssb/record/digest")
async def make_digest(request):
    m = (await request.json()).get("minutes")
    if m not in SPANS or type(m) is not int:
        raise ValueError(f"minutes is one of {SPANS}")
    if _last() is None:
        raise ValueError("nothing has been recorded yet")
    if _job["p"] is not None and _job["p"].poll() is None:
        return web.json_response({"detail": "A digest is being written already"}, status=409)
    # over all of it so far: also as "last", so that the recording's own final one is told from it
    _job.update(p=await asyncio.to_thread(_start, "summary", "--minutes", str(m or 60 * 24 * 365)), error=None)
    return web.json_response({"ok": True})


# -- who it heard ---------------------------------------------------------------------------------------
_who = {"p": None, "error": None}


def _people_busy() -> bool:
    """Whether hf/ssb_people.py is at work, started here or not."""
    try:
        with open(BASE / "people.lock") as f:
            fcntl.flock(f, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    except OSError:
        pass
    return False


@routes.get("/both/api/ssb/record/people")
async def people(request):
    """Speakers, their frequencies and hours, and who talks with whom; the data only if newer than ?since=."""
    p, f = _who["p"], BASE / "people.json"
    if p is not None and p.poll() is not None:
        _who.update(p=None, error=None if p.returncode == 0 else "It failed: is LM Studio installed? See data/hf/ssb_trial/trial.log")
    out = {"busy": _who["p"] is not None or _people_busy(), "error": _who["error"], "done": None, "of": None, "t": f.stat().st_mtime if f.exists() else None}
    if out["busy"]:
        try:
            out.update({k: v for k, v in json.loads((BASE / "people-progress.json").read_text()).items() if k in ("done", "of")})
        except (OSError, ValueError):                    # not begun yet
            pass
    if out["t"] and out["t"] > float(request.query.get("since") or 0):
        out["data"] = json.loads(await asyncio.to_thread(f.read_text))
    return web.json_response(out)


@routes.post("/both/api/ssb/record/people")
async def find_people(request):
    if _last() is None:
        raise ValueError("nothing has been recorded yet")
    if _who["p"] is not None and _who["p"].poll() is None or _people_busy():
        return web.json_response({"detail": "It is being worked out already"}, status=409)
    _who.update(p=await asyncio.to_thread(_start, script=PEOPLE), error=None)
    return web.json_response({"ok": True})

# SPDX-License-Identifier: GPL-3.0-or-later
"""On-demand situation summary of a P25, public-safety, UHF or airband session's conversations, written by a local model.

The model runs in LM Studio on this computer (its OpenAI-style server on 127.0.0.1:1234), so the transcripts never
leave it. The server is started and the model loaded when a summary is asked for (lms server start / lms load,
with a TTL so LM Studio unloads it again after TTL_SEC unused). A span too long for one prompt is summarized in
parts first (notes per part), then the notes together.

The summary is kept next to the session's recordings (summary.json), never published, and leaves out what
identifies private people (the prompt asks for no names, phone numbers, plates or dates of birth). CHP reads licence
and plate checks over the air, so public-safety transcripts go through incidents.redact before the model sees them.
"""
import contextlib
import fcntl
import json
import logging
import re
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import List, Optional

log = logging.getLogger("summary")

LMS = Path.home() / ".lmstudio" / "bin" / "lms"
URL = "http://127.0.0.1:1234"
MODEL = "qwen/qwen4-35b-a3b"         # MoE, ~3B active: ~4x faster than Qwen 3.8 27B on this Mac (32 GB loaded)
IDENT = "sdrapp-summary"            # the loaded model's name in LM Studio
TRANSLATOR = "sdrapp-translate"     # the small one of sdrapp/translate.py: unloaded to make room for this one
CONTEXT = 32768
TTL_SEC = 900
MODEL_LOCK = Path(tempfile.gettempdir()) / "sdrapp-summary.lock"
CHUNK_CHARS = 40_000               # about 10k tokens of transcript per prompt (plus thinking and answer: < CONTEXT)

SYSTEM = """You write situation reports from radio dispatch transcripts of a public-safety trunked radio system in the \
San Francisco Bay Area (700 MHz P25: police, fire, EMS, transit and public works share it). Each line is one \
transmission: time, talkgroup (TG, a channel used by one agency or team), the radio ID that talked, and the words. \
The words come from automatic speech recognition and contain errors: misheard numbers, street names and codes. \
Be factual: only state what the transcripts support, say "unclear" when they don't, and never invent details. \
Leave out anything that identifies private people: no names of civilians, phone numbers, license plates, dates of \
birth or apartment numbers. Unit names (Engine 78, Medic 12), businesses, streets and cross streets are fine. Think briefly, then write."""

REPORT = """Write the situation report for these transmissions ({span}). Use this layout, in plain Markdown:

## Overview
Two to four sentences: how busy it was and what stood out.

## Incidents
One bullet per incident or event, most important first: **what** (type), where, which units, what happened in \
order (with times), and its status at the end (ongoing / resolved / unclear). Merge transmissions about the same \
event, even across talkgroups.

## Other activity
Short bullets for routine traffic worth knowing (status checks, transit operations, assignments).

## Talkgroups
One line per talkgroup that carried real traffic: what it seems to be used for.

Transmissions:
{lines}"""

NOTES = """These are transmissions {span} (part {i} of {n} of a longer period). Write compact notes for a later \
summary: one bullet per incident or event with time, type, place, units and outcome; then one line per talkgroup on \
what it carried. Facts only.

Transmissions:
{lines}"""

FROM_NOTES = """Here are notes on consecutive parts of {span}, in order. Combine them into the situation report \
(an incident that spans parts is one incident). Use this layout, in plain Markdown: ## Overview (two to four \
sentences), ## Incidents (one bullet each, most important first: what, where, units, what happened with times, \
status), ## Other activity, ## Talkgroups (one line each).

{notes}"""


SAFETY_SYSTEM = """You write situation reports from radio transcripts of unencrypted public-safety channels in the San \
Francisco Bay Area. Channels at 39-46 MHz are the California Highway Patrol (CHP); those at 150-162 MHz are sheriffs, \
fire, parks and college police. Each line is one transmission: time, frequency in MHz, the channel's name if known, \
and the words. The words come from automatic speech recognition of noisy audio and contain many errors: misheard numbers, \
street names, unit numbers and codes. A sentence that makes no sense is noise: skip it rather than interpret it. \
Common codes: 11-79 collision with ambulance responding, 11-80 major injuries, 11-81 minor injuries, 11-82 property \
damage only, 11-83 no details, 11-25 traffic hazard, 11-26 disabled vehicle, 11-24 abandoned vehicle, 11-41 ambulance \
needed, 11-44 fatality, 11-84 traffic control, 11-85 tow truck needed, 11-99 officer needs help, 10-97 on scene, 10-98 \
assignment completed, 10-20 location, 10-15 prisoner in custody, 10-4 acknowledged, code 4 no further help needed, UTL \
unable to locate, 23152 drunk driving, 23109 racing or sideshow. They are often written run together or split: 1125, \
11 25 and 11-25 are the same. Be factual: only state what the transcripts \
support, say "unclear" when they don't, and never invent details or guess which highway, city or code was meant. \
Never report a fatality, major injuries or an officer needing help unless the words clearly say so. Leave out anything \
that identifies private people: names, phone numbers, license plates, dates of birth, home addresses, and what a person looks like; [plate], \
[number], [name] and [address] mark what was already taken out. Unit numbers, highways, exits and cross streets are \
fine. Think briefly, then write."""

SAFETY_REPORT = """Write the situation report for these transmissions ({span}). Use this layout, in plain Markdown:

## Overview
Two to four sentences: how busy it was and what stood out.

## Incidents
One bullet per incident, most important first: **what** (collision, hazard, pursuit, fire, medical...), where (highway, \
direction, exit), which units, what happened in order (with times), and its status at the end (ongoing / resolved / \
unclear). Many calls are handled at the same time on one channel, so lines next to each other are often about different \
incidents. Put two lines in one incident only if they name the same place, the same unit or the same vehicle; a \
different highway or exit means a different incident. When unsure, keep them apart and say so. An incident heard only \
once is "unclear", not resolved. Routine traffic stops and records checks don't belong here.

## Other activity
Short bullets for routine traffic worth knowing (stops, tows, disabled vehicles), with rough counts.

## Channels
One line per frequency that carried real traffic: what it seems to be used for.

Transmissions:
{lines}"""

SAFETY_NOTES = NOTES.replace("per talkgroup", "per channel").replace("Facts only.", "Lines next to each other are often about different incidents: join them only if they \
name the same place, unit or vehicle. Facts only.")
SAFETY_FROM_NOTES = FROM_NOTES.replace("## Talkgroups", "## Channels")

UHF_SYSTEM = """You write summaries of what was said on business and local-government two-way radio at 450-470 MHz in the San \
Francisco Bay Area: security, maintenance, schools and school buses, transit, hospitals, hotels, warehouses, construction, \
utilities, and some local agencies. Each line is one transmission: time, frequency in MHz, the DMR talkgroup (TG) if there is \
one, and the words. Who uses a frequency is not known: say what the words suggest, and "unclear" when they don't. The \
words come from automatic speech recognition of noisy audio and contain many errors: misheard numbers, names and places. A \
sentence that makes no sense is noise: skip it rather than interpret it. Most of this is routine; do not make it sound \
like an emergency. Be factual: only state what the transcripts support and never invent details. Report a crime, an injury or a \
fire only if the words clearly say so. Leave out anything that identifies private people: names, phone numbers, license \
plates, dates of birth, home addresses, students, patients and guests, and what a person looks like; [plate], [number], \
[name] and [address] mark what was already taken out. Unit numbers, businesses, buildings and streets are fine. Think \
briefly, then write."""

UHF_REPORT = """Write the summary for these transmissions ({span}). Use this layout, in plain Markdown:

## Overview
Two to four sentences: how busy it was, who seems to be talking, and what stood out.

## Events
One bullet per event worth knowing, most important first: **what** (alarm, medical call, security matter, breakdown, delay...), \
where, which units, what happened in order (with times), and how it ended (resolved / ongoing / unclear). Put two lines in \
one event only if they are on the same frequency and name the same place, unit or matter. When unsure, keep them \
apart. If nothing stood out, write "Nothing out of the ordinary."

## Routine traffic
Short bullets, grouped by kind of work (security rounds, maintenance, buses, deliveries), with rough counts.

## Channels
One line per frequency that carried real conversation: what it seems to be used for.

Transmissions:
{lines}"""

UHF_FROM_NOTES = """Here are notes on consecutive parts of {span}, in order. Combine them into one summary (an event that \
spans parts is one event). Use this layout, in plain Markdown: ## Overview (two to four sentences), ## Events (one bullet \
each, most important first: what, where, units, what happened with times, how it ended), ## Routine traffic, ## Channels \
(one line each).

{notes}"""

AIR_SYSTEM = """You write summaries of air traffic control radio (118-137 MHz AM) in the San Francisco Bay Area. Each line is one \
transmission: time, frequency in MHz, who uses it (airport and position, or the radar controller) where that is known, and the \
words. The words come from automatic speech recognition of noisy audio and contain many errors: misheard numbers, call signs and \
places. A sentence that makes no sense is noise: skip it rather than interpret it. Nearly all of this is routine: clearances, \
headings, altitudes, handoffs. Do not make it sound like an emergency. Report an emergency, a go-around, a diversion or a conflict \
only if the words clearly say so. Be factual: only state what the transcripts support and never invent details. Give a call sign, \
runway or altitude only when the words are clear, and leave out people's names and phone numbers. Think briefly, then write."""

AIR_REPORT = """Write the summary for these transmissions ({span}). Use this layout, in plain Markdown:

## Overview
Two to four sentences: how busy it was, which airports or controllers were heard most, and what stood out.

## Events
One bullet per event worth knowing, most important first: **what** (emergency, go-around, diversion, runway change, delay, traffic \
alert...), where, which flight, what happened (with times). Join two lines only if they name the same flight or are plainly \
one exchange on one frequency. If nothing stood out, write "Nothing out of the ordinary."

## Runways and weather
The runways and approaches in use at each airport, and the wind, visibility, altimeter or turbulence, only where the words say so.

## Channels
One line per frequency that carried real conversation: who uses it and what it was mostly about.

Transmissions:
{lines}"""

AIR_FROM_NOTES = """Here are notes on consecutive parts of {span}, in order. Combine them into one summary (an event that \
spans parts is one event). Use this layout, in plain Markdown: ## Overview (two to four sentences), ## Events (one bullet \
each, most important first: what, where, which flight, what happened with times), ## Runways and weather, ## Channels (one line each).

{notes}"""

# who uses an airband frequency, as web/bayair.js has it (a test compares the two)
AIR_NAMES = {
    "118.000": "SJC Clearance", "118.025": "SQL Ground", "118.100": "LVK Tower", "118.200": "SFO Clearance",
    "118.300": "OAK Tower", "118.600": "PAO Tower", "118.700": "APC Tower", "118.850": "SFO ATIS",
    "118.900": "HWD Tower", "119.000": "SQL Tower", "119.550": "NUQ Tower", "119.650": "LVK ATIS",
    "119.700": "CCR Tower", "119.800": "RHV Tower", "119.900": "Travis Approach", "120.100": "NorCal Approach",
    "120.200": "HWD Tower", "120.500": "SFO Tower", "120.900": "NorCal Departure", "121.100": "OAK Clearance",
    "121.300": "NorCal Departure", "121.400": "HWD Ground", "121.600": "LVK Ground", "121.650": "RHV Ground",
    "121.700": "SJC Ground", "121.750": "OAK Ground", "121.800": "SFO Ground", "121.850": "NUQ Ground",
    "121.900": "OAK Ground (12/30)", "122.800": "HAF CTAF", "123.850": "NorCal Approach", "123.900": "CCR Tower",
    "124.000": "SJC Tower", "124.050": "APC ATIS", "124.175": "NUQ ATIS", "124.250": "SFO Ground",
    "124.400": "NorCal Approach", "124.700": "CCR ATIS", "124.900": "OAK Tower", "125.000": "PAO Ground",
    "125.200": "RHV ATIS", "125.350": "NorCal Approach", "125.900": "SQL ATIS", "126.100": "RHV Tower (13L/31R)",
    "126.475": "NorCal Approach", "126.700": "HWD ATIS", "126.950": "SJC ATIS", "127.000": "NorCal Approach",
    "127.200": "OAK Tower (12/30)", "127.275": "HAF AWOS", "127.800": "Oakland Center", "128.050": "HWD Clearance",
    "128.325": "NorCal Approach", "133.775": "OAK ATIS", "133.950": "NorCal Approach", "134.500": "NorCal Approach",
    "135.100": "NorCal Approach", "135.200": "NorCal Approach", "135.275": "PAO ATIS", "135.650": "NorCal Approach",
}

# kind -> the report, a part's notes, the parts together, and what the model is told first
PROMPTS = {"p25": (REPORT, NOTES, FROM_NOTES, SYSTEM), "safety": (SAFETY_REPORT, SAFETY_NOTES, SAFETY_FROM_NOTES, SAFETY_SYSTEM),
           "uhf": (UHF_REPORT, SAFETY_NOTES, UHF_FROM_NOTES, UHF_SYSTEM),
           "airband": (AIR_REPORT, SAFETY_NOTES, AIR_FROM_NOTES, AIR_SYSTEM)}

# what Whisper writes for noise
NOISE = {"the end", "we'll be right back", "i love you", "thanks for watching", "thank you for watching"}


def safety_lines(recs: List[dict], since: float = 0.0) -> List[str]:
    """Public-safety and UHF transmissions with words, private details taken out first (a records check is left out whole):
    "HH:MM:SS 42.5000 CHP San Jose: words", or "HH:MM:SS 452.3500 TG 12: words" for DMR."""
    from .incidents import group_of, redact
    names = {"chp-sj": " CHP San Jose", "chp-east": " CHP East Bay", "chp-rwc": " CHP Redwood City"}
    out = []
    for r in sorted(recs, key=lambda r: r["t0"]):
        text = (r.get("text") or "").strip()
        if r["t0"] < since or r.get("kind") == "digital" or r.get("enc") or len(text.split()) < 2 \
                or text == "(no speech)" or text.lower().rstrip(".!") in NOISE:
            continue
        text = redact(text)
        if text.startswith("(records check"):
            continue
        tg = f' TG {r["tg"]}' if r.get("tg") is not None else ""
        out.append(f'{time.strftime("%H:%M:%S", time.localtime(r["t0"]))} {r["freq_hz"] / 1e6:.4f}{names.get(group_of(r["freq_hz"]), "")}{tg}: {text}')
    return out


def air_lines(recs: List[dict], since: float = 0.0) -> List[str]:
    """Airband transmissions with words: "HH:MM:SS 120.500 SFO Tower: words". Of a weather broadcast (ATIS, AWOS), which repeats
    itself all day, only the last."""
    out, weather = [], {}
    for r in sorted(recs, key=lambda r: r["t0"]):
        text = (r.get("text") or "").strip()
        if r["t0"] < since or len(re.findall(r"\w+", text)) < 2 or text == "(no speech)" or text.lower().rstrip(".!") in NOISE:
            continue
        mhz = f'{r["freq_hz"] / 1e6:.3f}'
        name = AIR_NAMES.get(mhz, "")
        line = (r["t0"], f'{time.strftime("%H:%M:%S", time.localtime(r["t0"]))} {mhz}{" " + name if name else ""}: {text}')
        if name.endswith(("ATIS", "AWOS")):
            weather[mhz] = line
        else:
            out.append(line)
    return [x for _, x in sorted(out + list(weather.values()))]


def transcript_lines(threads: list, since: float = 0.0) -> List[str]:
    """The session's clear, transcribed calls after `since`, oldest first: "HH:MM:SS TG 1501 r13190001: words"."""
    calls = [c for th in threads for c in th["calls"]
             if c["t"] >= since and not c.get("enc") and (c.get("text") or "").strip() not in ("", "(no speech)")]
    calls.sort(key=lambda c: c["t"])
    return [f'{time.strftime("%H:%M:%S", time.localtime(c["t"]))} TG {c["tg"]} r{c["src"]}: {c["text"].strip()}'
            for c in calls]


def chunks(lines: List[str], size: Optional[int] = None) -> List[List[str]]:
    size = size or CHUNK_CHARS
    out, cur, n = [], [], 0
    for line in lines:
        if cur and n + len(line) > size:
            out.append(cur)
            cur, n = [], 0
        cur.append(line)
        n += len(line) + 1
    if cur:
        out.append(cur)
    return out


def _http(path: str, body: Optional[dict] = None, timeout: float = 5.0):
    req = urllib.request.Request(URL + path, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


def _lms(*args, timeout: float = 300.0) -> str:
    r = subprocess.run([str(LMS), *args], capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError(f"lms {' '.join(args)}: {(r.stderr or r.stdout).strip()[-300:]}")
    return r.stdout


def server_up() -> bool:
    try:
        _http("/v1/models")
        return True
    except (urllib.error.URLError, OSError):
        return False


def start_server(say=lambda s: None):
    """LM Studio's server up, on localhost only."""
    if not LMS.exists():
        raise RuntimeError("LM Studio isn't installed (no ~/.lmstudio/bin/lms)")
    if not server_up():
        say("starting LM Studio's local server…")
        _lms("server", "start", "--port", "1234", "--bind", "127.0.0.1", timeout=60)
        for _ in range(30):
            if server_up():
                break
            time.sleep(1)


def ensure_model(say=lambda s: None):
    """The server up and the model loaded under IDENT."""
    start_server(say)
    global _ident
    loaded = json.loads(_lms("ps", "--json", timeout=30) or "[]")
    _ident, unload = pick_instance(loaded)
    for ident in unload:              # one copy of the model fills two thirds of memory: never load a second
        say("reloading the model with room for long transcripts…")
        _lms("unload", ident, timeout=120)
    if _ident is None:
        if any(m.get("identifier") == TRANSLATOR for m in loaded):
            _lms("unload", TRANSLATOR, timeout=120)
        say("loading the model (first time: about a minute)…")
        _lms("load", MODEL, "-y", "--identifier", IDENT, "--ttl", str(TTL_SEC), "-c", str(CONTEXT), timeout=600)
        _ident = IDENT


_ident = IDENT


def pick_instance(loaded: list):
    """From `lms ps --json`: (identifier to use or None to load ours, identifiers to unload first). Ours is used;
    else a copy of MODEL loaded elsewhere (e.g. in LM Studio's chat) with enough context; one with too little
    context is unloaded, since two copies don't fit in memory."""
    mine = [m for m in loaded if m.get("modelKey") == MODEL]
    if any(m.get("identifier") == IDENT for m in mine):
        return IDENT, []
    big = [m["identifier"] for m in mine if (m.get("contextLength") or 0) >= CONTEXT]
    if big:
        return big[0], []
    return None, [m["identifier"] for m in mine]


THINK_TOKENS = 6000                # the model reasons before it answers (it can't be turned off); room for both


def answer(r: dict) -> str:
    """The text of a chat completion, without what the model thought first."""
    return re.sub(r"(?s)<think>.*?</think>", "", r["choices"][0]["message"].get("content") or "").strip()


def chat(prompt: str, max_tokens: int = 2000, system: str = SYSTEM) -> str:
    r = _http("/v1/chat/completions", {"model": _ident, "temperature": 0.2, "max_tokens": max_tokens + THINK_TOKENS,
                                       "reasoning_effort": "low",
                                       "messages": [{"role": "system", "content": system},
                                                    {"role": "user", "content": prompt}]}, timeout=1800)
    ch = r["choices"][0]
    text = answer(r)
    if not text:
        raise RuntimeError("the model ran out of room before writing (it spent its output thinking)" if ch.get("finish_reason") == "length"
                           else "the model wrote nothing")
    return text


def span_text(minutes: int, lines: List[str]) -> str:
    if not lines:
        return "no transmissions"
    a, b = lines[0][:5], lines[-1][:5]
    what = f"the last {minutes} minutes" if minutes and minutes < 120 else f"the last {minutes // 60} hours" if minutes else "the whole session"
    return f"{what}, {a}–{b}, {len(lines)} transmissions"


def summarize(lines: List[str], minutes: int, say=lambda s: None, kind: str = "p25") -> str:
    span = span_text(minutes, lines)
    report, part_notes, combine, system = PROMPTS[kind]
    how = {"system": system}
    parts = chunks(lines)
    if len(parts) == 1:
        say(f"reading {len(lines)} transmissions…")
        return chat(report.format(span=span, lines="\n".join(lines)), **how)
    notes = []
    for i, part in enumerate(parts, 1):
        say(f"reading part {i} of {len(parts)} ({len(part)} transmissions)…")
        notes.append(f"### Part {i} ({part[0][:5]}–{part[-1][:5]})\n" + chat(part_notes.format(span=span, i=i, n=len(parts), lines="\n".join(part)), 1500, **how))
    say("putting the parts together…")
    return chat(combine.format(span=span, notes="\n\n".join(notes)), 2500, **how)


PLACES = """Here is a situation report. For each bullet under "## Incidents", in the same order, give where it happened. \
Reply with only a JSON array, one object per incident bullet:
{{"n": 1, "what": "2 to 5 words", "kind": "fire|medical|police|transit|traffic|other", \
"status": "ongoing|resolved|unclear", "time": "HH:MM of its first transmission", \
"address": "house number and street, or empty", "cross": ["street", "street"] or [], \
"place": "a named business, station, school or park, or empty", "city": "city, or empty"}}
Only use what the report says; leave a field empty when it doesn't say. Leave out apartment, unit and space numbers.

{report}"""

KINDS = ("fire", "medical", "police", "transit", "traffic", "other")


def extract_places(report: str) -> List[dict]:
    """The incidents' places as the model reads them from the report (one dict per incident bullet)."""
    text = chat(PLACES.format(report=report), 2500)
    m = re.search(r"(?s)\[.*\]", text)
    if not m:
        raise RuntimeError("the model didn't list the places")
    out = []
    for i, x in enumerate(json.loads(m.group(0)), 1):
        if not isinstance(x, dict):
            continue
        st = lambda k: str(x.get(k) or "").strip()
        m = re.search(r"\d+", str(x.get("n") or ""))
        out.append({"n": int(m.group(0)) if m else i, "what": st("what")[:60],
                    "kind": st("kind").lower() if st("kind").lower() in KINDS else "other",
                    "status": st("status").lower() if st("status").lower() in ("ongoing", "resolved") else "unclear",
                    "time": st("time")[:5], "address": st("address"), "place": st("place"), "city": st("city"),
                    "cross": [str(c).strip() for c in (x.get("cross") or []) if str(c).strip()][:2]})
    return out


def where_text(p: dict) -> str:
    w = p["address"] or (" & ".join(p["cross"]) if len(p["cross"]) == 2 else "") or p["place"] or (p["cross"] or [""])[0]
    if p["place"] and w != p["place"]:
        w = f'{p["place"]}, {w}'
    return ", ".join(x for x in (w, p["city"]) if x)


def pin(report: str, geo, say=lambda s: None) -> List[dict]:
    """The report's incidents with map positions where OpenStreetMap could place them (lat None where it couldn't)."""
    say("finding the places in the report…")
    places = extract_places(report)
    out = []
    for i, p in enumerate(places, 1):
        say(f"placing incident {i} of {len(places)} on the map…")
        try:
            loc = geo.locate(p) if (p["address"] or p["place"] or p["cross"]) else None
        except Exception as e:                       # one lookup failing doesn't lose the others
            log.warning("geo %s: %s", where_text(p), e)
            loc = None
        out.append({**{k: p[k] for k in ("n", "what", "kind", "status", "time")}, "where": where_text(p),
                    "lat": loc and loc["lat"], "lon": loc and loc["lon"], "how": loc and loc["how"],
                    "approx": bool(loc and loc["approx"])})
    return out


class Summarizer:
    """One summary at a time, in a thread; status() for the page to poll. The result is kept per session.
    After the report, its incidents are pinned on a map (geo: a geo.Geocoder; None leaves the map out)."""

    def __init__(self, geo=None):
        self.lock = threading.Lock()
        self.job = None
        self.geo = geo

    def status(self, session_dir: Path) -> dict:
        with self.lock:
            job = dict(self.job) if self.job else None
        last = None
        try:
            last = json.loads((session_dir / "summary.json").read_text())
        except (OSError, ValueError):
            pass
        return {"job": job if job and job["session"] == session_dir.name else None,
                "busy": bool(job and job["state"] == "running"), "last": last}

    def start(self, session_dir: Path, threads: list, minutes: int) -> bool:
        return self.start_lines(session_dir, transcript_lines(threads, time.time() - minutes * 60 if minutes else 0.0), minutes)

    def start_lines(self, session_dir: Path, lines: List[str], minutes: int, kind: str = "p25") -> bool:
        with self.lock:
            if self.job and self.job["state"] == "running":
                return False
            self.job = {"session": session_dir.name, "state": "running", "minutes": minutes, "started": time.time(),
                        "step": "starting…", "calls": len(lines)}
        threading.Thread(target=self._run, args=(session_dir, lines, minutes, kind), daemon=True).start()
        return True

    def _pins(self, out: dict):
        if self.geo is None:
            return
        try:
            out["pins"] = pin(out["text"], self.geo, self._say)
        except Exception as e:                       # the report still stands without its map
            log.warning("summary pins: %s", e)
            out["pins_error"] = str(e)[:300]

    @staticmethod
    def _save(session_dir: Path, out: dict):
        tmp = session_dir / "summary.json.tmp"
        tmp.write_text(json.dumps(out))
        tmp.replace(session_dir / "summary.json")

    def start_pins(self, session_dir: Path) -> bool:
        """Pin the incidents of the session's existing summary (one written before the map, or whose pins failed)."""
        try:
            out = json.loads((session_dir / "summary.json").read_text())
            assert isinstance(out, dict) and out.get("text")
        except (OSError, ValueError, AssertionError):
            raise FileNotFoundError("the last summary can't be read; write a new one")
        with self.lock:
            if self.job and self.job["state"] == "running":
                return False
            self.job = {"session": session_dir.name, "state": "running", "minutes": out.get("minutes"),
                        "started": time.time(), "step": "starting…", "calls": out.get("calls", 0)}

        def run():
            try:
                out.pop("pins_error", None)
                with self._model():
                    self._pins(out)
                self._save(session_dir, out)
                with self.lock:
                    self.job.update(state="error" if "pins_error" in out else "done",
                                    step=out.get("pins_error", "done"))
            except Exception as e:
                log.warning("summary pins: %s", e)
                with self.lock:
                    self.job.update(state="error", step=str(e)[:300])
        threading.Thread(target=run, daemon=True).start()
        return True

    def _say(self, s):
        with self.lock:
            self.job["step"] = s

    @contextlib.contextmanager
    def _model(self):
        """The model, for this backend alone: the two radios' backends each have a Summarizer, and two copies of the
        model don't fit in memory."""
        with open(MODEL_LOCK, "w") as f:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                self._say("waiting for another page's summary to finish…")
                fcntl.flock(f, fcntl.LOCK_EX)
            ensure_model(self._say)
            yield

    def _run(self, session_dir: Path, lines: List[str], minutes: int, kind: str = "p25"):
        t0 = time.time()
        try:
            if not lines:
                raise RuntimeError("no transcribed calls in that span")
            with self._model():
                text = summarize(lines, minutes, self._say, kind)
                out = {"made": time.time(), "minutes": minutes, "span": span_text(minutes, lines), "calls": len(lines),
                       "model": MODEL, "took_sec": round(time.time() - t0), "text": text}
                if kind == "p25":             # geo.py only knows Santa Clara County; CHP's calls are highway places
                    self._pins(out)
            out["took_sec"] = round(time.time() - t0)
            self._save(session_dir, out)
            with self.lock:
                self.job.update(state="done", step="done", took_sec=out["took_sec"])
        except Exception as e:
            log.warning("summary: %s", e)
            with self.lock:
                self.job.update(state="error", step=str(e)[:300])

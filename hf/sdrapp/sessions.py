# SPDX-License-Identifier: GPL-3.0-or-later
"""Reading voice_session.py's session files (transmissions.jsonl, transcripts.jsonl, packets.jsonl).

The pages poll these about once a second, and a session that has run for days holds tens of thousands of lines
(9.8 MB after three days of public safety). Re-parsing all of it on every poll took 0.1-0.2 s of sdrapp's event
loop each time, and the loop also reads the radio's audio: so a file is read once and then only its new lines
(the files are only ever appended to), and the merged transmission list is kept until either file grows.
Also imported by the incidents worker process (sdrapp/incidents.py build_session), which reads the files itself.
"""

import json
from pathlib import Path
from typing import Dict, List, Tuple

_LINES: Dict[Path, Tuple[int, int, list]] = {}        # path -> (inode, bytes read, records)
_MERGED: Dict[Path, Tuple[tuple, list]] = {}           # session dir -> (both files' sizes, transmissions)


def jsonl(path: Path) -> list:
    """The file's records (one JSON object per line), reading only what was appended since the last call.
    Don't change the returned list. A line still being written is left for the next call."""
    path = Path(path)
    try:
        st = path.stat()
    except OSError:
        _LINES.pop(path, None)
        return []
    ino, done, recs = _LINES.get(path, (None, 0, None))
    if recs is None or ino != st.st_ino or st.st_size < done:     # new, replaced or truncated: from the start
        ino, done, recs = st.st_ino, 0, []
    if st.st_size > done:
        with open(path, "rb") as f:
            f.seek(done)
            chunk = f.read(st.st_size - done)
        end = chunk.rfind(b"\n") + 1                              # whole lines only
        for line in chunk[:end].splitlines():
            try:
                recs.append(json.loads(line))
            except ValueError:
                pass                                              # a damaged line
        done += end
    _LINES[path] = (ino, done, recs)
    return recs


def transmissions(d: Path) -> List[dict]:
    """A session's transmissions in time order, as the pages get them; i = the order they were logged in, which is
    not the same: a long call is logged after shorter ones that began later. A later transcript
    (transcripts.jsonl) replaces a transmission's first one. Kept until either file grows: don't change it."""
    d = Path(d)
    recs, later = jsonl(d / "transmissions.jsonl"), jsonl(d / "transcripts.jsonl")
    key = (len(recs), len(later))
    got = _MERGED.get(d)
    if got and got[0] == key:
        return got[1]
    better = {r["wav"]: r for r in later}
    merged = sorted(((i, better.get(r["wav"], r)) for i, r in enumerate(recs)), key=lambda x: x[1]["t0"])
    out = [{"i": i, **{k: r.get(k) for k in ("t0", "t1", "freq_hz", "peak_db", "text", "text_atc", "kind", "band")},
            **{k: r[k] for k in ("mode", "tg", "src", "slot", "enc", "voice_sec") if k in r},      # DMR calls
            "clip": Path(r["wav"]).name} for i, r in merged]
    _MERGED[d] = (key, out)
    return out


def since(d: Path, after: int) -> List[dict]:
    """The transmissions logged after number `after` (-1: all), in time order: what a polling page hasn't seen. By
    position in time instead, a call that began before the page's newest one never reached it (Dec 2026: 26 of 31
    decoded DMR calls, and a third of the airband's)."""
    recs = transmissions(d)
    return recs if after < 0 else [] if after >= len(recs) - 1 else [r for r in recs if r["i"] > after]

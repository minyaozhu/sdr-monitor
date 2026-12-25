# SPDX-License-Identifier: GPL-3.0-or-later
"""Which tab a radio belongs to, and where its tuner goes.

The tab where something was last clicked (its spectrum, Listen, a station) owns the radio: only
that click moves the tuner. The others keep what the tuner still covers. So a move is planned (plan_centre): the owner's
need first, then as much as fits of what the other tabs are using.

voice_control.json keeps it: {"focus", "owner", "since"}. focus is what voice_session.py should aim for: a service, a window,
null (its own rotation), or "pause": someone else has the tuner, and the session records only what is in view.
"""
import json
import time
from pathlib import Path
from typing import List, Optional, Sequence, Tuple

Span = Tuple[float, float]
OWNERS = {"airband": "Airband", "safety": "Public safety", "marine": "Maritime", "aprs": "APRS", "p25": "P25", "uhf": "UHF voice",
          "explore": "Explore", "broadcast": "Broadcast Radio", "tv": "TV", "ft8": "FT8", "wspr": "WSPR", "cw": "CW", "ssb": "SSB",
          "sstv": "SSTV"}
SPIKE_HZ = 0.1e6              # the tuner's own centre spike stays this far from what is received
EDGE_HZ = 0.15e6              # kept clear at the ends of the tuner's window


class Control:
    def __init__(self, path: Path):
        self.path = Path(path)

    def read(self) -> dict:
        try:
            d = json.loads(self.path.read_text())
        except (OSError, ValueError):
            d = {}
        return {"focus": d.get("focus"), "owner": d.get("owner"), "since": d.get("since")}

    def write(self, focus: Optional[str], owner: Optional[str] = None) -> bool:
        """True if that changed anything."""
        now = self.read()
        if self.path.exists() and (now["focus"], now["owner"]) == (focus, owner):
            return False
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(self.path.name + ".tmp")
        tmp.write_text(json.dumps({"focus": focus, "owner": owner, "since": time.time()}))
        tmp.replace(self.path)
        return True


def reaches(centre: Optional[float], span: Span, window_hz: float) -> bool:
    """Does a tuner at centre, hearing window_hz either side, cover all of span?"""
    return centre is not None and centre - window_hz <= span[0] and span[1] <= centre + window_hz


def plan_centre(need: Span, others: Sequence[Span], window_hz: float, now: Optional[float], prefer: float) -> Tuple[float, List[Span]]:
    """Where to put the tuner for need, and which of others (most important first) it then covers too. It stays at now if
    that loses none of them, else goes as near prefer as they allow, its centre spike beside them rather than on them."""
    reach = window_hz - EDGE_HZ
    lo, hi, kept = need[0], need[1], []
    for a, b in others:
        if max(hi, b) - min(lo, a) <= 2 * reach:
            lo, hi = min(lo, a), max(hi, b)
            kept.append((a, b))
    first, last = hi - reach, lo + reach
    if first > last:                                      # need alone is wider than the window: its middle
        return (need[0] + need[1]) / 2, []

    def clear(c, spans):
        return all(not a - SPIKE_HZ < c < b + SPIKE_HZ for a, b in spans)
    if now is not None and clear(now, [need]) and all(reaches(now, s, window_hz) for s in [need, *kept]):
        return now, kept
    spans = [need, *kept]
    near = min(max(prefer, first), last)
    tries = [c for c in [near, *(a - SPIKE_HZ for a, _ in spans), *(b + SPIKE_HZ for _, b in spans)] if first <= c <= last]
    for wanted in (spans, [need]):
        good = [c for c in tries if clear(c, wanted)]
        if good:
            return min(good, key=lambda c: abs(c - prefer)), kept
    return near, kept

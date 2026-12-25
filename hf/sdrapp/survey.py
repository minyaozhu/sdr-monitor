# SPDX-License-Identifier: GPL-3.0-or-later
"""Keeping a survey: one of only a part of its range, or one stopped early, goes into the last one instead of replacing it."""
CELLS = ("av", "mx", "pf")


def keep(was, new):
    """What to store after `new`, given what was stored. "parts" lists the later looks laid over the survey, oldest first,
    as
    {made, range_mhz, seen_mhz (what it got to)}: their tuner stops are their own (web/bands.js surveySignals)."""
    new = {**new, "parts": []}
    if not was or not was.get("mx") or was.get("step_hz") != new["step_hz"]:
        return new
    (lo, hi), (a, b), step = was["range_mhz"], new["range_mhz"], new["step_hz"] / 1e6
    at = (a - lo) / step
    if a < lo - step / 2 or b > hi + step / 2 or abs(at - round(at)) > 0.01:      # not a part of it
        return new
    if not new["stopped"] and abs(a - lo) < step / 2 and abs(b - hi) < step / 2:
        return new
    out, at = {**was}, round(at)
    for k in CELLS:
        out[k] = list(was.get(k) or [None] * len(was["mx"]))
    seen = [i for i, v in enumerate(new["mx"]) if v is not None]
    if not seen:
        return was
    for i, v in enumerate(new["mx"]):
        if v is not None and at + i < len(out["mx"]):
            for k in CELLS:
                out[k][at + i] = (new.get(k) or {i: None})[i]
    if not any(v is not None for v in out["pf"]):       # the RX888's has none
        del out["pf"]
    c, d = round(a + seen[0] * step, 3), round(a + (seen[-1] + 1) * step, 3)
    older = [p for p in was.get("parts", []) if not (p["seen_mhz"][0] >= c and p["seen_mhz"][1] <= d)]
    out["parts"] = [*older, {"made": new["made"], "range_mhz": [a, b], "seen_mhz": [c, d]}][-20:]
    return out

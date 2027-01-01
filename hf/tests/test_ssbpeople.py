# SPDX-License-Identifier: GPL-3.0-or-later
"""hf/ssb_people.py: call signs out of speech, what is kept of the model's answer, and the counting. No model."""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ssb_people as P


@pytest.mark.parametrize("text, calls", [
    ("This is Whiskey Bravo Six X-Ray Romeo Delta, good morning", {"WB6XRD"}),
    ("N6-XDD mobile", {"N6XDD"}),
    ("Kilo, November 6, X-Ray Sierra. Over", {"KN6XS"}),
    ("November 8th, X-Ray Oscar", {"N8XO"}),
    ("on November 8th we met", set()),
    ("W 1 A W portable", {"W1AW"}),
    ("K6XDI, KE5XF", {"K6XDI", "KE5XF"}),
    ("I have 100 watts and 4.07 inches of rain", set()),
    ("Mike and Charlie went home", set()),
    ("Victor Kilo 6 Quebec Romeo Mike", {"VK6QRM"}),
])
def test_calls_in_speech(text, calls):
    assert P.calls_in(text) == calls


LINES = ["Good morning, this is Kilo 6 X-Ray Delta India.", "Hi Gary, Larry here in Reno, Nevada.", "Nice signal.", "x", "x", "x", "It rains in Denver."]


def test_only_what_the_lines_say_is_kept():
    got = P.checked({"stations": [{"call": "K6XDI/M", "name": "Gary", "place": None, "lines": [0, 1]},
                                  {"call": "W1XAB", "name": None, "place": None, "lines": [0]},                 # nobody said it
                                  {"call": None, "name": "Larry", "place": "Reno, Nevada", "lines": [1]},
                                  {"call": None, "name": "Bob", "place": None, "lines": [1]},
                                  {"call": None, "name": "Larry", "place": "Denver", "lines": [0]},              # said far from there
                                  {"call": None, "name": "Gary", "place": None, "lines": [99, "1", -1]}, "junk"],
                     "talks": [{"a": "K6XDI", "b": "Larry", "lines": [1]}, {"a": "K6XDI", "b": "W1XAB", "lines": [1]}, {"a": None, "b": "Larry"}],
                     "kind": "net", "net": "Sunrise Net"}, LINES)
    assert [(s["call"], s["name"], s["place"]) for s in got["stations"]] == [("K6XDI", "Gary", None), (None, "Larry", "Reno, Nevada"), (None, "Larry", None)]
    assert [(t["a"], t["b"]) for t in got["talks"]] == [("K6XDI", "Larry")]
    assert got["net"] is None


@pytest.mark.parametrize("text, there", [("Larry here in Reno, Nevada", True), ("my QTH is Reno", True), ("I'm north of Reno", True), ("calling from the state of Reno", True),
                                         ("when I went to Reno", False), ("driving home from Reno", False), ("Reno is nice", False)])
def test_a_place_is_where_they_are(text, there):
    assert P.is_there("Reno, Nevada", text) is there


def test_parse():
    assert P.parse('```json\n{"stations": [], "talks": []}\n```') == {"stations": [], "talks": []}
    for bad in ("no", "{", '{"stations": 3}'):
        with pytest.raises(ValueError):
            P.parse(bad)


def conv(i, khz, t0, texts, step=10):
    return {"id": f"c{i}", "freq_hz": khz * 1e3, "band": "40m", "mode": "lsb", "t0": t0, "t1": t0 + step * len(texts),
            "rows": [{"t0": t0 + step * j, "text": x} for j, x in enumerate(texts)]}


def test_sums():
    convs = [conv(0, 7200, 0, ["K6XDI this is WB6XRD", "Larry in Reno", "WB6XRD again"]),
             conv(1, 7200, 90000, ["WB6XRD", "WD6XRD", "WB6XR"]),                         # one letter off, and one cut short
             conv(2, 14250, 180000, ["WB6XRD", "N6XG"], 2000)]                          # too far apart to be together
    parts = {"c0": {"stations": [{"call": "WB6XRD", "name": "Larry", "place": "Reno", "lines": [0, 1]}, {"call": "K6XDI", "name": None, "place": None, "lines": [0]},
                                 {"call": None, "name": "Larry", "place": None, "lines": [1]}],
                    "talks": [{"a": "K6XDI", "b": "Larry", "lines": [0]}], "net": "Noon Net"},
             "c1": {"stations": [{"call": None, "name": "Larry", "place": None, "lines": [0]}], "talks": [], "net": None}}
    d = P.sums(convs, parts)
    by = {p["id"]: p for p in d["people"]}
    assert set(by) == {"WB6XRD", "K6XDI", "N6XG", "Larry@7200"}                          # a Larry without a call in it stays his own
    p = by["WB6XRD"]
    assert d["people"][0] is p and (p["name"], p["places"][0]["place"], p["also"]) == ("Larry", "Reno", ["WB6XR", "WD6XRD"])
    assert [(f["khz"], f["times"]) for f in p["freqs"]] == [(7200, 6), (14250, 1)] or p["freqs"][0]["khz"] == 7200
    assert sum(p["hours"]) == 3 and len(p["talks"]) == 3
    links = {(l["a"], l["b"]): l for l in d["links"]}
    assert links["K6XDI", "WB6XRD"]["talked"] == [0]                                     # Larry's talk is WB6XRD's
    assert ("N6XG", "WB6XRD") not in links
    assert d["nets"] == [{"khz": 7200, "name": "Noon Net", "convs": [0]}]
    json.dumps(d)


def test_long_ones_are_read_in_pieces(monkeypatch):
    monkeypatch.setattr(P, "ROOM", 60)
    c = conv(0, 7200, 0, ["x" * 20] * 3 + ["This is K6XDI"])
    asked = []

    def ask(prompt):
        asked.append(prompt)
        if len(asked) == 1:
            return "sorry"                                                              # asked once more
        i = next((l.split(":")[0] for l in prompt.splitlines() if "K6XDI" in l), None)
        return json.dumps({"stations": [{"call": "K6XDI", "lines": [int(i)]}] if i else [], "talks": []})
    got = P.kept(c, P.read(c, ask))
    assert len(asked) == 3 and got["stations"] == [{"call": "K6XDI", "name": None, "place": None, "lines": [3]}]

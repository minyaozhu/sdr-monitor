# SPDX-License-Identifier: GPL-3.0-or-later
"""hf/ssb_trial.py: who gets a receiver, what is one conversation, and what the summary model is given."""
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ssb_trial as T


def voice(khz, band="20m", mode="usb"):
    return {"dial": khz * 1e3, "mode": mode, "band": band}


def play(plan, t0, sec, voices, talk=True):
    """sec scans with these voices heard; opened receivers get ids by their kHz."""
    for t in range(int(t0), int(t0 + sec)):
        close, new = plan.step(t, voices)
        for i in close:
            plan.closed(i)
        for v in new:
            plan.opened(int(v["dial"] / 1e3), v, t)
        if talk:
            for v in voices:
                i = plan.at(v["dial"])
                if i is not None:
                    plan.open[i]["spoke"] = t


def test_a_voice_needs_several_scans_and_gets_one_receiver():
    p = T.Plan(8)
    play(p, 0, T.SURE_SCANS - 1, [voice(14250)])
    assert not p.open
    play(p, 3, 20, [voice(14250)])
    play(p, 23, 20, [voice(14250.6)])             # it wanders a little: the same one
    assert list(p.open) == [14250]


def test_a_quiet_conversation_gives_up_its_receiver_and_a_pause_does_not():
    p = T.Plan(8)
    play(p, 0, 20, [voice(14250)])
    play(p, 20, T.QUIET_SEC - 10, [])
    assert p.open
    play(p, 20 + T.QUIET_SEC - 10, 30, [])
    assert not p.open


def test_noise_that_never_speaks_is_left_alone():
    p = T.Plan(8)
    play(p, 0, T.DUD_SEC + 100, [voice(14250)], talk=False)
    assert not p.open
    play(p, T.DUD_SEC + 100, T.DUD_REST, [voice(14250)])
    assert p.open                                 # tried again later


def test_never_more_than_the_slots_and_idle_ones_give_way():
    p = T.Plan(2)
    play(p, 0, 20, [voice(14200), voice(14250)])
    play(p, 20, 20, [voice(14200), voice(14250), voice(14300)])
    assert sorted(p.open) == [14200, 14250] and p.missed == 1
    play(p, 40, T.SPARE_SEC + 10, [voice(14200), voice(14300)])
    assert sorted(p.open) == [14200, 14300] and p.missed == 0


def test_one_that_never_gives_words_gives_way_only_when_someone_waits():
    p = T.Plan(1)
    play(p, 0, 20, [voice(14200)])
    p.open[14200]["dull"] = T.DULL_CLIPS
    play(p, 20, 20, [voice(14200)])
    assert list(p.open) == [14200]
    play(p, 40, 20, [voice(14200), voice(14300)])
    assert list(p.open) == [14300]


def row(t, khz, text="hello there", mode="usb", **k):
    return {"t0": t, "t1": t + 5, "freq_hz": khz * 1e3, "mode": mode, "band": "20m", "text": text, **k}


def test_conversations_are_split_by_frequency_and_silence():
    c = T.conversations([row(0, 14250), row(5, 14300), row(60, 14250.4), row(60 + T.TALK_GAP + 100, 14250)])
    assert [(x["t0"], len(x["rows"])) for x in c] == [(0, 2), (5, 1), (760, 1)]


def test_blocks_fit_and_lose_no_words():
    rows = [row(i * 10, 14250, f"word{i} " * 20) for i in range(100)] + [row(i * 10, 14300, f"other{i}", lang="Spanish") for i in range(5)]
    b = T.blocks(T.conversations(rows), 3000)
    assert max(map(len, b)) <= 3000 and len(b) > 3
    text = "\n".join(b)
    assert all(f"word{i} " in text for i in range(100)) and "[Spanish] other4" in text


def test_an_interrupted_trial_goes_on(tmp_path):
    import json
    from types import SimpleNamespace as N
    a = lambda **k: N(slots=16, hours=24, bands="40m,20m", keep_hours=48, no_summary=True, resume=False, **k)
    t = T.Trial(a(), tmp_path)
    import numpy as np
    for s in (100, 200):
        t.keep(1, {"audio": np.zeros(100), "t0": s, "t1": s + 5, "voiced": 0.3}, 14250e3, 12000, voice(14250))
    t.began, t.ends = 90, 5000
    t.status()
    clips = [json.loads(x) for x in (tmp_path / "clips.jsonl").read_text().splitlines()]
    (tmp_path / "transcripts.jsonl").write_text(json.dumps({**clips[0], "text": "hi"}) + "\n")
    b = a()
    b.resume = True
    u = T.Trial(b, tmp_path)
    assert (u.began, u.ends, u.todo.qsize()) == (90, 5000, 1) and u.todo.get_nowait()["clip"] == clips[1]["clip"]


def test_a_translation_that_failed_comes_later(tmp_path, monkeypatch):
    import asyncio
    import json
    from types import SimpleNamespace as N
    from sdrapp import translate
    t = T.Trial(N(slots=16, hours=24, bands="40m", keep_hours=48, no_summary=True, resume=False), tmp_path)
    monkeypatch.setattr(t, "read", lambda path: {"text": "Hola amigo", "lang": "Spanish"})
    calls = []

    def to_english(text, lang):
        calls.append((text, lang))
        if len(calls) == 1:
            raise RuntimeError("a summary is being written")
        return "Hello friend"
    monkeypatch.setattr(translate, "to_english", to_english)

    async def go():
        for i in range(2):
            t.todo.put_nowait({**row(i * 10, 7200), "clip": f"{i}.wav", "rx": None})
        r = asyncio.create_task(t.reader())
        await t.todo.join()
        r.cancel()
        assert [T.foreign(x) for x in T.read_rows(tmp_path)] == [True, False] and len(t.later) == 1
        await t.late()
    asyncio.run(go())
    rows = T.read_rows(tmp_path)
    assert [(r["text"], r["orig"], r["lang"]) for r in rows] == [("Hello friend", "Hola amigo", "Spanish")] * 2 and not t.later
    assert not (tmp_path / "clips.jsonl").exists() and len((tmp_path / "translations.jsonl").read_text().splitlines()) == 1


def test_summary_without_words_needs_no_model(tmp_path):
    (tmp_path / "transcripts.jsonl").write_text('{"t0": 1, "t1": 2, "freq_hz": 14250000, "mode": "usb", "band": "20m", "text": "hi"}\n')
    assert "none with enough words" in T.write_summary(tmp_path).read_text()


@pytest.mark.skipif(not shutil.which("node"), reason="needs Node")
def test_the_finder_can_still_read_the_pages_scan():
    r = subprocess.run(["node", str(Path(T.HERE) / "ssb_finder.js"), "--check"], capture_output=True, text=True)
    assert r.stdout.strip() == "ok", r.stderr

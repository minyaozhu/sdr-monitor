# How it works

Each radio has its own `radiod` ([ka9q-radio](https://github.com/ka9q/ka9q-radio)) and its own backend, and both work at the
same time. The [detailed guide](../hf/sdrapp/README.md) covers every tab, the settings and the API.

- `web/` is the interface; Explore is the first tab. Its calls go through `sdrmon/server.py`, whose `radio_for` picks the radio's sdrapp.
- `hf/` is the RX888's backend, on port 8093. It keeps the RX888 on HF, and its voice session records
  low-band public safety, while the RX888 hears 0-64 MHz (129.6 MS/s). At 0-32 MHz (64.8 MS/s), for less CPU use, the session
  stops. Pick either in Settings; until you do, it is 0-64 in the US region and 0-32 elsewhere. The FT8, WSPR, CW and SSTV monitors run beside it.
- `vhf/` is the same backend for the B210, on port 8092: `vhf/sdrapp/vhf.py` drives its tuner. Only the files
  that differ are there; the rest are links to `hf/`. Its voice session takes airband, public safety and APRS in turn, and
  marine, P25 or UHF while their tab holds it. UHF's DMR calls are decoded to speech with dsd-fme if they aren't encrypted; encrypted calls
  are only logged, and DMR control channels aren't kept (`vhf/sdrapp/dmr.py`).
- `sdrmon/services.py` starts both, with their radiods and voice sessions, starts them again if they stop, and stops them.
- In the top bar each radio has one button, with its state; ⏸ on it pauses the radio: its radiod, backend and voice session stop, for every tab and device, to save
  power, and the other radio carries on. It stays paused through a restart of the monitor (`data/hf/paused`, `data/vhf/paused`)
  until ▶ is pressed, and is back in about 10 seconds. Meanwhile its recordings can't be opened either.
- The B210 shows about 51 MHz at once, so these ranges are each watched whole: airband 118-137 MHz, VHF-high
  150.8-162, UHF 450-470, P25 769-775. A survey step covers 48 MHz (200-1000 MHz in about 40 s, 2.7-6 GHz in about 3 minutes), and FM or airband is
  scanned without moving the tuner. A voice window can be up to about 24 MHz wide; they are in `sdrmon/services.py` (`127.5/20` is 20 MHz around 127.5).
- The SSB tab is Explore for the amateur voice bands: all of them side by side in one live spectrum and waterfall, and every
  second a list of who is talking. The page does that scan itself, on the feeds it has open (`web/ssb.js`), so it holds up no other tab's.
  A voice is shown at the nearest whole kHz, or at the half when that is clearly nearer. Two people 2 kHz apart are told apart by when they pause.
  AM is found by its carrier and named from the shortwave schedule: broadcasters share 40 m and 75 m with the amateurs.
  Its switch shows the listed HF channels of aviation, the Air Force or the Coast Guard instead, one strip each.
  Its Denoise control works on the sound you hear only (`web/denoise.js`). In the transcript below,
  other languages are translated into English by a small model in LM Studio (`hf/sdrapp/translate.py`), on this computer.
- The Explore tab puts the last survey of a range over a live view of any part of it: pick a signal to tune onto it, zoom from
  everything live to 4 kHz, and listen. On VHF and up, moving along (drag, sideways scroll, ← →) takes the B210's
  tuner with it: it jumps to a window further on before the view reaches the end of this one. A jump takes about 0.2 s. It never
  does so while TV plays or a survey runs, and it keeps the station you hear in the window as long as both fit.
  On the map at the top, the height of a click sets how much is shown: narrow at the top, wide at the bottom.
  Its view is one spectrum channel of its own (`hf/sdrapp/zoom.py`).
- Radio work is shared: each `radiod` does one big transform for its radio, and every listener, decoder and display draws on it.
  Spectrum feeds are shared too when pages ask for the same range, and a page out of sight has none; an HF page leaves the B210's off (`"vhf": false`). radiod's transform for a
  display wider than 200 Hz a point is as long as the point width makes it, and some lengths take ten times longer than their
  neighbours, so `hf/sdrapp/fftsize.py` picks a good one. `scripts/tune_fft.sh` finds the fastest plans for the big transforms.
  Its Opportunities list and the bar over the map say what each band could give (`web/bands.js`); opening one zooms to its band, and
  moves the tuner if less than half of what could show is live. It surveys the whole range, the part shown or an opened
  opportunity's band, 1 to 6 seconds at each step; a part goes into the last survey (`hf/sdrapp/survey.py`). The B210's gain is
  here too, and the controller's keys and dial tune this tab from any other; from another tab they won't move the B210's window.
- While an FM station plays in the Broadcast tab, its HD Radio programs are decoded too, if the tuner has its whole 400 kHz: buttons
  for them and the song appear beside the station, and it is marked HD from then on. HD1 plays by itself once it arrives whole, unless you pick FM. The FM is heard again whenever the digital
  signal breaks off or arrives too broken to follow (over 5% missing); the transcript is always the FM's. One process per station runs [nrsc5](https://github.com/theori-io/nrsc5) (`vhf/sdrapp/hdradio.py`, `hd_dec.py`),
  at about 15% of a core. "Check stereo, HD" looks for it on every station heard. Without `tools/nrsc5` there is simply no HD.
- DAB+ (and older DAB), 174-240 MHz, is in the Broadcast tab where the region uses it: Europe, the UK and Australia. Settings can show or
  hide it anywhere. "Scan" moves the B210 over the band, listens to every channel for some seconds and lists the stations of each
  multiplex; the list is kept (`data/vhf/dab.json`). Pressing a station plays it, with its text and pictures; these stations aren't
  transcribed. One process per multiplex (`vhf/sdrapp/dab.py`, `dab_dec.py`) runs [welle.io](https://github.com/AlbrechtL/welle.io)'s
  receiver, wrapped as a small library by `vhf/dab/`. It has been tested with generated signals only, not yet on the air.
- The TV tab's strip (`web/tvband.js`) shows channels 2-36. The 7 or 8 in the tuner's view are live; the others are dimmed,
  with the last picture taken of them and its age. Click one to watch it. A station's name shows once it has been watched.
- Recordings, transcripts, settings and logs are in `data/hf/` and `data/vhf/` (not in git). Session lists show both.
  Public-safety, UHF and SSB recordings and transcripts are deleted after 7 days, P25 recordings too; the archive below keeps the text.
- The B210 has one tuner, and the tab you last clicked in owns it: Listen, the spectrum, a station.
  Other tabs keep whatever it still covers, about 51 MHz at a time; airband, APRS, VHF-high and marine all fit together.
- There is one radiod per radio. They run as `rx888-129-radiod` and `b210-radiod`, with names of their own in multicast too, so
  that another program using ka9q-radio neither stops them nor mixes with them.

## The archive

For looking back over months. It is off until you make its folder and restart the monitor: `mkdir data/archive`. From then on
(`sdrmon/archive.py`):

- Every night after midnight the days gone by go into Parquet files, `data/archive/<kind>/date=YYYY-MM-DD/part.parquet`: `transmissions`
  (what was said, on every service), `ft8`, `ft4`, `wspr`, `cw_spots`, `cw_text`, `sstv`, `scans`, `detections`, `events` and `health`.
  If the Mac was off or asleep, it catches up. By hand: `.venv/bin/python -m sdrmon.archive`.
- `coverage` says what each radio was hearing, from when to when: the B210's window, the voice services live, the HF decoders, the gain.
  Without it "nothing heard" looks the same as "not listening". A gap means the monitor wasn't running.
- `spectrum` is all of HF every 5 minutes, averaged over 8 seconds: `db[i]` is the level in the 5 kHz from `lo_hz + i * step_hz`
  (in DuckDB, which counts from 1, `db[i + 1]`). About 1.3 GB a year. It pauses when less than 5 GB of disk is left.
- Days are local, times are UTC. Audio isn't copied: `wav` is where the recording was, under `data/`.

Transcripts can hold names, addresses and medical details: keep the folder to yourself. [DuckDB](https://duckdb.org) reads it as it is:

```sql
SELECT date, count(*) FROM read_parquet('data/archive/transmissions/*/*.parquet', hive_partitioning = true)
WHERE service = 'uhf' AND text ILIKE '%fire%' GROUP BY date ORDER BY date;
```

## Tests

They need no radio, but `setup.sh` must have been run:

```bash
.venv/bin/python -m unittest discover tests
(cd hf && ../.venv/bin/python -m pytest tests)
```

## Coming from rx888-radio

`web/`, `hf/`, `vhf/` and `patches/ka9q-radio-macos.patch` started as a copy of
[rx888-radio](https://github.com/minyaozhu/rx888-radio). To bring its history along, stop it and copy its data before the first
run: `mkdir -p data && cp -cR <rx888-radio>/rxapp_data data/hf`.

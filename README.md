# SDR_Monitor

One monitor over two radios on an Apple-silicon Mac:

| Radio | Covers | Owned by |
|---|---|---|
| RX888 MkII | 0-64 MHz | this project: `hf/`, rx888-radio's backend, with its own `radiod` |
| USRP B210 | everything above 64 MHz | this project: a copy of sdrapp (`vhf/`) with its own `radiod`, through SoapySDR and SoapyUHD |

## Status (23 Dec 2026)

- Works: the pinned builds, and a second radiod running beside sdrapp (tested with simulated input at 8 MS/s).
- Works: the B210 through radiod, receive only. 56 MS/s over USB 3, its highest rate (about 51 MHz shown at once, for about
  1.2 CPU cores). Not tested: long runs, transmitting, both channels together.
- The board is OpenSourceSDRLab's B210 Kintex-7 (XC7K325T), not an Ettus one. It needs its maker's FPGA image, which
  `setup.sh` fetches; Ettus's fails with `fx3 is in state 5`. https://github.com/OpenSourceSDRLab/B210-Kintex-7
  Known fault in that image: the two channels are swapped when used together (issue 2 there).
- The antenna appears to be on the port marked RX2 (`channel = 1` in `radiod/b210.conf`).
- Works: all of rx888-radio's tabs, each range on the radio that covers it, plus one tab with both radios live at once.

## Use

```bash
./setup.sh                          # once: fetches and builds everything at pinned versions
./run.sh                            # then open http://127.0.0.1:8091. Ctrl-C stops both radios
```

It needs nothing from a separate [rx888-radio](https://github.com/minyaozhu/rx888-radio), whose code it started from. Only
one program can use the RX888: if rx888-radio runs too, HF waits here until it is stopped. To bring its history along,
stop it and copy its data before the first run: `mkdir -p data && cp -cR <rx888-radio>/rxapp_data data/hf`.

Ranges below 64 MHz use the RX888, everything above it the B210, and both work at the same time:

| Tab | RX888 | B210 |
|---|---|---|
| RX888 + B210 | HF panels | VHF / UHF panels |
| Broadcast | AM, shortwave | FM |
| SSB, HF Weak Signal, SSTV | all | |
| Airband, P25 700, Survey (UHF, L-band), TV, UHF voice, APRS, Maritime | | all |
| Public safety | Low band | VHF-high (the BAND buttons pick which is shown) |

How it fits together:

- `web/` is rx888-radio's interface at its commit 2533c99, with small changes (compare with that commit); `web/both/`
  is the first tab. Its calls go through `sdrmon/server.py`, whose `radio_for` picks the radio's sdrapp.
- `hf/` is rx888-radio's backend at the same commit, on port 8093. It keeps the RX888 on HF, and its voice session records
  low-band public safety. The FT8, WSPR, CW and SSTV monitors run beside it.
- `vhf/` is the same backend changed for the B210, on port 8092: `vhf/sdrapp/vhf.py` replaces its tuner. Only the files
  that differ are there; the rest are links to `hf/`. Its voice session takes airband, public safety and APRS in turn, and
  marine, P25 or UHF while their tab holds it.
- `sdrmon/services.py` starts both, with their radiods and voice sessions, starts them again if they stop, and stops them.
- The B210 shows about 51 MHz at once, so these ranges are each watched whole: airband 118-137 MHz, VHF-high
  150.8-162, UHF 450-470, P25 769-775. A survey step covers 48 MHz (200-1000 MHz in about 40 s), and FM or airband is
  scanned without moving the tuner. A voice window can be up to about 24 MHz wide; they are in `sdrmon/services.py` (`127.5/20` is 20 MHz around 127.5).
- The TV tab's strip (`web/tvband.js`) shows channels 2-36. The 7 or 8 in the tuner's view are live; the others are dimmed,
  with the last picture taken of them and its age. Click one to watch it. A station's name shows once it has been watched.
- Recordings, transcripts, settings and logs are in `data/hf/` and `data/vhf/` (not in git). Session lists show both.
- The B210 has one tuner. Tuning it by hand on the first tab, FM, TV and the surveys pause its voice session; the button
  on that tab, or "Resume rotation", starts it again.

It all listens on this Mac only.

Tests that need no radio: `.venv/bin/python -m unittest discover tests`, and in `hf/`: `../.venv/bin/python -m pytest tests`

For setting up and checking the B210 on its own (stop `run.sh` first, there is one B210):

```bash
scripts/run_radiod.sh b210          # or: simulated
.venv/bin/python scripts/check_radiod.py b210-status.local 105.7 wfm      # in another terminal
.venv/bin/python scripts/check_radiod.py sdrmon-sim-status.local 1.0 am   # for the simulated one
```

## Notes

- One radiod per radio. They run as `rx888-129-radiod` and `b210-radiod`, with multicast names of their own, because a
  separate rx888-radio stops every process called `ka9q-radio/src/radiod`.
- Don't run `b2xx_fx3_utils -U` (resets all USB, the RX888 included) or `-B` / `-u` (write the B210's EEPROM).
  `-v 0x2500 -p 0x0020 -D` restarts only the B210.
- After its firmware loads, the B210 reconnects as a new USB device, which macOS can take a while to attach.

GPL-3.0-or-later; `web/`, `hf/`, `vhf/` and `patches/ka9q-radio-macos.patch` come from rx888-radio.

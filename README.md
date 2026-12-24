# SDR_Monitor

One monitor over two radios on an Apple-silicon Mac:

| Radio | Covers | Owned by |
|---|---|---|
| RX-888 MkII | 0-64 MHz | [rx888-radio](https://github.com/minyaozhu/rx888-radio) (rxapp, http://127.0.0.1:8090); this project uses its API |
| USRP B210 | everything above 64 MHz | this project: a copy of rxapp (`vhf/`) with its own `radiod`, through SoapySDR and SoapyUHD |

## Status (23 Dec 2026)

- Works: the pinned builds, and a second radiod running beside rxapp (tested with simulated input at 8 MS/s).
- Works: the B210 through radiod, receive only. 56 MS/s over USB 3, its highest rate (about 51 MHz shown at once, for about
  1.2 CPU cores). Not tested: long runs, transmitting, both channels together.
- The board is OpenSourceSDRLab's B210 Kintex-7 (XC7K325T), not an Ettus one. It needs its maker's FPGA image, which
  `setup.sh` fetches; Ettus's fails with `fx3 is in state 5`. https://github.com/OpenSourceSDRLab/B210-Kintex-7
  Known fault in that image: the two channels are swapped when used together (issue 2 there).
- The antenna appears to be on the port marked RX2 (`channel = 1` in `radiod/b210.conf`).
- Works: all of rx888-radio's tabs, each range on the radio that covers it, plus one tab with both radios live at once.

## Use

```bash
./run.sh                            # then open http://127.0.0.1:8091 (the RX888 parts need rxapp running)
```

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
  is the first tab. Its calls go through `sdrmon/server.py`, whose `radio_for` picks the radio's rxapp.
- The RX888's is rx888-radio itself on port 8090: **the HF tabs control the same receiver, settings and recordings as
  http://127.0.0.1:8090**. Its own voice session can still take the RX888 to VHF; while it does, the RX888 parts here
  stop. "Switch receiver here" in an HF tab brings it back to HF.
- `vhf/` is rx888-radio's backend at the same commit, on port 8092, changed for the B210: `vhf/rxapp/vhf.py` replaces
  its tuner. `sdrmon/services.py` starts and stops it, the B210's radiod and its voice session, which takes airband,
  public safety and APRS in turn, and marine, P25 or UHF while their tab holds it. They use rx888-radio's Python and
  tools from `../RX888` (or `RX888_DIR`).
- rx888-radio's tuner shows 8.4 MHz, the B210 about 51, so ranges split there are whole here: airband 118-137 MHz, VHF-high
  150.8-162, UHF 450-470, P25 769-775. A survey step covers 48 MHz (200-1000 MHz in about 40 s), and FM or airband is
  scanned without moving the tuner. The windows are in `sdrmon/services.py` (`127.5/20` is 20 MHz around 127.5).
- Recordings, transcripts and logs from the B210 are in `data/vhf/` (not in git). Session lists also show rx888-radio's
  older sessions.
- The B210 has one tuner. Tuning it by hand on the first tab, FM, TV and the surveys pause its voice session; the button
  on that tab, or "Resume rotation", starts it again.

It all listens on this Mac only.

Tests that need no radio: `.venv/bin/python -m unittest discover tests`

For setting up and checking the B210 on its own (stop `run.sh` first, there is one B210):

```bash
./setup.sh                          # fetch and build everything at the versions in tools/versions.txt
scripts/run_radiod.sh b210          # or: simulated
.venv/bin/python scripts/check_radiod.py b210-status.local 105.7 wfm      # in another terminal
.venv/bin/python scripts/check_radiod.py sdrmon-sim-status.local 1.0 am   # for the simulated one
```

## Notes

- Never start a second radiod on the RX-888: rx888-radio owns it. Multicast group names here must differ from its, and
  the B210's radiod runs as `b210-radiod`, because rx888-radio stops every process called `ka9q-radio/src/radiod`.
- Don't run `b2xx_fx3_utils -U` (resets all USB, the RX-888 included) or `-B` / `-u` (write the B210's EEPROM).
  `-v 0x2500 -p 0x0020 -D` restarts only the B210.
- After its firmware loads, the B210 reconnects as a new USB device, which macOS can take a while to attach.

GPL-3.0-or-later; `web/`, `vhf/` and `patches/ka9q-radio-macos.patch` come from rx888-radio.

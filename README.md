# SDR_Monitor

One monitor for 100 kHz to 6 GHz on an Apple-silicon Mac. Two radios split the range at 64 MHz and work at the same time:

| Radio | Covers | Run by |
|---|---|---|
| RX888 MkII | 100 kHz - 64 MHz, all of it at once | `hf/`, with its own `radiod` |
| USRP B210 | 64 MHz - 6 GHz, about 51 MHz at a time | `vhf/`, with its own `radiod`, through SoapySDR and SoapyUHD |

The B210's chip is rated from 70 MHz; its wide view covers 64-70 MHz too.

That is the tuning range. What you can hear in it depends on the antenna: no single one covers it all.

## Screenshots

**Explore**: the last survey of a range, a live view of part of it, and TV in the corner.

![Explore tab: survey map, live spectrum and waterfall around TV channel 36, and a small TV window](docs/screenshots/explore.jpg)

**Broadcast**: the whole FM band live, with station names and a transcript.

![Broadcast tab: the FM band with named stations, a waterfall and a transcript](docs/screenshots/broadcast.jpg)

**SSB**: all the amateur voice bands side by side.

![SSB tab: nine amateur bands side by side in one spectrum and waterfall](docs/screenshots/ssb.jpg)

**TV**: over-the-air channels 2-36, and the one being watched.

![TV tab: the TV band strip, one channel's spectrum and the list of stations](docs/screenshots/tv.jpg)

TV pictures and transcript text are blurred here on purpose.

## Status (23 Dec 2026)

- Works: the pinned builds, and both radios at once, each with its own radiod.
- Works: the B210 through radiod, receive only. 56 MS/s over USB 3, its highest rate (about 51 MHz shown at once, for about
  1.2 CPU cores). Not tested: long runs, transmitting, both channels together.
- The board is OpenSourceSDRLab's B210 Kintex-7 (XC7K325T), not an Ettus one. It needs its maker's FPGA image, which
  `setup.sh` fetches; Ettus's fails with `fx3 is in state 5`. https://github.com/OpenSourceSDRLab/B210-Kintex-7
  Known fault in that image: the two channels are swapped when used together (issue 2 there).
- The antenna appears to be on the port marked RX2 (`channel = 1` in `radiod/b210.conf`).
- Works: every tab, each range on the radio that covers it, and one tab with both radios live at once.

## Use

```bash
./setup.sh                          # once: fetches and builds everything at pinned versions
./run.sh                            # then open http://127.0.0.1:8091. Ctrl-C stops both radios
```

**A genuine Ettus B210, or another clone?** `setup.sh` always installs the FPGA image for OpenSourceSDRLab's Kintex-7
board, which isn't made for yours. After it, replace `firmware/uhd-images/usrp_b210_fpga.bin` with your board's own image
(for an Ettus board, the one `uhd_images_downloader` fetches). `setup.sh` puts the Kintex-7 image back each time it runs.
Only the Kintex-7 board has been tested.

From your other devices, over [Tailscale](https://tailscale.com) (its HTTPS must be on for your account):

```bash
(cd hf && ../.venv/bin/python -m sdrapp.auth set-password)            # once; one password for both radios
tailscale serve --bg 8091                                             # your own devices only, not the internet
```

Then open the address it prints and sign in; it lasts 30 days on each device, or until you open `/logout` there. On this
Mac no password is asked. To open it in any browser, without Tailscale on that device, use `tailscale funnel --bg 8091`
instead: the sign-in page is then on the public internet, so use a strong password. `tailscale funnel --https=443 off`
ends either. The sign-in is checked in `sdrmon/login.py`, and again by each sdrapp.

Only one program can use a radio. If another one has the RX888, HF waits here until that program is stopped.

Ranges below 64 MHz use the RX888, everything above it the B210, and both work at the same time:

| Tab | RX888 | B210 |
|---|---|---|
| Explore | 0.1-64 MHz | 64 MHz to 6 GHz, in five ranges |
| Broadcast | AM, shortwave | FM |
| SSB, HF Weak Signal, SSTV | all | |
| Airband, P25 700 MHz, TV, UHF voice, APRS, Maritime | | all |
| Public safety | Low band | VHF-high (the BAND buttons pick which is shown) |

How it fits together:

- `web/` is the interface; Explore is the first tab. Its calls go through `sdrmon/server.py`, whose `radio_for` picks the radio's sdrapp.
- `hf/` is the RX888's backend, on port 8093. It keeps the RX888 on HF, and its voice session records
  low-band public safety. The FT8, WSPR, CW and SSTV monitors run beside it.
- `vhf/` is the same backend for the B210, on port 8092: `vhf/sdrapp/vhf.py` drives its tuner. Only the files
  that differ are there; the rest are links to `hf/`. Its voice session takes airband, public safety and APRS in turn, and
  marine, P25 or UHF while their tab holds it. UHF's DMR calls are decoded to speech with dsd-fme if they aren't encrypted; encrypted calls
  are only logged, and DMR control channels aren't kept (`vhf/sdrapp/dmr.py`).
- `sdrmon/services.py` starts both, with their radiods and voice sessions, starts them again if they stop, and stops them.
- The B210 shows about 51 MHz at once, so these ranges are each watched whole: airband 118-137 MHz, VHF-high
  150.8-162, UHF 450-470, P25 769-775. A survey step covers 48 MHz (200-1000 MHz in about 40 s, 2.7-6 GHz in about 3 minutes), and FM or airband is
  scanned without moving the tuner. A voice window can be up to about 24 MHz wide; they are in `sdrmon/services.py` (`127.5/20` is 20 MHz around 127.5).
- The SSB tab is Explore for the amateur voice bands: all of them side by side in one live spectrum and waterfall, and every
  2 seconds a list of who is talking. The page does that scan itself, on the feeds it has open (`web/ssb.js`), so it holds up no other tab's.
  Its switch shows the listed HF channels of aviation, the Air Force or the Coast Guard instead, one strip each.
  Its Denoise control works on the sound you hear only (`web/denoise.js`). In the transcript below,
  other languages are translated into English by a small model in LM Studio (`hf/sdrapp/translate.py`), on this computer.
- The Explore tab puts the last survey of a range over a live view of any part of it: pick a signal to tune onto it, zoom from
  everything live to 4 kHz, and listen. Looking around never moves the B210's tuner; tuning outside its window, or surveying, does.
  Its view is one spectrum channel of its own (`hf/sdrapp/zoom.py`).
  Its Opportunities list and the bar over the map say what each band could give (`web/bands.js`); opening one zooms to its band, and
  moves the tuner if less than half of what could show is live. It surveys the whole range, the part shown or an opened
  opportunity's band, 1 to 6 seconds at each step; a part goes into the last survey (`hf/sdrapp/survey.py`). The B210's gain is
  here too, and the controller's keys and dial tune this tab from any other; from another tab they won't move the B210's window.
- The TV tab's strip (`web/tvband.js`) shows channels 2-36. The 7 or 8 in the tuner's view are live; the others are dimmed,
  with the last picture taken of them and its age. Click one to watch it. A station's name shows once it has been watched.
- Recordings, transcripts, settings and logs are in `data/hf/` and `data/vhf/` (not in git). Session lists show both.
- The B210 has one tuner, and the tab you last clicked in owns it: Listen, the spectrum, a station.
  Other tabs keep whatever it still covers, about 51 MHz at a time; airband, APRS, VHF-high and marine all fit together.

It all listens on this Mac only.

Tests that need no radio: `.venv/bin/python -m unittest discover tests`, and in `hf/`: `../.venv/bin/python -m pytest tests`

For setting up and checking the B210 on its own (stop `run.sh` first, there is one B210):

```bash
scripts/run_radiod.sh b210          # or: simulated
.venv/bin/python scripts/check_radiod.py b210-status.local 105.7 wfm      # in another terminal
.venv/bin/python scripts/check_radiod.py sdrmon-sim-status.local 1.0 am   # for the simulated one
```

## Notes

- One radiod per radio. They run as `rx888-129-radiod` and `b210-radiod`, with names of their own in multicast too, so
  that another program using ka9q-radio neither stops them nor mixes with them.
- Don't run `b2xx_fx3_utils -U` (resets all USB, the RX888 included) or `-B` / `-u` (write the B210's EEPROM).
  `-v 0x2500 -p 0x0020 -D` restarts only the B210.
- After its firmware loads, the B210 reconnects as a new USB device, which macOS can take a while to attach.

## Origin

`web/`, `hf/`, `vhf/` and `patches/ka9q-radio-macos.patch` started as a copy of
[rx888-radio](https://github.com/minyaozhu/rx888-radio) at its commit 2533c99. Nothing from it is needed to install or run
this. To bring its history along, stop it and copy its data before the first run:
`mkdir -p data && cp -cR <rx888-radio>/rxapp_data data/hf`.

GPL-3.0-or-later.

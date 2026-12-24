# SDR_Monitor

One monitor over two radios on an Apple-silicon Mac:

| Radio | Covers | Owned by |
|---|---|---|
| RX-888 MkII | HF, 0-64 MHz | [rx888-radio](https://github.com/minyaozhu/rx888-radio) (rxapp, http://127.0.0.1:8090); this project uses its API |
| USRP B210 | 70 MHz-6 GHz | this project's own `radiod`, through SoapySDR and SoapyUHD |

## Status (23 Dec 2026)

- Works: the pinned builds, and a second radiod running beside rxapp (tested with simulated input at 8 MS/s).
- Works: the B210 through radiod, receive only. 24 MS/s over USB 3 (about 22 MHz shown at once); 30.72 MS/s also ran
  cleanly for 10 s. Not tested: long runs, transmitting, both channels together.
- The board is OpenSourceSDRLab's B210 Kintex-7 (XC7K325T), not an Ettus one. It needs its maker's FPGA image, which
  `setup.sh` fetches; Ettus's fails with `fx3 is in state 5`. https://github.com/OpenSourceSDRLab/B210-Kintex-7
  Known fault in that image: the two channels are swapped when used together (issue 2 there).
- The antenna appears to be on the port marked RX2 (`channel = 1` in `radiod/b210.conf`).
- Works: the combined page. Both radios live at once, click to listen on either. No scanning or recording yet.

## Use

```bash
./run.sh                            # then open http://127.0.0.1:8091 (rxapp must be running for the RX888)
```

The page is a copy of rx888-radio's Radio tab (commit 2533c99) with small changes: `web/`. The server (`sdrmon/`)
answers the calls that page makes, with the RX888 as its "HF" input and the B210 as its "VHF" one. The B210 has one
tuner: panels inside its window are live, others keep their last picture until you click in them. In rxapp this only
adds a panel feed and listening channels labelled `SDR_Monitor`; it never changes the RX888's input, gain, coverage or
voice session, so those controls are not on this page. It listens on this Mac only.

Tests that need no radio: `.venv/bin/python -m unittest discover tests`

For setting up and checking the B210 on its own (stop `run.sh` first, there is one B210):

```bash
./setup.sh                          # fetch and build everything at the versions in tools/versions.txt
scripts/run_radiod.sh b210          # or: simulated
.venv/bin/python scripts/check_radiod.py b210-status.local 105.7 wfm      # in another terminal
.venv/bin/python scripts/check_radiod.py sdrmon-sim-status.local 1.0 am   # for the simulated one
```

## Notes

- Never start a second radiod on the RX-888: rx888-radio owns it. Multicast group names here must differ from its.
- Don't run `b2xx_fx3_utils -U` (resets all USB, the RX-888 included) or `-B` / `-u` (write the B210's EEPROM).
  `-v 0x2500 -p 0x0020 -D` restarts only the B210.
- After its firmware loads, the B210 reconnects as a new USB device, which macOS can take a while to attach.

GPL-3.0-or-later; `web/`, `sdrmon/addr.py`, `sdrmon/rtp.py` and the ka9q-radio patch come from rx888-radio.

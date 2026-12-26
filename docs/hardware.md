# Hardware

| Radio | Covers | Run by |
|---|---|---|
| RX888 MkII | 100 kHz - 64 MHz, all of it at once | `hf/`, with its own `radiod` |
| USRP B210 | 64 MHz - 6 GHz, about 51 MHz at a time | `vhf/`, with its own `radiod`, through SoapySDR and SoapyUHD |

The B210's chip is rated from 70 MHz; its wide view covers 64-70 MHz too. That is the tuning range: what you can hear in it
depends on the antenna.

Only one program can use a radio. If another one has the RX888, HF waits until that program is stopped.

## The B210 this was built with

- It is OpenSourceSDRLab's B210 Kintex-7 (XC7K325T), not an Ettus one. It needs its maker's FPGA image, which
  `setup.sh` fetches; Ettus's fails with `fx3 is in state 5`. https://github.com/OpenSourceSDRLab/B210-Kintex-7
- Known fault in that image: the two channels are swapped when used together (issue 2 there).
- The antenna appears to be on the port marked RX2 (`channel = 1` in `radiod/b210.conf`).
- It only receives, at 56 MS/s over USB 3, its highest rate: about 51 MHz shown at once, for about 1.2 CPU cores.
- Not tested: transmitting, and both channels together.

## Another B210

`setup.sh` always installs the FPGA image for OpenSourceSDRLab's Kintex-7 board. On a genuine Ettus B210 or another clone,
replace `firmware/uhd-images/usrp_b210_fpga.bin` afterwards with your board's own image (for an Ettus board, the one
`uhd_images_downloader` fetches). `setup.sh` puts the Kintex-7 image back each time it runs. Only the Kintex-7 board has been
tested.

## If a radio doesn't show up

- After its firmware loads, the B210 reconnects as a new USB device, which macOS can take a while to attach.
- `b2xx_fx3_utils -v 0x2500 -p 0x0020 -D` restarts only the B210.
- Don't run `b2xx_fx3_utils -U` (resets all USB, the RX888 included) or `-B` / `-u` (write the B210's EEPROM).
- If a radio often drops off USB, try another cable or port.
- The logs are `data/hf/radiod.log` and `data/vhf/radiod.log`.

## Checking the B210 on its own

Stop `run.sh` first: there is one B210.

```bash
scripts/run_radiod.sh b210          # or: simulated
.venv/bin/python scripts/check_radiod.py b210-status.local 105.7 wfm      # in another terminal
.venv/bin/python scripts/check_radiod.py sdrmon-sim-status.local 1.0 am   # for the simulated one
```

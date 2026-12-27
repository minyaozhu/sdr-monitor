# SDR Monitor

**Hear and see what's on the air around you, in your browser.** Ham voice, aircraft, ships, public safety, FM radio and
TV, from 100 kHz to 6 GHz, with transcripts written on your own Mac.

![The SSB tab: all the ham voice bands, then a click on 40 m, then a click on a voice to listen to it](docs/screenshots/ssb.gif)

*Nine ham bands on one screen. The page finds who is talking; click a name to listen.*

It drives two software-defined radios (SDRs) at once: an RX888 MkII below 64 MHz and a USRP B210 above. It only receives.

> **Before you start:** it needs an Apple-silicon Mac and is made for these two radios. It is new, and has been tested on one
> setup. See [What you need](#what-you-need).

## What you can do

- **Find voices without hunting.** The ham voice bands are scanned every second, and each voice found gets a name to click.
- **Read what was said.** Calls are transcribed on your Mac. Other languages on the ham bands can be translated into English.
- **Follow aircraft and ships.** Airband and marine radio play beside live maps of aircraft and ships.
- **Hear public safety and business radio.** FM, P25 and DMR, with a written summary of the last few hours if you want one.
  Encrypted calls are only logged.
- **Decode digital signals.** FT8, FT4, WSPR, CW, SSTV pictures, ships' AIS and aircraft's ADS-B.
- **Listen to FM in stereo and watch TV.** FM, AM and shortwave stations are named; TV is over-the-air ATSC 1.0.
- **Explore everything else.** Survey a range, zoom from tens of MHz down to 4 kHz, and tune to anything you see.

## Screenshots

**SSB**: all the amateur voice bands side by side, with the voices on them named.

![SSB tab: nine amateur bands side by side in one spectrum and waterfall](docs/screenshots/ssb.jpg)

**Explore**: the last survey of a range, a live view of part of it, and TV in the corner.

![Explore tab: survey map, live spectrum and waterfall around TV channel 36, and a small TV window](docs/screenshots/explore.jpg)

**Airband**: every channel from 118 to 137 MHz, beside the planes overhead.

![Airband tab: the airband spectrum with channels named, a map of aircraft around San Francisco Bay, and a transcript](docs/screenshots/airband.jpg)

**Public safety**: calls grouped into incidents and put on the map.

![Public safety tab: the low band spectrum, a map of incidents by type, the transcript and the list of incidents](docs/screenshots/safety.jpg)

**HF Weak Signal**: every FT8 band at once, decoded and on the map.

![HF Weak Signal tab: a world map of stations heard on FT8, eleven bands in one spectrum, and the decoded messages](docs/screenshots/ft8.jpg)

**Broadcast**: the whole FM band live, with station names and a transcript.

![Broadcast tab: the FM band with named stations, a waterfall and a transcript](docs/screenshots/broadcast.jpg)

**TV**: over-the-air channels 2-36, and the one being watched.

![TV tab: the TV band strip, one channel's spectrum and the list of stations](docs/screenshots/tv.jpg)

TV pictures, transcripts and incident places are hidden here on purpose.

## What you need

| | |
|---|---|
| **Computer** | A Mac with Apple silicon and [Homebrew](https://brew.sh). Tested on macOS 27. Intel Macs, Linux and Windows aren't supported |
| **RX888 MkII** | For 100 kHz to 64 MHz, all of it at once, or to 32 MHz for less CPU use: the default outside the US |
| **USRP B210** | For 64 MHz to 6 GHz, about 51 MHz at a time. Only OpenSourceSDRLab's Kintex-7 version has been tested; [an Ettus board or another clone needs one extra step](docs/hardware.md#another-b210) |
| **Antennas** | They decide what you hear, and no single one covers it all. Aircraft and ships need a clear line of sight |
| **Disk** | About 3 GB for the program and its speech model, plus the Homebrew packages and your recordings |
| **Optional** | [LM Studio](https://lmstudio.ai) for the summaries and translations. The summary model needs about 32 GB of memory |

**Only one of the radios?** Each has its own backend, so the tabs of the radio you have work while the other one is
reported missing. Both cases have been tested. A radio you plug in later starts by itself.

| Tab | RX888 | B210 |
|---|---|---|
| SSB, SSTV, HF Weak Signal | all | |
| Explore | below 64 MHz | above 64 MHz |
| Broadcast | AM, shortwave | FM, HD Radio, DAB+ (new, not yet tried on the air) |
| Public safety | low band (0-64 MHz range only) | VHF-high, Maritime |
| Airband, UHF voice, P25, TV | | all |

**Outside the US?** Band plans follow the region you pick in Settings. Some names and maps are still made for the San Francisco
Bay Area: the airports, public-safety channels, P25 system and station list. TV works only where ATSC 1.0 is used.

## Quick start

```bash
git clone https://github.com/minyaozhu/sdr-monitor.git
cd sdr-monitor
./setup.sh
```

This installs what is missing from Homebrew, builds the radio programs from source and runs the tests. No radio is needed yet.
The building and testing take about two minutes on a recent Mac; the first Homebrew installs add to that.
`./setup.sh --no-tv` leaves out the TV tab and its large packages.
Optional, once, for less CPU use: `scripts/tune_fft.sh` (about 25 minutes), then restart the monitor.

Then plug in the radios, both on USB 3, and start it:

```bash
./run.sh
```

Open **http://127.0.0.1:8091** and click **SSB** or **Broadcast**. The line at the top right says when the radios are ready.
The first transcript takes longer, because the speech model (about 1.6 GB) is downloaded then. Ctrl-C stops everything.

If a radio doesn't show up, see [Hardware](docs/hardware.md#if-a-radio-doesnt-show-up).

## Privacy

Only this Mac can open it, unless you [let your other devices in](docs/remote-access.md). Recordings, transcripts and
summaries are made and kept on your Mac. These things do use the internet:

- map pictures, and some map and video code the pages load
- aircraft positions from adsb.fi, which you can turn off on the Airband tab (then only aircraft your own radio heard show)
- places named in P25 summaries, looked up with OpenStreetMap

## The law

You are responsible for how you use it. The rules on listening differ by country and state, and repeating, publishing or acting
on what you hear is often restricted, public safety above all. Transcripts and summaries are automatic and can be wrong. Don't
use them for navigation or safety.

## More

- [Hardware](docs/hardware.md): B210 boards, checking the radios, known faults
- [Remote access](docs/remote-access.md): using it from your phone or another computer
- [How it works](docs/how-it-works.md): the parts, and how the tabs share the radios
- [Detailed guide](hf/sdrapp/README.md): every tab, the settings and the API

Questions and ideas are welcome in [Discussions](https://github.com/minyaozhu/sdr-monitor/discussions), and bugs in
[Issues](https://github.com/minyaozhu/sdr-monitor/issues). Please say which Mac, macOS version and radios you have.

## Credits

Built on [ka9q-radio](https://github.com/ka9q/ka9q-radio), with [ft8_lib](https://github.com/kgoba/ft8_lib),
[WSJT-X](https://github.com/WSJTX/wsjtx)'s WSPR decoder, [dsd-fme](https://github.com/lwvmobile/dsd-fme),
[mbelib](https://github.com/szechyjs/mbelib), [AIS-catcher](https://github.com/jvde-github/AIS-catcher),
[multimon-ng](https://github.com/EliasOenal/multimon-ng), [nrsc5](https://github.com/theori-io/nrsc5), [welle.io](https://github.com/AlbrechtL/welle.io), [SoapyUHD](https://github.com/pothosware/SoapyUHD),
[GNU Radio](https://www.gnuradio.org), Whisper, and maps from [OpenStreetMap](https://www.openstreetmap.org/copyright).

## Origin

`web/`, `hf/`, `vhf/` and `patches/ka9q-radio-macos.patch` started as a copy of
[rx888-radio](https://github.com/minyaozhu/rx888-radio) at its commit 2533c99. Nothing from it is needed to install or run
this. If you used it, you can [bring its history along](docs/how-it-works.md#coming-from-rx888-radio).

License: [GPL-3.0-or-later](LICENSE).

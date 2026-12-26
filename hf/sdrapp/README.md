# sdrapp

The backend of SDR_Monitor: a browser SDR and monitoring app built on ka9q-radio's `radiod`. It runs twice, once per
radio, and this guide covers both:

| Copy | Radio | Range | Port | Data | radiod settings |
|---|---|---|---|---|---|
| `hf/` | RX888 | 0–64 MHz, all of it at once | 8093 | `data/hf/` | `radiod/rx888-129.conf`, `rx888-64.conf` |
| `vhf/` | USRP B210 | everything above 64 MHz, about 51 MHz at a time | 8092 | `data/vhf/` | `radiod/b210.conf` |

```
RX888 ─USB─▶ radiod ─multicast (loopback)─▶ sdrapp in hf/  ─┐
                                                            ├─▶ sdrmon (port 8091) ──HTTP/WebSocket──▶ browser
B210  ─USB─▶ radiod ─multicast (loopback)─▶ sdrapp in vhf/ ─┘
```

Each `radiod` owns its radio and demodulates any number of channels at once; that sdrapp is its only client. Both radios
work at the same time. The code is one program: `vhf/sdrapp/` has only the files that differ for the B210, and links to
`hf/sdrapp/` for the rest. (Where it came
from: [Origin](../../README.md#origin).)

## Run

`./run.sh` in the project's folder starts the monitor, which starts both sdrapps with their radiods and voice sessions
(`sdrmon/services.py`), starts them again if they stop, and stops them with itself. Open http://127.0.0.1:8091.

Only one of each sdrapp runs at a time (a lock, `sdrapp.lock` in its data folder; a second one waits up to 30 s for the
first to exit, then gives up), and stopping it takes at most ~5 s even with pages connected. Only one program can use a
radio, so stop the monitor before using SDR++ or another program with either of them.

### Region

It started as a San Francisco Bay Area receiver. The frequencies that depend on where you are follow a
**region** setting (`sdrapp/region.py`): the three ITU / IARU regions, and the countries whose values differ most
from their region's. `us` is the default. Pick it in
**⚙ Settings** in the top bar (with the *Home* locator), or set `"region": "iaru1"` in `settings.json` (`data/hf/` and `data/vhf/`),
or `SDRAPP_REGION=iaru1` (wins over both; the panel then shows the region greyed out). It is read when sdrapp and
`voice_session.py` start, so restart both after a change: the panel says so until then. `GET /api/region` says
what is in use and what the next start will pick (`next`, `restart`); `POST /api/region {"region", "qth"}` sets
either. A new locator shows on the maps when a page reloads; one that moves the ADS-B area also needs a restart.

| | `us` | `iaru1` |
|---|---|---|
| APRS | 144.390 MHz | 144.800 MHz |
| 2 m / 70 cm (Listen presets; the 2 m band scan) | 144–148 / 420–450 MHz | 144–146 / 430–440 MHz |
| Personal radio (Listen preset) | FRS / GMRS 462–468 MHz | PMR446 446.0–446.2 MHz |
| Weather radio | NOAA 162.400–162.550 (marine window, `wx` scan) | none |
| Airband channel raster | 25 kHz | 8.33 kHz (25 kHz channels are on it too) |
| AM broadcast | 530–1700 kHz, 10 kHz | 531–1602 kHz, 9 kHz |
| FM broadcast | 88.1–107.9 MHz, 200 kHz | 87.5–108.0 MHz, 100 kHz |
| Amateur phone segments (SSB scan, click-to-tune sideband) | US band plan | IARU Region 1 band plan (80 m to 3.8, 40 m 7.053–7.2 MHz) |
| 60 m | the five US channels (SSB list) | 5351.5–5366.5 kHz (WRC-15), searched as a band on the SSB page; WSPR dial 5.3647 MHz |
| SSTV calling | 80 m 3.845, 40 m 7.171 MHz | 80 m 3.735, 40 m 7.165 MHz |
| TV | ATSC 1.0 | not available: DVB-T / DVB-T2 isn't decoded (the TV page says so) |

The other profiles start from one of those two and change what differs:

| Region | Starts from | Differs |
|---|---|---|
| `ca` Canada | `us` | 70 cm 430–450 MHz (Weatheradio Canada is on the NOAA channels; ATSC TV) |
| `iaru2` Americas outside the US and Canada | `us` | FRS, no NOAA, FM 88–108 MHz on 100 kHz, IARU Region 2 phone segments, 60 m WRC-15 band, no ATSC (APRS: 144.390 in most countries; Brazil 145.570, Argentina 144.930) |
| `uk` United Kingdom | `iaru1` | (its own profile, for UK-specific values as they come up) |
| `iaru3` Asia-Pacific | `iaru1` | APRS 144.390, 2 m 144–148 MHz, 25 kHz airband, IARU Region 3 phone segments |
| `au` Australia | `iaru3` | APRS 145.175, UHF CB 476.425–477.400 MHz, 70 cm 420–450, AM 531–1701 kHz, WIA phone segments |
| `nz` New Zealand | `au` | APRS 144.575, PRS (UHF CB), 70 cm 430–440, AM 531–1611 kHz |
| `jp` Japan | `iaru3` | APRS 144.660, FM 76–95 MHz, 2 m 144–146, licence-free radios 421.5–422.3 MHz, the narrow JA phone allocations, no 60 m |
| `cn` China | `iaru3` | APRS 144.640, licence-free radios 409.75–409.99 MHz, 40 m to 7.2 MHz, no 60 m |

Only `us` and `ca` have a TV the TV page can decode (ATSC); 8.33 kHz airband spacing is `iaru1` and `uk`.

Pages get these from `/api/region.js` (sets `window.REGION` before their own scripts run). The maps (APRS,
airband, public safety, maritime, P25 summary) and the ADS-B position reference and adsb.fi circle follow the
receiver's locator (the *Home* field on the FT8 page, settings.json `qth`): each keeps its Bay Area view while
that is within 250 km of the locator, and otherwise opens on the locator. What is specific to the Bay (the airband
page's airports and sectors, the public-safety and P25 systems, the broadcast station list, the Whisper prompts)
isn't regional and stays as it is: elsewhere those pages still find and record what keys up, but their names and
places are the Bay's. 8.33 kHz channels are shown by frequency (118.0083), not by their channel name (118.010).

## What it does

| | |
|---|---|
| **Radios** | The **RX888** (direct sampling) for HF and the **B210** for everything above 64 MHz, both live all the time. HF **coverage** 0–32 MHz (radiod at 64.8 MS/s) or 0–64 MHz (129.6 MS/s, ~90% of one core); switching restarts the RX888's radiod and restores the channels. |
| **Listen** | A 2 × 2 grid of spectrum + waterfall panels, each on its own range: presets (0–2 MHz, 2–30 MHz, amateur and broadcast bands, FM, airband, 2 m, VHF-high, marine, NOAA, UHF 400–470, 70 cm, FRS/GMRS) or a custom range. Defaults: 0–2 MHz, 2–30 MHz, airband, UHF 400–470 MHz; the choice is kept in the browser. Every HF panel is live, each with its own radiod spectrum channel (2048 bins, 5 fps). VHF and UHF panels are live inside the B210's window, about 51 MHz (shaded). The rest of each panel keeps the last picture, greyed, and the panel says how old it is; it catches up whenever the voice session or you move the B210 there. Each panel is half spectrum, half waterfall. Level grid lines every 10 dB, each labelled at the left (the same on every tab's spectrum tile). The spectrum is a persistence display: every live frame leaves a fading trail (half-life about a second), coloured by how often each pixel was hit lately (brief signals blue / purple, the steady floor and carriers orange / yellow), under the live trace coloured by level (blue weak → red strong); last-seen parts stay grey. **Shift + wheel** (or a trackpad pinch) zooms a panel around the pointer, and **Shift + ← / →** (so Shift + a dial that sends arrows) zooms the panel last pointed at around the tuned frequency; ✕ next to the zoom resets it. An HF panel then gets a spectrum channel for just the zoomed range, so detail sharpens (2048 bins over whatever is shown, down to 5 kHz); HF panels can also zoom out to the whole input. VHF panels zoom within their range, down to 100 kHz. A zoomed panel follows the tuning: when the channel it was showing reaches its edge, the view scrolls just enough to keep it 8 % inside (an HF panel's feed covers a quarter span either side, so scrolling needs no new feed until the view leaves that margin). On VHF, tuning past the tuner window's edge slides the tuner too, keeping the channel 0.4 MHz inside the window, rather than re-centring it; a jump of more than one window (a click elsewhere, a typed frequency) still centres it. Fit panels follow the tuner as soon as it moves. Click a panel to tune; it moves the B210 if needed, which pauses the B210's voice session. ←/→ or the wheel step (Option + ←/→: ×10). (`/ws/panels`, `sdrapp/panels.py`.) **Gain**: HF −41.5…+34 dB (below −10 dB the attenuator) or Auto; B210 0–76 dB, 34 by default. HF modes AM, SAM, USB, LSB, CW, NFM; VHF modes WFM (stereo), NFM, AM. Audio in the browser over a WebSocket, S-meter and SNR. |
| **FM stereo** | WFM channels decode stereo (radiod's 19 kHz pilot decoder, 48 kHz L/R) with a *Stereo* switch on the Radio and Broadcast pages, kept per browser (default on); untick for mono, which is quieter on weak stations. radiod switches a stereo channel between stereo and mono by itself as it finds or loses the pilot, with a payload type per format; sdrapp learns each payload type's channel count (timestamp step against payload size) and marks every audio frame (header top bit), so mono stretches play right instead of as garbled half-frames. Recordings of a stereo channel are stereo WAVs (mono stretches written to both channels). A live STEREO / MONO light shows what is playing. *Check stereo* on the Broadcast page probes the stations heard (one stereo channel on each, ~3 s) and marks them **ST** or *mono*; results are kept in `data/vhf/fm_stereo.json` (`GET/POST /api/broadcast/fm/stereo`). `PATCH /api/channels/{ssrc} {stereo: true}`. |
| **Bandwidth** | A *BW* menu per channel: AM/SAM 3–12 kHz, USB/LSB 1.8–3.6 kHz, CW 100 Hz–1 kHz, NFM 6–20 kHz, WFM 150–220 kHz, plus the mode's preset width (default). The panels shade the real passband. A new mode goes back to its default. `PATCH /api/channels/{ssrc} {filter_hz: [low, high]}` (`[]` = preset). |
| **Channels** | Any number at once (radiod demodulates them all); the Radio page tunes and records one, the other pages make their own. |
| **Scan** | HF: AM broadcast, shortwave broadcast bands, ham bands (peak finding for SSB), CB, WWV propagation check. VHF: FM broadcast, airband, 2 m, NOAA weather; each of these fits in the B210's window, so it is scanned in one step. HF scans use their own spectrum channel, so the display doesn't move. Run from the Broadcast and SSB pages, or `POST /api/scan/{band}`. The pages use the streaming twins (`…/stream`, NDJSON) and show stations as they are found: band by band, the FM stereo check and the SSB channel check capture by capture. On a 100 kHz FM raster a hit 20 dB or more below a neighbour 100 kHz away is dropped: it's that station's sideband, not a station (the 200 kHz raster's neighbours are clear of them). A phone-band search leaves out the FT8, FT4 and JS8 sub-bands inside it (each dial to 3.2 kHz above), which Region 1's 40 and 60 m and Australia's 40 m phone segments include. |
| **Monitor** (server-side) | Scheduled scans (default: AM every 10 min, WWV every 30 min) and *watches*: a channel recorded automatically whenever its SNR rises above a threshold, optionally transcribed on-device. API: `/api/schedules`, `/api/watches`, `/api/recordings`. |
| **FT8** (server-side) | Every FT8 band at once (160 m–10 m, plus 6 m with 0–64 MHz coverage): one USB channel per dial frequency, cut into 15 s UTC slots and decoded with ft8_lib. Shown on the FT8 / FT4 page (map and per-station timeline). Keeps running across restarts. |
| **Airband** (with `voice_session.py`) | The whole airband, 118–137 MHz, watched at once: every channel recorded and transcribed; a live map page with all Bay Area airports. See [Airband](#airband). |
| **Public safety** (with `voice_session.py`) | CHP's low band (RX888) and VHF-high conventional channels (B210), both at the same time, recorded and transcribed; digital transmissions logged, not decoded; 7-day retention. See [Public safety](#public-safety). |
| **SSTV** (server-side) | Watches the SSTV calling frequencies (3.845 and 7.171 MHz LSB; 14.230, 14.233, 21.340, 28.680 MHz USB) and decodes every picture into a gallery, with the audio kept. |
| **TV** | Over-the-air ATSC 1.0 TV from the B210: *Find stations*, pick a channel and one of its programs, watch it in the page (GNU Radio's 8VSB receiver, ffmpeg to HLS), *Record* to MP4, with the channel's spectrum and waterfall. Holds the B210 and pauses its voice session while on; another tab tuning stops it. See [Broadcast TV](#broadcast-tv). |
| **History** | Occupancy per channel, detections over time, receiver health (IF power, RF gain, spectrum rate, ADC overloads), event log: `/api/occupancy/{band}`, `/api/timeline/{band}`, `/api/health/history`, `/api/events`. |
| **SSB voice** | The amateur voice bands side by side in one live spectrum and waterfall, with a list of who is talking, listening, and a transcript translated into English. See [SSB voice](#ssb-voice). |
| **Recovery** | A supervisor restarts radiod when it stops answering (USB unplug, crash) and re-creates every channel with the same SSRC; open pages reconnect and re-create their channel. |

Every tab other than Listen has a **spectrum tile** in its top right corner (`web/minispec.js`), always on that tab's own range (Explore, Broadcast, SSB, SSTV, HF Weak Signal, Airband, Public safety, Maritime and UHF voice have a full-size one instead): the voice windows a tab uses, SSB's section (Amateur 160–10 m) when nothing plays. HF ranges are live from the RX888; a range the B210 isn't on keeps its last picture, dimmed, and says where the B210 is; a click brings it.

## The B210 and radiod

radiod runs the B210 through SoapySDR at 56 MS/s, its highest rate, and shows ±25.76 MHz around the tuner's centre
(0.46 of the rate each way; the filters roll off beyond). `vhf/sdrapp/vhf.py` places the tuner and
`patches/ka9q-radio-hold-lo.patch` (`RADIOD_HOLD_LO`) makes radiod leave it there instead of moving it for each channel.
Channels are at their real frequencies: nothing is mixed to an IF or inverted.

- **Moving it.** Tuning outside the window moves the B210, and channels left outside pause until it returns. Bands that
  fit are shown whole (FM, airband, 2 m, VHF-high, 70 cm, UHF, 915 MHz: `BANDS`). The tuner's own centre has a spike, so
  voice windows, scans and TV put it 4.6 MHz to the side. Every 5 s the supervisor checks that the tuner is where it
  should be and puts it back if not; `/api/health` counts these as `vhf.relocks`.
- **Gain.** One fixed gain, 34 dB (`"b210_gain_db"` in `data/vhf/settings.json`; `POST /api/vhf/gain {"gain_db"}`, or the
  slider on Explore). Measured on 23 Dec 2026 from 22 to 70 dB in 17 ranges with this antenna: 34 is right almost
  everywhere, and only above 1500 MHz does 40 gain about 2.4 dB. Near 40 dB the FM band is close to overload.
- **Spurs.** The B210's 40 MHz clock leaves weak carriers at its multiples (1080, 1120 ... MHz). They are not signals.

Channels that stop producing audio for 5 s are re-created automatically, except one whose SNR squelch is shut (an FM
channel where nothing is on the air sends no audio).

The RX888 has a VHF tuner of its own, an R828D. SDR_Monitor doesn't use it: the RX888 stays on HF, and
`hf/sdrapp/vhf.py`, a driver for it, is only there because the shared code and tests expect it.

## HF gain

Manual gain goes to radiod as RF gain (AD8370) plus attenuation (PE4312). radiod's own RF AGC turns
off for good after the first manual command, so **Auto** is sdrapp's AGC (`sdrapp/hfgain.py`), holding the
ADC between −26 and −15 dBFS like radiod's. This is the RX888's alone; the B210's gain is above.

## FT8

Needs ft8_lib's decoder in `tools/ft8_lib`; `./setup.sh` builds it.

Slot timing comes from RTP timestamps, anchored to the wall clock by the least-delayed packet, and
corrected for radiod's ~0.3 s filter delay; measured decode `dt` is centred on 0 like WSJT-X. The host
clock must be right (macOS keeps it NTP-synced). `score` is ft8_lib's rough SNR estimate, not WSJT-X's.
Decodes are in the `ft8` table of `data/hf/sdrapp.sqlite`; the audio isn't kept.

**Listen** (FT8, FT4 and WSPR pages, `web/hflisten.js`): pick a band (or click an empty place on the spectrum) and press Listen to hear its dial
frequency in USB, the same 3 kHz the decoder gets (FT8's warbling tones every 15 s, WSPR's faint steady tones
near 1500 Hz); the selected message's *listen to 40m* link does the same for its band. Changing the band while
listening retunes. It plays alongside the monitors (a separate `listen` channel) and leaves the
RX888 to whichever page holds it. The
spectrum marks the passband being heard. CW has its own Listen (click a signal).

**The spectrum** (`web/weakscope.js`, on the FT8 / FT4, WSPR and CW pages; styles in `web/weak.css`): the page is the map, then the
bands side by side in one spectrum and waterfall like the Broadcast tab's, then the rest (on FT8 / FT4: Play and the timeline). The
stations' calls stand over their signals, dimmer with age. A click on a name selects the station; on a band's header (or its
button, with its message count) opens that band alone, and again goes back to all of them; on an empty place listens there. Drag
pans; after a click the wheel zooms. For FT8, FT4 and WSPR the rows are the decoder's own audio:
sdrapp makes them itself (`sdrapp/bandfall.py`, once a second from each band's monitor audio: 2048 samples, 5.9 Hz
bins, a row every 0.17 s, kept 90 s; WSPR: 8192 samples, 1380–1620 Hz, kept 10 min) and the page fetches them for the bands it shows
(`GET /api/ft8|ft4|wspr/waterfall?band=&since=`, rows as bytes, half a dB a step), with their recent past, and draws them 2.6 s late so
that they move evenly. The rows are stamped on the decoder's air-time clock, so stripes sit on their traces; while the RX888 is off
the rows stop and the gap shows. Each decode is outlined as a stripe over its trace (its tones' width, 50 Hz for FT8 and 83 Hz for
FT4, and length, from 0.5 s into the slot plus its `dt`), coloured by where the QSO is; slot boundaries are dashed. With one band open
each is written out too. Beside it, the decodes of the last three slots; hover a stripe to read it, click it or a line to select it.

**Everything on one band, one station.** The map, the timeline, the lists and the spectrum show one band, or all of them; Listen
follows the band picked. Selecting a station, on the map, the timeline, the farthest list or the spectrum, highlights it
everywhere: its dot on the map, its lane, its name boxed, and on the waterfall every one of its transmissions as a
white stripe, with a faint column at its frequency and its lines in the decode list. Clicking a link on the map (who
is calling whom) selects that message and highlights both its stations on the waterfall: the sender white, the
station it's sent to amber.

**FT8 Skywatch** (`/ft8.html`, linked from the FT8 tab) shows the decodes like the
[airband page](https://minyaozhu.github.io/malahit-airband-monitor/): a world map (stations at their grid
centre, coloured by band; hollow when placed only by callsign prefix; lines from each station to the one
it's calling; rings for CQ) and a timeline with one lane per station, dots coloured by message phase
(CQ → answer + grid → report → roger + report → RR73/73). Scrub or Play to replay a window of 15 min to
24 h; at the end of the slider it follows live. Click a dot or station to read the message in plain
English, with distance from your locator ("Home", default CM87; `POST /api/ft8/qth`). The map libraries
(d3, topojson, world-atlas) load from jsDelivr, so the page needs internet.

API: `GET/POST /api/ft8` (status / `{on, bands}`), `GET /api/ft8/decodes?after_id=`,
`GET /api/ft8/conversations?hours=`, `GET /api/ft8/stats?hours=`.

## FT4

The FT8 monitor also runs as an FT4 monitor (`Ft8(..., proto=FT4)`): 7.5 s slots on the FT4 dial frequencies
(3.575, 7.0475, 10.140, 14.080, 18.104, 21.140, 24.919, 28.180, 50.318 MHz), `decode_ft8 -ft4`, table `ft4`, API
`/api/ft4/...` (the same endpoints as FT8). Each slot is decoded twice, the second time with its first 0.4 s cut
(the Malahit toolkit found ft8_lib's FT4 decoder missing signals that start later than ~0.5 s into the file);
the results are merged. Tested end to end with a signal from ft8_lib's `gen_ft8 -ft4`. FT4 is shown
on the FT8 / FT4 page (`ft8.html?proto=ft4`, the page's FT8 / FT4 switch); each mode has a Start/Stop for its monitor.

## SSTV

Each SSTV channel's last 20 s of audio is checked every 5 s (`analyse` / `looks_like_sstv`): a capture
starts when at least 0.48 of the 300–3000 Hz energy is in SSTV's 1500–2300 Hz picture band, at most 0.25
is at 300–1100 Hz where speech lives, and there's some 1200 Hz line sync at a mode's line period
(≥ 0.10). Band noise sits near 0.33 / 0.33. Synthetic SSTV down to −3 dB SNR passes in every common mode.
The earlier rule (sync ≥ 0.25 and 1100–2350 Hz energy ≥ 0.45) fired again and again on an 80 m voice
net, whose syllable gaps look like line sync. A capture includes the 40 s before the trigger (so the
VIS header that names the mode is in it) and ends 20 s after SSTV stops (or at 6 min). It is
band-limited to 1050–2350 Hz and goes to the [`sstv`](https://pypi.org/project/sstv/) decoder (a Rust
crate: Martin, Scottie, Robot, PD, Pasokon, Wrasse modes). The band-limiting moves that decoder's
limit on synthetic HF noise from about 20 dB SNR to 12–15 dB; below that it returns nothing, even
with a clean VIS header. When the package finds nothing, `sdrapp/sstvdec.py` decodes it the way slowrx and MMSSTV do: no VIS
header needed, so a picture already under way still decodes. It finds the mode and the exact line period from the autocorrelation
of a 1200 Hz sync likelihood (the shortest period wins, since Robot 72 = 2 × Robot 36 and Scottie DX = 7 ×
Robot 36). Each line's sync is measured, and a robust straight-line fit through them places every line,
so a noisy or missing pulse doesn't move its line. The picture is the densest cluster of lines whose
sync lands on the fit. Each pixel is the mean instantaneous frequency over its time; Robot and PD use
full-swing YCbCr. The timing tables (Martin M1/M2, Scottie S1/S2/DX, Robot 36/72, PD50–PD290) were
checked against the package's encoder: every component lands within 0.4 ms. On synthetic HF noise
(300–2700 Hz) it gets the mode and the whole picture down to 0 dB SNR, recognizable even at −3 dB; the
package gives up below 12–15 dB. Noise alone and the saved 80 m voice-net captures give no picture
(fold contrast at most 3.0 against a 4.0 gate). A 5-minute PD290 capture decodes in 0.3 s. Pictures go to
`data/hf/sstv/` and the `sstv` table. The last 10 captures with no picture are kept in
`data/hf/sstv/failed/` to see why. Each channel's first 30 s are ignored because its AGC settling looks
like sync, and that restarts whenever the channel is re-created.

**The page** (`sstv.html`): the channels side by side (`web/weakscope.js`; a click listens to one), and beside them the picture
arriving, line by line with the time left, or else the last good one. Below, the gallery: pictures on one channel that start within
6 minutes of each other are one set, and *Best* hides those less than half received or mostly noise (pixels two lines apart
correlate below 0.11; `web/sstvpic.js`, worked out in the browser). *Clean up* is a median filter, stronger on color and on noisier
pictures, for display and Save only: the files stay as decoded. The timeline has a row per channel and plays the kept audio,
failed captures included.

API: `GET/POST /api/sstv` (status / `{on}`), `GET /api/sstv/pictures`, `GET /api/sstv/pictures/{id}.png|.wav`,
`DELETE /api/sstv/pictures/{id}`, `GET /api/sstv/failed` (the captures without a picture), `GET /api/sstv/failed/{name}`.

## The web app

http://127.0.0.1:8091 is a tab bar with one page per feature: **Explore** (`explore.html`: what a survey found from 0.1 MHz to 6 GHz,
then tuning, spectrum, waterfall and listening on either radio), **Broadcast** (`broadcast.html`: AM / SW on the RX888, FM on the B210), **SSB** (`ssb.html`),
**HF Weak Signal** (FT8, FT4, WSPR and CW: one tab with a four-way switch: `ft8.html?proto=ft8`, `ft8.html?proto=ft4`,
`wspr.html`, `cw.html`; `#ft8`, `#ft4`, `#wspr` and `#cw` links land on the right one), **Airband** (`airband.html`),
**Public safety** (`safety.html` for CHP low band and VHF-high, `marine.html` for maritime: AIS ships, marine radio, NOAA
weather), **UHF voice** (`uhfvoice.html`: business and public safety, 450–470 MHz), **P25 700 MHz** (`p25.html`), **APRS** (`aprs.html`),
**TV** (`tv.html`) and **SSTV** (`sstv.html`: the monitor's frequencies with a
live detector meter and Listen, a *Receiving now* window where a picture builds up line by line while it's
being received (the capture is decoded every 5 s), and the picture gallery with a full-size viewer). A page is loaded the first time its tab is opened and then
kept, so audio playing in one tab keeps playing in another; the address names the tab (`/#airband`). The bar
shows both radios' health.

**Sharing a radio.** The tab you last acted in owns the radio (`sdrapp/ownership.py`): its Listen, a click on its spectrum,
a station or a channel picked. Only that moves the tuner, and it stays there until a click in another tab. Loading a page, a
reconnect and a restart never move it. The others keep what the tuner still covers. The
RX888 hears all of HF, so nobody there ever loses anything. The B210 hears about 51 MHz at a time: it stays put when it
already covers the owner's pick, and otherwise goes where it covers that and as much as fits of what other tabs use, first
what someone is listening to, then the windows the voice session is receiving. Airband, APRS, VHF-high and marine
all fit together (tuner near 140 MHz); P25, UHF voice, most of Explore's range and most TV channels are too far from them.
**One page plays audio at a time**: starting to listen on any page stops the audio on every other sdrapp page
(`web/audiofocus.js`, a BroadcastChannel shared by the tab frames and other browser tabs).

**No receiver buttons.** A B210 page that isn't being received says so on its dimmed spectrum ("B210 is on UHF voice. Click to
tune here."), and a click there brings the tuner without playing sound. The RX888's pages need nothing.
(`GET/POST /api/voice/focus {focus: air|safety|marine|aprs|p25|uhf|hf|window:<name>|pause|null,
owner, need: [lo, hi], if_owner}`, kept in each radio's `voice_control.json`, which its session reads twice a second. `pause`:
the owner tunes by itself, to `need`; the voice session leaves the tuner alone and receives what is in view. A survey or a
station search refuses until it is done, and shows as `busy`.)

## Voice sessions (airband and public safety)

`voice_session.py` runs next to each sdrapp and receives *windows*, pieces of spectrum: on the B210 all those its tuner covers, at once.
`sdrmon/services.py` starts both. The RX888's has one window, the low band, so it is heard all the time, with the FT8,
WSPR, CW and SSTV monitors beside it:

    --windows lowband:hf:42.6:safety

While no tab has the B210, its session goes round the windows that aren't in view together (300 s each, `--dwell`). The
tuner goes to the `hold` windows only when their tab asks, but they too are received whenever they are in view:

    --windows vhfhigh:vhf:156.5/11.5:safety,airband:vhf:127.5/20:air,aprs:vhf:146.0:aprs,
              marine:vhf:159.9:marine:hold,p25:vhf:772.0:p25:hold,uhf:vhf:460.0/20:uhf:hold

Window syntax: `name:band:centre_MHz[/width_MHz][:service[:hold]]`. Without a width it is 8.4 MHz, what one of radiod's
spectrum channels carries; wider ones, up to about 24 MHz, use several. Services: `air` (AM, 25 kHz grid), `safety`
(FM, 2.5 kHz grid), `uhf`, `marine`, `aprs`, `p25`. `SDRMON_WINDOWS` replaces the B210's list. `--service-dwell
SERVICE=SECONDS,...` overrides the dwell for one kind of window. If sdrapp refuses or fails a move (a survey,
sdrapp restarting), the session stays where it was and tries again 5 s later.
Output goes to `data/hf/safety/<stamp>/` for the low band, and `data/vhf/<service>/<stamp>/` for the rest.
A restart of `voice_session.py` starts a new session; an open Airband, Public safety, APRS, Maritime or P25
page moves to it by itself (its live audio follows), unless an older session was picked in its list to read.

## Public safety

**The page** is laid out as the Airband tab (`safety.js`, `safety.css`, shared with UHF voice and Maritime): the band live on the left (`web/bandscope.js`),
the incident map on the right, then the transcript beside the incidents, the situation summary, and a timeline by channel. *Play*
runs the timeline through in a minute, with the map as it stood at each moment. Names on the spectrum are the channels on the air
(green) or heard in the last five minutes; *D* is digital. A click on one listens to it; a click elsewhere goes to the nearest peak and
opens an FM channel of the page's own. A clicked transcript line opens its codes, the hinted reading and its incident. *Denoise* works
as on Airband.

**Band.** *Low band* (RX888) and *VHF-high* (B210) above the map pick which recordings the page shows. Both are recorded
at the same time as far as the radios allow: the low band always, VHF-high whenever the B210's
tuner covers it.

**FM stations in the low band.** The RX888 samples at 129.6 MHz, so strong FM broadcast stations fold back to 129.6 MHz
minus their frequency: KQED (88.5) appears at 41.1 MHz, and most likely KFJC (89.7) at 39.9, KZSU (90.1) at 39.5 and KCSM (91.1)
at 38.5. They filled more than half of the low band's recordings with wordless noise, so nothing within 10 kHz of these four is
recorded (a real call there would be missed too), and the spectrum names them in grey. The list is `FM_LEAKS` in
`hf/voice_session.py`; it is for the Bay Area. An FM broadcast filter on the antenna would remove the cause.

*Follow activity* on this page is tuned for FM dispatch. It follows channels that **carry speech**: each channel's
share of recent transmissions with words, from the page's own transcripts, counting neighbours within 12.5 kHz (a
wide data signal shows up on several grid points). Some strong channels key up all day with
data, tones or carrier and no words: picking the strongest keyed signal kept
landing on them. A channel needs a third of its recent transmissions with words to be followed (new channels
earn their place after a couple of transmissions), the most talkative goes first, a key-up within 5 kHz of the
channel playing counts as that channel, and a channel that usually has words (≥ 0.7) cuts in on one that rarely
does (< 0.5). It stays on the channel playing for 4 s after it goes quiet, so a unit's reply comes through, and
moves only to a channel keyed for 0.8 s. Maritime has the 3 s hang and 0.8 s minimum. (Airband keeps its quicker 0.8 s hand-off.)
By the time it moves, the first 1–2 s of the transmission has gone (the 0.8 s wait plus the status reaching the
page), which cut off short calls: so it asks for the audio from the key-up (`/ws/audio/{ssrc}?since=`, from the
session's `keyed_t0` minus 0.4 s). sdrapp keeps every channel's last 6 s of RTP packets (`rtp.RtpHub.recent`,
at most 400 per channel) and sends those first, then the live audio; the page plays it that far behind real time
and catches up when the channel goes quiet.

The other half of "the voice is often muted": radiod's FM squelch opens at 8 dB SNR over the 12.5 kHz channel,
while the session counts a key-up at +12 dB in one spectrum bin, only ~5–7 dB over the channel. About half the
low-band key-ups came with no audio at all (live, and in the recordings) and the rest 0.2–0.6 s late. The
session's FM channels (safety, UHF, marine, APRS) now ask for a 3 / 1 dB squelch (`POST /api/channels`
`squelch_db: [open, close]`, applied by sdrapp whenever it opens the channel, e.g. after a tuner move): in a
150 s test every key-up had audio, starting ~0.4 s before the key-up was seen.

- **What's in reach.** Most Bay Area city police use trunked digital systems on UHF/700/800 MHz, many
  encrypted, and the antenna is weak there anyway. In the clear and in reach: **CHP's low band** (39–46 MHz,
  analog FM; 42.500 MHz is CHP San Jose dispatch "Ruby", 42.280 its mobiles) on the RX888, and
  **VHF-high** conventional channels (150.8–162 MHz: sheriffs, fire, parks, college police) on the B210.
- **Finding transmissions on FM.** 12.5 kHz channels on a 2.5 kHz raster (~3,300 grid points per window), so:
  a carrier must hold for 3 spectrum frames (single-frame noise peaks opened dozens of channels a minute
  without this); neighbouring grid points that tie on one peak resolve to one; a carrier within 25 kHz of one
  10 dB stronger is its sideband; and a carrier within 6 kHz of a known channel is that channel.
- **Digital** (P25/DMR/NXDN) transmissions are recognised by a steady level and a flat spectrum (averaged
  over 40 ms segments, so a DMR repeater's 30 ms slot pattern doesn't read as tonal), logged as digital and not
  transcribed. Nothing is decoded. Most of the strongest VHF-high signals here are DMR repeaters (150.8975,
  151.67, 151.9775, 153.47 MHz): an FM receiver plays them as a steady buzz. The check isn't made on the low
  band, which is analog and whose weak, hissy speech can look as steady and flat.
- **Transcription** as for airband, with a police/CHP vocabulary hint (10-codes, 11-codes, highways).
- **Incidents** (`sdrapp/incidents.py`, `GET /api/safety/incidents`). Transmissions are grouped into incidents,
  each with a type, a place, the units on it, a state and a timeline:
  - *Type* from the radio codes and words: CHP 11-codes (11-79…11-83 collisions by severity, 11-25 hazard,
    11-26 disabled), vehicle and penal code sections (23152 DUI, 23103 reckless, 23109 speed contest, 20001/20002
    hit and run, 211, 245, 459, 10851, 5150…) and words ("mattress", "swerving", "all-around fire"). The most
    serious type seen names the incident. Only the plain transcript is read for this: the reading with the
    police vocabulary hint invents calls ("Oh." → "BOLO, ambulance, fire.").
  - *Place*: "southbound 880 just north of Brokaw" is placed where Brokaw Road meets I-880, from a table of every
    named street meeting each Bay Area highway (`sdrapp/junctions.py`, `sdrapp/data/junctions.json`, 6,900
    junctions built from OpenStreetMap). The lookup forgives transcription: a highway number that doesn't meet that
    street is corrected ("80" → 880, "North 911" → 101, "Northbound Navy" → 880), street names match loosely
    ("Doherty" → Dougherty Road, "Auto Mall" → Auto Mall Parkway, "Brokaw" → East Brokaw Road), "south of the 101"
    finds the interchange, and a few highways are known by their street name (CA 262 = Mission Boulevard). A
    circle shows how sure the place is (about 0.4 km for "at", 1 km for "north of", more for a loose match).
    Failing that, a town named in the call (town centre, 3 km). House numbers are never used.
  - *Grouping*: a transmission joins an open incident on the same dispatch system within 2 km of it, or the
    incident of the unit it starts with ("12-3-45, I'm 97"); a highway number that could be 280 or 880 is read
    near that unit's incident. A unit sent somewhere new starts a new incident.
  - *State and timeline*: en route, on scene (97), tow (11-85), ambulance, clear (98), cancelled (10-22); an
    incident closes when a unit clears it, when it is cancelled, or after 90 minutes without a mention.
  - *Privacy*: the incident view takes out plates (also spelled phonetically), phone numbers, addresses and names
    after words like "booked" or "Officer", and does not show a records check's reply at all (name, date of birth,
    licence, probation). It is rule-based, so a stray surname can still get through; everything stays local.
  - Measured on a week of recordings (425 transcribed calls): 90 typed, 52 placed at a highway junction (about
    48 of them right), 82 placed in all.
- **Map.** Incidents as dots coloured by type, with the confidence circle, a track when the place moves, and a
  label while open; closed ones fade. Click one (or pick it from the Incidents list) for its timeline: every
  transmission with its unit, status, type and place, and a play button.
- **The page** (`safety.html`): live transcript with radio codes explained on hover (common meanings; agencies
  differ), filters by channel and text, a play button on every line (and *play on* to carry on through the
  next transmissions), Listen with Follow activity (which skips channels without speech, so it stays quiet rather than play a
  digital channel's buzz), a per-channel timeline (voice / digital / no speech), the
  incidents, and the codes heard. It says when the B210 is away on another window.
- **Retention: 7 days.** The session deletes public-safety recordings and transcript lines older than 7 days
  every hour. They stay in `data/hf/` (not in git).
- Listening to unencrypted public-safety radio is generally legal in the US; publishing or acting on what you
  hear is restricted. Keep it on this machine.

API: `GET /api/safety?session=`, `GET /api/safety/transmissions?session=&after=`, `GET /api/safety/incidents?session=`,
`GET /api/safety/clip/{session}/{wav}`.

A session runs for days (31,000 transmissions, 9.8 MB of `transmissions.jsonl` after three), and the pages poll
every second, so sdrapp keeps it light on its event loop, which also reads every channel's audio:
`sdrapp/sessions.py` reads each session file once and then only the lines appended, and the incidents (seconds of
pure Python for a long session) are built in a worker process of their own, at most every 15 s while the session
grows. Built in a thread, they held the interpreter lock long enough for the audio socket to overflow: 2–3 s holes
on every band, every few seconds, while the Public Safety page was open (FT8 slots skipped, gaps in the waterfall).

The junction table is rebuilt from an OpenStreetMap extract (a minute, no server involved):
`curl -LO https://download.geofabrik.de/north-america/us/california/norcal-latest.osm.pbf` (655 MB; keep it in
`data/hf/osm/`), `pip install osmium`, then `python -m sdrapp.junctions --pbf data/hf/osm/norcal-latest.osm.pbf`.

## Controller (keys, macro pads, the Ulanzi Dial)

The **🎛 Controller** button in the tab bar maps keys to radio actions that work from every tab: tune up/down
(one step or ten), step size, volume, listen/stop, mode, span, centre, next/previous channel, add channel,
RX888 / B210, scan, record, and switching tabs. A small display at the bottom of the window shows the result
(e.g. *88.600 MHz WFM*). Click **Assign** next to an action, then press a key, a dial button or turn the knob:
whatever it sends is recorded. Bindings are kept in `data/hf/controller.json` (`GET/PUT /api/controller`).

Defaults: → / ← tune (Option: ×10; Shift: zoom the panel; Control: tuning step; Command: bandwidth), `]` / `[` tune (Shift: ×10), `.` / `,` step (`/` cycles), `=` / `-` volume, `L` listen, `M` mode (Shift: back),
`Z` zoom (Shift: out), `C` centre, `N` channel (Shift: back), `B` RX888 / B210, `S` scan, Page Up/Down tabs.

**Ulanzi Dial** (D100H): its knob sends the Mac's volume keys, which web pages never see, and macOS's own
per-device remapping (`hidutil` UserKeyMapping) does not apply to it. With
[Karabiner-Elements](https://karabiner-elements.pqrs.org), a rule for that device only can
turn the knob into ← / → (tune) and its press into `/` (next tuning step). Its buttons
send Cmd+C/V/Z/Y and media keys. Keys reach sdrapp only while its browser window is in front. Ulanzi Studio sends the dial's keys without modifier flags, so sdrapp remembers Shift / Control / Option / Command held on the Mac's keyboard and applies them to the dial (Shift + dial zoom, Control + dial step, Command + dial bandwidth).

## SSB voice

`ssb.html` (tab *SSB*): the amateur voice bands from 160 to 10 m, side by side in one spectrum and waterfall (`/ws/panels`, one
feed per band). Every second the page itself looks through the last 10 s for voices (`web/ssb.js`): each gets a name on the
spectrum for a minute, bigger when stronger and dimmer when older, and a line in the list. Frequencies are the nearest whole kHz.
A click on a name, a line or the spectrum opens the page's own USB/LSB channel; the arrow keys tune by 100 or 20 Hz. Denoise
works on the sound heard only (`web/denoise.js`). What is said is transcribed (`sdrapp/ssbvoice.py`) and, from other languages,
translated (`sdrapp/translate.py`). It uses the RX888.

A switch puts the listed channels of aviation, the military or the coast guard in place of the bands (`GET /api/ssb/channels`,
from `sdrapp/ssb.py`): a strip of 30 kHz each, and all of them in the list, heard or not. Only the group shown is scanned; what
is being heard goes on. `POST /api/ssb/check {group}` measures each one's voice band once; no page uses it.

## Transcript (SSB, Broadcast, Explore)

`web/transcript.js` is the *Transcript* at the bottom of these three tabs: what was said on the channel being heard, with its
recording, and translated when it isn't English. Each tab lists its own (`page` in the record). A heartbeat
(`POST /api/ssb/transcribe/beat {ssrc, page}`, `?radio=rx888|b210`) says what to write down; each radio's sdrapp follows one
channel at a time (`sdrapp/ssbvoice.py`) and keeps 7 days in `data/hf/ssb/` or `data/vhf/ssb/`. FM is mixed to mono at 16 kHz
first. Broadcasters hardly pause, so there a line ends at the first short pause after 15 s. Music is transcribed as well as
Whisper can. The *Transcribe* switch is each tab's own, kept in the browser.

## TV in Explore

Under the tuning controls, one panel has a switch: **Raw IQ**, **P25** (next section) and **TV**; on HF only Raw IQ. TV is chosen by
itself on TV frequencies, though not in 482–494 MHz, which is two-way radio here, unless there is a station. It plays when told to: pick a channel, or click a TV name on the spectrum, and it plays there
(`web/tvplayer.js`, shared with the TV tab). It holds the B210 until *Stop*, or until something out of its reach is tuned.
Finding stations and recording are on the TV tab. Only one page has its sound on at a time.

## A signal as dots in Explore

*Raw IQ* and *P25* on the same switch draw what is tuned as dots (`web/constellation.js`, `WS /ws/constellation`,
`vhf/sdrapp/iqscope.py`; on HF `sdrapp/iqscope.py`, Raw IQ only): renewed twice a second from an IQ channel of the page's own, which never moves the tuner. Private services
(phones, pagers) aren't drawn. The choice is kept separately for the P25 bands (P25 at first) and the
rest (Raw IQ); on TV frequencies it lasts until another band is shown.

**Raw IQ** is the signal itself, 0.1 s of it, as wide as the page listens (240 kHz IQ for broadcast FM, else 48 kHz). The strongest line is
brought to rest first, or tuning error would smear every shape into a disc. FM draws a ring, AM a line, a bare carrier a dot, and
noise, digital and sideband signals a cloud. *Strength varies* is the strength's standard deviation over its mean: 52% for noise alone, 60 to 70% for
HF's. On HF only what is heard is drawn (one sideband for SSB): AM stations and carriers show well, SSB voice, Morse and FT8 stay a cloud.

**P25** draws the symbols (769–775 and 851–869 MHz, there on the nearest 6.25 kHz step; other bands as tuned), from 0.4 s of 48 kHz IQ.
4800 and 6000 symbols a second are tried (control and Phase 1 voice; Phase 2 voice) and the one with the tighter arms is shown. A dot's
angle is the phase change since the symbol before (+45° 00, +135° 01, −45° 10, −135° 11), its distance from the middle the strength.
The sampling moment with the tightest arms is used and the tuning error taken out (known within ±600 Hz at 4800; a quarter turn more
looks the same). *Spread* is the dots' RMS angle from their arm: about 26° for noise alone, under 20° counts as a signal.

## Broadcast (AM / SW / FM)

`broadcast.html` (tab *Broadcast*), built like the SSB tab: a switch for AM, shortwave and FM, each as one live spectrum and
waterfall (the shortwave bands side by side) with the stations' names on it, and a list of all of them. Click a name, a list
entry or the spectrum to listen. AM and shortwave come from the RX888 and never move anything. FM shows what the B210 covers
now; a click on a station outside that, or on the dimmed spectrum, brings the tuner here.

Names: Bay Area AM and FM stations (`sdrapp/broadcast.py`, from Wikipedia's list) and the shortwave broadcasts scheduled now,
from the EiBi schedule (eibispace.de; downloaded for the current season, A = summer, B = winter, into `data/hf/eibi/`; tried
again every 6 h while it isn't to be had, last season's meanwhile).

Who is on the air is worked out in the page every 2 s from the feeds it draws, on the stations' raster: AM and shortwave by the
carrier standing over the sound beside it, FM by power on both sides of the middle, stronger than at the edges (so that a
strong neighbor's digital sidebands don't count). A station that is on no list shows its frequency.

FM plays in stereo where the station's pilot is found (*Stereo* turns it off). A green ST marks the stations known to send it,
from the last *Check stereo* or from having been listened to. API: `/api/broadcast/stations`, `/api/broadcast/sw/now?band=`,
`/api/broadcast/fm/stereo`.

## WSPR

`sdrapp/wspr.py`: one USB channel per WSPR dial frequency (1.8366, 3.5686, 5.2872, 7.0386, 10.1387, 14.0956,
18.1046, 21.0946, 24.9246, 28.1246, 50.293 MHz), cut into 2-minute slots on even UTC minutes (the FT8
monitor's RTP timing, with a 150 s buffer), each decoded with WSJT-X's `wsprd`. Spots go to the `wspr` table
with the distance from this station's locator. `/api/wspr` (status, `{on}`), `/api/wspr/spots`, and
`/api/propagation?minutes=30`: per band, WSPR spots and FT8/FT4 decodes, stations and the farthest one heard,
i.e. which bands are open. Page `wspr.html`: the FT8 page's world map (`web/worldmap.js`: d3, Natural Earth, no
tiles) with great-circle lines from home to each beacon (coloured by band, width by SNR) and the latest
spots (`/api/propagation` is no longer shown on it). The page has the same **spectrum** as the FT8 page, set for WSPR: 1380–1620 Hz
of the dial's USB audio, 8192-sample rows (1.46 Hz bins, one WSPR tone apart, a row every 0.68 s), the last 10
minutes; each spot a stripe 6 Hz wide centred on wsprd's frequency, 110.6 s long from 1 s into its even minute;
the last five slots' spots listed beside it. Selecting a beacon (its name, dot, line from home, row or stripe) highlights it on all of
them. Runs all the time on the RX888. Tested end to end with a
beacon synthesised from `wsprsim`'s symbols, decoded at about -15 dB SNR.

`./setup.sh` builds wsprd (C only; its optional Fortran OSD decoder, used only with `-o`, is replaced by a stub). It also
builds wsprsim, the test-signal generator.

## CW skimmer

`sdrapp/cw.py`: every Morse signal in the bottom 24 kHz of each band at once (160 m 1.817, 80 m 3.515, 40 m 7.010,
30 m 10.103, 20 m 14.010, 17 m 18.070, 15 m 21.010, 12 m 24.890, 10 m 28.010, 6 m 50.080 MHz and up). No external
decoder: one USB channel per band at 48 kHz output (`Radio.create(..., rate=48000)`, filter 0.2-23.8 kHz), a
short-time FFT (1024 points: 47 Hz bins, a frame every 5.3 ms), each frame divided by its own median so radiod's
AGC and the noise floor cancel out. A bin keyed often enough, and the peak of its neighbours, gets a `Tone` (the
last 4 s of spectra are replayed into it, so the first characters aren't lost). A `Tone` slices its bin's level
into key-down / key-up runs (threshold half-way between its tracked mark and space levels, 2-frame debounce,
key-downs shorter than half a dot merged back into the gap), learns the sender's dot length from the runs
(two-means on log durations: dots and inner gaps against dashes and letter gaps) and decodes. Noise is kept out
by `Tone.plausible`: SNR at least 6 dB, under 50 WPM, and text that isn't mostly E T I A M N. A key-down that
never lifts for 8 s is a carrier and is dropped.

Spots: a call after CQ (and contest / activity words: SS, WW, TEST, POTA...), DE or TEST, decoded at least twice
(one decode is too often a bust, AL4A heard as AL4E); the same call on a band is spotted again after 10 min.
Table `cw_spots`; a signal's whole text goes to `cw_text` when it has been quiet 15 s. `GET/POST /api/cw`
(`{on, bands}`; persisted in settings.json `cw_bands`), `/api/cw/live` (signals now: frequency, WPM, SNR, text),
`/api/cw/spots`, `/api/cw/text`; `/api/propagation` counts CW spots too. Page `cw.html`, laid out like the FT8 page: a world map
of the stations spotted in the window (`worldmap.js`; placed by call prefix, so drawn hollow like FT8 stations
without a grid: country, or call area in the US, Canada, Australia and Russia; lines from home for the last 10 min,
rings on stations on the air now), the selected station (country, ~distance, speed, its live text), the farthest
stations, spots; below, the signals by band with their text as it arrives and the log. Click a spot or a signal to
listen (a `cwu` channel: 400 Hz filter, heard as a 500 Hz tone).

Tested on synthetic bands (`hf/tests/test_sdrapp.py`: four stations 8-43 WPM, two of them 150 Hz apart, noise and a
carrier) and on the air during the November 2026 Sweepstakes: strong stations decode cleanly ("AJ6V 370 B AJ6V
59 SCV"); weak or crowded ones come out partly garbled, as with any skimmer.

## APRS

A window (`aprs:vhf:146.0:aprs`) in the B210's rotation: while it's on, the session takes radiod's FM audio on
144.390 MHz, resamples it to 22,050 Hz and pipes it into multimon-ng (`-a AFSK1200 -A`); each TNC2 line is
parsed with [aprslib](https://pypi.org/project/aprslib/) (positions, compressed, Mic-E, objects, weather) and
tracked per station (`sdrapp/aprs.py`): `data/vhf/aprs/<stamp>/packets.jsonl` and `stations.json`.
`/api/aprs`, `/api/aprs/stations`, `/api/aprs/packets`. Page `aprs.html`: stations on the Bay map by type
(car, house, weather station, digipeater...), tracks, station list, raw packets. Tested with AX.25 frames
generated as Bell 202 audio (`hf/tests/afsk.py`).

`./setup.sh` builds multimon-ng.

## P25 (700 MHz trunked)

A B210 window held on demand (`p25:vhf:772.0:p25:hold`; a click on the page's spectrum, or Listen). The 700 MHz system
heard here (WACN BEE00, SYSID 5E4, NAC 5E1, site 1) is Motorola simulcast: control channel 772.30625 MHz,
voice on Phase 2 TDMA channels (identifier 3: 762.00625 MHz + 12.5 kHz steps, two slots per carrier),
seen at 772.606, 772.906, 773.181, 774.406 and 774.681 MHz. All of the 769–775 MHz
band is in the window (the bridge accepts retunes within ±4 MHz of the centre). `sdrapp/p25.py` (P25Receiver) opens a radiod IQ channel, demodulates it itself (`CqpskDemod`: matched filter and the phase change per symbol; radiod's FM discriminator gave 16% error-free voice frames on this simulcast system, this gives 94%; dsd-fme then runs with `-mc`). Previously it opened a radiod `nfm` channel (flat FM discriminator, 48 kHz) and
serves it on TCP 127.0.0.1:17355 to [dsd-fme](https://github.com/lwvmobile/dsd-fme) (`-i tcp -ft -mq -T`),
whose rigctl client (127.0.0.1:14532) asks for voice channels: each `F <Hz>` retunes that radiod channel. On
the air, `-mq` (CQPSK, for simulcast) cut frame errors from about 40% (C4FM, `-mc`) to under 10%.
dsd-fme records each unencrypted call (`-P`, `calls/`) and its console is parsed (`Trunk`): system,
channel plan (identifier updates), and every grant (talkgroup, radio, voice channel, encrypted or not),
in `data/vhf/p25/<stamp>/p25.json`. The site broadcasts secondary control channels (771.85625, 772.15625
and 772.45625 MHz) and now and then moves its control channel to one of them: after 30 s without a sync the
recorder tries the next one in turn (the primary, the broadcast secondaries, any in the window), where it
used to wait on 772.30625 MHz for minutes. Encrypted talkgroups (ALG 0x84, AES-256, seen) appear in the activity
but can't be heard. No ADS-B hops in this window: a hop would drop the control channel mid-call. Pausing
the session stops dsd-fme. Recordings are deleted after 7 days like the public-safety ones, and are never
published. `/api/p25`, `/api/p25/trunk`, `/api/p25/calls`, `/api/p25/clip/{session}/{name}`; page
`p25.html`.

**The page** is laid out as Public safety. The spectrum (769–775 MHz) names the talkgroups on their voice channels, green while on
the air, and the control channel; a click on a name listens to that talkgroup, and *Follow activity* moves between conversations.
Beside it is the map of the summary's incidents. Below: the transcript, newest first (an opened line shows the radio and plays the
whole conversation: one talkgroup, calls less than 30 s apart), with the talkgroups beside it (a click shows only that one's
calls); the summary; and a timeline by talkgroup with Play, where encrypted calls show from the control channel's grants of the
last hour. The page reads the session's latest 2,000 calls.

What you hear is softened (`sdrapp/p25live.py` `Smoother`, `Concealer`), live and recorded calls alike. dsd-fme
drives every call to nearly full scale (speech about −18 dBFS, peaks −0.8 dBFS: 9 dB louder than the airband) and
its vocoder is bright and harsh. So the audio is taken down 8 dB (speech about −26 dBFS, like the other tabs) and
gently low-passed (2nd order at 2.8 kHz: −1 dB at 2.5 kHz, −5 dB at 3 kHz, −13 dB at 3.4 kHz). Frames the decoder
dropped are filled with the last frame fading out smoothly, and sound after a hole fades in over 5 ms, so neither
clicks. The clip endpoint serves the softened version (mono); the WAV files Whisper reads stay as dsd-fme wrote them.

**Situation summary** (`sdrapp/summary.py`, `sdrapp/geo.py`): a button on the P25 tab (last 30 min / 1 h / 3 h /
whole session) has a local model in LM Studio (Qwen4 35B A3B, on 127.0.0.1:1234, loaded on demand and unloaded
after 15 min idle; if LM Studio already has it loaded with a 32k context that copy is used, and a copy with less
context is unloaded first, since two copies don't fit in 48 GB) read the transcripts and write an overview, the incidents (merged across talkgroups, with
times and status), other activity and what each talkgroup carries. Long spans are summarized in parts, then
together. The transcripts never leave this computer. The model then lists each incident's place, and those
places (address, cross streets or business, and city; nothing else) are looked up with OpenStreetMap: Nominatim
(1 request/s, cached in `data/hf/geocode_cache.json`, limited to Santa Clara County) and Overpass for where two
streets meet. The page shows numbered pins on its OpenStreetMap map, matching the numbers in the report. Kept as `summary.json` in the session folder; a session without one yet (the recorder restarted) shows the
latest from an earlier session, labelled with its name, until Summarize writes one. Gemma 4 26B A4B was tried: 10-15x faster but it mixed up and
invented incidents. `GET/POST /api/p25/summary?minutes=`, `POST /api/p25/summary/pins`.
Public safety has the same button (last 1 / 3 / 8 / 24 hours or the whole session), with instructions for CHP and VHF-high
and no map, for the band the page shows. The last hours reach back across restarts. Before the model reads them,
`incidents.redact` takes plates, phone numbers, addresses and names out of the transcripts, and records checks are left
out whole; only what its patterns recognize, so a misheard one can get through. `GET/POST /api/safety/summary?minutes=`. The
two radios' backends take turns with the model (a lock file).

Build: `./setup.sh` (mbelib and dsd-fme, with `patches/dsd-fme-skip-encrypted.patch`, which lets
`DSD_FME_SKIP_ENC=1` stop it following encrypted calls; unpatched, they are followed and only labelled).

## UHF business and public safety

A B210 window held on demand, the whole band at once: `uhf:vhf:460.0/20:uhf:hold` (450–470 MHz).
Profile `UHF` in `voice_session.py`: 12.5 kHz FM channels on the 6.25 kHz raster, found, recorded,
digital-checked and transcribed like public safety, with a business-radio Whisper prompt. FRS/GMRS
(462.5500–462.7250 and 467.5500–467.7250 MHz) are personal radios and left out. An earlier 200–1000 MHz survey
found at least 14 busy channels here (451.39–454.34 and 461.82–464.72 MHz, busy 5–85% of the time).
T-band (470–512 MHz; 483.31 and 490.21 MHz came and went) isn't covered yet. Recordings go to
`data/vhf/uhf/<stamp>` and are deleted after 7 days. `/api/uhf`, `/api/uhf/transmissions`,
`/api/uhf/clip/{session}/{name}`. Page `uhfvoice.html` is the Public safety page's script (`safety.js`)
with `<html data-service="uhf">`: same spectrum, transcript, timeline and live listening; its map has the places calls name, and there are no incidents. The summary button is there too, with instructions for business radio
(`GET/POST /api/uhf/summary?minutes=`), worked out as Public safety's.

## Maritime

An on-demand marine window (`marine:vhf:159.9:marine:hold`, visited only while the B210 is held on it from
the Maritime tab): marine voice on 25 kHz channels (ch 16, VTS 12/14, Coast Guard 22A, ...; not DSC ch 70)
recorded and transcribed; NOAA weather radio (162.400-162.550) as listen-only channels; and AIS: a 96 kHz
float IQ channel at 162.000 MHz (created as float: switching later mixes formats) piped into AIS-catcher (`tools/AIS-catcher`, `-r CF32 . -o 5`), with vessels and 2-hour tracks in
`data/vhf/marine/<stamp>/vessels.json` (`sdrapp/ais.py`). Page `marine.html` is the Public safety
page's script (`safety.js`) with `marine.js` for the channel names and ships: the band live from 156 to 162.6 MHz, NOAA
weather stations included, beside the Bay map of ships by type; the transcript beside the list of ships (click one for its
details); the timeline, which also moves the ships. *Follow activity* plays the strongest weather station until a ship talks. No summary. API `/api/marine`, `/api/marine/transmissions`,
`/api/marine/vessels`, `/api/marine/clip/...`. Ships need line of sight to the Bay.

`./setup.sh` builds AIS-catcher.

## Airband

The B210's voice session watches the whole airband, 118–137 MHz, in one window (`airband:vhf:127.5/20:air`) through a
private spectrum stream; the page's view is untouched. It has the towers of SFO, OAK, SJC, PAO, SQL, NUQ, HWD, RHV, LVK,
CCR and APC, most of their grounds, ATIS, and NorCal approach and departure. It takes turns with VHF-high and APRS, moving on
in a quiet moment (or a minute later regardless), or stays while the page holds it.

- **Capture.** A transmission is an AM carrier on the 25 kHz grid rising 12 dB over the window's median
  floor; it ends 0.7 s after the carrier goes. Only the strongest channel in a cluster counts (a strong carrier
  spills into its neighbours), a cluster lit across 3+ channels with no clear peak is a wide non-voice signal
  and is ignored, and a carrier that never goes away is a spur (keyed 90 % of a minute; ignored for 10 minutes,
  then looked at again, as a long call or a burst of local noise can look like one). The minute counts the
  frames in which the channel was in view, not just its own samples: a channel not yet open is only sampled
  while keyed, so a blip and an ordinary call a minute later used to read as 100 %. At 128 channels a new
  one closes the idle channel heard longest ago, rather than being refused for the rest of the session. A carrier that comes and goes without voice
  (a local stuck transmitter) is left out with the **Ignore … MHz** button in an opened transcript line
  (the ignored ones are listed beside the *Transcript* heading; × hears one again). sdrapp keeps the list in
  `data/vhf/voice_ignore.json` (`GET`/`POST /api/voice/ignore {"freq_hz", "ignore"}`) and the session picks a
  change up within a second: the channel is closed and a transmission in progress dropped. `--ignore MHz,...`
  ignores frequencies from the command line (not undone by the button). Each channel that keys up gets an sdrapp channel
  of kind `air` (the page can listen to it but not retune it); its audio is cut by the carrier timing.
- **Transcription.** On-device Whisper (mlx-whisper, large-v3-turbo) on DC-removed, 250–3200 Hz band-passed,
  normalised audio (fed the raw AM, Whisper called almost everything "no speech"). Two readings per
  transmission: plain, and with an ATC vocabulary prompt. Sound captions ("BELL RINGS") are dropped.
  Whisper reads without timestamps: with them, a clip whose reading ends on 0.00 kept mlx-whisper reading the
  same audio forever, and every transmission queued behind it went untranscribed.
  `--retranscribe <session dir>` redoes a session.
- **Files.** `data/vhf/airband/<stamp>/`: one WAV per transmission, `transmissions.jsonl`
  (`transcripts.jsonl` after a re-transcription), `status.json` (live: channels, who is on the air, window).

**Summary**: beside the transcript, as Public safety's, with instructions for air traffic control (`GET/POST /api/airband/summary?minutes=`).
Flight numbers stay in; of an ATIS only the latest broadcast is read.

**The page** (`/airband.html`, after the Malahit toolkit's
[Quiet Bridge Arrivals](https://minyaozhu.github.io/malahit-airband-monitor/)):

- The left half is the airband live, 118–137 MHz, as one spectrum and waterfall (`web/bandscope.js`, fed by `/ws/zoom`, so it is sharp
  at any zoom). The names are the channels on the air (green) or heard in the last five minutes: bigger when stronger, dimmer with
  age. A click on one listens to it; a click elsewhere opens an AM channel of the page's own there. When the B210 is elsewhere it
  says where, and a click brings it. Steady carriers are left out unless they are on a listed frequency (an ATIS).
- The right half is a Bay Area map (Leaflet + OpenStreetMap) with 12 airports and their tower/ground/ATIS frequencies
  (`web/bayair.js`, from AirNav / the FAA Chart Supplement). An airport lights up with the latest words while one
  of its frequencies is on the air. ★ saves the current view as the default for that browser, ⌂ returns to it. **Planes + tracks** shows or hides the
  aircraft; with no source of them it turns the online feed on. The wheel zooms the map only after a click on it.
- Flights are picked out of the transcripts (airline + number, joining split numbers like "United 15, 75";
  or the number ending a read-back) and phases from key words. A flight talking to a tower sits at that
  airport; one with NorCal Approach sits along the SFO Quiet Bridge arrival path at the furthest stage it has
  been told. **These are inferred, not radar positions**, and are replaced by the real ADS-B position when the
  flight can be matched.
- **Aircraft (ADS-B).** Real positions from the [adsb.fi](https://adsb.fi) open-data feed (this receiver's
  own are optional; see below): every aircraft within 45 NM, pointing along its track, coloured by
  altitude, with its last 20 minutes as a trail. sdrapp polls the feed every 5 s, and only while a page is
  open (`sdrapp/adsb.py`; adsb.fi allows 1 request/s for personal, non-commercial use, with attribution).
  Scrubbing the timeline moves the planes to where they were then. A flight named in a transcript is matched
  to its ADS-B call sign ("American 2105" → AAL2105; a bare "…5616" only if exactly one airline flight ends in
  it), ringed and labelled, and the opened transcript line shows where it really was when it talked.
- **Listen**: *Follow activity* (default) stays on a channel while it is active and jumps to whoever is on
  the air once it has been quiet for 0.8 s; or *Loudest*, or one frequency.
  *Denoise* (strong unless changed) works on the live sound only (`web/denoise.js`); one denoiser runs on across channels, so that
  joining a call halfway doesn't take the voice for noise: on 60 recorded calls it took 2 dB off the first words instead of 3, and 14 off the quiet.
- Below both, the transcript, with a play button on every line (*Play on* carries on through the next transmissions). A click on a
  line opens its other reading, the kind of call and **Ignore**. Earlier sessions are in the *Session* menu.
- At the bottom, the timeline: one lane per flight, saying where it is, with scrub and Play.

API: `GET /api/adsb?since=` (aircraft and track points newer than `since`), `GET /api/airband?session=` (status, sessions), `GET /api/airband/transmissions?session=&after=`,
`GET /api/airband/clip/{session}/{wav}`.

## ADS-B

**Continuous.** While the B210's window covers 1090 MHz (tuned within about 24 MHz of it, by the Airband map's "Track
aircraft at 1090 MHz" button or by hand), `sdrapp/adsb1090.py` decodes without a break into `data/vhf/adsb/adsb.json`:
a 2 MS/s IQ channel, read by a process of its own that starts 3 s after the tuner stops there and ends when it leaves.
There is no B210 voice meanwhile; "Back to airband voice" (or any page's Listen) takes the tuner back.


The airband map shows aircraft from the adsb.fi open-data feed (`sdrapp/adsb.py`), and marks the ones this
receiver heard itself with a dashed ring ("heard by this receiver" in the legend and tooltips).

Those come from hops, which are **off by default** (each one takes the tuner off the window, so voice is lost and
other pages' views jump; turn them on with `--adsb-plan`). When on, during any window the B210's `voice_session.py` moves the tuner to 1091 MHz, records a
2 MS/s IQ channel and moves back (the tuner is away the hop's length plus ~0.1 s, and voice in that time is
lost). The hops adapt to how busy voice has been in the window over the last two minutes: silent, 5 s every
10 s; on the air 15% of the time, 3 s every 20 s; 30% or more, 2 s every 30 s; interpolated in between
(`--adsb-plan 0:5:10,15:3:20,30:2:30`, as busy%:hop s:interval s; `--adsb-plan off`, the default, turns them off). A
window just started counts as busy until it has 30 s of history. A hop waits for 3 s of silence after the last
transmission, since a reply usually follows within that, unless it is half an interval overdue.

The **Online feed (adsb.fi)** checkbox on the Airband page turns the feed off (`POST /api/adsb/feed
{"on": false}`, kept in settings.json): nothing is fetched, and the map shows only this receiver's aircraft. `sdrapp/modes.py` finds the frames (dump1090's
preamble test and PPM slicing) and pyModeS checks the CRC and decodes them; positions come from single
messages against a reference point (the aircraft's last position, or the Bay), since a 2 s hop may not
catch the even/odd pair a global decode needs. The aircraft go to `adsb.json` in the airband session, and
`/api/adsb` merges them with the feed by ICAO address (`heard_here`, `heard_msgs`; `only_here` for one
the feed doesn't list). No hops while the session is paused.

How well the B210 hears 1090 MHz with this antenna hasn't been measured.

## Broadcast TV

The **TV** tab (`tv.html`, `sdrapp/tv.py`) plays over-the-air ATSC 1.0 TV and records it. A US TV channel is 6 MHz
wide, so radiod hands the whole channel over as one 8 MS/s IQ channel from the B210's window, centred on the channel (complex float, ±3.2 MHz filter). From there, one process each:

    radiod --IQ--> sdrapp/tv_iq.py --> sdrapp/tv_atsc.py (GNU Radio's 8VSB receiver) --MPEG-TS--> sdrapp
        --> ffmpeg: H.264 + AAC as HLS (fMP4 segments) in data/vhf/tv/live (what the page plays, with hls.js)
        --> ffmpeg: the same as an MP4 in data/vhf/tv/recordings (while recording)

- **The page.** The picture, and beside it the guide: every program known, by its on-screen number
  (`names.json`, or the station's own list while it is watched), with the level the last search gave its channel; under 15 dB
  it is dimmed. Stations never watched are listed by channel at the end. Below are the band strip and the recordings.
- **Programs.** A channel carries several programs (26.1, 26.3...); sdrapp reads their numbers and names from the
  station's PSIP virtual channel table (PID 0x1FFB). `names.json` doesn't hold the number the receiver knows a program by, so
  a click in the guide starts the channel and picks the program once the station has listed it. Switching restarts only the
  picture's encoder (~3 s).
- **Tuning.** RF channels 2–36 (54–608 MHz; 37 and up went to the 600 MHz auction). `web/tvband.js` draws the
  whole band as a strip: channels in the B210's window live, the others as last seen; click one to watch it. The receiver locks on in 5–20 s.
- **Finding stations.** *Find stations* looks at every channel's spectrum, the 7 or 8 in the B210's window at a time: an
  ATSC 1.0 station is a flat 6 MHz block with its pilot 309 kHz above the lower edge; a block without a pilot is
  marked *ATSC 3.0?* (OFDM, not decodable here). The list is kept in `data/vhf/tv/stations.json`,
  and station names, learnt when a channel is watched, in `names.json`.
- **Recording.** *Record* writes the program being watched as a fragmented MP4 (H.264 CRF 21, AAC 160 kb/s,
  deinterlaced), so a recording cut short still plays. About 45 MB a minute at 720p60. The recordings list plays,
  downloads and deletes them.
- **The tuner.** Watching or searching gives the B210 to the TV tab (`voice_control.json`: focus `pause`, owner `tv`); Stop
  gives it back to the tab that had it. Another tab's click takes it. If the tuner already covers what that tab wants, the TV
  plays on; if it has to move, the TV stops first (`Radio.on_takeover` → `Tv.taken_over`) and its page says "stopped: another
  tab took the tuner". Only a station search refuses (409/400) until it finishes. Spectrum sweeps wait while
  the TV holds the tuner. TV also lets go when it gives up after 5 demodulator restarts.
- **The IQ.** `tv_iq.py` receives radiod's RTP itself rather than through `pcmrecord -c`: after lost packets
  pcmrecord could leave the IQ shifted by part of a sample, and the demodulator then never locked again (100%
  errors until restarted). tv_iq fills a gap in the RTP timestamps (which count complex samples) with that many
  zero samples, and drains the socket into a 2 s buffer from a thread of its own: macOS caps a socket's buffer at
  8 MB (0.13 s of IQ), and GNU Radio, sharing the CPU, pauses longer than that now and then. It reports what was
  lost; the page shows it as radio data lost.
- **CPU** (measured with the RX888's own tuner, before the B210). About 4.5 of the Mac's cores while watching (demodulator 2.0, radiod 1.4, ffmpeg 0.6, kernel 0.4,
  tv_iq 0.3); no thread of the demodulator is busier than ~40% of a core, and tv_iq loses nothing, so it keeps
  up. Two savings were measured offline on a 12 s recording of channel 36 (clean, and with noise down to the
  threshold) and are kept as options, not used: radiod's 16-bit floats (`ENCODING_F16`, `tv_iq.py --f16`; half
  the 64 MB/s, every packet decoded the same as 32-bit) and 1.25 samples a symbol (`tv_atsc.py --sps 1.25`; 13%
  less demodulator CPU, faster to settle on weak signals). Together they took 4.8 → 4.2 cores live, but TV lost
  lock often that evening, so both were put back to rule them out; it kept losing lock without them (3 times in
  5 minutes, with a clean spectrum), so they weren't the cause, but they stay off until that is understood.
- **Gain.** TV uses the B210's one gain, 34 dB. 8VSB fails below about 18–20 dB over the noise, so a weak channel that keeps
  losing lock needs more signal (antenna aimed at the transmitters, or a preamp).
- **Giving up.** After 5 demodulator restarts in a row TV shows "the demodulator keeps failing" and gives the
  tuner back, so the voice session resumes without anyone pressing Stop.
- **Sound in step with the picture.** An AC-3 frame lost to reception leaves a 32 ms hole in the sound's
  timeline. Chrome plays sound samples back to back, so every hole put the sound further ahead of the picture
  (8.5 s of holes in 100 s of channel 20 with a fade). ffmpeg fills holes over 10 ms with silence
  (`aresample=async=1:min_hard_comp=0.01`), which moves no sound, only fills: the live audio is then frame after
  frame with no gaps, in step with the picture. Recordings get the same.
- **fMP4, not MPEG-TS, segments.** Given TS segments, hls.js rebuilds the AAC header itself and, in Chrome,
  labels plain AAC-LC as HE-AAC (`mp4a.40.5`). A few seconds in, Chrome's decoder then turns every 21 ms frame
  into twice as many samples and plays it an octave low: speech muffled past understanding, though ffmpeg's own
  decode of the same segments was perfect. Measured in the page: from the third second on, every 10 ms of what
  Chrome played matched the stream an octave down (r = 0.98) and the sound's centroid fell from 850 to 480 Hz.
  With fMP4 segments hls.js passes ffmpeg's header (`mp4a.40.2`) through untouched.
- **Diagnosis.** `POST /api/tv/dump {seconds}` saves the raw transport stream (every program, errors and all)
  to `data/vhf/tv/dumps`; `GET /api/tv` also reports `iq` (packets, lost ms, gaps) and the encoders' dropped
  chunks.
- **Needs** radiod with the `estimate_noise` fix in `patches/ka9q-radio-macos.patch` (an unpatched radiod crashes on
  any channel wider than about 2 MS/s), `brew install gnuradio ffmpeg` (sdrapp finds GNU Radio's Python from
  `gnuradio-companion`'s first line, or `SDRAPP_GR_PYTHON`). The page lists what's missing.

`GET /api/tv`, `POST /api/tv/start {channel, program?}`, `/api/tv/stop`, `/api/tv/program {program}`,
`/api/tv/record {on}`, `/api/tv/scan` (NDJSON progress), `GET /api/tv/live/{live.m3u8|init.mp4|segNNNNN.m4s}`, `GET /api/tv/spectrum`,
`GET/DELETE /api/tv/recordings[/{file}]`, `POST /api/tv/dump {seconds}`.

## Design notes

- **No mDNS.** radiod derives each multicast address from its name (`make_maddr`, an FNV-1 hash);
  `sdrapp/addr.py` does the same, so nothing depends on Bonjour resolving radiod's groups.
- **Loopback multicast.** radiod runs with `ttl = 0`, so every socket joins on 127.0.0.1.
- **Commands via [ka9q-python](https://github.com/HamSCI/ka9q-python)**, audio via sdrapp's own RTP receiver
  (`sdrapp/rtp.py`): ka9q-python's stream helpers assume the default interface and its
  `ensure_channel` verification times out on macOS, but its control and status calls work.
- **Channels expire on their own.** Each is created with a 30 s lifetime and refreshed every 10 s, so a
  crashed sdrapp never leaves radiod demodulating forever. AGC is enabled with an explicit command after
  creation (the flag in the create command doesn't take on this radiod; without it audio sits near −55 dBFS).
  radiod starts a new channel's AGC at low gain and climbs ~20 dB/s, so a fresh channel was silent for ~4 s;
  `agc_seed` gives it a starting gain (its own last gain, or the nearest settled channel's + 10 dB), and
  audio is at full level within half a second.
  Commands are UDP, and a band switch reopens ~50 channels at once: a lost AGC-on after the gain seed left a
  channel at that fixed gain (AM broadcast at 90 dB, 91% of samples clipped). So 1.5 s after a channel opens
  sdrapp reads radiod's status and switches AGC on again if it's off (a few channels at a time), and a status
  poll that finds it off does the same, at most every 30 s.
  Spectrum streams (display, panels, scans, voice_session.py) are `LeasedSpectrumStream`s with the same lease;
  stopping one cuts its lifetime to 1 s. ka9q-python's `remove_channel` only tunes a channel to 0 Hz, and
  radiod deletes it only when its lifetime runs out, so a stream without one leaks a channel on every
  rebuild. `python -m sdrapp.reap [--apply]` removes such leftovers (spectrum, 0 Hz, not sdrapp's).
- **Nothing slow on the event loop.** Audio to the pages (`/ws/audio`) is relayed on it, so a request that holds
  it for 0.5 s drops 0.5 s of every stream: the P25 tab's call list (thousands of recordings, polled every 2 s)
  cut FM audio every 2 s. File listings and database queries that can take long run in a thread
  (`asyncio.to_thread`), and the P25 call list parses each recording once.
- **SNR** is estimated as baseband power over (noise density × filter width).
- **Storage**: `data/hf/sdrapp.sqlite` (scans, detections, recordings, health, events) and
  `data/hf/recordings/*.wav`.

## API (selection)

| Method | Path | |
|---|---|---|
| GET | `/api/health` | radiod/front-end health |
| GET/POST | `/api/channels` | list / create `{freq_hz, mode, label}` |
| PATCH/DELETE | `/api/channels/{ssrc}` | retune `{freq_hz, mode}` / remove |
| POST/DELETE | `/api/channels/{ssrc}/record` | start / stop recording |
| POST | `/api/spectrum` | move/zoom the view `{center_hz, bin_hz}` |
| POST | `/api/scan/{band}` | scan now |
| POST | `/api/scan/{band}/stream` | the same scan as NDJSON: `{"partial": [hits]}` as found, then `{"done": result}` or `{"error": msg}` |
| POST | `/api/scans/stream` `{bands}` | several HF bands scanned at the same time (each is ~2 s of waiting for radiod's ~10 spectrum frames a second, so 8 bands take ~4 s, not ~19 s); a band's result per partial |
| POST | `/api/ssb/check/stream`, `/api/broadcast/fm/stereo/stream` | the SSB channel check and FM stereo probe, streamed the same way |
| GET/POST | `/api/tv`, `/api/tv/start`, `/api/tv/stop`, `/api/tv/record`, `/api/tv/scan` | broadcast TV (see [Broadcast TV](#broadcast-tv)) |
| GET/POST/DELETE | `/api/schedules`, `/api/watches` | server-side monitoring |
| GET | `/api/occupancy/{band}`, `/api/timeline/{band}`, `/api/health/history` | dashboard data |
| WS | `/ws/audio/{ssrc}` | u32 sample rate + int16 LE PCM per frame |
| WS | `/ws/spectrum` | f64 center, f32 bin width, u32 n, n × f32 dB |
| WS | `/ws/status` | channels, health, view, once a second |

## Known limits

- **One gain for the B210**, for every window. Very strong local signals may need less.
- **No RDS** on FM.
- **Transcription** is Whisper on-device (`sdrapp/speech.py`), for watches with *transcribe* as for the voice pages;
  its model (about 1.6 GB) downloads the first time. English only.
- **Power is relative.** The S-meter shows radiod's baseband power (dB), not calibrated dBm.
- Several browser tabs share the server's channels; each page uses the first listen channel.
- **USB drops.** If a radio drops off USB, its supervisor restarts radiod when it is back. A cable or port change is worth
  trying if it happens often.
- **One B210.** Airband, VHF-high, APRS, FM, TV, P25, UHF and the surveys share its 51 MHz window, so they take turns unless
  they are close together. HF is never affected.

## Tests

```bash
cd hf && ../.venv/bin/python -m pytest tests              # sdrapp
.venv/bin/python -m unittest discover tests               # the monitor and the B210's side (in the project's folder)
```

No radio is needed. They need `./setup.sh` to have been run: the tests of the RX888's unused VHF driver import
ka9q-radio's `rx888_vhf_demo`.

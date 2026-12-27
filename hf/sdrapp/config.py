# SPDX-License-Identifier: GPL-3.0-or-later
"""Settings, read from the environment (SDRAPP_*) with defaults for this Mac."""

import json
import os
from typing import Optional
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _env(name, default):
    return os.environ.get(f"SDRAPP_{name}", default)


@dataclass(frozen=True)
class Config:
    # radiod's status/command group (its "status =" name in radiod/rx888-*.conf)
    status_name: str = _env("STATUS", "sdrmon-hf-status.local")
    # radiod runs with ttl = 0, so all multicast stays on the loopback interface
    iface_addr: str = _env("IFACE", "127.0.0.1")
    # Group our channels send audio to; derived from this name like radiod does
    pcm_name: str = _env("PCM", "sdrmon-hf-pages.local")
    rtp_port: int = 5004
    # Web server
    host: str = _env("HOST", "127.0.0.1")
    port: int = int(_env("PORT", "8093"))
    # radiod process management
    radiod_script: Path = ROOT.parent / "scripts" / "run_radiod.sh"
    manage_radiod: bool = _env("MANAGE_RADIOD", "1") == "1"
    # Data
    data_dir: Path = Path(_env("DATA", str(ROOT.parent / "data" / "hf")))
    # Default spectrum view: the AM broadcast band
    spectrum_center_hz: float = 1.1e6
    spectrum_bins: int = 2048
    spectrum_bin_hz: float = 1000.0

    @property
    def max_freq_hz(self):
        return RUNTIME.adc_rate_hz / 2

    @property
    def db_path(self):
        return self.data_dir / "sdrapp.sqlite"

    @property
    def recordings_dir(self):
        return self.data_dir / "recordings"


# Modes offered in the UI -> radiod preset, output sample rate (None: the preset's own;
# the real rate is read back from radiod's status)
MODES = {
    "am": ("am", 12000),
    "sam": ("sam", 12000),
    "usb": ("usb", 12000),
    "lsb": ("lsb", 12000),
    "cwu": ("cwu", 12000),
    "cwl": ("cwl", 12000),
    "nfm": ("nfm", 24000),
    "wfm": ("wfm", None),
}
BAND_MODES = {"hf": ["am", "sam", "usb", "lsb", "cwu", "cwl", "nfm"], "vhf": ["wfm", "nfm", "am"]}

# radiod sample rate -> its config file. 64.8 MS/s covers 0-32 MHz, 129.6 MS/s covers 0-64 MHz.
RADIOD_CONFS = {64.8e6: "rx888-64", 129.6e6: "rx888-129"}        # radiod/<name>.conf

# the range of the RX888's own VHF/UHF tuner. Not used: the B210 has everything above 64 MHz (vhf/)
VHF_MIN_HZ, VHF_MAX_HZ = 24e6, 1700e6

CONFIG = Config()


def parse_lna(v) -> Optional[int]:
    """settings.json's vhf_lna: "auto" -> None, else a gain code clipped to 0-15."""
    if v is None or str(v).strip().lower() == "auto":
        return None
    try:
        return max(0, min(15, int(v)))
    except (TypeError, ValueError):
        return 0


class Runtime:
    """Settings the UI can change at run time, persisted in data/hf/settings.json."""

    def __init__(self, path: Path):
        self.path = path
        d = {}
        try:
            d = json.loads(path.read_text())
        except (OSError, ValueError):
            pass
        # None (not picked): the low band above 32 MHz is US public safety, so 0-64 MHz there and 0-32 elsewhere, for less CPU use
        self.adc_rate_set = d.get("adc_rate_hz")
        region = str(os.environ.get("SDRAPP_REGION") or d.get("region") or "us").lower()
        self.adc_rate_hz = float(self.adc_rate_set or (129.6e6 if region == "us" else 64.8e6))
        self.vga = int(d.get("vga", 6))
        # gain codes of the RX888's own VHF tuner, kept for the shared code: neither radio uses them here
        self.vhf_lna = parse_lna(d.get("vhf_lna", 0))
        self.hf_gain_db = d.get("hf_gain_db")        # None = automatic
        self.band = "hf"            # always: VHF is the B210's
        self.vhf_center_hz = d.get("vhf_center_hz")
        self.ft8_bands = d.get("ft8_bands")          # None = FT8 monitor off
        self.ft4_bands = d.get("ft4_bands")          # None = FT4 monitor off
        self.wspr_bands = d.get("wspr_bands")        # None = WSPR monitor off
        self.cw_bands = d.get("cw_bands")            # None = CW skimmer off
        self.sstv_on = bool(d.get("sstv_on", False))
        self.qth = d.get("qth", "CM87")              # receiver's Maidenhead locator (FT8 map, distances)
        self.region = d.get("region", "us")          # us, iaru1, jp, ...: regional frequencies (sdrapp/region.py, read at start)
        self.adsb_feed = bool(d.get("adsb_feed", True))      # aircraft from the adsb.fi online feed (else only our own)
        self.ssb_transcribe = bool(d.get("ssb_transcribe", True))   # transcribe what the SSB Voice page plays
        self.stats_reset = dict(d.get("stats_reset") or {})        # page -> time its counts start from (web/statsreset.js)

    def save(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps({"adc_rate_hz": self.adc_rate_set, "vga": self.vga,
                                         "vhf_lna": "auto" if self.vhf_lna is None else self.vhf_lna,
                                         "hf_gain_db": self.hf_gain_db, "band": self.band,
                                         "vhf_center_hz": self.vhf_center_hz, "ft8_bands": self.ft8_bands, "ft4_bands": self.ft4_bands, "wspr_bands": self.wspr_bands, "cw_bands": self.cw_bands, "qth": self.qth, "region": self.region, "sstv_on": self.sstv_on,
                                         "adsb_feed": self.adsb_feed, "ssb_transcribe": self.ssb_transcribe,
                                         "stats_reset": self.stats_reset}))


RUNTIME = Runtime(CONFIG.data_dir / "settings.json")

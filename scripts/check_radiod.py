# SPDX-License-Identifier: GPL-3.0-or-later
"""Is this project's radiod really receiving? Opens a temporary channel and measures the sample rate.

check_radiod.py [status name] [MHz] [preset]
"""
import secrets
import sys
import time
from pathlib import Path

from ka9q import RadiodControl

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "vhf"))
from sdrapp.addr import maddr  # noqa: E402

SECONDS = 10
name = sys.argv[1] if len(sys.argv) > 1 else "b210-status.local"
mhz = float(sys.argv[2]) if len(sys.argv) > 2 else 100.0
preset = sys.argv[3] if len(sys.argv) > 3 else "am"

def status():
    """Channel status with the front end's values (nested in ka9q-python's dict) alongside."""
    d = ctl.poll_status(ssrc, 3.0).to_dict()
    return {**d, **(d.get("frontend") or {})}


ctl = RadiodControl(maddr(name), client_id="sdrmon-check", interface="127.0.0.1")
ssrc = secrets.randbelow(0x7FFFFFFF - 1000) + 1000
ctl.create_channel(frequency_hz=mhz * 1e6, preset=preset, sample_rate=48000 if preset == "wfm" else 12000, agc_enable=1,
                   destination=maddr(name.replace("-status", "-pcm")), ssrc=ssrc, lifetime=3000)
try:
    time.sleep(2)
    t0, a = time.time(), status()
    time.sleep(SECONDS)
    t1, b = time.time(), status()
    for key in ("description", "frequency", "first_lo_frequency", "input_samprate", "baseband_power", "noise_density",
                "if_power", "rf_gain", "ad_over", "output_data_packets"):
        print(f"{key:20} {b.get(key)}")
    rate = (b["input_samples"] - a["input_samples"]) / (t1 - t0)
    want = b["input_samprate"]
    print(f"measured rate        {rate / 1e6:.3f} of {want / 1e6:.3f} MS/s ({100 * rate / want:.1f}%)")
    sys.exit(0 if abs(rate / want - 1) < 0.03 else 1)
finally:
    ctl.set_channel_lifetime(ssrc, 50)
    ctl.close()

# SPDX-License-Identifier: GPL-3.0-or-later
"""Run the tests on a fresh install's settings, whatever this machine has: sdrapp/region.py and sdrapp/config.py's
RUNTIME are read when the modules are imported, and the tests' expectations (band edges, APRS, 60 m channels,
the Bay locator, a 129.6 MS/s ADC) are the defaults. So the region is US and the data directory an empty one
(data/hf/settings.json with another locator or ADC rate made tests fail, issue #1). The tests that check other
regions set SDRAPP_REGION themselves (in a child process) or patch what they need."""
import atexit
import os
import shutil
import tempfile

os.environ["SDRAPP_REGION"] = "us"
os.environ["SDRAPP_DATA"] = tempfile.mkdtemp(prefix="sdrapp-tests-")
atexit.register(shutil.rmtree, os.environ["SDRAPP_DATA"], True)

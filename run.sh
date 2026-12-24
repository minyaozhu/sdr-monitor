#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Start the monitor, and the B210's radiod with it. Open http://127.0.0.1:8091. Ctrl-C stops both.
cd "$(dirname "$0")" && exec .venv/bin/python -m sdrmon

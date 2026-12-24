# SPDX-License-Identifier: GPL-3.0-or-later
"""sdrapp: a browser SDR and monitoring app for one radio, built on ka9q-radio's radiod.
Here it runs twice: hf/ for the RX888 (0-64 MHz) and vhf/ for the USRP B210 (above that).

radiod owns the radio and does the channelizing; sdrapp is its only client. It creates and
tunes channels, relays their audio and the spectrum to the browser, runs scans and
recordings, and keeps a log in SQLite.
"""

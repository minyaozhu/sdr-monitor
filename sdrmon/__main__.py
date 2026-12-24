# SPDX-License-Identifier: GPL-3.0-or-later
"""python -m sdrmon: the combined monitor at http://127.0.0.1:8091"""
import logging
import os
import socket
import sys

from aiohttp import web

from .server import make_app

port = int(os.environ.get("SDRMON_PORT", "8091"))
sock = socket.socket()
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    sock.bind(("127.0.0.1", port))       # before anything touches a radio: a second copy stops here
except OSError:
    sys.exit(f"Port {port} is in use. The monitor may already be running: http://127.0.0.1:{port}")
logging.basicConfig(level=logging.WARNING, format="%(asctime)s %(name)s %(levelname)s %(message)s")
web.run_app(make_app(), sock=sock, access_log=None, shutdown_timeout=3)

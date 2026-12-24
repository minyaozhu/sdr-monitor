# SPDX-License-Identifier: GPL-3.0-or-later
"""Pass a page's request on to sdrapp and stream back its answer, unchanged. Proxy headers a client sent
(X-Forwarded-For, ...) are passed on too, so sdrapp still asks remote visitors for its password."""
import asyncio

import aiohttp
from aiohttp import WSMsgType, web
from yarl import URL

HOP = {"connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"}
OURS = {"host", "origin", "content-length"}         # server.py has checked Host and Origin; aiohttp sets its own
NO_LIMIT = aiohttp.ClientTimeout(total=None, sock_connect=5)       # scans stream for minutes


def _target(request):
    return URL(request.raw_path.removeprefix("/both"), encoded=True)


async def http(request, session, offline="sdrapp isn't running", body=None):
    headers = [(k, v) for k, v in request.headers.items() if k.lower() not in HOP | OURS]
    if body is None and request.body_exists:       # radio_for may have read it already; read() keeps it
        body = await request.read()
    try:
        up = await session.request(request.method, _target(request), headers=headers, data=body, timeout=NO_LIMIT,
                                   allow_redirects=False, auto_decompress=False)
    except (aiohttp.ClientError, asyncio.TimeoutError):
        return web.json_response({"detail": offline}, status=503)
    async with up:
        r = web.StreamResponse(status=up.status, reason=up.reason)
        for k, v in up.headers.items():
            if k.lower() not in HOP:
                r.headers.add(k, v)
        await r.prepare(request)
        try:
            async for chunk in up.content.iter_any():
                await r.write(chunk)
            await r.write_eof()
        except (aiohttp.ClientError, ConnectionError):
            if request.transport:           # cut off: the page must not take it for the whole answer
                request.transport.close()
    return r


async def socket(request, session, open_socket, offline="sdrapp isn't running"):
    skip = HOP | OURS
    headers = [(k, v) for k, v in request.headers.items()
               if k.lower() not in skip and not k.lower().startswith("sec-websocket")]
    try:
        up = await session.ws_connect(_target(request), headers=headers, max_msg_size=0,
                                      timeout=aiohttp.ClientWSTimeout(ws_close=2))
    except (aiohttp.ClientError, asyncio.TimeoutError):
        return web.json_response({"detail": offline}, status=503)
    async with up:
        ws = await open_socket(request)

        async def copy(a, b):
            async for m in a:
                if m.type == WSMsgType.BINARY:
                    await b.send_bytes(m.data)
                elif m.type == WSMsgType.TEXT:
                    await b.send_str(m.data)
        tasks = [asyncio.create_task(copy(ws, up)), asyncio.create_task(copy(up, ws))]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        code = up.close_code
        await ws.close(code=code if code and (code in (1000, 1001, 1011) or 3000 <= code < 5000) else 1000)
    return ws

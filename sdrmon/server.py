# SPDX-License-Identifier: GPL-3.0-or-later
"""The web server. It answers the calls that rx888-radio's Radio page makes (web/, a copy with small changes), but
with two receivers behind them, both live: band "hf" is the RX-888 (through rxapp), band "vhf" the USRP B210."""
import asyncio
import contextlib
import json
import logging
import weakref
from pathlib import Path

from aiohttp import WSMsgType, web

from .b210 import B210, GAIN, HIGH, LOW, MODES
from .rx888 import RX888, Refused
from .rx888 import MODES as HF_MODES
from .wire import Client

log = logging.getLogger(__name__)
WEB = Path(__file__).resolve().parent.parent / "web"
B, R = web.AppKey("b210", B210), web.AppKey("rx888", RX888)
SOCKETS = web.AppKey("sockets", set)
routes = web.RouteTableDef()


@web.middleware
async def local_only(request, handler):
    """Only pages served from here may use the radios: refuse other sites' scripts and rebound host names.
    Errors go back the way the page reads them, {"detail": ...}."""
    host = request.headers.get("Host", "")
    if host.rsplit(":", 1)[0] not in ("127.0.0.1", "localhost"):
        raise web.HTTPForbidden(text="Open this page at http://127.0.0.1")
    if request.headers.get("Origin", f"http://{host}") != f"http://{host}":
        raise web.HTTPForbidden(text="Requests from other sites are refused.")
    try:
        r = await handler(request)
    except Refused as e:
        r = web.json_response({"detail": str(e)}, status=e.status)
    except ConnectionError as e:
        r = web.json_response({"detail": str(e)}, status=503)
    except (ValueError, KeyError, TypeError) as e:
        r = web.json_response({"detail": str(e)}, status=400)
    if not r.prepared:
        r.headers["Cache-Control"] = "no-cache"
    return r


async def open_socket(request):
    ws = web.WebSocketResponse(heartbeat=20)
    await ws.prepare(request)
    request.app[SOCKETS].add(ws)
    return ws


async def close_sockets(app):
    """First thing on shutdown, so open pages don't hold up giving the radios back."""
    await asyncio.gather(*(ws.close(code=1001) for ws in list(app[SOCKETS])), return_exceptions=True)


async def serve(ws, client, on_message, *background):
    """Run a socket until the page leaves or a part ends, then stop every part and wait for its clean-up."""
    async def read():
        async for m in ws:
            if m.type == WSMsgType.TEXT:
                await on_message(json.loads(m.data))
    tasks = [asyncio.ensure_future(c) for c in (read(), client.pump(), *background)]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for t in done:
            if t.exception() and not isinstance(t.exception(), (ConnectionError, ValueError, KeyError, TypeError)):
                log.error("socket", exc_info=t.exception())
    finally:
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        with contextlib.suppress(Exception):
            await ws.close()


async def nothing(_):
    pass


def channels(app):
    return [*app[R].channels.values(), *(c.to_dict() for c in app[B].channels.values())]


def info(app):
    b, r = app[B], app[R]
    return {"band_modes": {"hf": HF_MODES, "vhf": list(MODES)}, "max_freq_hz": r.coverage, "vhf_range_hz": [LOW, HIGH],
            "vhf": b.info(), "gain_range_db": GAIN, "radios": {"hf": r.last, "vhf": b.health()}}


# -- what the page asks for -----------------------------------------------------------------------------
@routes.get("/api/info")
async def get_info(request):
    return web.json_response(info(request.app))


@routes.get("/api/region.js")
async def get_region(request):
    try:
        text = await request.app[R].region_js()
    except Exception:
        text = "// rxapp isn't running: the page uses its US defaults"
    return web.Response(text=text, content_type="text/javascript")


@routes.get("/api/channels")
async def get_channels(request):
    return web.json_response(channels(request.app))


@routes.post("/api/channels")
async def post_channel(request):
    d = await request.json()
    if d["band"] == "vhf":
        return web.json_response((await request.app[B].create(d["freq_hz"], d["mode"])).to_dict())
    return web.json_response(await request.app[R].create(d["freq_hz"], d["mode"]))


@routes.patch(r"/api/channels/{ssrc:\d+}")
async def patch_channel(request):
    ssrc, d, b, r = int(request.match_info["ssrc"]), await request.json(), request.app[B], request.app[R]
    d = {k: d[k] for k in ("freq_hz", "mode", "filter_hz", "stereo") if d.get(k) is not None}
    if ssrc in b.channels:
        flt = d.get("filter_hz", ...)
        if flt is not ... and flt and not (len(flt) == 2 and -150e3 <= flt[0] < flt[1] <= 150e3):
            raise ValueError("filter_hz is [low, high] in Hz")
        ch = await b.tune(b.channels[ssrc], d.get("freq_hz"), d.get("mode"), flt, d.get("stereo"))
        return web.json_response(ch.to_dict())
    if ssrc in r.channels:                  # only ours: never another rxapp page's channel
        return web.json_response(await r.tune(ssrc, d))
    raise Refused(404, "that channel is gone")


@routes.post("/api/vhf/gain")
async def post_gain(request):
    await request.app[B].set_gain((await request.json())["gain_db"])
    return web.json_response({"ok": True})


@routes.get(r"/ws/audio/{ssrc:\d+}")
async def ws_audio(request):
    ws = await open_socket(request)
    ssrc, b, r, client = int(request.match_info["ssrc"]), request.app[B], request.app[R], Client(ws, 100)
    if ssrc in b.channels:
        end = b.subscribe(ssrc, client)
        try:
            await serve(ws, client, nothing)
        finally:
            end()
    elif ssrc in r.channels:
        await serve(ws, client, nothing, r.audio(ssrc, client))
    else:
        await ws.close(code=4404)
    return ws


@routes.get("/ws/panels")
async def ws_panels(request):
    """As rxapp's: the page sends {"ranges": [[lo, hi], ...]}. HF ranges go to rxapp; the B210's window is feed 0."""
    ws = await open_socket(request)
    b, r, client, wanted, feeds = request.app[B], request.app[R], Client(ws, 24), asyncio.Queue(), []

    def tell():
        client.put({"coverage_hz": r.coverage, "scan": None, "vhf": b.info(), "feeds": feeds,
                    "radios": {"hf": r.last, "vhf": b.health()}})

    def on_info(f):
        nonlocal feeds
        if f != feeds:                      # before the frames that use the new ids
            feeds = f
            tell()

    async def on_message(d):
        ranges = [[float(lo), float(hi)] for lo, hi in d["ranges"]]
        wanted.put_nowait([x for x in ranges if 0 <= x[0] < x[1] <= r.coverage])
        tell()
        for frame in list(b.history.values())[-16:]:
            client.put(frame)

    async def repeat():
        seen = None
        while True:
            now = (b.center, b.ok, r.last["ok"], r.coverage)
            if now != seen:
                seen = now
                tell()
            await asyncio.sleep(0.2)
    b.clients.add(client)
    try:
        await serve(ws, client, on_message, repeat(), r.panels(wanted, on_info, client.put))
    finally:
        b.clients.discard(client)
    return ws


@routes.get("/ws/status")
async def ws_status(request):
    ws = await open_socket(request)
    client = Client(ws, 2)

    async def repeat():
        while True:
            client.put({"channels": channels(request.app), **info(request.app)})
            await asyncio.sleep(1)
    await serve(ws, client, nothing, repeat())
    return ws


@routes.get("/")
async def page(request):
    return web.FileResponse(WEB / "index.html")


def make_app(b210=None, rx888=None):
    app = web.Application(middlewares=[local_only])
    app[B], app[R], app[SOCKETS] = b210 or B210(), rx888 or RX888(), weakref.WeakSet()
    app.on_shutdown.append(close_sockets)

    async def life(app):
        await app[R].start()
        await app[B].start()
        yield
        await app[B].stop()
        await app[R].stop()
    app.cleanup_ctx.append(life)
    app.router.add_routes(routes)
    app.router.add_static("/", WEB)
    return app

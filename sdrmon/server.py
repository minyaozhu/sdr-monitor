# SPDX-License-Identifier: GPL-3.0-or-later
"""The web server. web/ is rx888-radio's interface; its calls (/api, /ws) go to one of two sdrapps: hf/ for
what the RX888 covers, vhf/ for everything above that, on the B210 (radio_for says which). web/explore.html
is this project's page: one tuner over both radios, its calls under /both."""
import asyncio
import contextlib
import json
import logging
import re
import weakref
from pathlib import Path

from aiohttp import WSMsgType, web
from yarl import URL

from . import proxy, ssbrecord
from .archive import Recorder
from .login import Gate
from .radios import B210, GAIN, HF_MODES, RX888, VHF_MODES, VHF_RANGE, Refused
from .services import DATA, Services
from .wire import Client

log = logging.getLogger(__name__)
WEB = Path(__file__).resolve().parent.parent / "web"
B, R = web.AppKey("b210", B210), web.AppKey("rx888", RX888)
SOCKETS = web.AppKey("sockets", set)
SWITCHING = web.AppKey("switching", set)
GATE = web.AppKey("gate", Gate)
routes = web.RouteTableDef()


@web.middleware
async def gate(request, handler):
    """Only pages served from here may use the radios, and from another device only after signing in (login.py).
    Errors go back the way the page reads them, {"detail": ...}."""
    answer = request.app[GATE].check(request)
    if answer is not None:
        return await answer if asyncio.iscoroutine(answer) else answer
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
    return [*app[R].channels.values(), *app[B].channels.values()]


def info(app):
    b, r = app[B], app[R]
    return {**{k: {"paused": x.paused, "busy": x.backend.busy} for k, x in (("b210", b), ("rx888", r))}, "band_modes": {"hf": HF_MODES, "vhf": VHF_MODES}, "max_freq_hz": r.coverage, "vhf_range_hz": VHF_RANGE,
            "vhf": b.info(), "gain_range_db": GAIN, "radios": {"hf": r.last, "vhf": b.last}}


# -- Explore: either radio ------------------------------------------------------------------------------
@routes.get("/both/api/info")
async def get_info(request):
    return web.json_response(info(request.app))


@routes.get("/both/api/channels")
async def get_channels(request):
    return web.json_response(channels(request.app))


@routes.post("/both/api/channels")
async def post_channel(request):
    d = await request.json()
    return web.json_response(await request.app[B if d["band"] == "vhf" else R].create(d["freq_hz"], d["mode"], bool(d.get("auto"))))


@routes.patch(r"/both/api/channels/{ssrc:\d+}")
async def patch_channel(request):
    ssrc, d = int(request.match_info["ssrc"]), await request.json()
    d = {k: d[k] for k in ("freq_hz", "mode", "filter_hz", "stereo") if d.get(k) is not None}
    for radio in (request.app[B], request.app[R]):
        if ssrc in radio.channels:          # only ours: never another page's channel
            return web.json_response(await radio.tune(ssrc, d))
    raise Refused(404, "that channel is gone")


@routes.post("/both/api/vhf/gain")
async def post_gain(request):
    await request.app[B].call("POST", "/api/vhf/gain", {"gain_db": (await request.json())["gain_db"]})
    return web.json_response({"ok": True})


@routes.post("/both/api/{radio:b210|rx888}/pause")
async def pause(request):
    """The top bar's buttons. A recording isn't cut short unasked."""
    b, d = request.app[B if request.match_info["radio"] == "b210" else R], await request.json()
    if type(d["paused"]) is not bool:
        raise ValueError("paused is true or false")
    if d["paused"] and not b.paused and not d.get("force"):
        for path, what in (("/api/tv", "TV"), ("/api/channels", "A channel")):
            with contextlib.suppress(ConnectionError, Refused):
                got = await b.call("GET", path)
                if any(x.get("recording") for x in (got if isinstance(got, list) else [got])):
                    return web.json_response({"detail": f"{what} is being recorded"}, status=409)
    t = asyncio.create_task(b.backend.pause(d["paused"]))
    request.app[SWITCHING].add(t)               # it takes some seconds: the page watches /both/api/info
    t.add_done_callback(lambda t: (request.app[SWITCHING].discard(t), t.cancelled() or t.exception() is None
                                   or log.error("pausing the %s", b.backend.name, exc_info=t.exception())))
    return web.json_response({"paused": d["paused"]})


@routes.get("/both/ws/status")
async def ws_status(request):
    ws = await open_socket(request)
    client = Client(ws, 2)

    async def repeat():
        while True:
            client.put({"channels": channels(request.app), **info(request.app)})
            await asyncio.sleep(1)
    await serve(ws, client, nothing, repeat())
    return ws


@routes.get("/both/")
@routes.get("/both/index.html")
@routes.get("/survey.html")
@routes.get("/uhf.html")
async def moved(request):
    """Pages Explore replaced in Dec 2026: bookmarks go there, on the same range."""
    k = "uhf" if request.path == "/uhf.html" else request.query.get("range", "")
    raise web.HTTPFound("/#" + (k if k in ("hf", "vhf", "uhf", "lband", "sband", "cband") else "explore"))


# -- every page -----------------------------------------------------------------------------------------
@routes.get("/both/ws/panels")
@routes.get("/ws/panels")
async def ws_panels(request):
    """As sdrapp's: the page sends {"ranges": [[lo, hi], ...]}. Those go to the RX888; feed 0 is the B210's window,
    unless the page says {"vhf": false}: with no page to show it to, the B210 doesn't work it out."""
    ws = await open_socket(request)
    b, r, client = request.app[B], request.app[R], Client(ws, 200)     # room for the last pictures, sent at once
    ask_b, ask_r, said, asked = asyncio.Queue(), asyncio.Queue(), {"hf": {}, "vhf": {}}, None
    b210 = asyncio.Event()

    def tell():
        hf, vhf = said["hf"], said["vhf"]
        client.put({"coverage_hz": r.coverage, "feeds": hf.get("feeds", []), "vhf": {**b.info(), **(vhf.get("vhf") or {})},
                    "band": hf.get("band", "hf") if asked else "vhf", "scan": (hf if asked else vhf).get("scan"),
                    "radios": {"hf": r.last, "vhf": b.last}})

    def heard(band):
        def on_info(d):
            if d != said[band]:             # before the frames that use a new feed's id
                said[band] = d
                if asked is not None:
                    tell()
        return on_info

    async def on_message(d):
        nonlocal asked
        ranges = [[float(lo), float(hi)] for lo, hi in d["ranges"]]
        asked = [x for x in ranges if 0 <= x[0] < x[1] <= r.coverage]
        ask_r.put_nowait(asked)
        if d.get("vhf", True):
            ask_b.put_nowait([])
            b210.set()

    async def b210_panels():
        await b210.wait()
        await b.panels(ask_b, heard("vhf"), client.put)

    async def repeat():
        seen = None
        while True:
            now = (b.last["ok"], b.last["error"], r.last["ok"], r.coverage)
            if now != seen and asked is not None:
                seen = now
                tell()
            await asyncio.sleep(0.5)
    await serve(ws, client, on_message, repeat(), r.panels(ask_r, heard("hf"), client.put), b210_panels())
    return ws


SERVICES = "airband|safety|marine|aprs|uhf|p25"
B210_CALLS = re.compile(rf"/(api|ws)/({SERVICES}|tv|survey|vhf|broadcast/(?:fm|dab)|scan/(fm|air|2m|wx))(/|$)")
EITHER = {"/api/region", "/api/region.js", "/api/broadcast/stations", "/api/broadcast/sw/now"}      # the same from both
B210_PAGES = {"airband", "aprs", "marine", "p25", "uhfvoice", "tv", "safety"}


async def radio_for(request):
    """Which radio's sdrapp answers a page's call."""
    app, path = request.app, request.path.removeprefix("/both")
    asked = request.query.get("radio")                  # the mixed pages say: safety.html, broadcast.js
    if asked in ("rx888", "b210"):
        return app[R if asked == "rx888" else B]
    if m := re.match(r"/(?:api/channels|ws/audio)/(\d+)", path):
        return app[B if await app[B].owns(int(m[1])) else R]
    if path == "/api/channels" and request.method == "POST":
        return app[B if (await request.json()).get("band") == "vhf" else R]
    if m := re.match(rf"/api/({SERVICES})(?:/clip/([^/]+)|/|$)", path):
        session = m[2] or request.query.get("session")  # one recorded on the RX888 is still read from there
        return app[R if session and not (DATA / m[1] / Path(session).name).is_dir() else B]
    if m := re.match(r"/api/tv/recordings/([^/]+)", path):
        return app[B if (DATA / "tv" / "recordings" / m[1]).exists() else R]
    if path.startswith("/api/adsb"):                    # the B210 hears the aircraft; the online feed is fetched once, by the same one
        return app[B if app[B].health and not app[B].paused else R]
    if B210_CALLS.match(path):
        return app[B]
    if path in EITHER and not app[R].last.get("ok") and app[B].last.get("ok"):
        return app[B]                                   # only the B210 is plugged in
    page = URL(request.headers.get("Referer", "")).path
    return app[B if Path(page).stem in B210_PAGES else R]


async def sdrapp(request):
    """Every other call the pages make."""
    radio = await radio_for(request)
    if request.headers.get("Upgrade", "").lower() == "websocket":
        return await proxy.socket(request, radio.http, open_socket, radio.offline)
    return await proxy.http(request, radio.http, radio.offline)


@routes.get(rf"/api/{{service:{SERVICES}}}")
async def service_info(request):
    """A service's session, with both radios' sessions in its list."""
    radio, app = await radio_for(request), request.app
    if request.query.get("radio") == "rx888":
        return await sdrapp(request)
    d = await radio.call("GET", request.path_qs)
    other = app[R] if radio is app[B] else app[B]
    with contextlib.suppress(ConnectionError, Refused):
        d["sessions"] = sorted({*d["sessions"], *(await other.call("GET", request.path))["sessions"]}, reverse=True)
    return web.json_response(d)


@routes.get("/api/tv/recordings")
async def tv_recordings(request):
    out = []
    for radio in (request.app[B], request.app[R]):
        with contextlib.suppress(ConnectionError, Refused):
            out += await radio.call("GET", request.path)
    return web.json_response(out)


@routes.post("/api/region")
async def region(request):
    """Settings apply to both."""
    with contextlib.suppress(ConnectionError, Refused):
        await request.app[B].call("POST", "/api/region", await request.json())
    radio = await radio_for(request)
    return await proxy.http(request, radio.http, radio.offline, await request.read())


@routes.get("/")
async def page(request):
    return web.FileResponse(WEB / "index.html")


def make_app(b210=None, rx888=None, services=None, gate_=None):
    app = web.Application(middlewares=[gate])
    real, services = services is None, services or Services()
    app[GATE] = gate_ or Gate()
    app[B], app[R], app[SOCKETS] = b210 or B210(backend=services.vhf), rx888 or RX888(backend=services.hf), weakref.WeakSet()
    app[SWITCHING] = set()
    app.on_shutdown.append(close_sockets)

    archive = Recorder(app[R], app[B]) if real else None

    async def life(app):
        if archive:
            await archive.rescue()
        await services.start()
        await app[R].start()
        await app[B].start()
        if archive:
            archive.start()
        yield
        if archive:
            await archive.stop()
        await app[B].stop()
        await app[R].stop()
        await services.stop()
    app.cleanup_ctx.append(life)
    app.router.add_routes(routes)
    app.router.add_routes(ssbrecord.routes)
    app.router.add_route("*", "/{path:(?:both/)?(?:api|ws)/.*}", sdrapp)
    app.router.add_static("/", WEB)
    return app

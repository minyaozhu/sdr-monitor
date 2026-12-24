# SPDX-License-Identifier: GPL-3.0-or-later
"""Who may use the monitor, as in rx888-radio: on this Mac (http://127.0.0.1 or localhost) anyone; from anywhere
else, such as through tailscale serve, whoever signs in. The password is sdrapp's (hf/sdrapp/auth.py,
data/hf/auth.json), and the sdrapps check the same sign-in."""
import html
import importlib.util
from pathlib import Path
from urllib.parse import quote

from aiohttp import web

from .services import DATA, ROOT

_spec = importlib.util.spec_from_file_location("sdrmon._auth", ROOT / "hf" / "sdrapp" / "auth.py")
auth = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(auth)
PASSWORD_FILE = DATA.parent / "hf" / "auth.json"
LOCAL = ("127.0.0.1", "localhost")
PROXY_HEADERS = {h.decode() for h in auth.PROXY_HEADERS}


class Gate:
    def __init__(self, password_file: Path = PASSWORD_FILE):
        self.auth = auth.Auth(password_file)

    def check(self, request):
        """None: go on. Otherwise the answer to give instead (or an HTTPForbidden raised)."""
        host = request.headers.get("Host", "")
        proxied = any(k.lower() in PROXY_HEADERS or k.lower().startswith("tailscale-") for k in request.headers)
        if request.headers.get("Origin", f"http://{host}") not in (f"http://{host}", f"https://{host}"):
            raise web.HTTPForbidden(text="Requests from other sites are refused.")
        if host.rsplit(":", 1)[0] in LOCAL and not proxied:
            return None
        if request.path == "/login":
            return self.login(request)
        if request.path == "/logout":
            r = web.Response(status=303, headers={"Location": "/login"})
            r.del_cookie(auth.COOKIE, httponly=True, secure=True, samesite="Lax")
            return r
        if self.auth.valid(request.cookies.get(auth.COOKIE, "")):
            return None
        if request.path.removeprefix("/both").startswith(("/api/", "/ws/")):
            return web.json_response({"detail": "login required"}, status=401)
        return web.Response(status=303, headers={"Location": "/login?next=" + quote(request.path_qs, safe="")})

    async def login(self, request):
        form = await request.post() if request.method == "POST" else {}
        go, err = str(form.get("next") or request.query.get("next") or "/"), ""
        if go[:1] != "/" or go[1:2] in ("/", "\\") or any(ord(c) < 32 for c in go):       # only to our own pages
            go = "/"
        if request.method == "POST":
            if not self.auth.cfg():
                err = "No password is set. On the Mac, in hf/: ../.venv/bin/python -m sdrapp.auth set-password"
            elif self.auth.check_password(str(form.get("password", ""))):
                r = web.Response(status=303, headers={"Location": quote(go, safe="/?&=%#:,+~")})
                r.set_cookie(auth.COOKIE, self.auth.token(), max_age=auth.SESSION_SEC, httponly=True, secure=True, samesite="Lax")
                return r
            else:
                err = "Wrong password, or too many tries: wait 10 minutes."
        return web.Response(content_type="text/html", headers={"Cache-Control": "no-store"}, text=auth.PAGE.format(
            err=f'<p class="err">{html.escape(err)}</p>' if err else "", next=html.escape(go, quote=True)))

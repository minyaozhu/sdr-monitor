# Remote access

Only the Mac it runs on can open SDR Monitor, and no password is asked there. To use it from your other devices, over
[Tailscale](https://tailscale.com) (its HTTPS must be on for your account):

```bash
(cd hf && ../.venv/bin/python -m sdrapp.auth set-password)            # once; one password for both radios
tailscale serve --bg 8091                                             # your own devices only, not the internet
```

Then open the address it prints and sign in. It lasts 30 days on each device, or until you open `/logout` there.

To open it in any browser, without Tailscale on that device, use `tailscale funnel --bg 8091` instead. The sign-in page is then
on the public internet, so use a strong password.

`tailscale funnel --https=443 off` ends either.

The sign-in is checked in `sdrmon/login.py`, and again by each radio's backend.

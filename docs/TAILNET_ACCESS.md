# Opening MCK from other devices on your tailnet

MCK has no sign-in of its own, and its API changes tasks, agents and files. So
it keeps listening on `127.0.0.1:3021` only, and Tailscale Serve on the same
machine is the one way in from your other devices. Serve is tailnet only: it is
never Tailscale Funnel, which would publish MCK to the internet.

```
phone / laptop on the tailnet
   │  https://<machine>.<tailnet>.ts.net:3021
   ▼
tailscale serve (on the MCK machine)  ── adds Tailscale-User-Login
   │  http://127.0.0.1:3021
   ▼
MCK (Next.js, loopback only)  ── src/proxy.ts checks host, login, origin
```

## What MCK checks

Nothing changes until you set `MCK_TAILNET_HOSTS`. Once it is set:

- The listed names are added to Next's `allowedDevOrigins`, so `next dev`
  serves its scripts and hot reload to a browser on the tailnet name (Next 16
  blocks cross-origin dev resources from any host it does not know).
- A request that came through Serve must have a listed `Host` and carry a
  `Tailscale-User-Login` that is listed in `MCK_TAILNET_LOGINS`. Serve passes
  the client's `Host` through unchanged, so a tailnet device can send
  `Host: localhost:3021`; MCK therefore decides by the headers Serve always
  sets (`X-Forwarded-For` with the device's tailnet address,
  `X-Forwarded-Proto: https`, `X-Forwarded-Host`, and `Tailscale-User-*` for
  user devices), not by the `Host`. Next fills in its own `X-Forwarded-*` on
  every request with local values (`http`, a loopback address), which do not
  count. The same rule applies to a request on a listed name. Serve sets that header for the tailnet
  user who opened the page and removes any copy the client sent. Devices that
  are tagged (not owned by a user) get no login and are refused.
- On a listed name, a request that changes something (`POST`, `PUT`, `PATCH`,
  `DELETE`) must come from that same `https://` origin, and no browser request
  may come from another site, apart from following a link to the board. This
  stops a web page on your phone from driving MCK through Serve. Following a
  link counts only as a top-level page (`Sec-Fetch-Dest: document`), not as
  a page loaded into a frame, and every response on a listed name carries
  `Content-Security-Policy: frame-ancestors 'none'` and
  `X-Frame-Options: DENY`, so no site can frame the board.
- Requests marked as Funnel traffic are refused.
- A request that looks like it came through Tailscale (a `*.ts.net` Host, a
  `Tailscale-User-*` header or the forwarding headers above) on a name that is
  not listed, including `localhost`, is refused.
- Requests made on the MCK machine itself to `localhost` / `127.0.0.1` (no
  proxy in between) behave exactly as before.

A malformed entry in either setting (a port, a scheme, a wildcard, a name that
does not end in `.ts.net`, a login without `@`), or a value that is not blank
but has no entries (only commas), turns tailnet access off:
tailnet requests are refused with a message naming the bad entry, and local
use is unaffected.

> **Never turn on Serve for MCK without both settings.** With
> `MCK_TAILNET_HOSTS` unset the guard is off and every request passes, so
> `tailscale serve` on port 3021 would hand the board, with no sign-in, to
> every device on the tailnet. Set `MCK_TAILNET_HOSTS` and
> `MCK_TAILNET_LOGINS` and restart MCK first, then run `tailscale serve`.

## Set it up

1. Find the machine's tailnet name: `tailscale status --self` or the Tailscale
   admin console (for example `desk-pc.tail1234.ts.net`). Find your login name
   on the same page (for example `you@github` or `you@example.com`).
2. Add both to `.env.local` in the MCK checkout:

   ```env
   MCK_TAILNET_HOSTS=desk-pc.tail1234.ts.net
   MCK_TAILNET_LOGINS=you@github
   ```

   Both are comma separated and compared exactly.
3. Start MCK on loopback, as it already is: `npm run dev:n8n` binds
   `127.0.0.1:3021`. A plain `npm run dev` lets Next listen on every interface,
   which would let tailnet devices reach port 3021 directly, around Serve and
   its login header; use `dev:n8n`, or add `--hostname 127.0.0.1`. Restart MCK
   after changing `.env.local`.
4. On the MCK machine, publish it to the tailnet:

   ```sh
   tailscale serve --bg --https=3021 http://127.0.0.1:3021
   ```

5. Check that Funnel is off. `tailscale funnel status` (or
   `tailscale serve status`) must not show `Funnel on` for port 3021. If it
   does, run `tailscale funnel --https=3021 off`.
6. On another device on the tailnet, open
   `https://desk-pc.tail1234.ts.net:3021`.

## Undo

```sh
tailscale serve --https=3021 off
```

Then remove `MCK_TAILNET_HOSTS` and `MCK_TAILNET_LOGINS` from `.env.local` and
restart MCK.

## Limits

- The guard trusts `Tailscale-User-Login` because only Serve can reach MCK.
  That holds only while MCK listens on `127.0.0.1`; on `0.0.0.0` any tailnet or
  LAN device could send the header itself.
- The Local Control Panel's links to other apps (`127.0.0.1:3001`,
  `127.0.0.1:3088`, ...) still point at the MCK machine's loopback, so they do
  not open from another device.
- The Docker/Railway image (`scripts/start-tailscale.sh`) serves on its own
  Tailscale node and is not affected unless you set these variables there.

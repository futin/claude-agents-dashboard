# Remote access — reaching the dashboard, and the origin badge

Both servers bind all interfaces, so **every route below works with zero app-code changes**. None of them is required.

| Route | URL | Notes |
|---|---|---|
| **localhost** | `http://localhost:5174` (dev) / `:4173` (prod) | the default; nothing to set up |
| **LAN** | `http://<lan-ip>:5174` / `:4173` | the `Network:` URL Vite prints. Free, but the IP moves when the network does, and writes need `ANSWER_TOKEN` (read-only without one) |
| **Tailscale** | `http://<host>.<tailnet>.ts.net:4173` (prod) / `:5174` (dev) | recommended for away-from-home — stable hostname, private, no auth gate needed. Dev needs `allowedHosts` ([tailscale-setup](../workflows/tailscale-setup.md)) |
| **any other tunnel** | ngrok / Cloudflare / `ssh -L` … | works too, but read the warning below first |

## Why Tailscale is the recommended away-from-home option

A tailnet is a private WireGuard network between your own devices, so the dashboard never
touches the public internet. **Device identity is the auth** — only devices signed into
your Tailscale account can connect, there is no URL to guess, and traffic is end-to-end
encrypted. That is *stronger* than a shared LAN, which is why the write gate trusts it.

## Who may write

Reads stay open. Every write route runs one gate, `refuseWrite` in `server/api.ts`: a trusted peer passes, and so does `Authorization: Bearer <ANSWER_TOKEN>`
from any address. One read asks the same question: `GET /api/routines/:name` hides the file's secrets from a peer that may not write
([routines](routines.md#security)). `trustTailnet` is **Settings › Shared › Trust tailnet devices**, default on, live without a restart.

| Peer | `trustTailnet` | token set? | valid bearer? | result |
|---|---|---|---|---|
| local | any | any | any | allow |
| tailnet | on | any | any | allow |
| tailnet | off | yes | yes | allow |
| tailnet | off | yes / no | no | 403 |
| lan / unknown | any | yes | yes | allow |
| lan / unknown | any | yes / no | no | 403 |

So with no token set, a device reaching the dashboard by its LAN IP without Tailscale is **read-only**; the same phone on the same Wi-Fi using the `ts.net` URL is
a tailnet peer and writes. A tailnet-range address alone is not enough: carriers, hotels and other VPNs hand out `100.64.0.0/10` addresses too, so such a
peer is `tailnet` only when its connection arrived on this machine's own Tailscale address, and `unknown` otherwise (#804).

The switch is itself a write (`POST /api/settings`): a tailnet device that turns it off loses its own write access from the next request, and this machine,
always `local`, can turn it back on. Turn it off and use the token if you **share the tailnet**: tagged devices and users of other tailnets this machine is
shared with have tailnet addresses, and are trusted while it is on. After an edit of `.dashboard-settings.json` by hand, check the switch: one trailing comma
makes the file unreadable as JSON, the defaults apply, and the tailnet is trusted again whatever the text says.

**Two kinds of write.** Every route behind the write gate is one of these, and the docs use the two terms in exactly this sense.
`test/guards/write-paths.test.ts` holds the full list of each, and fails on a non-GET route that is in neither.

- **Session write path** — the remote-answer switch (`REMOTE_ANSWER`, or the runtime pill) is checked *before* the gate, and off means 404. There are **four**,
  counted by feature: [answer](remote-answer.md), [plan](remote-plan.md), [message](remote-message.md) and [spawn](spawn.md) (start and both stops,
  and the start and hide of a task a session proposed).
  `POST /api/transcribe` ([dictation](dictation.md)) rides the switch too but acts on no session, so it is not a fifth path.
- **Gate-only write** — the write gate and nothing else: settings, the switch itself, the [push](push-notify.md) routes the hooks POST to, pins, open folder,
  git fetch, pull and push, [accounts](accounts.md), hub actions and [routines](routines.md). `POST /api/routines/validate` writes nothing and sits outside the gate.

Gate-only is the intended posture for that second set, not an oversight. The switch is a runtime kill switch for *acting on sessions remotely*, not an auth
boundary — the gate above is the boundary. `POST /api/settings` and `POST /api/remote-answer` cannot sit behind it, or turning the switch off would lock out
turning it back on. The push routes must keep working with remote answering off, because push notification is independent of it. The rest touch no
session — a routine's Run now starts a new headless one, never acts on one.

**Resolving the peer.** `resolvePeer` (`server/lib/origin.ts`, which carries the rules and why each fails closed) decides from the socket address, the
`X-Forwarded-For` entries that proxies on this machine appended, and the `X-Dashboard-Local-Address` stamp of Vite's dev proxy. What each route looks like
to it:

| Path | socket | XFF at the API | peer |
|---|---|---|---|
| hook / curl on this machine → API | 127.0.0.1 | — | local |
| desk browser → Vite → API | 127.0.0.1 | `127.0.0.1` | local |
| phone → serve → Vite → API (dev) | 127.0.0.1 | `100.x.y.z,127.0.0.1` | tailnet |
| phone → serve → API (prod on 4173) | 127.0.0.1 | `100.x.y.z` | tailnet |
| tailnet device → `100.x:5174` directly | 127.0.0.1 | `100.x.y.z` | tailnet |
| CGNAT neighbour → this machine's hotspot address, `:5174` | 127.0.0.1 | `100.x.y.z`, stamped with the hotspot address | unknown |
| CGNAT neighbour → this machine's hotspot address, `:4173` | 100.x.y.z | ignored | unknown |
| tailnet device → `100.x:4173` directly | 100.x.y.z | ignored | tailnet |
| LAN device → `192.168.x:5174` (any forged XFF) | 127.0.0.1 | `…,192.168.1.5` | lan |
| LAN device → `192.168.x:4173` | 192.168.1.5 | ignored | lan |

**Residual risks, accepted:**

- **A loopback proxy that does not set `X-Forwarded-For`** makes all its clients look `local`. Vite, `tailscale serve`, ngrok and cloudflared all set it; any
  new front proxy must too.
- **Any local process** can write, and can claim any peer by sending its own `X-Forwarded-For`. It can already read `~/.claude` and `.env`, so this adds
  nothing. An `ssh -L` forward sets no header, so its clients are `local` too: whoever can ssh in already has the machine.
- **The browser-side guards are the only barrier for trusted peers.** Nothing stands behind them for a page in the desk or phone browser, even with a
  token set (below).
- **Tailnet trust is coarse** — tagged devices and shared-in users count, as above.
- **The Tailscale address is recognised by its shape**, a tailnet-range host route, not by asking Tailscale. Another VPN or a hostile DHCP server that gives
  this machine a CGNAT `/32` is still trusted. So is a neighbour on the same link that knows this machine's Tailscale address and sends to it there, if the OS
  accepts that packet on the wrong interface. Turn the switch off on networks where that matters.
- **Containerised runs** see every client — the desk browser, the host's `tailscale serve` and the hooks alike — arrive from the bridge gateway, which
  classifies `lan`. Docker Desktop's published ports deliver LAN traffic from that same gateway, so trusting it would trust the LAN; a container run needs
  `ANSWER_TOKEN` to write, and both compose files forward it.
- **Lookout** reaches the dashboard by this machine's tailnet host on a plain port, so it is a tailnet peer: it writes while the switch is on, or with the
  switch off when its configured bearer matches `ANSWER_TOKEN`.

The trade-off of Tailscale: every connecting device needs the app, so you can't hand the URL to someone who isn't on your tailnet.

> ⚠️ **If you pick a public tunnel instead** (ngrok, Cloudflare, …), understand what it
> exposes: *every* read endpoint is open — full transcripts, chat history,
> `/api/git-stats` (pinned repos' paths and branch names), and `/api/configs/file`
> (config file bodies, with a settings file's or plugin manifest's `env` / `headers` / `apiKeyHelper` values redacted, secret-shaped strings scrubbed and the rest of it readable),
> the routine files (`/api/routines`), the routine run log and the errors of failed launches (all three with secret-shaped strings scrubbed; a peer that
> may write gets a single routine file raw) — to anyone with the link. And if you have
> set `CLAUDE_BIN`, so is [spawn](spawn.md) for anyone holding the token. A tunnel client
> terminates on loopback, so the write gate trusts it only through `X-Forwarded-For`: the
> tunnel must set that header (ngrok and cloudflared do), or every client of it reads
> `local` and writes. Set `ANSWER_TOKEN` at minimum, and put auth at the edge (ngrok Basic Auth / Cloudflare
> Access), or add an app-level gate. The origin badge reads **`public`** on such a
> connection, which is the reminder. ngrok's free tier also interposes an interstitial
> page, and a stable Cloudflare hostname needs an owned domain.
>
> A public tunnel's hostname also has to go in **`ALLOWED_HOSTS`** (e.g. `ALLOWED_HOSTS=.ngrok.app`), or every request through it is a 403 from the
> Host guard below — in prod and dev alike, since the same list feeds Vite's `allowedHosts`.

## Browser-side guards

Three checks run on every request, before any route or on every response, all from `server/lib/request-guard.ts`, whose header says what each one stops. None is
about other machines; they stop a web page in *your own* browser from using the dashboard as a back door.

- **Host allowlist (DNS rebinding).** Loopback, IP literals, single-label names, `*.localhost`, `*.local` and `*.ts.net` pass without config; any other name is a
  403 until `ALLOWED_HOSTS` lists it: an exact name, a `.suffix` rule (which also matches the apex) or `*`. `*` opens **every read route** to a rebinding page
  from any site the browser visits; writes stay gated. Prefer a `.suffix` rule (`.ngrok.app`). This is the prod twin of the
  [Vite guard](../workflows/tailscale-setup.md).
- **Cross-site writes (CSRF).** A non-GET request that a browser sends for another site is a 403, another port on localhost included. A request with neither
  `Sec-Fetch-Site` nor `Origin` is not a browser and passes, which is how the hooks and `curl` keep working.
- **Framing (clickjacking).** Every response forbids framing, in dev through Vite's `server.headers`. Lookout's Viewer frames the dashboard on purpose and still
  works, because it goes through Lookout's own proxy, which drops `X-Frame-Options` and puts the hub's origin in `frame-ancestors`. No setting allows another
  framer.

## Which route am I on? (the origin badge)

The pill on the Board card of the Sessions aside is the write gate's own verdict on *your browser*. `public` is the one worth noticing: a tunnel, or an address
the dashboard cannot place.

Setting Tailscale up, publishing to the tailnet with `pnpm tailnet` and phone usage are in [tailscale-setup.md](../workflows/tailscale-setup.md).

## Gotchas

- **After an edit of `WEB_PORT`, restart `pnpm dev` and run `pnpm tailnet` again.** Config is read once, at startup, and tailscaled keeps the old
  registration ([tailscale-setup](../workflows/tailscale-setup.md#after-a-change-of-web_port)); until both are done the phone sees a 502.
- **The host must be awake.** Tailscale doesn't wake a sleeping machine; disable sleep (or use `caffeinate`) if you rely on away-from-home access.
- **Docker runs need `ANSWER_TOKEN` to write**, in three places: [docker](../workflows/docker.md#writes-need-answer_token).

<!-- docs-sync:
  sources:
    - server/lib/origin.ts
    - server/lib/request-guard.ts
    - client/src/components/OriginBadge.tsx
    - vite.config.ts
    - server/api.ts
    - package.json
    - scripts/tailnet.ts
  kind: subsystem
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->

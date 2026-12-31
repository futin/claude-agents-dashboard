# Tailscale setup

The one-time steps for reaching the dashboard over a tailnet, publishing it with `pnpm tailnet`, and using it from a phone. Why Tailscale is the
recommended route, and how the write gate treats a tailnet peer, is in [remote-access](../subsystems/remote-access.md).

## Tailscale setup (one-time, optional)

1. Install Tailscale on the host (menu-bar app, `brew install --cask tailscale` or
   [tailscale.com/download](https://tailscale.com/download)) and on the phone (App
   Store / Play Store). On WSL the Windows app is enough: `pnpm tailnet` uses its CLI, from the default `C:\Program Files\Tailscale` folder, when no native
   one is found.
2. Sign both into the **same account** (free personal plan covers 3 users / 100 devices).
3. MagicDNS is on by default; find the host's stable hostname with `tailscale status` or
   in the admin console — it looks like `<host-name>.<tailnet>.ts.net`.

Dev works over the tailnet too (`:5174` — Vite proxies `/api` locally), unlike a
single-port public tunnel. **This is the mode to use while iterating**: prod (`:4173`)
static-serves the built `client/dist`, so every change needs a `pnpm build` *and* a
`pnpm start` restart, while dev hot-reloads and needs neither.

> ⚠️ **`allowedHosts` in `vite.config.ts` is what makes dev-over-tailnet work.** Vite
> ≥5.4.12 rejects any `Host` header that isn't localhost or a bare IP (a DNS-rebinding
> guard), so a MagicDNS name 403s with *"Blocked request. This host is not allowed."* —
> LAN access never hit this because a LAN URL is an IP. The leading dot on `.ts.net`
> allows subdomains and scopes the exemption to tailnet hostnames instead of disabling
> the check (`allowedHosts: true`); `ALLOWED_HOSTS` entries are appended, and `*` there does mean `true`. Delete that entry and phone-over-tailnet dev breaks
> with a 403, not a hang.
>
> **A suffix rule is not enough on its own.** `tailscale serve --http` advertises this
> node under *two* names — the fully-qualified `<host>.<tailnet>.ts.net`, which `.ts.net`
> matches, and the bare single-label short name `http://<host>:<port>`, which has no dot
> and so matches nothing. The short name is the first URL `tailscale serve` prints, so it
> is the one that gets bookmarked, and it 403s on a socket that is otherwise healthy —
> which reads as a broken proxy target and sends you auditing the serve registration
> instead of the Host header. `magicDnsShortName()` in `vite.config.ts` therefore asks
> `tailscale status --json` for `Self.DNSName` and allows its first label too. It is
> best-effort: no Tailscale, no MagicDNS, a logged-out node or a hung CLI all add nothing
> and leave dev as it was. It cannot use `os.hostname()` — a node's tailnet name is set in
> the admin console and routinely differs from the machine's own hostname.
>
> **The proxy target stays `127.0.0.1`, not `localhost`.** A literal address needs no
> resolver and cannot land on `::1` while the dev server holds only the IPv4 wildcard.
> `test/infra/tailnet.test.ts` asserts the emitted command against `http://127.0.0.1:<port>`.

## Publishing to the tailnet (`pnpm tailnet`)

`scripts/tailnet.ts` registers a `tailscale serve` from this node's tailnet address to the
local port the dashboard actually holds. All three script names run it; `tunnel` is the
older one, kept because the tooltip on the disabled mic button names it, and
`tailnet:local` is `tailnet` with `--http` already applied.

```bash
pnpm tailnet                # HTTPS on 443 → WEB_PORT
pnpm tailnet -- --http      # plain HTTP, tailnet port == WEB_PORT
pnpm tailnet:local          # the same --http shape, no `--` needed
pnpm tailnet status
pnpm tailnet down           # and `pnpm tailnet:local down`
pnpm tailnet -- --dry-run   # print the tailscale command, run nothing
```

`parseArgs` accepts `[up|down|status] [--http|--https] [--dry-run]` in any order, so every
subcommand composes with the `:local` entry point: `pnpm tailnet:local status`,
`pnpm tailnet:local down`, `pnpm tailnet:local --dry-run`.

**HTTPS on 443 is the default.** Tailscale fronts the local port with a real TLS
certificate, so the phone bookmark is just `https://<host>.<tailnet>.ts.net` — no port, no
cert warnings. Requires **HTTPS certificates enabled once** in the tailnet admin console
(DNS page); the script prints that as one of its remedies if the serve is refused. `--bg`
persists across reboots; `pnpm tailnet down` (or `tailscale serve reset`, which also clears
every other project's) stops it. A plain-HTTP registration needs `pnpm tailnet:local down`, with `WEB_PORT` still at the number it was made with.

**`--http` is the escape hatch**, and it mirrors the number: the tailnet listener and the
loopback target carry the same port. Reach for it when HTTPS cannot serve — a tailnet that
never enabled certificates. When another project on this node already holds 443, [HTTPS on another port](#https-ports-are-per-node-not-per-account) comes
first, because it keeps dictation working. `--http` is not
a weaker perimeter (the hop is WireGuard-encrypted end to end, and the HTTP exists only
between tailscaled and a loopback socket) but it *is* not a secure context, so dictation
renders disabled on it. The script says so after registering.

**`WEB_PORT` is the only target, and there is no `prod` option.** The tailnet route exists
to be iterated against, and `WEB_PORT` is the Vite UI, which hot-reloads. Prod (`PORT`)
static-serves the built `client/dist`, so nothing you change appears there until
`pnpm build` plus a `pnpm start` restart — `client/dist` is gitignored, so pulling never
refreshes it either, which used to be the usual reason the origin badge went missing
through the tunnel while dev showed it fine. Offering a second target would also put a
second number back into a script whose entire point is that there is only ever one. To
front prod, type the `tailscale serve` yourself and own the copy of the port that creates.

Optional for browsing — the plain port URL works with no serve step at all — but no longer
optional for one feature: [dictation](../subsystems/dictation.md)'s `getUserMedia` call refuses to run
outside a secure context, so a plain-http tailnet URL or LAN IP can never record. This step
went from "nicer bookmark" to "the only way a phone dictates" without any change of its own.

**Never Funnel.** Every read endpoint here is open — full transcripts, chat history,
`/api/git-stats` repo paths and branch names, `/api/configs/file` config bodies (settings and plugin-manifest `env` / `headers` / `apiKeyHelper` values redacted, secret-shaped strings scrubbed, the rest readable),
the routine files, the routine run log and the errors of failed launches (secret-shaped strings scrubbed) — and with `CLAUDE_BIN` set, [spawn](../subsystems/spawn.md) starts
a real Claude Code session on this machine. The tailnet *is* the perimeter;
`tailscale funnel` is the one command that removes it. `test/infra/tailnet.test.ts` asserts the
word never appears in the script.

### After a change of `WEB_PORT`

Run `pnpm tailnet` (or `pnpm tailnet:local`) again: what tailscaled already holds does not follow `.env`.

- **HTTPS**: the listener is always 443, so the next `pnpm tailnet` replaces the old target. Until then `pnpm tailnet status` says where 443 points.
- **Plain HTTP**: the listener has the old number itself, so the new registration goes beside it, and `pnpm tailnet:local down` switches off only today's
  `WEB_PORT`. `up --http`, `down --http` and `status` read `tailscale serve status --json` and name every other plain-HTTP listener that points at its own
  number, whether something listens behind it, and the command that removes it. The script does not remove one by itself: backlog-manager registers the same
  shape on the same node, and tailscaled does not say which project a listener belongs to.
- **A foreground `tailscale serve`** (one that runs without `--bg`) holds its listener only while it runs. It is not named as a left-over: no `off` ends it, and
  tailscaled refuses `pnpm tailnet` on a port it holds. `pnpm tailnet status` names it, which `tailscale serve status` does not, and a `pnpm tailnet down` that
  fails on its port says that it holds the listener. Stop that command to free the port.

### When the CLI does not run

`could not start <path>: <reason>` with exit code 2 means the tailscale program itself did not run, so logging in or claiming the operator flag will not help.
On WSL with the Windows CLI, check that WSL may start Windows programs. A refusal by tailscale passes on its own exit code.

### Why a script and not the one-liner it replaced

`pnpm tunnel` used to be literally `tailscale serve --bg 5174`. A serve registration stores
a **copy** of the port inside tailscaled — outside this repo, outside git, surviving
reboots — while the port the dashboard holds comes out of `.env` through `loadConfig`. This
machine's `.env` already sits on a non-default `WEB_PORT`, so the two had drifted, and the
symptom is a bare 502 from Tailscale on the phone, which reads as a Tailscale fault rather
than a stale mapping. This section used to carry a "keep them in sync" warning as the only
defence.

Now the number is written in exactly one place — `.env`, read by the same `loadConfig` the server
and `vite.config.ts` read — and the script asks for it. `test/infra/tailnet.test.ts` asserts
against the script's own source text that no dashboard port literal appears in it at all;
443 is allowed, as the named `HTTPS_LISTEN_PORT`, because it is a Tailscale listener number
and not a dashboard port.

Ported from backlog-manager's `scripts/tailnet.mjs`, which exists for the same reason one
variable over. Two things differ deliberately: that repo has its own `.env` reader because
its port is read by docker compose, where this one reuses `loadConfig`; and it serves plain
HTTP only, because it has no dictation to keep in a secure context.

### HTTPS ports are per node, not per account

Each *node* gets its own MagicDNS name and its own certificate — `<host>.<tailnet>.ts.net`.
Its ports are shared across every project on it, and paths can subdivide one of them (`--set-path=/x`). `tailscale serve status` lists what is registered.

`tailscale serve --https` takes any port; the script uses 443 because it is the one that needs no number in the URL. When another project holds 443, serve
the dashboard over HTTPS on another port by hand:

```bash
tailscale serve --bg --https=<another port> http://127.0.0.1:<WEB_PORT>
```

The URL then ends in `:<another port>`, and it is still a secure context, so dictation works. You own that registration: `pnpm tailnet down` does not remove it
(`tailscale serve --https=<another port> off` does), and it does not follow a change of `WEB_PORT`. Plain `--http` is the second choice, because dictation
does not work on it.

## Phone usage

- Keep the Tailscale VPN toggle **on** — set-and-forget, negligible battery, works over
  cellular and foreign wifi alike.
- Bookmark the stable hostname; it never changes when the LAN IP does.
- The remote-answer flow (the pulsing `Answer` tab → option buttons in the drawer — see
  [remote-answer](../subsystems/remote-answer.md)) works from anywhere; the hook still talks to
  `127.0.0.1` on the host and is untouched by any of this.
- [Dictation](../subsystems/dictation.md)'s mic needs the HTTPS route above specifically — over a plain
  tailnet port or a LAN IP it renders disabled and says why, rather than failing silently.

<!-- docs-sync:
  sources:
    - vite.config.ts
    - scripts/tailnet.ts
  kind: workflow
  verified: e999257e2149af2f44da80a1ed1ccc6fa0566e5b
-->

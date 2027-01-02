# Running in Docker

The repo ships one multi-stage `Dockerfile` (`deps` → `dev` / `build` → `runtime`,
node:24-alpine) and two compose files. In both, the container gets a **read-only** mount
of your host `~/.claude` — the transcripts it scans.

```bash
# production image — serves built client + API on http://localhost:4173
CLAUDE_CREDENTIALS_JSON=$(scripts/host-credentials.sh) docker compose up --build

# dev image — Vite hot-reload on http://localhost:5174, source bind-mounted
pnpm dev:docker
```

`pnpm dev:docker` expands to `docker compose -f docker-compose.dev.yml up --build` with
`HOST_LAN_IP` and `CLAUDE_CREDENTIALS_JSON` pre-filled from the two helper scripts.
The dev image always uses 5174 inside, whatever `WEB_PORT` your `.env` sets; for another host port, change the left number of the `5174:5174` line under
`ports:` in `docker-compose.dev.yml`.

## Writes need `ANSWER_TOKEN`

Inside a container every client — the desk browser, the host's `tailscale serve` and the hooks alike — arrives from the bridge gateway, which the write gate
classifies as LAN, so a container run is read-only without a token ([remote-access](../subsystems/remote-access.md#who-may-write)). Set `ANSWER_TOKEN` in the
host `.env` (both compose files forward it), enter it in the browser under Settings › Local › Connection, and put it in `~/.claude/hooks/dashboard-token`
(`$CLAUDE_CONFIG_DIR/hooks/` when that variable is set).

## What the helper scripts bridge

Two things a container can't reach on its own:

- **Usage bars need the OAuth token**, which lives in the host macOS Keychain — a Linux
  container has no `security` binary. `scripts/host-credentials.sh` reads it on the host
  and passes the blob in as `CLAUDE_CREDENTIALS_JSON`. Omit it and the bars fail open
  (everything else still works, falling back to the mounted
  `~/.claude/.credentials.json` if present).
- **Phone access:** Vite inside a container only sees its own bridge IP, not the host's
  LAN IP, so its printed `Network:` URL is useless. `scripts/lan-ip.sh` passes
  `HOST_LAN_IP` in and the dev server prints a `Phone (LAN):` line with the address a
  phone should actually open. Tailscale access is unaffected — it runs on the host and
  forwards to the published ports.

## Container-specific behavior

- The **process-liveness gate is auto-disabled** (`server/lib/config.ts`
  `isDockerContainer()` detects `/.dockerenv`): the container only sees its own process
  namespace, so `lsof` could never find the host's `claude` processes and would force
  every session to idle. Override either way with `SKIP_PROC_SCAN`. See
  [session status](../subsystems/session-status.md#the-status-machine-the-left-dot).
- The dev compose bind-mounts the source but keeps the container's own Linux
  `node_modules` (an anonymous volume shadows the host's).
- **State lives on the `dashboard-state` volume, mounted at `/data`.** `~/.claude` is mounted read-only, and `/app` is the container's own writable layer, which
  a recreate (`docker compose up --build`) throws away. So the runtime stage sets `DASHBOARD_STATE_DIR=/data` and the production compose file mounts a named
  volume there; the six state files live on it — `.dashboard-settings.json`, `.remote-answer.json`, `.started-tasks.json`, `.usage-ledger.jsonl`, `.usage-history.jsonl` and
  `.usage-profile.json` (the last three under `accounts/<accountUuid>/` once the container can see a login folder, [accounts](../subsystems/accounts.md)) — and survive a rebuild, beside the `.plugin-trim/` directory of trimmed-spawn settings files. `docker compose down -v` deletes the
  volume and them with it. The dev compose needs none of this: it bind-mounts the repo, so those files already sit in your checkout.
- **Usage alerts do not send in these images.** The alert detector files each reading under the signed-in account, which it reads from `~/.claude.json`. Both
  compose files mount only `~/.claude`, so it finds no account and stops there (`onUsageReading`, `server/lib/usage-alerts.ts`).
  Mounting that file as well lets alerts send, but without their dedupe claim: the claim, `~/.claude/dashboard/usage-alerts-by-account.json`,
  sits under the Claude root (`claudeHome()`: `$CLAUDE_CONFIG_DIR` when set) on purpose so a prod and a dev dashboard
  on one machine find each other's claim. In these images
  that path is inside the read-only `~/.claude` mount, so the claim write always fails. When a dashboard on the host has already written the file, the
  container reads that old copy again at every usage reading, so it sends the same "limit reached" or "limit reset" push at each one until the host updates
  the file. When there is no file, the claim lives in the server's memory: a restart forgets it, and a dashboard on the host never sees it, so the push can
  arrive twice. Do not mount `~/.claude.json` to get alerts; run the server on the host. See [push notifications](../subsystems/push-notify.md).
- **The What's new drawer and the version chip are empty in these images.** `.dockerignore` drops `.git` and `node:24-alpine` ships no `git` binary,
  so the releases reader (`server/lib/releases.ts`) has no checkout to read and answers its empty shape — designed behavior, not a broken state. Same fix
  as dictation and spawn below: run the server on the host.
- **Dictation is unavailable in these images.** `config.ts` reads `WHISPER_MODEL`,
  `WHISPER_BIN` and `FFMPEG_BIN`, but neither compose file passes them and the
  `node:24-alpine` stages install neither `whisper-cli` nor `ffmpeg` — so `probeTranscribe`
  fails, `/api/health` reports `transcribe: false`, and the mic never renders (which is the
  designed no-engine behavior, not a broken state). Running the server on the host is the
  supported way to use it; see [dictation-setup](dictation-setup.md).
- **Spawning a session is unavailable in these images too.** `config.ts` reads `CLAUDE_BIN`,
  but neither compose file passes it and no stage installs the `claude` CLI — so `probeSpawn`
  fails, `/api/health` reports `spawnAvailable: false`, and the Board card's `+ New session` button never
  renders. Same designed no-binary behavior as dictation above, and the same fix: run the
  server on the host. See [spawn](../subsystems/spawn.md).
- **Automatic OAuth token renewal is out for the same reason.** It renews by making the CLI
  do it — `claude auth status`, then one cheap `claude -p … --model haiku` turn
  (`server/lib/token-refresh.ts`) — so in these images both steps hit ENOENT, and the
  usage bars fall back to the plain "token expired" hint. The failed try backs off like any other, to one an hour
  while the token stays expired; `USAGE_AUTO_REFRESH=false` turns the attempts off.
- **Push notifications need their three variables passed in explicitly.** `.env` is in
  `.dockerignore` and the runtime stage copies only `server/`, `shared/` and the built
  client, so `loadConfig()` finds no file in the production image. Both compose files
  therefore list `NTFY_TOPIC`, `NTFY_SERVER` and `DASHBOARD_PUBLIC_URL` bare under
  `environment:`, which Compose resolves from your shell **or** the project's `.env` on the
  host — the values reach the container even though the file does not. Bare rather than
  `VAR=${VAR}` because Compose drops an unset variable in that form, while the `=` form
  injects an empty string that `config.ts` counts as set. ⚠️ `DASHBOARD_PUBLIC_URL` has no
  default, and a `localhost` value would resolve inside the container's own network
  namespace — so the tailnet hostname is the only useful one here. See
  [the section below](#docker).
- **The desk channel is not wired into either compose file.** `config.ts` reads a fourth
  push variable, `NTFY_TOPIC_DESK`, and neither `environment:` list mentions it — so the
  production image cannot be given a desk topic at all, and every push goes to `NTFY_TOPIC`,
  which is exactly what an empty desk topic does anywhere. The dev image escapes this
  because it bind-mounts the repo, so `loadConfig()` reads `.env` itself and picks up
  whatever is in the file.

## Docker

`.env` never reaches the production image — it is in `.dockerignore`, and the runtime stage
copies only `server/`, `shared/` and the built client. The compose files therefore pass the
three variables through explicitly, resolved from your shell **or** from the project's
`.env` on the host:

```yaml
environment:
  - NTFY_TOPIC
  - NTFY_SERVER
  - DASHBOARD_PUBLIC_URL
```

Listed bare, without `=${...}`: Compose omits an unset variable in that form, whereas
`VAR=${VAR}` injects an empty string, and `loadConfig` tests `!== undefined`, so an empty
string counts as set.

`ANSWER_TOKEN` is passed through the same way, beside them. Inside a container every client — a hook on the host included — arrives from the bridge
gateway, which the write gate classifies as LAN, so without a token the image is read-only and every hook POST that would raise a push is refused. Put
the same value in `~/.claude/hooks/dashboard-token` (`$CLAUDE_CONFIG_DIR/hooks/` when that variable is set) ([remote-access](../subsystems/remote-access.md)).

⚠️ `DASHBOARD_PUBLIC_URL` matters most here. It has no default anywhere, and inside a
container even a hand-written `localhost` would resolve to the container's own network
namespace — so the tailnet hostname is the only useful value.

<!-- docs-sync:
  sources:
    - Dockerfile
    - docker-compose.yml
    - docker-compose.dev.yml
    - .dockerignore
    - scripts/host-credentials.sh
    - scripts/lan-ip.sh
    - server/lib/config.ts
    - server/lib/usage-alerts.ts
  kind: workflow
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->

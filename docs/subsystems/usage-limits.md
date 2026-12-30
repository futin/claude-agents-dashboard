# Usage limits (the account gauges)

The shell's account chip shows two progress bars — **5h** and **Week** — the same account
rate-limit utilization Claude Code's `/usage` reports: as micro-meters on the chip itself,
full size in its popover. Where that chip lives and how it is fed is
[account-header](account-header.md); everything below is where the numbers come from. Unlike the session rows,
these are **not on disk**: `lib/usage.ts` fetches them live from Anthropic using your
local credentials. Under each bar sits a **time strip** (`lib/usage-pace.ts` +
`client/src/lib/pace.ts`) that answers the question a bare percentage can't: *at this
pace, do I run dry before the window resets?*

## Mechanism

One fetch cycle runs per signed-in [account](accounts.md#limits-and-recording), each as described here with its own token, cache and pace samples. The chip and
the readers that know only one account get the default one's; [the Usage pages](usage-tab.md#several-accounts) can ask for any. What follows names the main login's files; another folder has its own Keychain entry and
`.credentials.json`.

- **Endpoint:** `GET https://api.anthropic.com/api/oauth/usage`, headers
  `Authorization: Bearer <token>`, `anthropic-beta: oauth-2025-04-20`,
  `anthropic-version: 2023-06-01`. **Private/undocumented** — may change between CLI
  versions. **Always hits api.anthropic.com** — first-party account API; must NOT follow
  `ANTHROPIC_BASE_URL`/`CLAUDE_CODE_API_BASE_URL` (those aim model inference at a
  proxy/gateway — Bedrock/Vertex/Ollama/LiteLLM — with no such route; that misroute
  returned `null` bars in practice). `CLAUDE_USAGE_BASE_URL` overrides for tests only;
  the request is protocol-aware (http vs https). `test/usage/usage-cycle.test.ts` uses it to run the whole cycle (`refreshNow` / `fetchUsage`) against a
  local server, with `setUsageCycleDeps()` standing in for the keychain read, the renewal spawn and the four recorders the recording branch feeds, so no
  test touches the keychain, spawns a renewal or writes a history or ledger file.
- **Response shape:** windows are **top-level**
  (`{ five_hour:{utilization,resets_at}, seven_day:{…}, … }`), *not* wrapped in
  `rate_limits`. `mapUsage()` accepts both shapes defensively and is pure, unit-tested on
  its own (`test/usage/usage.test.ts`).
- **Token:** read from the macOS keychain
  (`security find-generic-password -s "Claude Code-credentials"`, an async `runChild` (`server/lib/child-run.ts`) with a hard 5 s limit, so a slow or prompting keychain
  neither blocks the event loop nor holds the cycle), falling back to
  `~/.claude/.credentials.json` → `claudeAiOauth.accessToken`. `$CLAUDE_CONFIG_DIR/.credentials.json` (`claudeHome()`) takes its place only
  where that folder is the main login or no [account](accounts.md#login-folders) can be named. Expired tokens are
  skipped. Only two results of `security` count as "no item" (`judgeKeychain`): no program could be started, which is every host but a Mac (`ENOENT`, or
  `EACCES` on WSL, where a `PATH` folder may not be searched), or it exits 44 (`errSecItemNotFound`). A timeout, a locked keychain, a refused prompt and any
  other code mean the keychain could not be asked: a usable token in another store still wins, and without one the read is `unread` (see **Status**). ⚠️ The first keychain read by the dashboard process triggers a macOS GUI
  prompt — approve once with **"Always Allow"**. In Docker the keychain isn't reachable;
  pass the blob in as `CLAUDE_CREDENTIALS_JSON` instead — see
  [docker](../workflows/docker.md).
- **Caching:** a cycle's `state()` is **synchronous** — it returns the last value (unless that
  is an `ok` reading past `STALE_MAX_MS`, see **Status**) and fires a **non-blocking** background refresh when older than 60s. So the 3s
  `/api/sessions` poll never blocks on the network, and Anthropic is hit at most
  ~once/min. First load shows no bars until the first fetch lands (next poll picks it up).
  One cycle at a time (`refreshing`), but that flight is **abandonable**: `shouldRefresh()`
  lets the next call start its own cycle once the current one is past `REFRESH_STALL_MS`
  (45s), and only the newest cycle may write the cache. Without that, a request that hangs
  without ever getting a socket — `https` can only time out a socket it *has* — latched the
  guard permanently and froze `usageStatus` (seen live: a stale `token-expired` served for
  hours against a valid token, curable only by restarting the server). Each await of a cycle now has a limit of its own as well (#862): the fetch goes through
  `readReply` (`server/lib/http-reply.ts`), whose one deadline runs from the request to the last byte, so a request without a socket, a reply that trickles and a
  reply cut in its body all end as a failed fetch. The stall rule stays as the backstop.
- **Wiring:** `SessionsResponse.usage?: UsageLimits | null` and the identical pair on
  `AccountResponse` (both in `shared/types.ts`); attached in `api.ts` — on the sessions
  snapshot's success *and* error branches, and on `GET /api/account` — only when
  `config.showUsage`. The chip reads the `/api/account` copy (30s); the sessions
  snapshot keeps its own because nothing else would make the 3s poll carry it.
  Still **zero npm deps** — `https` + `child_process` are Node built-ins.
- **Status:** `usageStatus`, on both bodies, says why bars are/aren't shown: `ok`,
  `token-expired` (stored token past expiresAt), `signed-out` (the credential is present
  but blank — `claude auth logout` leaves it that way), `unavailable` (any other fail-open
  cause, incl. the endpoint's own 429 rate limit). A failed fetch — non-2xx, timeout, a reply cut short, bad body — keeps serving the last good reading as `ok` while it is
  younger than `STALE_MAX_MS` (10 min), and only past that turns `unavailable`; the token states blank at once.
  The exception is `unread`, a keychain that could not be asked (#1015): it keeps the last good reading for the same 10 minutes and starts no renewal. With no
  such reading, at boot or past the limit, the cycle goes on with what the other stores said, renewal included. `unread` never leaves `lib/usage.ts`.
  The limit holds for every read, not only after a failed fetch (`youngEnough` in `lib/usage.ts`): after hours with no browser open and recording off, the
  first read answers `unavailable` and starts a refresh, which a read within the next 10 minutes shows; while a fetch hangs, reads answer `unavailable`
  until one lands. The client renders bars only on `ok`;
  `token-expired` and `signed-out` each swap the chip for an empty ring and put the
  remedy in the popover as visible text, with a button to Settings › Shared › Accounts, where
  the [sign-in](accounts.md#signing-in) runs. See [account-header](account-header.md) §States. `unavailable` stays silent: most of what lands there
  (non-macOS host, a keychain read denied for more than those 10 minutes, network) is not something the reader can act on.
  The mapping is `statusForToken()` in `lib/usage.ts`, and `pickTokenState()` resolves the
  three credential stores when they disagree (`ok` > `expired` > `signed-out` > `missing`;
  `expired` outranks `signed-out` so a blank blob in one store cannot suppress a token
  that renews itself in another).
- **Toggle:** `SHOW_USAGE=false` disables the feature entirely (no fetch, no keychain
  read). It also stops the usage recorder, whatever **Record usage history** says: the
  usage pages then say usage is turned off, and that Settings row is disabled. Default on.

### Automatic renewal (`lib/token-refresh.ts`)

A cycle that reads an **expired** token kicks off a background renewal and still returns
`token-expired` for that cycle; a later poll picks up the fresh token (the renewal zeroes
`cachedAt`, so the next poll refetches instead of serving a known-stale status for another
minute).

Two steps, cheapest first. Both run the `claude` of `CLAUDE_BIN`, or the one on `PATH` when that is empty, the same program a
[sign-in](accounts.md#signing-in) runs:

1. `claude auth status` — a local read, ~0.5s, costs nothing.
2. `claude -p ok --model haiku` — one cheap turn, only if step 1 did not renew.

**Success is a re-probe of the credential store, never an exit code.** `claude` exits 0 in
plenty of states that leave the token untouched — and `--bare` would exit 0 having never
read the keychain at all, so never add it here.

That rule also makes a hanging CLI harmless. Measured on macOS 2026-08-27: `claude -p`
*completed its turn* (the transcript shows the haiku reply) and then did not exit for 90s+
— identically with `--strict-mcp-config` and with `--no-session-persistence`, so it is not
MCP shutdown and no extra flag fixes it. Waiting on the **process** would therefore serve
`token-expired` for a minute after the **token** was already good, so `spawnWatching` polls
the credential store every `PROBE_POLL_MS` (2s) *while* the spawn runs and returns as soon
as it turns over, leaving the spawn to its own timeout: SIGTERM, then SIGKILL 3 s later for a `claude` that ignores it (`runChild`, #862). It races the spawn too, so a
fast, well-behaved CLI costs no extra wait.

The argv stays deliberately minimal — `-p ok --model haiku`, nothing newer. Flags that
buy nothing measurable would only add CLI-version coupling to the one path whose job is to
work when things are already broken.

`missing` and `signed-out` are deliberately not covered. No spawn conjures credentials
that were never stored, and a blanked-out one has no refresh token left to renew — both
need a login. That is also why `tokenFromCredsBlob` tests for a blank token *before* the
expiry test: `claude auth logout` zeroes `expiresAt` too, so an expiry-first read would
call a logout `expired` and spend a `claude -p` turn to learn otherwise.

**Backoff** (`shouldAutoRefresh`, pure): 5 min after the first failure, doubling, capped at
an hour. The common failure is *structural* — logged out, `CLAUDE_BIN` naming a
file that is gone, or empty with no `claude` on a launchd PATH, subscription lapsed — not transient, so a fixed retry would spawn a process
a minute forever against it. A missing program (ENOENT) counts like any other failure (#949): the program can come back, after a reinstall for example, and on a
host that never has one, the Docker case, the cap leaves one failed try an hour, and only while a token is expired.

**The turn's transcript is filtered out.** It runs in `~/.claude/dashboard-refresh` (under `$CLAUDE_CONFIG_DIR` when that variable is set), and
`scan.ts` drops any transcript whose cwd is that directory — otherwise the dashboard's own
plumbing shows up as a phantom session row.

**The turn is never held and never pushed** (#178). The child runs with `CLAUDE_DASHBOARD_REFRESH=1` (`refreshEnv()`), and
`scripts/stop-notify-hook.sh` exits on it before anything else — no reply hold, no "finished" push, where `BM_ORCH_RUN` and `CLAUDE_DASHBOARD_ONESHOT`
still push. Before the marker every renewal (about every 8h) pushed "finished — reply window open" for a session nobody started. The server backstops a hook
installed before the marker: `isRefreshSession()` recognises a transcript in the refresh cwd's project dir, and `POST /api/messages/wait` answers it
`dismissed` without holding while `POST /api/notify/event` drops it.

**Kill switch:** `USAGE_AUTO_REFRESH=false` restores the old hint-only behaviour. It is a
kill switch rather than a feature flag because renewal spawns a process and may spend one
haiku turn; it is server-side, not a per-device UI toggle, for the same reason the usage
recorder is — the renewal happens inside the server's fetch cycle whether or not anyone
has the page open.

⚠️ **Unverified:** whether step 1 alone renews an expired token. It was measured fast and
harmless, but the token was valid at the time, so there was nothing to renew — step 2
exists precisely because that is unproven. Confirming it needs a genuinely expired token.

## Pace + the time strip

**What the 5h window actually is.** It is a **fixed session window**, not a sliding one:
it anchors on the first message after an idle gap and fully resets to 0% at
`resets_at`. Spend does *not* age out token-by-token. Verified empirically on
2026-08-24: `resets_at` stayed at 23:50:00Z across fetches while utilization climbed
32 → 35 → 51, and 23:50 − 5h = 18:50 is exactly when transcripts show the first message
after a 1.5h idle gap. A sliding window would have pushed `resets_at` forward on every
fetch. The richer `limits[]` array in the same payload names this window `kind: "session"`.
This matters because the natural reading of "5h limit" — that you get a fraction back
each hour — is wrong, and the strip exists to make the real shape visible.

- **Sampling:** `lib/usage-pace.ts` keeps a RAM-only ring of `{t, utilization}` per window
  (cap 720 ≈ half a day at one sample/min), appended by `refreshNow()` on each successful
  fetch. It is never written to disk. After a restart the pace fields are null until the new samples cover the min span below, except the 5h ones while
  usage recording is on: `rehydrate` (`lib/usage-history.ts`) seeds that ring from the recorded history. Once a window's `resetsAt` has passed, `state()` serves
  it as 0% with no reset time and no pace, whatever the last fetch said (`sinceReset`, `lib/usage.ts`).
- **Slope:** `computePace` is pure: least-recent → most-recent over a lookback window
  (5h: 30 min lookback / 5 min min-span; weekly: 6h / 30 min, since the weekly number
  moves in ~1% integer steps). Under the min span → `null`, and the header renders
  exactly as it did before. A non-positive slope reports `ratePerHour: 0` and no projection.
- **Window rolls** are handled twice over: `prunedSamples` drops anything older than the
  anchor (`resetsAt − window length`), and any utilization *drop* clears the history —
  otherwise a pre-reset 90% would poison the post-reset slope.
- **Contract:** `RateLimit` gained optional `ratePerHour` and `projectedExhaustAt`
  (both `number | null` / `string | null`). Optional on purpose — every consumer must
  survive their absence.
- **The strip** (`client/src/lib/pace.ts`, pure + unit-tested): a second thin track under
  the token bar whose axis is the window's *clock* — elapsed fill, a cyan `now` tick, and
  a red tick where the current pace projects 100%. Verdict on the right: `wall 1:37am ▮
  reset 1:50am` (red) when the projection lands before the reset, `capped ▮ reset 1:50am` (red) once the window is already at 100% — checked first,
  because a pinned window reads a flat 0%/h slope that carries no projection — and `lasts → 1:50am` (green) otherwise.
  The window's start stands under the strip and the current burn beside the reset time over the bar, both as visible text: a phone never shows a `title`.
- **`User-Agent`:** `requestHeaders()` sends `claude-code/…`. Without a claude-code UA the
  endpoint routes to an aggressively rate-limited bucket and answers persistent 429s
  ([anthropics/claude-code#30930](https://github.com/anthropics/claude-code/issues/30930)).

⚠️ **Unproven:** the *weekly* window's length is assumed to be exactly 7 days
(`SEVEN_DAY_MS`), which is what its elapsed fill is drawn against. Anthropic doesn't
document the weekly reset mechanism and community reports conflict (some observed
72-hour intervals). The weekly **verdict** doesn't depend on this — it only compares
`projectedExhaustAt` to `resetsAt` — but the weekly strip's *position* would be wrong if
the window isn't 7 days. The 5h window is the verified one.

**Those conflicting reports now have a first-hand observation on this account.**
2026-09-06, user-reported: Anthropic reset the weekly counter **twice inside one nominal
week** — Tuesday 2026-09-01 from ~50% to 0, and Friday 2026-09-04 from ~85% to 0 — and the
account consumed **over 200%** of a nominal week's allowance as a result. The live window
at 2026-09-06T09:03Z stood at 44% with a published `resetsAt` of
`2026-09-07T07:59:59.840279+00:00`, a Monday. Read as boundaries at 07:59:59Z on 09-01 /
09-04 / 09-07 that is a **72-hour** cadence, exactly what the community reports claim. The
window does **not slide** — the stamp was not `now + 7 d` — it steps, just not always on
the cadence its name implies. `scripts/probe-usage-split.ts --weekly` prints every
boundary the record saw and the gap between them, which is how to settle this from
recorded data rather than by report.

A third dependency on the assumption was **considered and deliberately not added**: the
weekly token rate ([usage-weekly-rate](usage-weekly-rate.md)) reads only the *stamp*, never a length.

A **second** thing now depends on that assumption: the duty-cycle walk's horizon. It steps
from now to `resetsAt`, so if the weekly window is not 7 days the walk covers the wrong
span — too few hours (an over-pessimistic projection) or too many (an over-optimistic
one). It is also why the walk must tolerate a span of up to 168h slicing into **169**
entries, and why nothing may assume 168.

## Where the rest lives

- The weekly duty-cycle forecast — interval classification, the idle sub-span, storage and the opt-in — is in [usage-forecast](usage-forecast.md).
- The Usage tab's Forecast inspector and History view are in [usage-tab](usage-tab.md).
- Token value per model — why ratios and not dollars, what the weights are, and the ledger — is in [usage-ledger](usage-ledger.md).
- The fitter, its coverage breakdown and the separated rate are in [usage-rate-fit](usage-rate-fit.md).
- The two-term and one-term joint fits are in [usage-rate-splits](usage-rate-splits.md).
- What a point of the week costs — tick-to-tick pairing and the weekly constants — is in [usage-weekly-rate](usage-weekly-rate.md).
- `GET /api/usage/rates`, the Token value card and its day strip are in [usage-rates-card](usage-rates-card.md).
- The off-peak boost detector and its two controls are in [usage-boost](usage-boost.md).

## Invariants

- **Fail-open everywhere:** no token / expired / signed-out → `usage: null` at once → the header simply omits the bars. A network error, non-2xx
  (the 429s) or unparseable body keeps the last good reading as `ok` for up to `STALE_MAX_MS` (10 min), then `usage: null`.
  No read serves an older one as `ok`, whatever the fetch is doing. Never throws into
  `scanSessions` (which stays pure).
- **We never write credentials ourselves — we make the CLI do it.** Direct OAuth refresh
  is still rejected: undocumented endpoint, and taking a rotated refresh token and then
  dropping it can log the CLI out.
- **The token is renewed automatically** (see *Automatic renewal* above). What changed on
  2026-08-27 is the assumption the previous hint-only behaviour rested on — "the CLI
  renews its own token the next time it runs" — which is false in a desktop-only
  workflow. Measured that day: the keychain item had not been written for 10 hours while
  sessions ran all morning, `expiresAt` was 2h past, and the usage endpoint returned 401.
  Only a real `claude` CLI process writes `Claude Code-credentials`; Claude Code Desktop
  keeps its own store. Nothing renewed it, so "token expired" was permanent rather than
  self-healing, and the only cure was to run the CLI by hand. The earlier removal
  (task-1, now issue #82) also rejected
  *auto*-refresh, since it would burn turns silently; at one haiku turn per 8h, with a free
  `auth status` tried first, that cost is worth a header that heals itself.

<!-- docs-sync:
  sources:
    - server/lib/usage.ts
    - server/lib/usage-pace.ts
    - server/lib/token-refresh.ts
    - client/src/lib/pace.ts
    - scripts/probe-usage-split.ts
    - server/api.ts
    - client/src/components/HeaderAccount.tsx
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->

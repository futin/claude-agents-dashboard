# Usage limits (the account gauges)

The account chip in the header shows two gauges, **5h** and **Week**: the same account rate-limit utilization Claude Code's `/usage` reports. The numbers are
not on disk; `server/lib/usage.ts` fetches them from Anthropic with the login on this machine. The **time strip** under each gauge (`server/lib/usage-pace.ts`,
`client/src/lib/pace.ts`) answers what a bare percentage can't: *at this pace, do I run dry before the window resets?*

## Mechanism

One fetch cycle runs per signed-in [account](accounts.md#limits-and-recording), each as described here with its own token, cache and pace samples. The chip and
the readers that know only one account get the default one's; [the Usage pages](accounts.md#the-usage-pages) can ask for any. What follows names the main login's files; another folder has its own Keychain entry and
`.credentials.json`.

- **Endpoint:** `GET https://api.anthropic.com/api/oauth/usage` with the login's OAuth token. **Private/undocumented**, so it may change between CLI versions.
  It never follows `ANTHROPIC_BASE_URL`/`CLAUDE_CODE_API_BASE_URL`: those aim model inference at a gateway that has no such route.
  `CLAUDE_USAGE_BASE_URL` overrides it for tests only.
- **Token:** read from the macOS keychain (`Claude Code-credentials`), falling back to `~/.claude/.credentials.json` → `claudeAiOauth.accessToken`.
  `$CLAUDE_CONFIG_DIR/.credentials.json` takes its place only where that folder is the main login or no [account](accounts.md#login-folders) can be named.
  ⚠️ The first keychain read by the dashboard process triggers a macOS GUI
  prompt — approve once with **"Always Allow"**. In Docker the keychain isn't reachable;
  pass the blob in as `CLAUDE_CREDENTIALS_JSON` instead — see
  [docker](../workflows/docker.md).
- **Rate:** Anthropic is asked at most about once a minute per account, whatever the pages poll. A read never waits for the network: it gets the last value and
  starts a refresh in the background.
- **Fail-open:** no fault here throws into the sessions scan; the gauges are left out and `usageStatus` (`shared/types.ts`) says why. A failed fetch, the
  endpoint's own 429 included, or a keychain that could not be asked (#1015), keeps the last good reading for up to 10 minutes. An expired or signed-out login
  blanks the gauges at once, and the chip then says what to do. `unavailable` stays silent, because most of what lands there (not macOS, a keychain read denied
  for longer than that, the network) is nothing the reader can act on.
- **Toggle:** `SHOW_USAGE=false` turns off the fetch, the keychain read and the usage recorder, whatever **Record usage history** says.

### Automatic renewal (`lib/token-refresh.ts`)

**We never write credentials ourselves — we make the CLI do it.** Refreshing the OAuth token directly is rejected: the endpoint is undocumented, and taking a
rotated refresh token and then dropping it can log the CLI out.

Something has to renew it, because only a real `claude` CLI process writes `Claude Code-credentials`; Claude Code Desktop keeps its own store. Measured on
2026-08-27, in a desktop-only workflow: the keychain item had not been written for 10 hours while sessions ran all morning, `expiresAt` was 2h past, and the
usage endpoint returned 401. "Token expired" was permanent until somebody ran the CLI by hand. An earlier version rejected automatic renewal because it burns
turns silently (#82); at one haiku turn per 8h, with a free step tried first, a header that heals itself is worth that.

A cycle that reads an **expired** token starts a renewal in the background, and a later poll picks the fresh token up. Two steps, cheapest first, both with the
`claude` of `CLAUDE_BIN`, or the one on `PATH` when that is empty:

1. `claude auth status` — a local read, ~0.5s, costs nothing.
2. `claude -p ok --model haiku` — one cheap turn, only if step 1 did not renew.

- **Success is a re-probe of the credential store, never an exit code.** `claude` exits 0 in plenty of states that leave the token untouched, and `--bare` never
  reads the keychain at all, so never add it here. The probe runs while the CLI does, because `claude -p` can finish its turn and then not exit for 90 s or more
  (macOS, 2026-08-27).
- **The argv stays minimal.** A flag that buys nothing measurable only ties the one path that must work when things are already broken to a CLI version.
- **A signed-out or missing login is not renewed.** Nothing is left to renew it with; it needs a [sign-in](accounts.md#signing-in).
- **Failures back off**, 5 min doubling to an hour, because the common failure (no CLI, a lapsed subscription) does not go away by itself.
- **The turn is no session.** It runs in `~/.claude/dashboard-refresh` (under `$CLAUDE_CONFIG_DIR` when that variable is set), which the session list leaves
  out, and with `CLAUDE_DASHBOARD_REFRESH=1`, on which the Stop hook neither holds a reply nor pushes (#178).
- **Kill switch:** `USAGE_AUTO_REFRESH=false`. It is a server setting, not one per device, because the renewal happens whether or not anyone has the page open.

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

The pace needs samples: after a restart it is absent until enough of them are in, 5 minutes for the 5h window and 30 for the weekly one. While usage recording
is on, only the 5h samples are restored from the recorded history.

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
weekly token rate ([usage-rates](usage-rates.md#the-weekly-rate)) reads only the *stamp*, never a length.

A **second** thing now depends on that assumption: the duty-cycle walk's horizon. It steps
from now to `resetsAt`, so if the weekly window is not 7 days the walk covers the wrong
span — too few hours (an over-pessimistic projection) or too many (an over-optimistic
one). It is also why the walk must tolerate a span of up to 168h slicing into **169**
entries, and why nothing may assume 168.

## Where the rest lives

- What a point of the 5-hour or weekly limit is worth in tokens, the off-peak boost detector, the duty-cycle forecast, and the recording files with their opt-in
  are in [usage-rates](usage-rates.md).
- What each field of `GET /api/usage/rates` means is in `shared/types.ts` (`UsageRatesResponse`); why the Token value page is drawn as it is, in the header of
  `client/src/components/usage/UsageRates.tsx`.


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

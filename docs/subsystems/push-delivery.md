# Push delivery — what a push says and where it lands

What each ntfy push carries, the four server-side events, where a tap lands, and which device rings. When a push is sent at all — the predicate,
the AFK gates, the fail directions — is in [push-notify.md](push-notify.md).

## What a push contains

Title `<repo>`, body `<event phrase>`, plus the session's name on a second line when it has one that differs from the repo. No fixed
`Claude Code` title: Lookout's icon and the OS's "from Lookout" line already say where a push came from, and on an Apple Watch the title is most of what
fits. **Never question text, plan markdown, tool names, or any transcript content** — the dashboard is where content is read. `PredicateContext` deliberately
has no field that could carry it, and a test asserts the visible payload stays clean.

A failed turn is told apart from a finished one. When an API error (rate limit, overload, auth or billing, a 5xx) ends a turn, the CLI fires `StopFailure`
**instead of** `Stop` (measured on CLI 2.1.333, 2026-12-03), so `stop-notify-hook.sh` never runs. The dashboard's own `StopFailure` hook,
`scripts/stop-failure-hook.sh`, posts `{sessionId, event: 'stop', failure: <error enum>}` to `POST /api/notify/event`, and the push reads
`Turn failed — <kind>` under the same `stop` checkbox and gate, no event of its own. Two differences from a finished turn: the
`StopFailure` payload has no permission mode, so the route reads the one the transcript last recorded for `requireAutoMode`,
failing closed when there is none; and the push is sent even mid phone-conversation, because a failed turn leaves no reply in the chat. The enum is only a
lookup key — the route never echoes it — and the hook never reads `last_assistant_message` or `error_details`, which carry the CLI's error text and the API
host. `StopFailure` is fire-and-forget (the CLI ignores the hook's output), so a failed turn never opens the reply-window hold.

## The fifth event: `routine-failed`

`routine-failed` is not a session event: a [routine](routines.md) run that failed, was refused or is lost has no hook and no session id. It shares everything
that is not session-shaped — the master switch, its own checkbox, the desk/phone routing and the transport — and is **exempt from `requireAfk`,
`requireRemoteAnswer` and `requireAutoMode`**: those gate interactive sessions, and a 22:00 job has none, so with the checkbox on it pushes at the desk too.
The usage and backlog-tick events below follow the same rule. Which runs push, the copy and the once-per-run ledger are in
[routines](routine-runs.md#notifications).

## The usage events: `usage-limit` and `usage-reset`

Pushed when an account's **5-hour** window reaches 100%, and when a window that was pushed as reached is over. The weekly window has no alert. The logic and
its reasons are in `server/lib/usage-alerts.ts`; what an operator has to know:

- **It needs `SHOW_USAGE` and Record usage history on.** The detector reads the recorder's once-a-minute fetch, so without recording there is nothing to
  judge (and nothing calls Anthropic while no browser is open).
- **Record usage history on one dashboard only.** The one-push-per-window claim is machine-wide, `~/.claude/dashboard/usage-alerts-by-account.json`, so a prod
  and a dev dashboard find each other's claim. But a second recording dashboard with no topic (a worktree's dev server without `.env`) records the hit
  unpushed and so blocks the other one's push for that window, and two processes reading the file in the same second can both send: there is no lock.
- **An older server beside this one** keeps its claim in `usage-alerts.json`, a file this one only reads. Until it is restarted on this version, a hit or a
  reset can arrive twice, once from each.
- **Turning the checkbox on mid-window sends nothing for that window**, neither *reached* nor, later, *reset*: a hit seen while the push could not go out is
  recorded as unpushed, and a reset only ever follows a reached that went out.
- **A window without a reset time** cannot be told from the next one by it. There a hit counts as a new window once the one on record is over; one that resets and
  fills again with no reading in between counts as one, so its second hit is not pushed.

## The backlog-tick event: `tick-capped`

Pushed when a backlog-tick job stops grooming because its project's plans awaiting review reached the cap. Only a person can clear that cap, by approving a
plan on the backlog board, so this is the one tick state worth a push; open PRs already notify through GitHub.

**Contract with backlog-manager.** Its `tick.mjs decide` writes `<tick home>/<encodeURIComponent(root)>/last-decide.json` (`{ at, verdict, caps }`, of which
`caps.planReview` and `caps.maxPlans` are read here) on every run; the tick home is `$BM_TICK_HOME`, else `~/.backlog-manager/tick`. The dashboard only reads
it. Capped is `maxPlans > 0 && planReview >= maxPlans`, the cap read from the file, never assumed.

Only the dashboard that owns routines checks, and it pushes once per episode, claimed in `<routine state root>/tick-capped.json`; a reading below the cap
re-arms it. An episode first seen with the checkbox, master switch or topic off, or from a reading older than 24 h, is recorded unpushed, so turning the
checkbox on mid-episode sends nothing for it. The reasons are in `server/lib/tick-caps.ts`.

## Tapping the notification

The phone push's `Click` header. Its `?` parameters are a contract between `server/lib/notify.ts` and `client/src/lib/deepLink.ts`, which reads them once on
load and strips them:

| Push | `Click` | Lands on |
|---|---|---|
| a session event | `<DASHBOARD_PUBLIC_URL>/?session=<id>` | that session's chat drawer, where every answer panel already is |
| `routine-failed` | `<DASHBOARD_PUBLIC_URL>/?view=routines&run=<id>` | Routines › Runs, that run unfolded |
| `usage-limit`, `usage-reset` | `<DASHBOARD_PUBLIC_URL>/?view=usage` | the Usage section |
| `tick-capped` | `<BACKLOG_BOARD_URL>/`, else `<DASHBOARD_PUBLIC_URL>/?view=routines` | the backlog board, where plans are approved |

**`DASHBOARD_PUBLIC_URL` cannot be inferred**, because a push has no `Host` header to read. Unset, it stays empty and the push goes out without a `Click`
header. Never default it to a localhost URL: that was tried, and it hid the "you never set this" warning behind a link only the server's own machine could open.

**This is the one relaxation of the no-content rule.** The session id and the dashboard's
address leave the machine, inside the link. Neither is work content, but together they point
at where the dashboard lives. On a tailnet-only deployment — the one this was built for —
that pointer is unusable without tailnet access. Expose the dashboard publicly and the
calculus changes.

## Desk routing: which device rings

With an `NTFY_TOPIC_DESK` set, a push raised **while you are at the keyboard** goes to that
topic instead of `NTFY_TOPIC`. Walk away past Settings → **Shared › Remote answers** → "Away after" and it goes back to the
phone. It is routing, not a second policy: the desk topic mirrors the phone's events.

**Exclusive, never both.** `settings.idleSecs` is already tuned for the remote-answer hooks,
and a double-buzz on every alert is a worse default than the rare missed one: an alert raised
while you are at the desk does not reach the phone if you walk away ten seconds later.

Whatever cannot be told goes to the **phone**, which works without a browser running: an unreadable idle time (Docker, non-macOS), and `idleSecs === 0`, which
disables the idle gate everywhere else and so disables this.

## Tapping a desk push does nothing, on purpose

The desk push carries `Click: <DASHBOARD_LOCAL_URL>/api/dismiss`, and that page's only job
is to close the tab it arrived in. **The desk notification is an alert, not a deep link** —
it tells you a session needs you; you navigate yourself. Leaving the header out is not "no click action": ntfy's service worker then opens its own topic page
and leaves that tab behind (`serveDismiss` in `server/api.ts`).

**A deep link was built here first, worked, and was removed.** The dashboard tab claimed the tapped session on a poll and opened its drawer. It cost a store,
three endpoints, a client poll and its own failure modes (a stale tab that claimed taps and rendered nothing; two dashboards racing for one claim), and it still
could not bring the dashboard tab to the front, because a tab opened by `clients.openWindow` has no user activation and `WindowClient.focus()` requires it. It
is in git history (`server/lib/focus.ts`) if the trade ever looks different.

<!-- docs-sync:
  sources:
    - server/lib/notify.ts
    - server/lib/settings.ts
    - server/lib/config.ts
    - client/src/lib/deepLink.ts
  kind: subsystem
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->

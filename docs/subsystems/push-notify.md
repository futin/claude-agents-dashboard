# Push notifications (ntfy)

The dashboard publishes a push to an [ntfy](https://ntfy.sh) topic when a session starts
needing you. Tapping it opens that session's chat. Off by default; every switch lives in
Settings → **Shared › Push notifications**. Per-machine setup — choosing a topic,
subscribing the phone, the Stop hook — lives in
[push-notify-setup](../workflows/push-notify-setup.md).

## Why this exists, and why it replaced the browser alerts

The dashboard used to ship its own in-browser layer: a `Notification` banner, a beep and a
tab-title count, fed by a poll diff and an SSE push stream. It could not reach an iPhone,
and no amount of configuration changed that. WebKit exposes **no `Notification` API in a tab
at all** — Safari *and* Chrome-on-iOS, which is the same engine — so permission read as
`'unsupported'` and the whole thing degraded to a count in a title you cannot see once you
have switched apps. That was the bug: the toggle looked on, and nothing ever arrived.

Doing it properly in the browser would need a web app manifest, a service worker,
`registration.showNotification()` (the `new Notification()` constructor does not exist on
iOS even inside an installed PWA), and — for anything to arrive while the app is closed —
VAPID Web Push with a subscription store. iOS also suspends backgrounded PWAs hard enough
that only true Web Push would be reliable.

ntfy sidesteps all of it: a native app already holds the push connection. The dashboard
only has to decide *when* to publish.

What ntfy did **not** solve was which device rings. Everything above is about reaching the
phone; at the desk that is the wrong device. That gap is what [desk routing](push-delivery.md#desk-routing-which-device-rings) closes — by
adding a second ntfy topic rather than a second transport, so the desktop path inherits the
`Click` deep link that already worked on mobile.

Once it landed, the browser layer was **deleted rather than kept as a fallback** — about 530
lines and 21 tests, including the SSE stream that existed only to feed it. On iOS it did
nothing; on a Mac it repeated the CLI's own notification on the same screen, so it was
duplication on the one platform where it worked at all. What survives is this, plus the row
colors you read when you are actually looking at the dashboard. The trade to know: a Mac
with no `NTFY_TOPIC` set now gets **no** ping from the dashboard — the CLI's own
notifications are the desk-side channel, and they fire on the machine running the session,
so a session in Docker or on a remote host posts nothing to your screen.

## What came back: one narrow browser layer

The deletion above was right about every session it was judging — and it was judging every
session that existed at the time. A **headless session spawned from the dashboard** (the cyan
`dashboard` pill, `surface: 'dashboard'`) is the one class with no desk-side channel at all:
there is no CLI in front of it, so there is no CLI notification to duplicate. That is the whole
argument, and it is why this layer is scoped to exactly that surface and nothing else —
`notifyKind` in `client/src/lib/webNotify.ts` returns `null` for every other row before it looks
at anything else. Settings → **Local › Notify this browser**, off by default.

Three events, not four:

| Hold | Banner | Why |
|---|---|---|
| `remoteQuestion` | `<label> — question waiting` | answerable from the drawer |
| `remotePlan` | `<label> — plan waiting for review` | revisable from the drawer |
| `remoteReply` | `<label> — finished — reply window open` | the window is open here |
| `permissionWait` | **never** | a headless run has no TTY, so there is no dialog to answer — a banner would be asking for something impossible (see [spawn](spawn.md)) |

The three bodies are asserted against literals in `test/notify/web-notify.test.ts` precisely because
they mirror `PHRASE` ([push-delivery](push-delivery.md#what-a-push-contains)): the desk channel and the away channel should read alike, and a
drift apart should fail a test rather than be discovered by someone holding a phone in one
hand and a laptop in the other.

**The banner's only styling is its icon.** Title, body, `tag`, `silent` and `icon` are the
entire surface a Web Notification exposes; the banner itself is drawn by the OS and no CSS
reaches it. So the icon carries the whole visual signal: a 64×64 canvas disc in the live theme
token (`--amber-solid` question, `--cyan` plan, `--mustard` reply) with a solid glyph on it — `?`,
`▸` for the plan going out, `◂` for the reply coming back. Anything hairline vanishes at the
~20px the OS draws it at. `silent: true` is deliberate and paired with our own single `beep()`
per batch: one sound per batch whatever the OS would have done, and the beep still fires when
the banner is blocked.

The Board card's `Need you` count is a different thing wearing a similar name: **it counts every
surface, not just headless ones.** It is the size of the `needs` pile of `triageGroups` (`client/src/lib/triage.ts`): every hold a chat button names
(`Answer` / `Plan?` / `Reply?` / `Allow?`), plus a terminal question the hook did not catch (status `question`). A count labelled "need you" that omitted a
row visibly saying it needs you would be worse than no count. The holds come from `holdKind` in `client/src/lib/holds.ts`, shared with the chat buttons so
the two cannot drift.

### Where it cannot reach

Written down rather than fixed — each one is a real limit of riding the existing poll, and ntfy
is the channel that has none of them:

1. **The poll's window.** Only the top `maxSessions` sessions by recency are in the payload at
   all (default 5). A sixth parked session announces nothing. A Sessions project filter narrows it further: the poll then carries only the picked
   projects (`?project=`), so another project's session announces nothing until the filter is cleared. An account picked in the header does the same to the
   other accounts' sessions (`?account=`). The first answer to a changed query only seeds, like the first after a load (`useSessions`' `answers`), so a pick
   never announces what was already waiting; a hold that begins in that one poll is not announced either.
2. **Section-bound.** `SessionsView` owns the poll and unmounts on a section switch, so nothing
   fires while you sit on Claude Configs, Analytics, Usage or Settings. Chosen over lifting the poll
   to the shell, which would poll every 3s on every section and turn a contained feature into a
   shell-wide change.
3. **Hidden tabs are throttled.** A background tab's timers can stretch to ~1/minute, so a
   banner can be up to a minute late. The Sessions poll is not paused while hidden when this switch is on (`useSessions`' `whileHidden`), so that
   throttling is the whole story.
4. **iOS gets nothing**, on purpose. `Notification` does not exist in a WebKit tab, so the whole
   Settings group is absent there rather than present and dead — a switch that reads On while
   nothing can fire was the original bug. ntfy is that platform's channel.

## Why the server sends, not the hooks

Three of the four session events already arrive here as hook POSTs, at the moment they happen and
with exactly the granularity the user picks events at:

| Event | Enters at | Trigger |
|---|---|---|
| `question` | `POST /api/questions/wait` | `serveQuestionWait`, after the wait registers |
| `plan` | `POST /api/plans/wait` | `servePlanWait`, after the wait registers |
| `permission` | `POST /api/permissions/notify` | `servePermissionNotify` |
| `stop` | `POST /api/notify/event` **or** `POST /api/messages/wait` | `scripts/stop-notify-hook.sh` — the plain fallback route at the desk / feature off, the [reply-window](remote-message.md) hold route away with remote answers on (headless sessions take the hold route at the desk too, unless an orchestrator run owns them or it is a one-shot launch); `scripts/stop-failure-hook.sh` — a turn an API error ended, `POST /api/notify/event` with `failure` ([push-delivery](push-delivery.md#what-a-push-contains)) |

`POST /api/notify/event` accepts exactly these four (`HookNotifyEvent` in `shared/types.ts`); the server-side events — `routine-failed`, `tick-capped`,
`usage-limit`, `usage-reset` — are refused there with 400 `bad event`. All four session routes sit behind the write gate (`refuseWrite`), so a hook off loopback that cannot read the token file reaches
none of them — see the last row of [Fail directions](#fail-directions).
An optional `failure` string, only with `stop` and at most 64 characters (else 400 `bad failure`), makes it a failed-turn push.

Only `stop` needed a new route, because a finished turn registers nothing. So the whole
policy lives in one testable module instead of being re-implemented in four shell scripts —
which is what this replaced. The previous design kept a `CLAUDE_NTFY=1` prefix on one hook
command and an inline `curl` in another, and a slash command whose job was keeping those two
in sync by hand.

## The predicate

```
push(event) =
     notify.enabled                                    // master
  && notify.events[event]                              // per-event opt-in
  && (!requireRemoteAnswer || remoteAnswer)            // the dashboard toggle
  && (!requireAutoMode     || permissionMode is auto-ish)
  && (!requireAfk          || idle >= idleSecs)        // last: this one spawns ioreg
```

All AND, each layer independently optional. **Clause order is load-bearing**: `requireAfk`
is evaluated last and behind a thunk, so a policy that does not use it never pays the ~40ms
`ioreg` spawn. `test/notify/notify.test.ts` asserts that directly.

The read is async (spec `2026-11-14-poll-path-probes-design.md` A1), so the predicate splits in two. `notifyGateOpen` is the synchronous part — every clause
but `requireAfk` — and is all that the senders without an AFK clause (routines, usage, tick caps) and their `usageCanSend` / `tickCanSend` probes ever call. `shouldNotify` is
async and adds the `requireAfk` clause. `maybeSend` checks the gate inline; when the policy has `requireAfk`, or desk routing needs a reading, the send is
deferred until the reading lands. A session push is deferred either way, since #790: its label reads the transcript ([push-delivery](push-delivery.md#what-a-push-contains)), so it never goes out inside
the hook POST's turn. The routine, usage and tick-cap pushes, whose payloads are ready, still go out synchronously when no reading is needed. Tests await
`notifySettled()` for the deferred sends.

### The predicate is not the only AFK gate

`requireAfk` off does **not** make every event unconditional, and the difference is invisible
from this module. `question` and `plan` reach `maybeSend` only because a hook POSTed to
`/api/questions/wait` or `/api/plans/wait` — and `ask-remote.sh` / `plan-remote.sh` each run
their *own* idle check before that POST, through `at_desk` in `scripts/hook-common.sh`:

```
ask-remote.sh
[ "$IDLE_MIN_S" != "0" ] && at_desk "$IDLE_MIN_S" && exit 0   # at the desk → terminal dialog
```

At the desk the hook exits, the POST never happens, and the server never learns a question
exists — so the predicate is never evaluated at all. `permission` has no idle check in its
hook, so it really does become unconditional. `stop` is the mixed case: `stop-notify-hook.sh`
now runs the same idle check `ask-remote.sh` does, but only in front of the *hold* route —
at the desk it falls through to the plain `notify_fallback` POST instead of exiting, so a
push attempt reaches the predicate either way. One exception on the routing side: a
**headless** session (a dashboard spawn) skips that idle check entirely and takes the hold
route at the desk too, because there is no terminal to type the follow-up into. "Headless"
is **not** simply "no controlling TTY": the desktop app runs the CLI with no pty and still
puts a composer in front of you, so the hook exempts it by entrypoint
(`CLAUDE_CODE_ENTRYPOINT=claude-desktop`) and the TTY verdict stands for everything else.
Only entrypoints measured to be interactive are listed, so an unfamiliar one still fails
closed to headless. The counter-exception is a session an **orchestrator run owns** —
`BM_ORCH_RUN` set in its environment: the hook calls `notify_fallback` for it before the
idle check runs, so it never holds. Run-ownership is a property of the *caller*, which is
why an env var has to carry it — the tty and entrypoint the hook inspects both describe the
front end, and by those tests every one of these sessions is simply headless. Any other
headless session the dashboard did not spawn is declined server-side and gets the same plain
"finished" push ([remote-message](remote-message.md), #781); so does a one-shot launch (`CLAUDE_DASHBOARD_ONESHOT`), on the same `notify_fallback` route, except a desktop launch's first turn while you are away
(`CLAUDE_DASHBOARD_HANDOVER`), which holds.
Routine steps, the token-renewal turn (#178) and autopilot-blocked stops push nothing ([hooks-setup](../workflows/hooks-setup.md#routine-runs)).
Push eligibility is unchanged; only which route reached the notifier. The hook's check gates which route fires
(and so which phrase and suppression rule apply), not whether `stop` pushes at all — see
[remote-message](remote-message.md).

| Event | Idle gate in its hook | `requireAfk` off ⇒ always pushes? |
|---|---|---|
| `question` | yes — `ask-remote.sh` | **no**, still needs `idleSecs` of idle |
| `plan` | yes — `plan-remote.sh` | **no**, still needs `idleSecs` of idle |
| `permission` | none | yes, but see the two route-level suppressions in [permission-notify](permission-notify.md): one dialog reported twice pushes once, and a dialog that follows a wait the user handed to the terminal does not push at all |
| `stop` | only gates hold vs. fallback routing, not push eligibility | yes, from either route |

Not a bug in the layering: remote answering *is* an away-feature, and a question answered at
the terminal has no remote counterpart to notify about. But the Settings switch reads as
"always push" and cannot mean that for two of the four events, so `SettingsView` renders a
callout in exactly that state (`afkStillGatesRemote` in `client/src/lib/notifyRows.ts`), and `Away after` says so in its hint. Setting `idleSecs` to 0
removes the hook gate too — at the cost of the terminal dialog, which then never appears.

`AUTO_MODES` is `auto`, `bypassPermissions`, `dontAsk` — deliberately duplicated from
`MODES` in `scripts/remote-decision-hook.sh` rather than shared: one is TypeScript and the
other is bash. Change one, change the other: `test/guards/auto-modes.test.ts` fails until the two lists match.

### Fail directions

Silence is the bug this feature exists to fix, so every failure gets an explicit direction.

| Failure | Direction | Why |
|---|---|---|
| `ioreg` unreadable (Docker, non-macOS) | **push anyway** | Failing silent reintroduces the missed notification. Note this is the *opposite* of `ask-remote-hook.sh`, which treats unreadable idle as at-the-desk — there a wrong guess hides a dialog, here it costs one extra push |
| `permissionMode` absent | **not auto-ish** | An unknown mode is not a known-auto mode |
| ntfy request fails or times out | **never fails the caller — but leaves one line** | 2s cap from the request to the last byte of the reply (`readReply`), never awaited by the caller, never fails it. Every real send goes through `sendPush`, whose promise never rejects (an un-awaited rejection would take the process down) and which prints `[dashboard] push not delivered to <origin>: <reason>` in the server's output: `HTTP 403` when ntfy answered, the connection error (`connect ECONNREFUSED 10.0.0.5:80`) when nothing did. An `NTFY_SERVER` without a usable origin is named by its host, or as `NTFY_SERVER` when an `@` after the first `/`, `?`, `#` or `\` leaves open which part the host is. The line leaves out the topic, the path, any login in `NTFY_SERVER`, the title, the body and ntfy's own answer, because the topic is a secret and the answer may repeat it. No retry, and a delivered push prints nothing. `sendTest` prints nothing either: it is the one send that *does* await the answer and reports it to the page, distinguishing a refusal (`<server> refused it (HTTP 404): …  — check NTFY_TOPIC`, the first line of ntfy's own body) from an unreachable server (`couldn't reach <server>: …`), because a button whose job is proving delivery must be able to fail |
| label lookup fails | **push with a short id** | A poor label beats no push |
| settings file unreadable | **all switches off** | Same fail-open read as the rest of `settings.ts` |
| hook POST rejected `403 bad token` | **swallowed by the hook — but the server says so** | The four entry routes sit behind `refuseWrite` like every other route behind the write gate — gate-only writes, so they keep working with remote answering off. A hook on loopback always passes; one pointed at a non-loopback `CLAUDE_DASHBOARD_URL` (or running in a container) reads the token from `~/.claude/hooks/dashboard-token` (`$CLAUDE_CONFIG_DIR/hooks/` when that variable is set). Missing or wrong there while the gate wants one, and every POST is refused before `maybeSend` runs; the hooks use `curl -sf`, so the 403 is still swallowed and the CLI itself never mentions it. What changed after this cost twelve silent hours: the gate now prints `[dashboard] rejected write: POST <path> from <peer> (bad or missing token)` (or `(read-only, no token set)`) once per path per minute, and `/api/health` carries `tokenRequired`, which `remote-decision-hook.sh` uses to refuse to claim remote answering is armed when the token file is absent. Neither carries the token. The Settings switches still read On and `notifyAvailable` still reports `true` — both describe the topic, not the token — so if nothing arrives and the test button works, read the server's output, then check the token file ([remote-answer-setup](../workflows/remote-answer-setup.md#failure-modes)) |

## The topic is a secret

`NTFY_TOPIC` and optional `NTFY_SERVER` live in `.env`, resolved by the usual
`process.env > .env > default` precedence. `NTFY_SERVER` takes `http://` as well as `https://`; over `http://` the topic and the text travel
unencrypted. `notifyAvailable = topic !== ''`, mirroring how
`remoteAnswer` gates on `REMOTE_ANSWER`.

**No endpoint returns the topic.** ntfy topics are unauthenticated: the string is both the
address and the credential, so anyone who reads it can publish to your phone as well as
listen. `GET /api/settings` returns `notifyAvailable: boolean` and nothing else about it;
the Settings page can say "configured" and offer a test button, but cannot display or edit
the value. Changing it means editing `.env`.

`notifyAvailable: false` **disables the whole group** — every switch and the test button —
under one warning naming `NTFY_TOPIC`. Left live, they would flip, persist to
`.dashboard-settings.json` and read "On" while nothing could ever be sent, which is the
same invisible-failure this subsystem exists to remove. The rows stay visible rather than
hidden: they are how you learn the feature is there. Note what the flag does *not* claim —
it means a topic string exists, not that ntfy answers or that a phone is subscribed. The
second is only knowable by sending (hence the test button), the third only by looking at
the phone.

What a push carries — the payload, the `routine-failed`, usage and `tick-capped` events, the tap-through and desk routing — is in
[push-delivery.md](push-delivery.md).

## Answering "is it working?"

Every failure here is invisible from the outside: an off switch, a missing topic and a
dropped packet all look identical. So `POST /api/notify/test` fires one push **regardless of
policy** and returns what actually happened, including whether taps will open anything: `{ ok, outcome }` on a 200 either way, `ok: false` when nothing
was delivered (no topic, ntfy unreachable or refusing, a send that threw; a stale-env warning leaves it `true`). The Settings button shows `outcome`,
behind `Test push failed: ` when `ok` is false. It sends through `postWrite` like every other write, so a refused request reads
as the shared read-only or token text rather than the server's raw `error`, and a reply that is not JSON as `the dashboard
answered <status>` (`pushTestText`, `client/src/lib/pushTest.ts`).

### Two silences that are not failures

**The session called `PushNotification`.** That is Claude Code's own tool, and it is not wired to this dashboard. It shows a desktop banner and sends a phone
push only through Claude's Remote Control. This dashboard exists for setups where Remote Control is unavailable (some company plans disallow it), so there
the tool answers `Mobile push not sent (Remote Control inactive)` and nothing reaches ntfy. The path that does reach the phone is a session **ending its
turn**: the Stop hook fires the `stop` event and the push deep-links to that session. Rule 5 of the remote-decision banner (`scripts/remote-decision-hook.sh`)
tells the model exactly that. The banner only appears in auto-ish permission modes, so in any other mode a model can still reach for the tool.

**The turn ended right after a reply you sent from the dashboard.** Only a turn's *first* stop pushes. A follow-up typed in the reply drawer comes back in
as a blocked stop, so the stop that ends the following turn carries `stopHookActive` and `serveMessageWait` skips the push (see
[remote-message](remote-message.md#why-stop-not-pretooluse)). You are already in the drawer, so nothing is lost. But "I replied, walked away and got no
ping" is this rule working, not a broken topic. The next push comes at the next first stop, for example a turn started by a finished background task or
by you typing at the terminal.

### The failure a 2xx cannot see: a `.env` edited after startup

`loadConfig` runs once, at startup. Change `NTFY_TOPIC_DESK`, keep the process, and every
later push goes to the **previous** topic — ntfy accepts it (any topic string is a valid
topic; there is no registration), `ntfySend` reports 2xx, and `sendTest` truthfully says
"sent". Your browser is subscribed to the new topic and shows nothing. Every visible signal
says success.

This happened on **2026-09-04**. The desk push had been verified end to end earlier that day;
by evening the topic in `.env` had been replaced by hand without a restart. A test push
reported `sent to https://ntfy.sh (desk topic)`, a banner appeared at the same moment — Claude
Code's own notification, identical in shape — and the feature was recorded as proven. It was
diagnosed only by polling ntfy's message cache from outside the app
(`curl 'https://ntfy.sh/<topic>/json?poll=1&since=all'`), which showed no message at that
minute on either topic.

`staleEnvKeys()` (`server/lib/config.ts`) closes it. `loadConfig` keeps the parsed `.env` it
read; the function re-reads the file on demand and returns the **names** of keys whose value
now differs. Three deliberate limits:

- **Names, never values.** `NTFY_TOPIC`, `NTFY_TOPIC_DESK` and `ANSWER_TOKEN` are credentials
  and this list ships over the API — same posture as `notifyAvailable`.
- **Parsed values, not an mtime.** A comment or whitespace edit is not a changed setting, and
  a warning that cries wolf is ignored on the day it is right.
- **Keys pinned in `process.env` are skipped.** They beat the file whatever it says, so a
  restart would not move them and naming them would be false advice.

It surfaces in two places: every `/api/settings` reply — GET and the POST a save answers with, both built by `settingsBody` — carries `staleEnvKeys` for the Settings page,
and `sendTest` appends the push-relevant subset to its own answer — because the string
someone reads while asking "why did nothing arrive?" is that one.

Detected, not fixed: the server does not reload itself, exactly like `idleOverride`. The
advice is always "restart".

## Deferred

**Per-session cooldown.** Four event types across several concurrent sessions could get
chatty. Not built; the predicate has an obvious place for it (a final clause over a
`Map<sessionId, lastSentAt>` ledger).

**iOS PWA / Web Push.** Still the only way to notify from the dashboard itself rather than
via ntfy. Manifest, icons, service worker, VAPID signing, subscription storage, and a second
server write path. ntfy makes it unnecessary for now.

<!-- docs-sync:
  sources:
    - server/lib/notify.ts
    - server/lib/settings.ts
    - server/lib/config.ts
    - server/api.ts
    - server/index.ts
    - scripts/stop-notify-hook.sh
    - client/src/components/settings/SettingsView.tsx
  kind: subsystem
  verified: 3b95f4277dd6662b83468f953517b96f9e78802a
-->

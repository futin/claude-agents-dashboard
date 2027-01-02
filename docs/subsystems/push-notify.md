# Push notifications (ntfy)

The dashboard publishes a push to an [ntfy](https://ntfy.sh) topic when a session starts
needing you. Tapping it opens that session's chat. Off by default; every switch lives in
Settings → **Shared › Push notifications**. Per-machine setup — choosing a topic,
subscribing the phone, the Stop hook — lives in
[push-notify-setup](../workflows/push-notify-setup.md). What a push carries — the payload, the `routine-failed`, usage and `tick-capped` events, the
tap-through and desk routing — is in [push-delivery.md](push-delivery.md).

## Why this exists, and why it replaced the browser alerts

The dashboard used to ship its own in-browser layer: a banner, a beep and a tab-title count. It could not reach an iPhone, and no configuration changed that:
WebKit exposes **no `Notification` API in a tab at all**, Safari *and* Chrome-on-iOS. The toggle looked on, and nothing ever arrived.

Doing it properly in the browser would need a web app manifest, a service worker, `registration.showNotification()` (the `new Notification()` constructor does
not exist on iOS even inside an installed PWA), and — for anything to arrive while the app is closed — VAPID Web Push with a subscription store. ntfy sidesteps
all of it: a native app already holds the push connection. The dashboard only has to decide *when* to publish.

The browser layer was **deleted rather than kept as a fallback**: on a Mac it repeated the CLI's own notification on the same screen. The trade to know: a Mac
with no `NTFY_TOPIC` set gets **no** ping from the dashboard. The CLI's own notifications are the desk-side channel, and they fire on the machine running the
session, so a session in Docker or on a remote host posts nothing to your screen.

## What came back: one narrow browser layer

A **headless session spawned from the dashboard** (`surface: 'dashboard'`) is the one class with no desk-side channel at all: there is no CLI in front of it, so
there is no CLI notification to duplicate. That is the whole argument, and it is why this layer (`client/src/lib/webNotify.ts`) is scoped to exactly that
surface and nothing else. Settings → **Local › Notify this browser**, off by default.

It announces a held question, a held plan and an open reply window, **never** a permission dialog: a headless run has no TTY, so a banner would be asking for
something impossible.

### Where it cannot reach

Written down rather than fixed — each one is a real limit of riding the existing poll, and ntfy
is the channel that has none of them:

1. **The poll's window.** Only the top `maxSessions` sessions by recency are in the payload at
   all (default 5). A sixth parked session announces nothing. A Sessions project filter, or an account picked in the header, narrows it further, so another
   project's or account's session announces nothing until the pick is cleared. The first answer to a changed query only seeds, like the first after a load,
   so a pick never announces what was already waiting; a hold that begins in that one poll is not announced either.
2. **Section-bound.** `SessionsView` owns the poll and unmounts on a section switch, so nothing
   fires while you sit on another section. Chosen over lifting the poll
   to the shell, which would poll every 3s on every section and turn a contained feature into a
   shell-wide change.
3. **Hidden tabs are throttled.** A background tab's timers can stretch to ~1/minute, so a
   banner can be up to a minute late.
4. **iOS gets nothing**, on purpose. The whole Settings group is absent there rather than present and dead — a switch that reads On while
   nothing can fire was the original bug.

## Why the server sends, not the hooks

Three of the four session events already arrive here as hook POSTs, at the moment they happen, so the whole policy lives in one testable module
(`server/lib/notify.ts`) instead of being re-implemented in shell scripts. Only `stop` needed a new route, because a finished turn registers nothing.

| Event | Enters at | Sent by |
|---|---|---|
| `question` | `POST /api/questions/wait` | `scripts/ask-remote-hook.sh` |
| `plan` | `POST /api/plans/wait` | `scripts/plan-remote-hook.sh` |
| `permission` | `POST /api/permissions/notify` | `scripts/permission-notify-hook.sh` |
| `stop` | `POST /api/notify/event` **or** `POST /api/messages/wait` | `scripts/stop-notify-hook.sh`: the first when it does not hold the turn, the second when it opens a [reply window](remote-message.md) |
| `stop`, failed turn | `POST /api/notify/event` with `failure` | `scripts/stop-failure-hook.sh` ([push-delivery](push-delivery.md#what-a-push-contains)) |

`POST /api/notify/event` accepts exactly the four session events (`HookNotifyEvent` in `shared/types.ts`); the server-side events — `routine-failed`,
`tick-capped`, `usage-limit`, `usage-reset` — are refused there with 400 `bad event`. The optional `failure` string goes only with `stop` and is at most
64 characters (else 400 `bad failure`). The hooks are shell and not type-checked, so a renamed field must be changed there too.

## The predicate

A push goes out when the master switch, the event's checkbox and each of the three optional layers that is on (remote answers on, an auto-ish permission mode,
away from the keyboard) all agree. The clauses are AND-ed, and `requireAfk` comes last because it is the one that spawns `ioreg`: `notifyGateOpen` and
`afkClausePasses` in `server/lib/notify.ts`, asked in that order by `maybeSend`.

### The predicate is not the only AFK gate

`requireAfk` off does **not** make every event unconditional, and the difference is invisible
from that module. `question` and `plan` reach `maybeSend` only because a hook POSTed, and each hook runs its *own* idle check first. In a session with a terminal
or an app, at the desk, the hook hands the dialog over there and the predicate is never evaluated. A session this server started has no dialog: its question
is [held at the desk too](remote-answer.md#sessions-with-no-dialog) and does reach the predicate, where `requireAfk` can still keep the push back. Its plan
gets no such exception.

| Event | Idle gate in its hook | `requireAfk` off ⇒ always pushes? |
|---|---|---|
| `question` | yes — `ask-remote-hook.sh` | **no**, still needs `idleSecs` of idle, **except** in a session this server started: it has no terminal dialog, so it asks, and pushes, at the desk too (#965). Once such a question has run out unanswered, that session's next ones are neither held nor pushed until you reply to it or resume it |
| `plan` | yes — `plan-remote-hook.sh` | **no**, still needs `idleSecs` of idle |
| `permission` | none | yes, but see the two route-level suppressions in [permission-notify](permission-notify.md): one dialog reported twice pushes once, and a dialog that follows a wait the user handed to the terminal does not push at all |
| `stop` | only picks hold or plain push ([remote-message](remote-message.md)) | yes, from either route |

A session with no terminal that this server did *not* start offers its question at the desk as well, and the server declines it there: no hold, no push.

Not a bug in the layering: remote answering *is* an away-feature, and a question answered at
the terminal has no remote counterpart to notify about. But the Settings switch reads as
"always push" and cannot mean that for two of the four events, so Settings shows a callout in exactly that state. Setting `idleSecs` to 0
removes the hook gate too — at the cost of the terminal dialog, which then never appears.

Routine steps ([hooks-setup](../workflows/hooks-setup.md#routine-runs)), the token-renewal turn (#178) and stops that autopilot blocks push nothing, whatever
the policy says.

### Fail directions

Silence is the bug this feature exists to fix, so every failure gets an explicit direction.

| Failure | Direction | Why |
|---|---|---|
| `ioreg` unreadable (Docker, non-macOS) | **push anyway** | Failing silent reintroduces the missed notification. Note this is the *opposite* of `ask-remote-hook.sh`, which treats unreadable idle as at-the-desk — there a wrong guess hides a dialog, here it costs one extra push |
| `permissionMode` absent | **not auto-ish** | An unknown mode is not a known-auto mode |
| ntfy request fails or times out (2s) | **never fails the caller — but leaves one line** | `[dashboard] push not delivered to <origin>: <reason>` in the server's output, and no retry. The line leaves out the topic, the path, any login in `NTFY_SERVER`, the title, the body and ntfy's own answer, because the topic is a secret and the answer may repeat it |
| label lookup fails | **push with a short id** | A poor label beats no push |
| settings file unreadable | **all switches off** | Same fail-open read as the rest of `settings.ts` |
| hook POST rejected `403 bad token` | **swallowed by the hook — but the server says so** | Every entry route sits behind the write gate. A hook on loopback always passes; one pointed at a non-loopback `CLAUDE_DASHBOARD_URL` (or running in a container) reads the token from `~/.claude/hooks/dashboard-token` (`$CLAUDE_CONFIG_DIR/hooks/` when that variable is set). Missing or wrong there while the gate wants one, and no push is ever sent, while the CLI says nothing and the Settings switches still read On: this once cost twelve silent hours. If nothing arrives and the test button works, look for `[dashboard] rejected write: POST <path> from <peer>` in the server's output, then check the token file ([remote-answer-setup](../workflows/remote-answer-setup.md#failure-modes)) |

## The topic is a secret

`NTFY_TOPIC` and optional `NTFY_SERVER` live in `.env`. `NTFY_SERVER` takes `http://` as well as `https://`; over `http://` the topic and the text travel
unencrypted.

**No endpoint returns the topic.** ntfy topics are unauthenticated: the string is both the
address and the credential, so anyone who reads it can publish to your phone as well as
listen. `GET /api/settings` says only whether one is set (`notifyAvailable`) and whether it changed since startup (`staleEnvKeys`, names only);
the Settings page can say "configured" and offer a test button, but cannot display or edit
the value. Changing it means editing `.env`.

`notifyAvailable: false` **disables the whole group** in Settings. Left live, the switches would persist and read "On" while nothing could ever be sent. Note
what the flag does *not* claim — it means a topic string exists, not that ntfy answers or that a phone is subscribed. The
second is only knowable by sending (hence the test button), the third only by looking at
the phone.

## Answering "is it working?"

Every failure here is invisible from the outside: an off switch, a missing topic and a
dropped packet all look identical. So `POST /api/notify/test` fires one push **regardless of
policy**, routed as a real push would be right now, and returns what actually happened: `{ ok, outcome }` on a 200 either way, `ok: false` when nothing
was delivered. A stale-env warning leaves it `true`. What each outcome means is in
[push-notify-setup](../workflows/push-notify-setup.md#failure-modes).

### Two silences that are not failures

**The session called `PushNotification`.** That is Claude Code's own tool, and it is not wired to this dashboard: it sends a phone
push only through Claude's Remote Control, which some company plans disallow. The path that does reach the phone is a session **ending its
turn**. Rule 5 of the remote-decision banner (`scripts/remote-decision-hook.sh`)
tells the model exactly that, but the banner only appears in auto-ish permission modes, so in any other mode a model can still reach for the tool.

**The turn ended right after a reply you sent from the dashboard.** Only a turn's *first* stop pushes. The stop that ends a turn you continued from the reply
drawer carries `stopHookActive`, and the push is skipped (see
[remote-message](remote-message.md#why-stop-not-pretooluse)): you are already in the drawer. So "I replied, walked away and got no
ping" is this rule working, not a broken topic. The next push comes at the next first stop, for example a turn started by a finished background task or
by you typing at the terminal.

### The failure a 2xx cannot see: a `.env` edited after startup

`.env` is read once, at startup. Change a topic, keep the process, and every later push goes to the **previous** topic: ntfy accepts any topic string, so the
test button truthfully says "sent" while your device, subscribed to the new one, shows nothing. This happened on **2026-09-04**, and Claude Code's own banner,
identical in shape, hid it. Only ntfy's message cache, polled from outside the
app (`curl 'https://ntfy.sh/<topic>/json?poll=1&since=all'`), showed the truth.

`staleEnvKeys()` (`server/lib/config.ts`) now names the changed keys — **names, never values**, since topics and `ANSWER_TOKEN` are credentials — on the
Settings page and in the test push's answer. Detected, not fixed: the server does not reload itself. The advice is always "restart".

## Deferred

**Per-session cooldown.** Four event types across several concurrent sessions could get
chatty. Not built; the predicate has an obvious place for it (a final clause over a
`Map<sessionId, lastSentAt>` ledger).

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
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->

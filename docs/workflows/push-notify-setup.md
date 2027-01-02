# Push notifications — setup

Wires [push notifications](../subsystems/push-notify.md) to your phone through
[ntfy](https://ntfy.sh). Six steps, ~5 minutes. Needs a phone and, for every event a hook
sends (question, plan, permission, task finished, turn failed), `curl` and `jq` on the machine running Claude Code: without `jq` each of those hooks exits
silently. The routine, backlog tick and usage pushes come from the server and need neither.

This is the only channel that reaches you with the dashboard closed. Why it is ntfy rather
than a browser notification, and what the policy switches do, is in
[push-notify](../subsystems/push-notify.md); this page is just the procedure.

## Steps

**1. Choose a topic — and treat it as a password.**

```bash
openssl rand -hex 16
```

⚠️ ntfy topics are **unauthenticated**. The string is both the address and the credential:
anyone who learns it can read every notification you receive *and* publish to your phone.
A guessable topic like `claude-dashboard` is a topic other people are already subscribed
to. Use the random string, and see [Rotating the topic](#rotating-the-topic) below if it
ever leaks.

**2. Subscribe your phone.** Install ntfy (iOS App Store, Google Play, or F-Droid; there is
also a browser client at [ntfy.sh/app](https://ntfy.sh/app)), then add a subscription and
paste the topic from step 1. Nothing arrives yet — that is expected.

**3. Point the dashboard at it.** In `.env` at the repo root:

```bash
NTFY_TOPIC=<the string from step 1>
DASHBOARD_PUBLIC_URL=http://<host>.<tailnet>.ts.net:4173
```

`DASHBOARD_PUBLIC_URL` is how your *phone* reaches this dashboard, used for the
tap-through link. It **cannot be inferred** — a push is not triggered by a browser request,
so there is no `Host` header to read — and it has no default, because a guessed address is
indistinguishable from one you chose. Leave it out and pushes still arrive, carrying no
tap-through link. The tailnet hostname is what belongs there (see
[remote-access](../subsystems/remote-access.md)). Self-hosting ntfy? Set `NTFY_SERVER` too, with its scheme: `https://…`, or `http://…` on a network you trust,
because the topic and the text then travel unencrypted. When a push does not arrive, look in the server's output for `[dashboard] push not delivered to …`.

**Restart the server** — these are read once at startup, unlike the Settings page.

**4. Turn it on.** Settings → **Shared › Push notifications** → *Send push
notifications* On, then pick which events you want. If the group is greyed out under a
warning naming `NTFY_TOPIC`, the server did not see step 3: check you restarted it, and
that you edited `.env` rather than `.env.example`.

**5. Install the Stop hook — only if you want *task finished*.** The other three events
arrive on hooks you may already have; this one has nothing to ride on, because a finished
turn registers nothing with the dashboard.

> `pnpm hooks:install` installs this hook along with the other seven — `stop-failure-hook.sh`, the *turn failed* push, among them —
> see [hooks-setup](hooks-setup.md).

```bash
ln -s "$PWD/scripts/stop-notify-hook.sh" ~/.claude/hooks/stop-notify.sh
```

Link it, don't copy it: the script sources `scripts/hook-common.sh` from beside its own real path, and a copy that finds none exits 0 and sends nothing.

then add to `~/.claude/settings.json` under `Stop`:

```json
{ "type": "command", "command": "bash \"$HOME/.claude/hooks/stop-notify.sh\"", "timeout": 630 }
```

`"timeout": 630` is now required: this same hook also backs
[remote messages](../subsystems/remote-message.md), and away from the keyboard with remote
answers on it holds a finished turn open for a reply from the dashboard, exactly as the
ask/plan hooks hold a question or plan. The CLI kills a hook at its configured
`timeout`, so a missing or too-low value kills the hold mid-wait — the session just stops
early (there is no dialog to fall back to, unlike a killed ask/plan hook), and a reply typed
after that lands on a 404. In a session with a terminal or an app, at the desk, the hook still just POSTs and
exits in under a second, and with the feature off it does so in every session. A session the dashboard started has no terminal to reply in, so its finished
turn is held for the whole answer window [at the desk too](../subsystems/remote-message.md#the-released-status-and-the-idle-sweep). Some sessions never hold,
at the desk or away. A session an orchestrator run spawned (`BM_ORCH_RUN` set in its environment) is one: it sends
the *task finished* push and exits, because nobody is going to answer a session that was
dispatched to work one item unattended. A one-shot launch (`CLAUDE_DASHBOARD_ONESHOT`: every Git Sync run, and the spawn form's
*Close when done*) takes the same exit; a desktop launch's first turn is one too, but it holds while you are away (`CLAUDE_DASHBOARD_HANDOVER`).
A headless session the dashboard did not spawn (another program's `claude -p`) never holds either, but there the server decides: it
declines the hold at once and sends the plain "finished" push itself (#781, [remote-message](../subsystems/remote-message.md)).
The dashboard's own token-renewal turn (`CLAUDE_DASHBOARD_REFRESH`) gets neither the hold nor the push.
Neither does a [routine](../subsystems/routines.md) step (`CLAUDE_DASHBOARD_ROUTINE`, or `CLAUDE_DASHBOARD_SCHEDULE` from a wrapper installed before
Schedules became Routines): the routine's own failure push is the only one it raises.
Nor does a stop an `autopilot` run's guard blocks; the stop that then ends that turn pushes as usual ([remote-message](../subsystems/remote-message.md)).

**6. Verify.** Settings → **Test push**. It fires one push *ignoring every switch above*
and reports what actually happened, because an off switch, a missing topic and a dropped
packet are indistinguishable from the page. It routes exactly the way a real push would
route right now, and the result line names which topic it went to. Then **tap the
notification** — that is the only way to prove `DASHBOARD_PUBLIC_URL` is right, and it
should open the dashboard. Not a session's chat: the test push is not a real session, so its
link carries an empty `?session=` that the page ignores. A desk-routed test push has no
tap-through to prove — tapping it only dismisses.

## Which events need which hook

An event you enable in Settings still needs something to tell the dashboard it happened.
Three of the four session events ride on hooks documented elsewhere — enabling the checkbox without the
hook installed produces silence, not an error.

| Event | Needs | Installed per |
|---|---|---|
| *A question is waiting* | `ask-remote-hook.sh` | [remote-answer-setup](remote-answer-setup.md) |
| *A plan is waiting* | `plan-remote-hook.sh` | [remote-plan](../subsystems/remote-plan.md#install) |
| *A permission dialog opened* | `permission-notify-hook.sh` | [permission-notify](../subsystems/permission-notify.md#install-manual-user-consented) |
| *A task finished* | `stop-notify-hook.sh` | step 5 above |
| *A turn failed* (an API error ended it; rides the *task finished* switch) | `stop-failure-hook.sh` (`StopFailure`, timeout 10) | [hooks-setup](hooks-setup.md) |
| *Routine failed* | no hook — the server folds the routine run log | [push-delivery](../subsystems/push-delivery.md#the-fifth-event-routine-failed) |
| *Backlog tick blocked* | no hook — the same fold reads each tick's `last-decide.json`; this dashboard owns routines (`ROUTINES_OWNER`) | [push-delivery](../subsystems/push-delivery.md#the-backlog-tick-event-tick-capped) |
| *5-hour limit reached* | no hook — `SHOW_USAGE` and **Record usage history** on | [push-delivery](../subsystems/push-delivery.md#the-usage-events-usage-limit-and-usage-reset) |
| *5-hour limit reset* | no hook — same as above | [push-delivery](../subsystems/push-delivery.md#the-usage-events-usage-limit-and-usage-reset) |

⚠️ **The question and plan events need the remote answers switch on.** With it off their hooks exit before the POST, while the other events still push.
**They also carry their own away-check**, independent of the
*Only when I'm away* switch. Both hooks run an idle check before the POST that would reach
the notifier, so at the keyboard they hand the question to the terminal dialog and the
dashboard never learns there was anything to push about. (A question from a session this
server started is the exception: it has no terminal dialog, so it is pushed at the desk too.) Turning that switch off makes
*permission* and *task finished* unconditional, but not those two; the full layering is in
[push-notify](../subsystems/push-notify.md#the-predicate-is-not-the-only-afk-gate).

To ring the desk instead of the phone, see [push-desk-setup.md](push-desk-setup.md); in Docker, pass the variables as [docker.md](docker.md#docker) shows.

## Alternative: Lookout instead of ntfy.sh

[Lookout](https://github.com/futin/lookout), the tailnet PWA hub (checked out beside this repo as `../lookout`), accepts the ntfy publish format and forwards
it as native Web Push, so pushes reach the phone and the Mac without ntfy.sh or its app. Lookout's side of the setup is its
[setup.md §5 "Push notifications (optional)"](https://github.com/futin/lookout/blob/main/docs/setup.md#5-push-notifications-optional); this page does not
repeat it.

On the dashboard's side, switching is three `.env` lines, the topics copied from Lookout → Settings → Notifications → *Receiver address*:

```bash
NTFY_SERVER=https://<lookout host>:8443/api/ntfy/<machine id>/claude-dashboard
NTFY_TOPIC=<Lookout's Away topic>
NTFY_TOPIC_DESK=<Lookout's Desk topic>
```

Then **restart the server**, as for any `.env` edit. `DASHBOARD_PUBLIC_URL` stays as it is: Lookout keeps only its path, so the tap opens the same session
inside Lookout. Reverting the three lines returns to ntfy.sh. Treat Lookout's topics as the same kind of secret as an ntfy.sh topic.

⚠️ **Each topic rings only the devices turned on for it in Lookout.** The desk topic reaches devices set to **Desk** (a browser on the Mac), the away topic
devices set to **Away** (the phone). With only the phone turned on, every push routed to the desk reaches nobody: the dashboard reports it sent, and Lookout's
*Recent* list shows it with `delivered 0`. Turn on a Desk device too, or leave `NTFY_TOPIC_DESK` out so every push routes to the phone.

## Failure modes

Read the Test push result first; it distinguishes most of these.

- **"no NTFY_TOPIC set in .env — nothing to send to"** — the server never saw step 3.
  Restart it; confirm you edited `.env`, not `.env.example`. In Docker, confirm the
  [compose passthrough](docker.md#docker).
- **"couldn't reach `<server>`…"** — DNS, TLS, offline, or a 2s timeout. The dashboard is
  the only thing here that talks to the internet; a proxy or egress rule can block it.
- **"`<server>` refused it (HTTP …)"** — ntfy rejected the publish; the message carries its
  first line of explanation. Usually a malformed topic name or a rate limit.
- **Reports sent, and the result also says "… changed in .env since this server started"** —
  you edited `.env` and did not restart. Config is read once, at startup, so the push really
  was sent, to the value the file held *before* your edit. Restart the server. The warning
  names the keys and never their values.
- **Reports sent, phone shows nothing** — the phone is subscribed to a *different* string
  (retype it), notifications are muted for the ntfy app at the OS level, or the device is
  in a battery-saver mode that defers them. If the topic was recently changed, rule out the
  previous case first: the Settings page shows the same stale-`.env` warning.
- **Push arrives, tapping opens nothing** — `DASHBOARD_PUBLIC_URL` is unset or wrong. The
  Test push result names the URL taps will use, or says outright that there isn't one.
- **Works on home wifi, not on cellular** — `DASHBOARD_PUBLIC_URL` is a LAN address. Use
  the tailnet hostname, which is reachable from anywhere on the tailnet.
- **Nothing for questions or plans, but *task finished* works** — the matching hook is not installed (see the table above), **remote answers** is switched
  off, or you were at the keyboard and that hook left the dialog to the terminal or app. The last never applies to a question from a dashboard-started session.
- **Pushes for sessions you did not expect** — the policy is global, not per project. The
  three AND-layers (remote-answer on, away, auto-mode only) are the way to narrow it.
- **The desk topic never rings, the phone always does** — read the Test push result: it names
  which topic it routed to. It routes the way a real push would route *right now*, so if it
  says "phone topic" while you are sitting at the keyboard, the idle reading disagrees with
  you. `idleSecs` of 0 disables desk routing outright, and a machine where `ioreg` is
  unreadable (Docker, non-macOS) always routes to the phone.
- **The desk push arrives but nothing is displayed** — Chrome's alerts helper is off in macOS: see *macOS shows two identical "Google Chrome" rows* in
  [push-desk-setup](push-desk-setup.md).
- **The desk push opens a blank tab that stays open** — the tab could not close itself. Nothing else was going to happen anyway.
- **Tapping the desk push opens ntfy's own page and leaves it open** — background notifications are off, or an ntfy tab is still open: the most likely failure
  on a fresh setup. See *Without background notifications, the tap opens ntfy* in [push-desk-setup](push-desk-setup.md).

## Rotating the topic

There is no revocation: a topic is public the moment it is known. To rotate, generate a new
one, change `NTFY_TOPIC` (or `NTFY_TOPIC_DESK`), **restart the server**, and re-subscribe the
device. Without the restart the process keeps publishing to the old topic and still reports success; only the stale-`.env` warning on the Settings page and in
the Test push result says so. The two rotate independently, which is the point of not deriving one from the other. The old topic
stays open on the ntfy server to anyone who holds it, so what matters is that you stop listening to it.

Pushes carry no transcript content by design — the title is the session's repo and the body a short phrase, plus the session's name when it has one
(see [what a push contains](../subsystems/push-delivery.md#what-a-push-contains)) — but those name your repo and session, and the tap-through link is your
dashboard's address. Assume a leaked topic reveals both.

<!-- docs-sync:
  sources:
    - server/lib/config.ts
    - server/lib/notify.ts
    - scripts/stop-notify-hook.sh
    - client/src/components/settings/SettingsView.tsx
    - .env.example
    - docker-compose.yml
  kind: workflow
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->

# Push notifications — setup

Wires [push notifications](../subsystems/push-notify.md) to your phone through
[ntfy](https://ntfy.sh). Six steps, ~5 minutes. Needs a phone and, for the *task finished*
event only, `curl` and `jq` on the machine running Claude Code.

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
[remote-access](../subsystems/remote-access.md)). Self-hosting ntfy? Set `NTFY_SERVER` too.

**Restart the server** — these are read once at startup, unlike the Settings page.

**4. Turn it on.** Settings → **Shared › Push notifications** → *Send push
notifications* On, then pick which events you want. If the group is greyed out under a
warning naming `NTFY_TOPIC`, the server did not see step 3: check you restarted it, and
that you edited `.env` rather than `.env.example`.

**5. Install the Stop hook — only if you want *task finished*.** The other three events
arrive on hooks you may already have; this one has nothing to ride on, because a finished
turn registers nothing with the dashboard.

> `pnpm hooks:install` installs this hook along with the other six — `stop-failure-hook.sh`, the *turn failed* push, among them —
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
after that lands on a 404. At the desk, or with the feature off, the hook still just POSTs and
exits in under a second — this cost is paid only by the *away* path. A session an
orchestrator run spawned (`BM_ORCH_RUN` set in its environment) never holds either: it sends
the *task finished* push and exits, because nobody is going to answer a session that was
dispatched to work one item unattended. A one-shot launch (`CLAUDE_DASHBOARD_ONESHOT`: every Git Sync run, and the spawn form's
*Close when done*) takes the same exit. A headless session the dashboard did not spawn (another program's `claude -p`) never holds either, but there the
server decides: it declines the hold at once and sends the plain "finished" push itself (#781, [remote-message](../subsystems/remote-message.md)).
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
| *Routine failed* | no hook — the server folds the routine run log | [push-notify](../subsystems/push-notify.md#the-fifth-event-routine-failed) |
| *Backlog tick blocked* | no hook — the same fold reads each tick's `last-decide.json`; this dashboard owns routines (`ROUTINES_OWNER`) | [push-notify](../subsystems/push-notify.md#the-backlog-tick-event-tick-capped) |
| *5-hour limit reached* | no hook — `SHOW_USAGE` and **Record usage history** on | [push-notify](../subsystems/push-notify.md#the-usage-events-usage-limit-and-usage-reset) |
| *5-hour limit reset* | no hook — same as above | [push-notify](../subsystems/push-notify.md#the-usage-events-usage-limit-and-usage-reset) |

⚠️ **The question and plan events carry their own away-check**, independent of the
*Only when I'm away* switch. Both hooks run an idle check before the POST that would reach
the notifier, so at the keyboard they hand the question to the terminal dialog and the
dashboard never learns there was anything to push about. Turning that switch off makes
*permission* and *task finished* unconditional, but not those two. The Settings page says
so in a callout; the full layering is in
[push-notify](../subsystems/push-notify.md#the-predicate-is-not-the-only-afk-gate).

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

## Optional: ring this Mac instead when you are at the desk

The steps above reach your phone. At the desk that is the wrong device — so set a second
topic and subscribe a desktop browser to it. A push raised while you are at the keyboard
rings here; walk away past Settings → "Away after" and it goes back to the phone. Exclusive,
never both. The mechanism is in
[desk routing](../subsystems/push-notify.md#desk-routing-which-device-rings).

1. **Generate a second topic** — `openssl rand -hex 16`. Do **not** derive it from
   `NTFY_TOPIC` by appending `-desk`: leaking one would then leak the other. It is a
   credential exactly like the first.
2. **Put it in `.env`** as `NTFY_TOPIC_DESK` and restart the server.
3. **Leave `DASHBOARD_LOCAL_URL` unset.** The default `http://localhost:<PORT>` (4173) is
   right under `pnpm dev` and `pnpm start` alike: the tap-through is `/api/dismiss`, an API
   route, so it does not need Vite's dev port to be serving a page. Set it only for a
   non-default host or port.
4. **Subscribe a desktop browser** — open `https://ntfy.sh/<your-desk-topic>`, then in that
   web app's **Settings** tab turn **background notifications on**. Without that, banners
   arrive only while an ntfy tab is open.

Two limits worth knowing before you rely on it:

- **Desktop Chrome, Firefox, Edge and Opera deliver web push only while the browser is
  running.** The tab may be closed, the browser may not. Safari 16.1+ on macOS 13+ is the one
  desktop browser that delivers with the browser closed, so it is the better receiver for an
  always-on desk channel.
- **The desk channel needs no `DASHBOARD_PUBLIC_URL` and no tunnel at all**, unlike the phone
  link — so desktop notifications with a working deep link are available even if you never set
  up Tailscale.

**Tapping a desk banner does nothing on purpose.** It is an alert, not a deep link: the tab
ntfy opens closes itself immediately and you navigate to the session yourself. ntfy offers no
"inert notification" — without a click target it opens its own topic page and leaves that tab
behind — so a self-closing page is the closest thing. See
[the subsystem doc](../subsystems/push-notify.md#tapping-a-desk-push-does-nothing-on-purpose).

### ⚠️ Without background notifications, the tap opens ntfy — not the dashboard

**This one silently defeats the whole desk feature, and the symptom looks nothing like the
cause.** You get the banner, you tap it, and an ntfy tab opens on ntfy.sh's *default page*.
The dashboard is never reached and no error appears anywhere.

The cause is which of two delivery paths the notification took:

| Path | When | Click behaviour |
|---|---|---|
| **Web push → service worker** | background notifications on, ntfy tab closed | honours the `Click` header — opens the dashboard link |
| **The open ntfy web-app tab** | background notifications off (the default) | focuses an ntfy tab and navigates it to `https://ntfy.sh` |

Verified against `https://ntfy.sh/sw.js` on 2026-09-04. Its `notificationclick` handler
opens the click URL only after passing an earlier gate:

```js
if (!e.notification.data?.message)      // no SW payload → focus ntfy, go to its home page
  i ? i.focus() : a ? (a.focus(), a.navigate(r)) : self.clients.openWindow(r)
else if (r.click) self.clients.openWindow(r.click)   // the branch we need
```

Only the service worker's own push path (`Cr`) attaches `data.message`. A notification the
web-app tab raised has no such payload, so it never reaches the `click` branch — it takes
the first one and sends you to ntfy's home page.

So both steps matter, and the second is the one everybody forgets:

1. ntfy web app → **Settings** → turn **background notifications on**.
2. **Close every ntfy tab.** While one is open it delivers the notifications itself, and
   step 1 alone changes nothing.

**How to tell which path you are on: close every ntfy tab and send a test push.**

- A banner still arrives → web push is working, and the tap will follow the `Click` header.
- Nothing arrives → background notifications are off. Closing the tab did not enable them;
  it just removed the only path you had.

Do **not** try to tell them apart by the notification's title. The service worker titles it
`Ye(message, defaultTitle)` — the topic is only the *fallback*, used when the message has no
title of its own, and these pushes always set one (the session's repo). Both paths therefore look
identical on screen.

### ⚠️ macOS shows two identical "Google Chrome" rows, and only one delivers

System Settings → Notifications lists **two entries called "Google Chrome"** — same name, same
icon, nothing in the UI to tell them apart. They are different bundles:

| Bundle | What it is |
|---|---|
| `com.google.Chrome` | Chrome's own UI notifications (downloads, update prompts) |
| `com.google.Chrome.framework.AlertNotificationService` | the **alerts helper** — what web push from a site actually goes through |

Enable only the first and you get the confusing symptom: the notification arrives, macOS
records it, and it is never displayed. Enable the alerts helper.

Do **not** try to diagnose this from `com.apple.ncprefs` flags — the values were byte-identical
before and after the fix that changed the behaviour, so a flags diff proves nothing here. The
reliable signal is the `presented` column in the Notification Center database
(`~/Library/Group Containers/group.com.apple.usernoted/db2/db`): a notification that displayed
has `presented=1`, one that was recorded and swallowed has `presented=0`.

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
  passthrough above.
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
  in a battery-saver mode that defers them. If the topic was recently changed, check the
  Settings page for the stale-`.env` warning first: a server on the old topic and a device
  on the new one produce exactly this symptom, and a 2xx from ntfy either way.
- **Push arrives, tapping opens nothing** — `DASHBOARD_PUBLIC_URL` is unset or wrong. The
  Test push result names the URL taps will use, or says outright that there isn't one, so
  read it rather than guessing.
- **Works on home wifi, not on cellular** — `DASHBOARD_PUBLIC_URL` is a LAN address. Use
  the tailnet hostname, which is reachable from anywhere on the tailnet.
- **Nothing for questions or plans, but *task finished* works** — either the matching hook
  is not installed (see the table above), or you were at the keyboard and that hook's own
  idle check sent the question to the terminal instead.
- **Pushes for sessions you did not expect** — the policy is global, not per project. The
  three AND-layers (remote-answer on, away, auto-mode only) are the way to narrow it.
- **The desk topic never rings, the phone always does** — read the Test push result: it names
  which topic it routed to. It routes the way a real push would route *right now*, so if it
  says "phone topic" while you are sitting at the keyboard, the idle reading disagrees with
  you. `idleSecs` of 0 disables desk routing outright, and a machine where `ioreg` is
  unreadable (Docker, non-macOS) always routes to the phone.
- **The desk push arrives but nothing is displayed** — the macOS alerts-helper trap above.
- **The desk push opens a blank tab that stays open** — the tab could not close itself. It
  says "You can close this tab."; nothing else was going to happen anyway.
- **Tapping the desk push opens ntfy's own page instead of the dashboard** — background
  notifications are off, or an ntfy tab is still open. See the section above; this is the
  most likely failure on a fresh setup and it looks like a dashboard bug.

## Rotating the topic

There is no revocation: a topic is public the moment it is known. To rotate, generate a new
one, change `NTFY_TOPIC` (or `NTFY_TOPIC_DESK`), **restart the server**, and re-subscribe the
device. Skipping the restart is the one mistake this whole feature cannot survive silently —
the process keeps publishing to the old topic and everything still reports success — so the
Settings page and the Test push result both call it out when the file and the process
disagree. The two rotate independently, which is the point of not deriving one from the other. The old topic
keeps existing on the ntfy server and anyone holding it keeps being able to publish to it —
so the only thing that matters is that you stop listening to it.

Pushes carry no transcript content by design — the title is the session's repo and the body a short phrase, plus the session's name when it has one
(see [what a push contains](../subsystems/push-notify.md#what-a-push-contains)) — but those name your repo and session, and the tap-through link is your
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
  verified: 3b95f4277dd6662b83468f953517b96f9e78802a
-->

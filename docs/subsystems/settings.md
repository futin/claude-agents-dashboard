# Settings

The last section tab on the rail (`SECTIONS` in `client/src/lib/sections.ts`). Everything the dashboard used to need a `.env` edit, a rebuild, or a
shell export for is editable here and takes effect on the next tick.

## Where each setting lives, and why

There are two backends, and the section is two pages — **Local** and **Shared** — one per
backend, so the page *is* the scope and no card mixes the two. The pinned projects, server-stored
like Shared but a list that grows with use rather than a policy, used to be a third page here; they
now live under the Management section's **Projects** sub-view (`management/ProjectsView.tsx`).
Which page is showing is
picked from the tree under Settings in the nav — the rail on desktop, the menu on the
phone, where every tree stands open (`.rail-sub`). The page band used to carry a
phone-only pill switch of its own; it is gone, so `settingsTab` has exactly one control
at any width, as Usage's Forecast / Token value / History does. Each page is a band
(title, a scope pill, one line) over sub-category cards: Local has Display, Live data,
New sessions, Git Sync, Notify this browser, Connection and Reset; Shared has Push notifications,
Remote answers, Write access, Usage forecast, Git fetch and New sessions.

The Management › Projects page (`management/ProjectsView.tsx`) is no Settings card at all: it draws on the app ground under its own band, "Management ·
Projects", which carries the "every device" scope pill (the pins are server-stored) and says a pin keeps a project in the launch sheet however long ago its
last session was. Under the band a toolbar holds a Tiles | Columns | Lists `.seg` switcher and one filter box (Enter pins the first offered match and
clears the box), then two groups: **Pinned**, the stored pins each with an Unpin, and **Not pinned**, every other project of the last 30 days each with a
Pin. Tiles stacks the two groups full width, a pin a paper tile and an offer a dashed one; Columns sets Not pinned left and Pinned right, one tile a row,
so Pin carries a project straight across; Lists is the same two columns as `.set-group` cards of `.set-row`s. Columns and Lists go two-up from `lg`
(1024px) and stack below it, all three shapes are offered at every width, and the Pin / Unpin key is 44px high on the phone and 32px from `md`. The pick is
per device, `management.projectsLayout` ([view-persistence](view-persistence.md)). Grouping, the filter match, the `~`-shortened dir line and every string
are pure functions in `client/src/lib/projectsView.ts` (`test/sessions/projects-view.test.ts`); the launch sheet's own `PinPicker` is a separate component and stays
what the sheet uses. Every Pinned project, in all three layouts, leads with a `⠿` drag grip (`hooks/usePinReorder.ts`, its key, label and error-place rules in `lib/pins.ts`, #193): drag it, or press ↑/← (one
place earlier) or ↓/→ (one place later) on it focused, and the whole order saves at once through `usePins.reorder`, flashing `Saved` beside the Pinned count —
beside the card's title in Lists. The drag is a drop line: nothing moves until release, the source dims, a ghost follows the pointer, a bar from `dropMark`
(`lib/pins.ts`) marks the gap it would land in, and the head reads `Moving <name> · n of N`. A dead pin shows a `Folder gone` chip whose tooltip holds the
sentence, so every tile keeps one height. While the filter is non-blank the grips are hidden behind an empty cell of the same width, since a filtered list has
gaps.
Where a drop lands is `dropIndex` in `lib/pins.ts`: in one column (Columns, Lists, Tiles on the phone) the pointer passes an item at its vertical midpoint, as
#191 had it; on a multi-column Tiles grid it goes by reading order — every row wholly above the pointer, plus the items in the pointer's row whose horizontal
midpoint it has passed.

**Per-device — `localStorage['dashboard.settings']`.** Theme, density, text scale, content
width, the default session view, landing tab
(every section the rail offers, plus Last used — one list, `SECTIONS` in `client/src/lib/sections.ts`,
from which both the picker's options and `clampSettings`'s accepted set are derived, so the two
cannot drift apart), chat truncation, refresh rate, row count, lookback, active window, browser
notifications, the launch panel's default model and default effort (`''` = send no flag and let
the `claude` CLI choose; either way a launch can still override it), the Git Sync button's own
model and effort (`syncModel` / `syncEffort`, default `''` each; the button never asks, so these are its whole say — its permission mode is the host's
`SYNC_PERMISSION_MODE` and its remote control follows Remote answers, both shown read-only in the same card), the Routines page's day window
(`routineWindow`: `7` | `30` | `90`, default `30` — the stats band and the Runs list read it; a hand-edited value outside the three reads back as `30`, and
the server's `ROUTINE_WINDOWS` is the same list; see [routines](routines.md#the-routines-page)), the Runs page's filters beside it (`routineRunFilters`:
`{ outcome: '' | 'failed' | 'lost', runner: '' | 'claude' | 'shell', job }`, default all `''`; each field falls back to `''` on its own, and `job` takes any
string, so a filter on a job deleted since still reads "no runs that match"), which Usage sub-tab
opens (`forecast` | `rates` | `history`), which Management sub-view is showing (`managementTab`: `git` |
`projects`, default `git`, which is also where a main-row click on Management lands: `items[0]` of its tree; a stored `codegraph` from the removed sub-view reads as `git`), which Routines sub-view
is showing (`routinesTab`: `jobs` | `runs`, default `jobs`, the same way), and which Settings page is showing (`settingsTab`: `local` |
`shared`). A `settingsTab: 'pinned'` stored by an older release fails the validator and falls back to
`local`. A `managementTab: 'pinned'` is the other case: that sub-view was renamed, not removed, so `clampSettings` reads it as `projects` and the device keeps its
place. A `managementTab: 'schedules'` from before Routines became its own section is simply unknown now, and falls back to the default, `git`; a `landing: 'schedules'` is read as `routines`. The answer token is per browser too (`dashboard.answerToken`, its own key), which
is why it sits under **Local › Connection** and not beside the remote-answer switch it
unlocks — a Shared page carrying it would break the promise the two pages make. Above the field, a **This device** row reads this browser's write access off
`GET /api/health` (`writeStatusLine` in `client/src/lib/writeStatus.ts`: how it reaches the dashboard, then whether writes need no token, need the token,
or are read-only because none is set), and the field's hint says it is needed only when that line says so. A phone propped on the desk
wants five rows in the light theme and a slow poll; the laptop wants twenty, the dark theme and
three seconds. Sharing these would make one device wrong.

**Shared — `.dashboard-settings.json`** (at the repo root, found by walking up for `package.json` whatever directory the server started from — `dashboardStateDir()`, `server/lib/paths.ts`; gitignored, never inside `~/.claude`; under `DASHBOARD_STATE_DIR` when that is set — the Docker image sets it).
Only settings a *separate process* has to agree on: `idleSecs` (how long until you count as
away) and `answerSecs` (how long a question, plan, or [reply window](remote-message.md)
then waits here), read by the remote-answer hooks — now three of them — plus the `notify`
policy, which the **server itself** acts on when it decides whether to send a push. This file
is one of the app's few writes to disk, beside [the remote-answer toggle](remote-answer.md)'s and
the usage-recording files.

`recordUsageHistory` (default **false**) is the fourth, and it is the clearest case of all:
it starts a **server-side timer** that samples account usage once a minute so the weekly
forecast can learn which hours you actually work (see
[usage-limits](usage-limits.md)). A per-device toggle could not start a server-side timer at
all, so it cannot live in localStorage even in principle. It defaults off because switching
it on makes the server call Anthropic for as long as the process lives, with nobody
necessarily watching — the honest place for that is a switch the user throws, and the help
text in Settings says so in as many words. The server re-reads it on every tick, so flipping
it takes effect without a restart.

`gitFetchSecs` (default **0**, off; one of `0, 30, 60, 120, 300, 600`) is the same kind of key: it sets the interval of the server-side timer that runs
`git fetch origin` over the pinned repos ([git-stats](git-stats.md#the-fetch)), so only the Shared file can hold it. Unlike `recordUsageHistory` it idles
while nobody has Management › Git open — the timer fires only while the view was polled recently. A hand-edited value outside the six reads back as `0`, and a
`POST /api/settings` patch carrying one is refused whole, like a bad `idleSecs`. It is the **Git fetch** card on the Shared page, after Usage forecast.

`launchSurfaceDefault` (default **`dashboard`**; `dashboard` or `desktop`) is the Shared setting behind the launch form's preselection
([spawn](spawn.md#launching-in-the-desktop-app)). It is Shared so every device's form starts on the same surface, and it is only a preselection: the form
always sends its own `surface`, and the server never applies it to a request that names none, so an API caller never inherits it. `/api/health` mirrors it
(`launchSurfaceDefault`), so the form preselects without a second fetch. A hand-edited value outside the two reads back as `dashboard`, and a
`POST /api/settings` patch carrying one is refused whole, like a bad `gitFetchSecs`. It is the **New sessions** card on the Shared page, after Git fetch,
with two rows, **New sessions open in** (Dashboard | Desktop) and **Reply suggestion** (below). It shares its title with Local's New sessions card (the per-device model and effort defaults); the
scope pill tells them apart. The hint is `launchSurface.ts`'s: `Preselects the launch form on every device.`, then
`The desktop app is only on this Mac.` when the health poll reports the app, or `The desktop app was not found on the Mac running this dashboard.` when it
does not. The row stays either way, because the setting is shared and may be changed from a device other than the Mac. When the host lacks a surface the
form starts on the first one offered instead (`initialSurface`).

`suggestionSource` (default **`echo`**; `off`, `echo` or `marker`) is the Shared setting behind the chat composer's Tab suggestion for `claude -p` sessions
([chat](chat.md#the-pinned-panels-own-shapes)), which never call the Desktop app's wrap_up: `echo` reads the turn's closing yes/no offer off the transcript
(works on every existing transcript, no prompt), `marker` reads the `<!-- suggest: … -->` comment a session spawned under it was asked to end its turn with
([spawn](spawn.md#the-suggestion-marker-suggestmarker)), and `off` offers neither. A wrap_up suggestion wins in every mode, `off` included. It is Shared so
every device compares the same source, and `/api/health` mirrors it (`suggestionSource`) so the composer needs no second fetch. A hand-edited value outside
the three reads back as `echo`, and a `POST /api/settings` patch carrying one is refused whole. `serveSpawn` reads it at launch time: only `marker` adds
the spawn flags, so a session launched or resumed after the switch follows the new value. It is the **Reply suggestion** row of the Shared page's New sessions card, after New sessions open in.

`trustTailnet` (default **true**) decides whether a tailnet peer writes without `ANSWER_TOKEN` ([remote-access](remote-access.md#who-may-write)). It has to be
Shared: the write gate on the server reads it on every request, through the same in-process cache `setSettings` updates, so flipping it takes effect without a
restart and a per-device value could never reach the gate. It is the **Write access** card on the Shared page, after Remote answers. Turning it off is itself a
write: a tailnet device that does so loses its own write access from its next request, and this machine, always `local`, can turn it back on. A hand-edited
non-boolean reads back as the default, and a `POST /api/settings` patch carrying one is refused whole. A Shared save refused as `read-only from this
network` shows `READ_ONLY_TEXT` (`client/src/lib/writeRefusal.ts`) under Remote answers in place of the token warning, since no token could help
(`useServerSettings`' `readOnly`). Any other failed save — a 400 for a value the server refused, a 500, no answer — shows one line there too
(`saveError`, worded by `client/src/lib/serverSettingsSave.ts`) instead of the row snapping back in silence.

Every server-backed control on the Shared page is drawn only once `GET /api/settings` has answered with a snapshot: until then the row keeps its name and
hint and its control slot stays empty, so no row shows a default the server may not hold and no save can be sent before the warnings above can draw. When
that one read throws, times out or answers without a snapshot, `useServerSettings`' `loadFailed` is set and one warning under the band says the controls are
hidden and that reopening the page retries (#750). Test push stays drawn: it reads no setting.

`pinnedProjects` (#161, default `[]`) rides in the same file: encoded project dir names that
stay listed past `LOOKBACK_HOURS` (see [configs](configs.md) §Pinned projects). Its order is meaningful — Management › Projects, Management › Git and the
Lookout git-pending tile all draw in it. `setPinned` appends a new pin; `setPinOrder` rewrites the whole order, and only as an exact permutation of the stored list. It is
shared because a pin is a server-side fact — the spawn membership check and the servable-path set
both read it — not a view preference. The clamp keeps only `[A-Za-z0-9-]+` strings, deduped in
first-seen order, at most 50; a non-array reads as `[]` without touching the other keys. It is
**not** in the `ServerSettings` payload: the pins have their own routes, `GET/POST /api/pins` and `POST /api/pins/order`, whose
answer also carries the recent and older projects on offer — so the Settings page's merge/validate logic for
`POST /api/settings` never sees them. Still one file: the pins add no file of their own beside this store.

The three scan knobs are the interesting case: they change what the **server** computes, but
they are still per-device, so they travel as query params on the poll the client already makes —
`GET /api/sessions?limit=20&lookback=48&active=5`. Request input, not stored state. Nothing new
is persisted and no device can change what another device sees. `scanQuery` builds that string, and also appends one `project=` per name the Sessions
toolbar's Project facet holds: view state from `dashboard.view` rather than a setting, sent so the server can fill the row limit from those projects alone
([sessions](sessions.md)).

**Chat messages** (`chatFullText`, default off = truncated) is the same shape, one endpoint over:
`?full=1` on `GET /api/sessions/:id/chat`. It has to reach the server because the caps are
applied there, before the JSON is written — the drawer cannot re-inflate text it was never sent
(see [chat](chat.md)). So flipping it **re-tails an open drawer**: `chatQuery` re-keys the
fetch callback, which re-arms the effect that owns the poll. That is the intended behaviour, not
a side effect — the page has to be refetched to gain the text the last page was cut down to —
and a fresh tail lands at the bottom, where a live tail belongs anyway. The callback narrows to
`Pick<Settings, 'chatFullText'>` on purpose: depending on the whole settings object would make a
theme change re-tail the drawer too.

## The two hook numbers, and why they needed a contract change

`CLAUDE_DASHBOARD_IDLE_SECS` and `CLAUDE_DASHBOARD_ANSWER_TIMEOUT` are read by
`scripts/ask-remote-hook.sh`, `scripts/plan-remote-hook.sh`, and — on its hold path —
`scripts/stop-notify-hook.sh`, which run inside **Claude Code's** process. A web app cannot
set an environment variable in another process, so the values have to be *pulled*.

All three hooks already `curl /api/health` as their reachability probe, immediately before
the idle check. So both numbers ride along on that one response, and each hook resolves them through two resolvers in `scripts/hook-common.sh`:

```bash
IDLE_MIN_S=$(hook_idle_secs "$HEALTH")      # CLAUDE_DASHBOARD_IDLE_SECS, then .idleSecs, then 60
TIMEOUT_S=$(hook_answer_secs "$HEALTH")     # CLAUDE_DASHBOARD_ANSWER_TIMEOUT, then .answerSecs, then 600
```

Anything not all digits becomes the fallback, and leading zeros are dropped, so `0600` is 600 and not bash's octal 384. The two fallbacks equal `DEFAULT_IDLE_SECS` and `DEFAULT_ANSWER_SECS` in `server/lib/settings.ts`, and
`test/hooks/hook-at-desk.test.ts` pins them equal, and pins that all three hooks take `TIMEOUT_S` from `hook_answer_secs`.

Zero extra round trips, and three fallbacks deep each: an explicit env var wins, then the
dashboard's value, then the hook's own default — so an old server, a stopped server or a garbled
payload all behave exactly as they did before this existed. `TIMEOUT_S` is resolved *after* the
probe for that reason, not at the top of the script with `DASH`.

`idleSecs` has a second consumer that isn't a hook at all: while any wait is held, one 5-second `setInterval` in `server/lib/wait-store.ts`, shared by all
three wait stores (held questions, held plans and reply windows), calls `backAtDesk()` in `server/lib/idle.ts` once per tick, and that reads
`getSettings().idleSecs` server-side to decide whether to release them all (see [remote-answer](remote-answer.md) and [remote-message](remote-message.md)).
No round trip, no env-var fallback chain — it reads the same shared file the hooks pull from, just from inside the process that owns it. **Away after**
therefore drives both a hook-side gate and this server-side sweep, from the one number.
Its box, like every `NumberField` (`client/src/components/settings/SettingsRow.tsx`), commits on blur, and a box left blank or unreadable reverts to
the stored value instead of committing `Number('') === 0`, which would switch the away check off (`parseNumberDraft`, #519). The number it commits is
rounded and clamped to the row's bounds first (`commitNumberDraft`), an unchanged number commits nothing, and on blur the box drops the typed text and shows
the stored value — so a clamped `500`, a rounded `5.4` or a save the server refused never stays on screen as if it were in effect (#680).

⚠️ **The env var winning is a real trap**, because `~/.claude/settings.json` commonly sets these
in its `env` block — and then changing the number here does nothing, silently. `detectEnvOverride`
reads that file (and the server's own environment) on every `getSettings()` and reports what it
finds as `idleOverride` / `answerOverride`; the page shows a warning naming the exact file.
Detection only — the app never edits `settings.json`.

⚠️ **A second trap is specific to the window:** the CLI kills a hook at the `timeout` on its
`settings.json` entry (installed as `630`). A window above ~615s means the hook dies mid-wait,
so the question or plan silently falls back to the terminal dialog early — and a reply window's
session just stops early instead, with nothing left to fall back to. The UI therefore warns
above 615 (the installed 630 less the hooks' 15s margin) and names the hook timeout to raise. Both numbers come
from `client/src/lib/answerWindow.ts`, whose `HOOK_TIMEOUT_SECS` `test/hooks/answer-window.test.ts` pins to the
installer's `ENTRIES`. The field itself offers the server's own
**5–1800s** (`MIN/MAX_ANSWER_SECS`, mirroring `MIN/MAX_TIMEOUT_MS` in `pending.ts`; the client's
copies are `client/src/lib/settingsBounds.ts`, pinned by `test/guards/client-server-caps.test.ts`),
so a window with a matching hook timeout is not marked invalid (#436).

`setSettings` takes a **partial** patch — one row saves one key — but a key that is present and
unusable rejects the whole patch rather than half-applying it, since a half-applied save is the
one outcome the UI cannot report honestly. A file written before `answerSecs` existed still loads:
each key falls back independently.

⚠️ **Save feedback must be keyed to the row, because every control shares one `save`.** That is
why `useServerSettings` exposes `isSaving(key)` rather than a `saving` boolean: a single flag is
true for whichever row is saving *and* for every other row that renders a `saving…` span, so
flipping a push toggle lit up the indicator next to `Away after` and `Answer window` — two rows
the user never touched — while the row actually saving showed nothing. A new row wired to a
shared flag reintroduces exactly that. The in-flight keys are held as a multiset so two
overlapping saves can't have the first response clear the second's indicator (`addSavingKeys` / `removeSavingKeys` in
`client/src/lib/serverSettingsSave.ts`, beside `settingsSaveOutcome`, the 403 mapping).
Overlapping answers are ordered by send order (`acceptSnapshot`), and the page's first `GET /api/settings` takes its number from the same counter as the
saves, so a slow first read that lands after a save's answer cannot put the row back to the pre-save value (#679).

Hooks installed by **symlink** (the documented install) pick the new script up automatically.
A copied hook must be re-copied.

## Content width and the default session view

Two Display rows that change what the *board* does rather than what this page does.

**Content width** (`contentWidth`, `fixed` | `full`, default `fixed`) is stamped as
`data-width` on `<html>` next to `data-theme` and `data-density`, so it is one CSS block
(`:root[data-width="full"] .wrap{max-width:none}`) and no component re-renders when it
flips. `fixed` is the drawn measure — 820px, or the 1248px `.wide`/`.broad` sections get;
`full` drops the cap and every section spans the window, keeping its own internal layout
(from `2xl` the sessions aside is a 320px column — 380px from `3xl`, full width only — and
the list takes the rest; see [breakpoints](breakpoints.md)). It rides the same
pre-paint stamp in `client/index.html` as the theme, for the same reason: applied at mount
instead, a fullscreen board would visibly snap out from the fixed measure on every load.

**Default session view** (`defaultLayout`, `last` or one of the five `LAYOUTS`, default
**`last`**) is the shape the sessions list *opens* in. The shape used to be a field of the
persisted `View`, which meant one click in the toolbar's switcher was the shape every
future load opened in; it is a setting now, and the switcher's own choice is remembered
under its own key (`dashboard.layout`) which only the `last` sentinel reads back. It is the
exact pair **Opens on** makes with `dashboard.section` two rows above, down to the default:
two sibling rows that behaved differently would read as a bug.

`resolveLayout(defaultLayout, stored)` in `client/src/lib/settings.ts` is the whole rule,
pure and unit-tested: a concrete shape wins outright, `last` replays the stored shape, and
`last` with nothing (or junk) stored lands on `DEFAULT_LAYOUT` — the same fail-open
`isSection` gives `landing`. `SessionsView` calls it in the `useState` initializer, so
there is no flash of the wrong shape.

⚠️ **The switcher writes `dashboard.layout` even while a concrete shape is pinned.** That
is the point, not an oversight: switching the setting back to `Last used` then resumes from
the shape you were actually using rather than from a value frozen when you pinned one.

⚠️ **`LAYOUTS` is the switcher's button list, and `last` is not in it.** The picker's
options are a *separate derived list* — `LAYOUT_OPTIONS` = `last` prepended to `LAYOUTS`,
the same shape `LANDING_OPTIONS` has — and `clampSettings`'s accepted set derives from
*that*. So the picker and the validator still cannot drift from the switcher, and the
toolbar stays five buttons. Adding `'last'` to `LAYOUTS` would ship a sixth button that
draws nothing; a test asserts both lists literally. See
[view-persistence](view-persistence.md).

## Themes

`client/src/styles.css` was already fully tokenized: ~20 custom properties on `:root` and every
rule below consuming them. So a theme is one override block and nothing else — no component
churn, no JS, no bundle cost.

In `THEMES` order, which is the order the Settings picker lists them. **Daylight is the default** (`DEFAULT_SETTINGS.theme`) and comes first; a
browser with a stored theme keeps it, only one with none (fresh, cleared, or a blob that never held a theme) opens on Daylight.

| id | look | scheme |
|---|---|---|
| `daylight` | manila paper, dark ink — the actual thing the strip metaphor comes from | light |
| `midnight` | the original deep-navy scope room | dark |
| `graphite` | neutral dark, blue cast removed | dark |
| `amber` | black glass, amber phosphor (statuses become amber tints, not hues) | dark |
| `nightshift` | deep green radar scope | dark |

Adding one means: copy a `[data-theme=…]` block, set `color-scheme`, add the id to `THEMES` in
`client/src/lib/settings.ts`, and add its three preview colors to `SWATCHES` in `SettingsView`.
Nothing else.

Four tokens exist purely so the light theme works: `--on-accent` (ink on a filled accent —
the amber Send button), `--scrim` (drawer backdrop), and `--shadow` / `--shadow2` (a lift that
reads as depth on black reads as dirt on paper). **No color or shadow may be hardcoded below the
token block** — that is the invariant the whole theme system rests on.

**Anti-flash:** an inline script in `client/index.html` stamps `data-theme` / `data-density` /
`--font-scale` from localStorage before first paint. The `:root` token block (no `data-theme`) still holds
Midnight, so without the stamp every load renders in Midnight until React mounts. The script therefore sets
`data-theme="daylight"` *before* it reads storage, so a fresh browser, a corrupt blob or no storage paints the
default; a stored theme then overrides it. That literal must equal `DEFAULT_SETTINGS.theme` —
`test/settings/client-settings.test.ts` pins the two. It duplicates a few lines of `useSettings.tsx` on purpose — it has
to run before the module graph loads, so it cannot be one.

## Density and text scale

`[data-density="compact"]` retunes four spacing variables and nothing else — never a color,
never a font size — so it composes with every theme. The text scale is `body { zoom: … }`:
this stylesheet is px throughout, so a root font-size would do nothing, and `zoom` is the only
one-line option that scales the whole board. Verified against the fixed-position chat drawer at
110%: the backdrop still covers the viewport and the drawer stays flush right.

## Notify this browser

**Local › Notify this browser** — `notifyBrowser`, one flat boolean in
`localStorage['dashboard.settings']`, default **false**. Per device because that is what it
actually is: notification permission is granted per browser, the AudioContext belongs to this
tab, and only a tab open on Sessions can see the poll it rides.

Two rows: the switch, and a **Test notification** button that fires the real path and reports
what the browser did with each half (`notification sent` / `notifications blocked for this site
in browser settings` / `notification permission never granted — turn the switch off and on to
ask` / `no Notification API in this browser`, plus `sound played` / `sound blocked by the
browser` / `no audio support`). Same principle as the test push below — every failure mode in a
notification feature is invisible from the page, so the button says rather than assumes.

Three things this page is responsible for getting right:

- **The whole group is absent where `window.Notification` does not exist** (iOS Safari, and
  Chrome-on-iOS, which is the same engine). Not disabled — absent. A switch that reads On while
  nothing can fire is the exact bug that got the old alerts layer deleted; ntfy is that
  platform's channel.
- **Turning it on asks for permission from that same click**, along with `unlockAudio()` —
  both are gesture-gated, and `unlockAudio` goes first and un-awaited, because awaiting it
  would spend the activation before the permission prompt asks for it.
- **A denied permission still stores the switch On**, under a `set-warn` block saying only the
  beep will fire. The beep does not need permission; hiding the refusal would leave the group
  reading On while being silently half-impossible.

What it covers — headless sessions only, three of the four holds, and the four places it
cannot reach — is [push-notify](push-notify.md). The Board card's `Need you` count is deliberately
wider than this switch: it counts every surface, and it is not gated on it.

## Push notifications

**Shared › Push notifications** — the page says the storage: server-backed and shared by
every browser pointed at this dashboard, unlike everything on the Local page.

This is the app's **only** way of telling you something needs you with no browser open at
all. An in-browser layer (`Notification` banner + beep + tab-title count, fed by a poll diff
and an SSE stream on `GET /api/alerts/stream`) used to sit above this group and was deleted
when this shipped: it could never fire on iOS, and on a Mac it only repeated the CLI's own
notification. A narrowed version of it is back directly above — see **Notify this browser**
below — for the one case that argument never covered. The reasoning, and what that trade
costs, is in [push-notify](push-notify.md).

Thirteen rows — a master switch, one per event (question / permission dialog / plan / task finished / routine failed /
backlog tick blocked / usage limit reached / usage limit reset), three optional AND-layers (only-while-accepting-remote-answers, only-when-away,
only-in-auto-modes), and a test button. The server sends them, so nothing here depends on a
tab being open. Full mechanism, fail directions and the topic's secrecy rules:
[push-notify](push-notify.md).

Worth knowing from this page's side:

- **⚠️ "Only when I'm away" off does not mean "always push"** for `question` and `plan`.
  Their hooks run their own idle check *before* the POST that would reach the notifier, so
  at the desk the server never learns there is anything to push about and the predicate is
  never evaluated. Only `permission` and `stop` become unconditional. The page renders a
  callout in exactly that state (pushes on, the switch off, `idleSecs > 0`, and one of those
  two events enabled), and **Away after** says so in its hint — because the threshold gates
  those pushes whether or not the push-side switch is on. Full layering:
  [push-notify](push-notify.md).
- **The routine checkbox ignores the three AND-layers.** `routine-failed` is exempt from only-while-accepting-remote-answers, only-when-away and
  only-in-auto-modes, since those gate interactive sessions and a routine has none; the page's hint on that row says so. It rides the master switch and the
  routing only. See [push-notify](push-notify.md#the-fifth-event-routine-failed). **Backlog tick blocked** (`tick-capped`) is exempt the same way and
  needs only a topic ([push-notify](push-notify.md#the-backlog-tick-event-tick-capped)).
- **The two 5-hour limit rows ride the same exemption** and add two gates of their own: they are disabled, with a note saying which, while `SHOW_USAGE`
  is off (`usageAvailable: false`) or **Record usage history** is off. The rows live in `client/src/lib/notifyRows.ts` (`notifyRowState`). See
  [push-notify](push-notify.md#the-usage-events-usage-limit-and-usage-reset).
- **`notify` patches merge.** The UI sends the one checkbox that changed, not the whole
  policy. A key that is present but unusable rejects the *entire* patch (400) rather than
  half-applying — the one outcome the page could not report honestly.
- **The test button reports what actually happened**, including "no `NTFY_TOPIC` set", a
  refusal from ntfy, an unreachable server, and whether taps will open the dashboard. It is
  the one send that waits for ntfy's answer. Every failure in a notification feature is
  invisible from the page, so the button reports rather than assumes.
- **Without a topic the group is disabled**, under one warning naming `NTFY_TOPIC` — the
  switches would otherwise persist and read "On" while nothing could send.

## HTTP

| Route | Purpose |
|---|---|
| `GET /api/settings` | the non-per-device settings + any detected override, plus `notifyAvailable`, `usageAvailable` and `staleEnvKeys` (names only — never the topic or token itself) |
| `POST /api/settings` | change them (`{idleSecs?, answerSecs?, notify?, recordUsageHistory?, gitFetchSecs?, trustTailnet?, launchSurfaceDefault?, suggestionSource?}` — any subset); a gate-only write, like the other settings writes; replies with the same body as GET (`settingsBody`), `staleEnvKeys` included, since the client replaces its whole state with it |
| `GET /api/pins` | `{pinned: PinRow[], recent: ProjectRef[], older: ProjectRef[], home}` — the stored pins (a dead one `listed: false`) and the projects on offer to pin: `recent` is the listed ones not yet pinned, `older` the 30-day tail past the lookback, both minus Claude's own dirs (scratchpads, scratch workspaces, `~/.claude`) |
| `POST /api/pins` | `{dirName, pinned}` — gate-only write; a pin must name a recent or older project (404 otherwise), 409 past 50; an unpin takes any stored dir; answers with the fresh `GET` payload, or `500 {error, saved: true}` (`PinsSavedError`) when the write stood but the payload could not be rebuilt; a 500 without `saved` means the membership check threw and nothing was stored |
| `POST /api/pins/order` | `{order: string[]}` — gate-only write; the whole pin list in its new order, 409 unless it is an exact permutation of the stored pins (no membership check: a permutation cannot add a dir); answers with the fresh `GET /api/pins` payload, or the same `500 {error, saved: true}`, on which `usePins.reorder` keeps its rows, since they already hold the stored order (`pinWriteOutcome`, `lib/pinWrite.ts`); on a 409 it re-reads the list and rolls back to the pre-drag rows only if that read fails (`settleReorder`, same file) |
| `POST /api/notify/test` | fire one push regardless of policy and report the outcome |
| `GET /api/health` | now also carries `idleSecs` and `answerSecs`, for the hooks |
| `GET /api/sessions?limit=&lookback=&active=&project=` | per-request scan overrides; `project` (repeatable) is the Sessions toolbar's project facet, applied before `limit` |

`scanOverrides` (in `server/api.ts`) clamps to `limit ≤ 50`, `lookback ≤ 168`, `active ≤ 120`.
The `limit` cap is the one that matters: unclamped, one typo'd query string would make the
server tail-read thousands of transcripts on every poll. `LIMITS` in the client mirrors these,
and `test/guards/client-server-caps.test.ts` asserts they equal `SCAN_CAPS` — a UI offering a number the server clamps would show
a value the rows never reflect.

## Related

- [view-persistence](view-persistence.md) — the other localStorage keys, and the Reset button's blast radius
- [remote-answer](remote-answer.md) — the three gates, of which `idleSecs` is the third, and the wait `answerSecs` sizes
- [remote-message](remote-message.md) — a third wait `answerSecs` now sizes, released by the same `wait-store.ts` sweep (shared by all three stores) that reads `idleSecs` through `backAtDesk()`
- [push-notify](push-notify.md) — where the `notify` policy is actually acted on
- [configuration](../workflows/configuration.md) — the `.env` defaults these settings override

<!-- docs-sync:
  sources:
    - client/src/lib/settings.ts
    - client/src/lib/filterSort.ts
    - client/src/hooks/useSettings.tsx
    - client/src/hooks/useServerSettings.ts
    - client/src/components/settings/
    - client/src/components/management/ProjectsView.tsx
    - client/src/lib/projectsView.ts
    - server/lib/settings.ts
    - client/index.html
    - client/src/lib/answerWindow.ts
    - scripts/hook-common.sh
    - scripts/stop-notify-hook.sh
  kind: subsystem
  verified: 3b95f4277dd6662b83468f953517b96f9e78802a
-->

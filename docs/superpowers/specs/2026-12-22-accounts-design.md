# Several Claude accounts in one dashboard — design

Status: accepted 2026-12-22, after two reviews. Mockups: [the clickable page](https://claude.ai/artifact/TyjCTEqc3UKACmesAJiFzQ), source in
[`2026-12-22-accounts-mockups/`](2026-12-22-accounts-mockups/) (`frame.html` draws every screen; copy `client/dist/assets/index-*.css` beside it as `app.css` to
open it locally). Every plan task that draws a view cites its section there, and the plan's last task is `/ui-verify`.

## Why

The user has two Claude accounts today and expects more, several from one company and several personal. The dashboard shows only the terminal login's limits,
does not say which account a session belongs to, and can start work only on that one login. When account 1 reaches its limit, work stops although account 2 is
free. **Being able to start and continue work on another account is the point of the feature**; the user said that without it the rest is not worth building.

## Goals

1. Start a session on any signed-in account from the dashboard. backlog-manager, audit-manager and routines start theirs on the default account.
2. When a session stops at a usage limit, continue its conversation on another account with one click.
3. See each account's limits, sessions, forecast and token use, for any number of accounts.
4. Name accounts, and add one, from Settings.

**Not in this version:** automatic switching (one by one, balanced, custom list); an account picker inside backlog-manager or audit-manager; choosing the
account of a session opened in the Claude desktop app; accounts on another machine.

**This fails if** work is charged to an account the user did not choose, if usage is credited to the wrong account without saying so (one known exception, end
of D4), or if adding an account changes or signs out an existing one.

## What was proven first (2026-12-22, Claude Code 2.1.354, this Mac)

| Question | Result |
| - | - |
| Two logins on one Mac | Works. `CLAUDE_CONFIG_DIR` gives each account its own folder and Keychain entry ([documented](https://code.claude.com/docs/en/authentication)). Account 1 stayed signed in. |
| Start on account 2 | Works. `claude -p` with that variable ran on account 2 and reported account 2's limits (1% / 0%; account 1 was at 10% / 42%). |
| Account 2 continues account 1's session | Works with `--resume`, once both folders share `projects/` (since refused without `--allow-account-switch`, see D3). It recalled a word given on account 1. |
| Account 2 continues a copy | Works with `--resume --fork-session`: a new session on account 2 that knew the word, with `session-owner` naming account 2. The original file was byte-identical afterwards. |
| The dashboard picks the copy's id and name | Works. `--session-id` and `--name` are both honoured together with `--resume --fork-session`. |
| A copy of a desktop session | Works, on a small idle one. The copied lines are rewritten to the copy's `entrypoint`, so the new row reads as a dashboard session at once. |
| Limits of an idle account | Works. `claude -p "/usage"` on account 2 returned its 5-hour and weekly limits. |
| The user's setup on account 2 | With the links of D2, hooks and agents matched account 1. 93 of 100 skills and 23 of 25 plugins loaded. Missing: the plugins `timify-core` and `timify-experimental`. |
| Work a session starts itself | A `claude` run by a Bash command inside an account 2 session used account 2, so orchestrate and `/improve` children should stay on their parent's account. |
| The dashboard's own request for an idle account's limits | Works. `fetchUsage` with the Keychain entry `Claude Code-credentials-<hash>` of account 2 returned the same numbers and weekly reset time as `/usage` there. The 5-hour window has no reset time while it is unused. |
| `claude auth login` without a terminal | Works. With stdin closed and an empty folder it reported that it opened the browser and kept waiting; it was stopped after 11 s without finishing the sign-in. |
| Who a session belongs to | Transcripts carry `session-owner` records with `accountUuid`: 173 of 238 main transcripts touched in 7 days had one. **After account 2 continued account 1's session, the records still named account 1** (D4). |

**Not proven yet.** Neither blocks the first PR, and no fallback was needed for the two proofs its first task made:

- A session that really stopped at a limit, continued on another account. The tests above used sessions that ended normally. If continuing fails, those
  sessions get the copy instead. A real limit stop cannot be staged, so the first PR may ship before that part is seen.
- That `timify-core` and `timify-experimental` load on account 2 once they are enabled for it on claude.ai. Still missing there on 2026-12-22; enabling them is the
  user's step.

**Where sessions stop.** Of the 18 stops found on 2026-12-22 in transcripts touched in the last 60 days (one per session and kind), 12 were in desktop app
sessions (7 individual spend limit, 3 five-hour, 1 weekly, 1 organisation spend limit) and 6 in dashboard-run ones (3 five-hour, 3 weekly). A button for
dashboard sessions alone would miss most of them, which is why D3 has the copy.

Not checked, and the user's to check: whether the plans allow using a second account when the first reaches its limit. That is why switching stays a click.

## Approaches

| Way | Trade-off | |
| - | - | - |
| **One config folder per account** | Official, and each login renews itself. Shared setup has to be linked. | **Picked** |
| One long-lived token per account (`claude setup-token`) | No second folder, but the dashboard would have to store secrets, and the tokens expire after a year. | No |
| One virtual machine per account | Full separation. Needs the same sign-in per account, plus repos, Git access and tools set up again, and sessions merged across machines. | No; the user preferred it only if the first way failed |

Limits were first meant to come from a mod in every session. With a login per account the dashboard can read them itself, so no mod is needed.

## Design

### D1. What an account is

An account is identified by its `accountUuid`. A **login folder** is a config folder with a signed-in `oauthAccount`. The server finds them, nothing is typed
in: `~/.claude` (its identity is in `~/.claude.json`), every `~/.claude-*` folder, and the folder in the server's own `CLAUDE_CONFIG_DIR` when that is set. All
but `~/.claude` keep their identity in `<folder>/.claude.json`.

- The **main** account is the one signed in to `~/.claude`, whatever `CLAUDE_CONFIG_DIR` the server was started with, so a dev server started inside an account
  2 session, production and the routines all agree. Only when `~/.claude` has no login is it the account of the server's own folder.
- Two folders with the same account count as one: the main folder wins, else the first by name.
- An account seen only in Claude desktop sessions, with no login folder, is listed as **Not signed in here**: its sessions are labelled and filtered, but it has
  no limits and cannot be started on. Settings offers *Sign in*.
- Account data is per machine, not per checkout, so a second dashboard or a dev server agrees with the first: names, badges, colours and the default in
  `accounts.json`, launches in `account-launches.jsonl`. Both are in `$HOME/.claude/dashboard/`, never resolved through `claudeHome()`, which follows
  `CLAUDE_CONFIG_DIR`.
- The first time a server sees an account it adds an entry with a number (one above the highest so far, never reused) and the time. It never changes an existing
  entry; only the user's edits do. Writes are atomic and start from a fresh read, so two servers do not undo each other. Entries are never removed: an account
  whose folder disappears stays listed as *Not signed in here*.
- Where `dashboard/` cannot be written, accounts keep default names, cannot be edited, and a launch on any but the main account is refused, because it could not
  be recorded.
- With **no account found** (the container sees no `~/.claude.json`) everything works as today: no default, no records, limits from `CLAUDE_CREDENTIALS_JSON`,
  and usage files where they are now.
- An account has a name (1–24 characters, unique), a badge (1–2 characters, may repeat) and a colour from a fixed set of theme tokens. Until named, it is
  "Account N" with badge "N", N being its number; clearing a field returns it to that. E-mail addresses are never used as a name. Only the default account's
  address reaches the client, in `AccountResponse.profile.email`, which carries it today.
- With one known account, signed in here or not, the dashboard looks exactly as it does today: no badge, no filter, no picker. Only the Settings card is new.

### D2. A new login folder shares the setup

*Add account* creates `~/.claude-account<N>`, N being the lowest number from 2 whose folder does not exist, and links these to `~/.claude`: `settings.json`,
`CLAUDE.md`, `agents`, `commands`, `hooks`, `plugins`, `skills`, `projects`, `session-analytics-log.md` (one `/kaizen` log for all accounts). A name that
`~/.claude` lacks is skipped. Not linked: `.claude.json` (it holds the identity) and `sessions/` (the server reads each folder's own). Everything else stays per
folder.

- Links are checked when the server starts and before each launch. A missing link is created. **A real file or folder in a link's place is never replaced**:
  Settings then says which item differs. Only a missing `projects` link blocks a launch, because the session would not show up.
- Claude makes its own `plugins/` and `skills/` on first run, so links are created before sign-in. The user's existing `~/.claude-account2` is already linked.
- claude.ai connectors belong to an account and have to be connected once on each. The Settings card says so.

### D3. Starting, replying and continuing

`SpawnRequest` gains `account?: string` (an `accountUuid`) and `copy?: boolean`, valid only with `resume` and `account`. A launch on `~/.claude` removes
`CLAUDE_CONFIG_DIR` from the child; a launch on any other folder sets it. The server's own value is never passed on by accident.

| Request | Account used |
| - | - |
| New session, `account` given | that one |
| New session, no `account` (backlog-manager, audit-manager, older clients) | the default account |
| Reply (`resume`), no `account` | the session's current account (D4), **never the default** |
| Continue (`resume` with `account`) | that one |
| Copy (`resume` with `account` and `copy`) | that one, as a new session; the original is only read |
| Any account that is unknown, signed out or has no login folder | refused with 409 and the reason. It never falls back to another account. |

- Every launch, continue and copy is recorded once its process has started, with the time just before the start: `{ sessionId, accountUuid, atMs, copyOf? }`. A
  launch that fails leaves no record, so the session stays on its old account.
- The start panel shows the accounts with their limits, default preselected.
- A *Desktop app* launch runs its first turn through the dashboard, so the picker stays and decides that turn. A line under it reads: "Later turns use the
  account of the Claude window that opens it." The dashboard cannot choose which of two Claude windows receives the link.
- **Continue on …** shows on a session whose `apiError.kind` is `rate_limit` and that passes today's resume checks. It offers the signed-in account with the
  most room, never the session's current one, meaning the lowest value of its fuller limit; on a tie the default account, then the lowest number. With three or
  more accounts a menu lists the rest. Accounts at 100% are not offered; if that leaves none, the text "No other account has room" replaces the button. An
  account without a reading comes last and says "limits unknown". It sends "Continue where you stopped." and is also in the chat's resume panel.
- Amended 2026-12-23 in implementation: `claude -p --resume` (2.1.354) refuses a session that began on another account, in both directions, since its history would
  go through a login whose organisation's admins may be able to read it. The user chose to keep one session: the dashboard passes `--allow-account-switch` for an
  account the user named and for later replies to a session moved that way, never otherwise, and the control says that the account gets the whole conversation.
- **Continue a copy on …** takes its place on a session the dashboard does not run itself: one the desktop app holds, or a terminal one. Two programs must never
  write one conversation, so the dashboard starts a new session from it and leaves the original as it is. The new row says "Copy of" and the original's name. A
  dashboard-run session held by nobody else is continued, never copied.
- What a copy checks: of `resumeTarget`'s checks it keeps *unknown session*, *no working directory*, *folder gone* and the three waiting-for-an-answer ones. The
  surface check and the process checks are replaced by one the server makes itself: the session's scanned status is `idle` or `incomplete`, else 409 `session is
  still running`. A second copy of the same session onto the same account while the first is launching gets 409 `already resuming`.
- How a copy is launched: the dashboard makes the new session id and passes it with `--resume <original> --fork-session`, so the launch record and the new row
  are known at once. It is tracked like a new session, keeps the original's plugin trim and permission mode as a reply does, and sends "Continue where you
  stopped."
- `copy` without `resume` and `account`, or `account` on a hand-over of an existing session to the desktop app, is a 400.
- Spend limits arrive as `rate_limit` too, and the percentages do not show them. The buttons appear for them as well: an individual spend limit is likely to be
  separate per account, while after an organisation limit the second account probably stops with the same message. Nothing is lost then.
- A session whose account is unknown or no longer signed in gets the same buttons, with no limit badge, because a plain reply is refused there.
- **New sessions run on** is the default account, the main one until changed. Routines follow it: `run-routine.mjs` reads `accounts.json` at each run, because
  launchd starts routines without the server. A missing file means the main account. The variable is set for every step of a job, `when:` and script steps
  included. A routine needs no launch record, because its transcript names the account. The wrapper is part of the installed plugin, so routines follow the
  setting only after `pnpm plugin:sync`; the PR says so.
- The default is an account, not a folder. Before a launch the folder's identity is read again; if it is no longer that account, the launch or routine is
  refused with the reason.

### D4. Which account a session and its tokens belong to

First match wins, per assistant record:

1. The dashboard's own launch record (D3): the latest one for this session at or before the record's time. It does not cover records the desktop app wrote
   (`entrypoint` is `claude-desktop`, which every record carries); once a session has a launch record, those go straight to rule 4. That is how a hand-over is
   read from disk: 86 of 94 handed-over sessions show the change of `entrypoint` (2026-12-22), and the others had no turn in the app yet.
2. For records in a copy that are older than the copy: whatever the original's rules give.
3. The transcript's `session-owner`. The first one also covers the lines above it.
4. The desktop app's session store: `Claude*/claude-code-sessions/<accountUuid>/<organizationUuid>/`. The **first** segment is the account; both of the user's
   accounts share one organisation. The comment in `archived.ts` and `docs/subsystems/session-scan.md` name the segments wrongly and get corrected. It carries
   real weight: 65 of 75 desktop transcripts from the last 7 days had no `session-owner` (2026-12-22).
5. The main account, when the record is older than the time in the second account's entry in `accounts.json` (D1), or when there is no second entry.
6. **Unknown**, shown as such and never folded into another account.

Copied records keep their original times, and usage counting skips every record older than the copy, so nothing is counted twice.

A session's badge is its latest account. A session continued by hand in a terminal on another account stays with the first one. Nothing on disk shows such a
move, so this is a known exception, and the Accounts card says: "Sessions you move between accounts in a terminal are counted for the first account."

The desktop readers (`archived.ts`, `defaultClaudeRoots`) read every `Claude*` data folder, so sessions from a second desktop window are recognised as desktop
sessions and their scratch folders stop showing up as projects.

### D5. Limits and usage per account

- The usage cycle, its cache and its renewal run once per login folder. The Keychain name is `Claude Code-credentials` for `~/.claude`, and that plus `-` and
  the first 8 hex characters of the folder path's SHA-256 for the others (matches the entry on this Mac). Each folder also falls back to its own
  `.credentials.json`. `CLAUDE_CREDENTIALS_JSON`, the container's way in, is for the main account only. Renewal runs `claude` with the folder's variable.
- One account failing never hides the others. A reading keeps its age; past its reset time it shows 0%.
- History, profile and token ledger are kept per account from the first PR on, in `accounts/<accountUuid>/` in the state folder. Today's files are taken over,
  once, by the main account at that moment. If that login changes later, the new account gets its own files.
- Token recording is split from the first PR on, because a ledger line has no session id and cannot be split afterwards. Unknown tokens get their own ledger.
  The few account 2 calls made before this ships stay with the main account.
- Limit alerts work per account and name it once there are two or more. Until the second PR they stay on the main account.
- `usage` on `/api/sessions`, all of `/api/account` and `/api/usage/profile`, and the usage part of `/api/hub/widgets` describe the **default** account.
  backlog-manager holds work back when `/api/account` reads 100%, so it has to see the account its sessions will run on. With the main account as default
  nothing changes for these readers. If the default account is signed out, they answer as they do today for an expired login. backlog-manager then has no
  reading, does not hold, and its launch is refused with the reason (D3). The dashboard's own screens use the new per-account fields.
- A crashed run that backlog-manager resumes stays on its own account, although the hold looks at the default one. Accepted for this version.

### D6. Screens

| Screen | What changes (mockup section) |
| - | - |
| Header | One switcher. *All accounts* shows the fullest 5-hour and weekly limit; the list shows each account's own (*Sessions*). |
| Sessions | Badge before the name in all five views. Picking an account filters the sessions and their counts (*Sessions*). |
| Usage | *All* lists accounts with their limits, plus tokens of the last 7 days split by account and *Unknown*. One account shows today's Forecast, Token value and History for it. No combined percentage (*Usage*). With *All*, Token value and History ask for an account. |
| Start panel, limit | *Starting a session*, *When an account reaches its limit*. |
| Settings › Shared | The Accounts card (*Settings: names and new accounts*). |

The pick is kept per browser and applies to Sessions and Usage only. *Unknown* cannot be picked, and a picked account that disappears falls back to *All
accounts*. Until the third PR the header shows the default account, as today; until the second, which comes last, the pick applies to Sessions alone and the list
says which account Usage shows. Projects, Git, Claude Configs, Analytics and Routines are the same for every
account.

Not drawn in the mockups, to be built from the nearest drawn view: the colour choice (six swatches beside the badge field), *Continue a copy on …* (as *Continue
on …*), "No other account has room", "limits unknown", the *Desktop app* line, "Copy of", *Sign in again*, the *Not signed in here* row, and the sign-in
messages of D7.

### D7. Adding an account and signing in again

*Sign in* makes the folder and links (D2), then runs `claude auth login` with it, which opens Claude's page in the default browser **of the machine the server
runs on**; the card names that machine. The dashboard never sees the password. The card waits for the folder's `oauthAccount`, then shows the account, ready to
name.

- One sign-in runs at a time. It ends after 10 minutes or on *Cancel*: the server stops the process it started, removes the folder only if this sign-in created
  it, and the card reads "Sign-in was not finished."
- If the account already has a login folder, the card reads "<name> is already signed in here." and the server removes the folder it just made, and only that
  one: the links themselves, never what they point to. Its Keychain entry stays, unused.
- An expired login shows *Sign in again*. If a different account comes back, the card reads "This login now belongs to <name>.", and the old account is listed
  as *Not signed in here*.

Exact texts not given above:

| Where | Text |
| - | - |
| Sign-in step 1 | "A Claude sign-in page opens in the browser on <machine>. Check that it shows the right account." (replaces the mockup's "this Mac's browser") |
| Card, while a sign-in is open | "Not signed in yet" |
| Card, a real file in a link's place | "<item> is this account's own copy. Changes to your main setup do not reach it." |
| Card, below the accounts | "Connectors from claude.ai belong to one account. Connect them once on each." |
| Card, read-only folder | "Accounts cannot be edited here." |
| 409 | `unknown account`, `account is not signed in`, `account folder holds another account`, `account does not share its sessions`, `launches cannot be recorded` |

The endpoints for signing in, cancelling and editing accounts use the same write guard as `/api/spawn`. The client sends an `accountUuid`, never a path.

## Delivery

Three PRs, each useful alone, merged in the order 1, 3, 2. The first one carries the reason for the feature.

1. **Start and continue:** the proofs above, D1–D4, limits and token recording per account, start panel, *Continue on …*, default account, routines, badge, and
   the Settings card.
2. **Usage per account:** the Usage screens, history, forecast, alerts.
3. **Switcher:** header list and filtering.

## Checks that must exist

- A launch for each row of the D3 table gets exactly the expected `CLAUDE_CONFIG_DIR`, including every refusal. A reply on an account 2 session never runs on
  the default.
- Attribution: each D4 rule alone, and a session moved twice.
- With the default on account 2, `/api/account` reports account 2, and backlog-manager starts work while account 1 is at 100%.
- A server started with `CLAUDE_CONFIG_DIR` set still runs a `~/.claude` launch on that folder's account.
- A copy leaves the original transcript unchanged, its older records keep the original's account, and they are not counted again.
- A launch that fails leaves no launch record.
- *Continue on …* never offers the session's own account, also after a spend limit.
- A copy is refused while the original is `working`, and two quick clicks make one copy.
- With no account found, every route answers as today.
- Two servers writing `accounts.json` lose neither one's change, and numbers stay the same after a login folder disappears.
- A real file in a link's place is left untouched.
- One account signed out, the other still shows limits.
- With one account, today's visual baselines do not change.
- Once, by hand on this Mac: start on account 2 from the dashboard, from backlog-manager and from a routine; continue a session that really hit a limit;
  continue a copy of a desktop session.

## Left to the builder

Module names, file formats inside the state folder, response shapes beyond the fields named here (`shared/types.ts` first), and polling details. The server
launches no new program, but it launches `claude` for a new reason (`claude auth login`), so every file that does so has to be named in the `CLAUDE.md` launch
list and in `test/guards/outbound.test.ts`.


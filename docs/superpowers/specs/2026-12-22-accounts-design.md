# Several Claude accounts in one dashboard — design

Status: draft, waiting for approval. Mockups: [the clickable page](https://claude.ai/artifact/TyjCTEqc3UKACmesAJiFzQ), source in
[`2026-12-22-accounts-mockups/`](2026-12-22-accounts-mockups/) (`frame.html` draws every screen; copy `client/dist/assets/index-*.css` beside it as `app.css` to
open it locally). Every plan task that draws a view cites its section there, and the plan's last task is `/ui-verify`.

## Why

The user has two Claude accounts today and expects more, several from one company and several personal. The dashboard shows only the terminal login's limits,
does not say which account a session belongs to, and can start work only on that one login. When account 1 reaches its limit, work stops although account 2 is
free. **Being able to start and continue work on another account is the point of the feature**; the user said that without it the rest is not worth building.

## Goals

1. Start a session on any signed-in account, from the dashboard, backlog-manager, audit-manager and routines.
2. When a session stops at a usage limit, continue its conversation on another account with one click.
3. See each account's limits, sessions, forecast and token use, for any number of accounts.
4. Name accounts, and add one, from Settings.

**Not in this version:** automatic switching (one by one, balanced, custom list); an account picker inside backlog-manager or audit-manager; choosing the
account of a session opened in the Claude desktop app; accounts on another machine.

**This fails if** work is charged to an account the user did not choose, if usage is credited to the wrong account without saying so, or if adding an account
changes or signs out an existing one.

## What was proven first (2026-12-22, Claude Code 2.1.354, this Mac)

| Question | Result |
| - | - |
| Two logins on one Mac | Works. `CLAUDE_CONFIG_DIR` gives each account its own folder and Keychain entry ([documented](https://code.claude.com/docs/en/authentication)). Account 1 stayed signed in. |
| Start on account 2 | Works. `claude -p` with that variable ran on account 2 and reported account 2's limits (1% / 0%; account 1 was at 10% / 42%). |
| Account 2 continues account 1's session | Works with `--resume`, once both folders share `projects/`. It recalled a word given on account 1. |
| Account 2 continues a copy | Works with `--resume --fork-session`: a new session on account 2 that knew the word, with `session-owner` naming account 2. The original file was byte-identical afterwards. |
| Limits of an idle account | Works. `claude -p "/usage"` on account 2 returned its 5-hour and weekly limits. |
| The user's setup on account 2 | With the links of D2, hooks and agents matched account 1. 93 of 100 skills and 23 of 25 plugins loaded. The two missing plugins, `timify-core` and `timify-experimental`, probably have to be enabled for that account on claude.ai. |
| Work a session starts itself | A `claude` run by a Bash command inside an account 2 session used account 2, so orchestrate and `/improve` children should stay on their parent's account. |
| Who a session belongs to | Transcripts carry `session-owner` records with `accountUuid`: 173 of 238 main transcripts touched in 7 days had one. **After account 2 continued account 1's session, the records still named account 1** (D4). |

**Not proven yet.** The plan's first task proves these before any other code:

- The dashboard's own usage request (`server/lib/usage.ts`) with account 2's Keychain entry. If it fails, limits come from `claude -p "/usage"`.
- `claude auth login` started by the server, without a terminal. If it fails, Settings shows the command to copy.
- A session that really stopped at a limit, continued on another account, and a copy of a session the desktop app holds. The tests above used a test session
  that ended normally.

**Where sessions stop.** Of the 18 stops found in transcripts touched in the last 60 days (one per session and kind), 12 were in desktop app sessions (7
individual spend limit, 3 five-hour, 1 weekly, 1 organisation spend limit) and 6 in dashboard-run ones (3 five-hour, 3 weekly). A button for dashboard sessions
alone would miss most of them, which is why D3 has the copy.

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
in: `~/.claude` (its identity is in `~/.claude.json`), the folder in the server's own `CLAUDE_CONFIG_DIR` when that is set, and every `~/.claude-*` folder. All
but `~/.claude` keep their identity in `<folder>/.claude.json`.

- The **main** account is the one signed in to the folder the server was started with, normally `~/.claude`. Labels always come from the identity in the folder,
  so a server started from inside an account 2 session names account 2 correctly.
- Two folders with the same account count as one: the main folder wins, else the first by name.
- An account seen only in Claude desktop sessions, with no login folder, is listed as **not signed in here**: its sessions are labelled and filtered, but it has
  no limits and cannot be started on. Settings offers *Sign in*.
- Account data is per machine, not per checkout, so a second dashboard or a dev server agrees with the first: names, badges, colours and the default in
  `~/.claude/dashboard/accounts.json`, launches and moves in `~/.claude/dashboard/account-moves.jsonl`, both keyed by `accountUuid`. They are written only when
  the user changes something or a launch happens, never at startup.
- An account has a name, a badge (1–2 characters) and a colour. Until named, an account is "Account N" with badge "N". Colours come from a fixed set of theme
  tokens. E-mail addresses are never used as a name and never sent to the client for accounts other than the main one.
- With a single account the dashboard looks exactly as it does today: no badge, no filter, no picker. Only the Settings card is new.

### D2. A new login folder shares the setup

*Add account* creates `~/.claude-account<N>` and links these to the main folder: `settings.json`, `CLAUDE.md`, `agents`, `commands`, `hooks`, `plugins`,
`skills`, `projects`. Not linked: `.claude.json` (it holds the identity) and `sessions/` (the server reads each folder's own).

- Links are checked when the server starts and before each launch. A missing link is created. **A real file or folder in a link's place is never replaced**:
  Settings then says which item differs. Only a missing `projects` link blocks a launch, because the session would not show up.
- Claude makes its own `plugins/` and `skills/` on first run, so links are created before sign-in. The user's existing `~/.claude-account2` is already linked.
- claude.ai connectors belong to an account and have to be connected once on each. The Settings card says so.

### D3. Starting, replying and continuing

`SpawnRequest` gains `account?: string` (an `accountUuid`). A launch on `~/.claude` removes `CLAUDE_CONFIG_DIR` from the child; a launch on any other folder
sets it. The server's own value is never passed on by accident.

| Request | Account used |
| - | - |
| New session, `account` given | that one |
| New session, no `account` (backlog-manager, audit-manager, older clients) | the default account |
| Reply (`resume`), no `account` | the session's current account (D4), **never the default** |
| Continue (`resume` with `account`) | that one; the move is recorded before the launch |
| Copy (`resume` with `account` and `copy`) | that one, as a new session; the original is only read |
| Any account that is unknown, signed out or has no login folder | refused with 409 and the reason. It never falls back to another account. |

- The start panel shows the accounts with their limits, default preselected.
- A *Desktop app* launch runs its first turn through the dashboard, so the picker stays and decides that turn. A line says later turns follow the login of the
  Claude window that opens it. The dashboard cannot choose which of two Claude windows receives the link.
- **Continue on …** shows on a session whose `apiError.kind` is `rate_limit` and that passes today's resume checks. It offers the signed-in account with the
  most room, meaning the lowest value of its fuller limit; with three or more accounts a menu lists the rest. Accounts at 100% are not offered. It sends
  "Continue where you stopped." and is also in the chat's resume panel.
- **Continue a copy on …** takes its place on a stopped desktop app session that is not working. Two programs must never write one conversation, so the
  dashboard starts a new session from it and leaves the original as it is. The new row names the session it came from. The project folder is the original's.
- Spend limits arrive as `rate_limit` too, and the percentages do not show them. The buttons appear for them as well: an individual spend limit is likely to be
  separate per account, while after an organisation limit the second account probably stops with the same message. Nothing is lost then.
- A session whose account is unknown or no longer signed in gets the same buttons, worded without the limit, because a plain reply is refused there.
- **New sessions run on** is the default account, the main one until changed. Routines follow it: `run-routine.mjs` reads `accounts.json` at each run, because
  launchd starts routines without the server. A missing file means the main account.
- The default is an account, not a folder. Before a launch the folder's identity is read again; if it is no longer that account, the launch or routine is
  refused with the reason.

### D4. Which account a session and its tokens belong to

First match wins, per assistant record:

1. A **move** recorded by the dashboard: `{ sessionId, accountUuid, atMs }`, in the machine's file (D1). It applies from `atMs` on, up to a hand-over to the
   desktop app.
2. The account the dashboard launched the session with, up to the same point. Records after a hand-over follow rule 4.
3. The transcript's `session-owner`. The first one also covers the lines above it.
4. The desktop app's session store: `Claude*/claude-code-sessions/<accountUuid>/<organizationUuid>/`. The **first** segment is the account; both of the user's
   accounts share one organisation. The comment in `archived.ts` and `docs/subsystems/session-scan.md` name the segments wrongly and get corrected. It carries
   real weight: 65 of 75 desktop transcripts from the last 7 days had no `session-owner`.
5. The main account, when the record is older than the moment a second account was first seen.
6. **Unknown**, shown as such and never folded into another account.

Records a copy took over from its original keep their old account and are counted once: the copied lines repeat the original's message ids.

A session's badge is its latest account. A session continued by hand in a terminal on another account stays with the first one; that is a known limit.

The desktop readers (`archived.ts`, `defaultClaudeRoots`) read every `Claude*` data folder, so sessions from a second desktop window are recognised as desktop
sessions and their scratch folders stop showing up as projects.

### D5. Limits and usage per account

- The usage cycle, its cache and its renewal run once per login folder. The Keychain name is `Claude Code-credentials` for `~/.claude`, and that plus `-` and
  the first 8 hex characters of the folder path's SHA-256 for the others (matches the entry on this Mac). Renewal runs `claude` with the folder's variable.
- One account failing never hides the others. A reading keeps its age; past its reset time it shows 0%.
- History, profile and token ledger are kept per account, in `accounts/<accountUuid>/` in the state folder. Today's files are taken over, once, by the account
  signed in to the main folder at that moment. If that login changes later, the new account gets its own files.
- Token recording is split from the first PR on, because a ledger line has no session id and cannot be split afterwards. Unknown tokens get their own ledger.
  The few account 2 calls made before this ships stay with the main account.
- Limit alerts work per account and name it once there are two or more.
- `usage` and `account` on `/api/sessions`, `/api/account`, `/api/usage/profile` and `/api/hub/widgets` describe the **default** account. backlog-manager holds
  work back when `/api/account` reads 100%, so it has to see the account its sessions will run on. With the main account as default nothing changes for these
  readers. The dashboard's own screens use the new per-account fields.
- A crashed run that backlog-manager resumes stays on its own account, although the hold looks at the default one. Accepted for this version.

### D6. Screens

| Screen | What changes (mockup section) |
| - | - |
| Header | One switcher. *All accounts* shows the fullest 5-hour and weekly limit; the list shows each account's own (*Sessions*). |
| Sessions | Badge before the name in all five views. Picking an account filters the sessions and their counts (*Sessions*). |
| Usage | *All* lists accounts with limits and forecast, plus tokens of the last 7 days. One account shows today's Forecast, Token value and History for it. No combined percentage (*Usage*). With *All*, Token value and History ask for an account. |
| Start panel, limit | *Starting a session*, *When an account reaches its limit*. |
| Settings › Shared | The Accounts card (*Settings: names and new accounts*). |

The pick is kept per browser and applies to Sessions and Usage only. Projects, Git, Claude Configs, Analytics and Routines are the same for every account.

### D7. Adding an account and signing in again

*Sign in* makes the folder and links (D2), then runs `claude auth login` with it, which opens Claude's page in the default browser **of the machine the server
runs on**; from a phone, the card says so. The dashboard never sees the password. The card waits for the folder's `oauthAccount`, then shows the account, ready
to name. If it is an account already listed, the card says so and removes the folder it just made, and only that one: the links themselves, never what they
point to. An expired login shows *Sign in again*. If a different account comes back, the card says which one the folder now holds, and the old account is listed
as not signed in.

These endpoints use the same write guard as `/api/spawn`. The client sends an `accountUuid`, never a path.

## Delivery

Three PRs, each useful alone. The first one carries the reason for the feature.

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
- A copy leaves the original transcript unchanged, and its copied lines are not counted again.
- A real file in a link's place is left untouched.
- One account signed out, the other still shows limits.
- With one account, today's visual baselines do not change.
- Once, by hand on this Mac: start on account 2 from the dashboard, from backlog-manager and from a routine; continue a session that really hit a limit;
  continue a copy of a desktop session.

## Left to the builder

Module names, file formats inside the state folder, response shapes beyond the fields named here (`shared/types.ts` first), and polling details. The server
gains one new program argument, not a new program (`claude auth login`), so the `CLAUDE.md` launch list and `test/guards/outbound.test.ts` need that line
updated.


# Accounts

Several Claude logins on one machine, each in its own config folder. The dashboard finds them, starts and continues sessions on any of them, and tells which
one a session belongs to. The user picks the account; nothing switches by itself, not even at a usage limit.

With one known account the dashboard looks and works as it did before there were accounts: no badge, no field in the start panel, nothing to continue on, no
[switcher in the header](account-header.md#several-accounts-the-switcher). Only the Accounts card in Settings is there. A [removed](#removing) account does
not count as known here; what stays is the badge on its own sessions, and *Continue on …* where a reply cannot run. With no account at all (a container that
sees no `~/.claude.json`) the limits come from `CLAUDE_CREDENTIALS_JSON`, a
launch gets the environment it always got, and the usage files stay in the state folder itself. The same holds for a launch on a machine whose `~/.claude` has
no login while another `~/.claude-*` folder has one: until a default is picked, a new session runs on what plain `claude` finds (an API key, Bedrock).

## Login folders

`server/lib/account-folders.ts` finds them; nothing is typed in. A **login folder** is a config folder holding a signed-in `oauthAccount`: `~/.claude`, every
`~/.claude-*`, and the folder in the server's own `CLAUDE_CONFIG_DIR`. `~/.claude` keeps its identity beside it, in `~/.claude.json`; every other folder keeps
it inside, in `<folder>/.claude.json`.

- An account **is** its `accountUuid`, not its folder. Two folders signed in to one account count once: the main folder wins, else the first by name. Before
  every launch the folder's identity is read again, so a folder that was signed in to somebody else is refused instead of charged to the wrong account.
- The **main** account is the one signed in to `~/.claude`, whatever `CLAUDE_CONFIG_DIR` the server was started with. A dev server started inside another
  account's session, production and the routines therefore agree. In two cases it is the account of the server's own folder: when `~/.claude` has no login, and
  when that folder keeps its sessions apart.
- **A server on a folder of its own.** The server reads the sessions of its own `CLAUDE_CONFIG_DIR`. Where that folder's `projects` is not the one of
  `~/.claude`, a launch on `~/.claude` would write where the server never looks, so its own login is main, and any account that does not share its sessions is
  refused. Without a login there, nobody is main and a new session runs in the server's own environment.
- A child runs on a folder through `CLAUDE_CONFIG_DIR` (`folderEnv`). For `~/.claude` the variable is *removed*: set to that path, Claude Code would look for
  the identity and the Keychain entry of a folder that has neither.
- The Keychain entry is `Claude Code-credentials` for `~/.claude`. For any other folder it is that name plus `-` and the first 8 hex digits of the SHA-256 of
  the folder's path. `<folder>/.credentials.json` is the fallback, as it is for the main login.
- An account seen only in the desktop app's session store has no login folder. It is listed as *Not signed in here*: its sessions carry its badge, but it has
  no limits and nothing can be started on it.

The module also reads `accounts.json`, so the server and the routine wrapper accept the same files. It imports Node built-ins, `paths.ts` and `read-fault.ts` only, because it is
generated into `plugin/lib/account-folders.mjs`: launchd starts the routine wrapper without the server, and the wrapper has to find the same folders.

## Shared setup

`server/lib/account-links.ts` links these items of every other login folder to `~/.claude`, so all accounts work with one setup: `settings.json`, `CLAUDE.md`,
`agents`, `commands`, `hooks`, `plugins`, `skills`, `projects` and `session-analytics-log.md`. An item `~/.claude` lacks is skipped. Two things stay per folder
on purpose: `.claude.json`, which is the identity, and `sessions/`, which the server reads folder by folder.

Links are made before a sign-in, when the server starts and before each launch, because a link can get lost and the main setup can gain an item. A real file or
folder in a link's place, or a link to somewhere else, is the account's own: it is **never replaced**, and Settings names it. Only an unshared `projects` stops
a launch (409 `account does not share its sessions`), because the session would never show up on the board.

What a link cannot share is what claude.ai keeps per account: connectors, and plugins an organisation hands out. They have to be connected or enabled once on
each account.

## Names, numbers and the default

`~/.claude/dashboard/accounts.json`, written by `server/lib/account-store.ts`, holds every account this machine has seen: a number (one above the highest so
far, never reused), the time it was first seen, and the name, badge and colour the user gave it. Until named it is "Account N" with badge "N". An e-mail address
is never used as a name, and only the default account's address reaches the client, in `AccountResponse.profile.email`.

The file is per machine, not per checkout or login, so a production and a dev dashboard agree. It is never resolved through `CLAUDE_CONFIG_DIR`. The server
adds entries, takes the [removal](#removing) mark off an account that is signed in again, and by itself removes `desktopOnly` and shortens or removes `mayBeIn`
(both below); everything else changes by the user's edit. No entry is ever dropped, and an account whose folder disappears stays listed. Several servers write
it, so a write takes a lock file and starts from a fresh read. Only an edit waits for that lock, for up to 1 s, and it blocks the server meanwhile. Reading the accounts, which every poll
does, tries it once and never waits: when another server holds it, the accounts are listed as they are and a new one is added by a later read (#862).

The same goes for a home or login folder whose read failed: no new account is saved until all of them can be read, and an edit of one that is not saved yet is
refused with the folder's name. Its number is for good, and so is `desktopOnly` but for the one case below, and both would come from a list that lacks a login
(#949). A folder the server has no
permission to read (`EACCES`, `EPERM`) holds nothing back, because that does not pass by itself: it counts as a folder without a login, and its account gets the next
number once it can be read. When the desktop app knows that account, it is listed and numbered at once, as `desktopOnly`. The entry then keeps the unread folders
in `mayBeIn`, and `desktopOnly` goes when the login turns up in one of them. A home that could not be listed stands there for the folders in it: one that is
still unread once the home can be listed takes its place. A folder leaves `mayBeIn` when it has been looked at and holds another login or none.
One whose `.claude.json` is no JSON has not been looked at, and neither has another server's `CLAUDE_CONFIG_DIR` folder that this one does not know of.

Neither of two faults is ever "repaired", and in both the accounts cannot be edited:

- **A file that does not parse**, or is not one the server would have written: the accounts list under default names, and nothing tells which one the user
  chose. With more than one login here a new session that names no account is therefore refused (409), as is every step of a routine, and the readers below
  report no limits, until the file is mended. backlog-manager and audit-manager name none, so they stop too. A session started on an account picked by hand
  works, and so does a reply to a session whose account can be told; an older one that only rule 5 below could place reads *Unknown* and its replies are
  refused, because the file also held when each account was first seen. With one login here nothing is refused: the choice can only mean that one.
- **A folder that cannot be written:** a launch on any account but the main one is refused, because it could not be recorded. So is a reply on the main account
  to a session that would then go on reading as another account's. One that would go on reading as *Unknown* is refused only while two or more are listed.

**New sessions run on** is the default account, the main one until the user picks another. backlog-manager, audit-manager and every other caller that names no
account get it. So do [routines](routine-runs.md#the-account), and the readers that know only one account: `/api/sessions`, `/api/account`,
`/api/usage/profile` and `/api/hub/widgets` report its limits, because a caller that holds work back on those numbers needs the ones its sessions will use.
A Lookout tile can [name another account](hub-widgets.md#the-account-choice).

`GET /api/accounts` lists the accounts with their limits, and apart from them, in `removed`, the [removed](#removing) ones. `POST /api/accounts/:uuid`
changes a name, badge or colour (400 with the reason), `POST /api/accounts/default` picks the default (409), and `POST /api/accounts/:uuid/remove` removes
one (409). Every write that succeeds answers with the whole list.

## Starting and continuing

`server/lib/launch-account.ts` decides the folder a launch runs in:

| Request | Account |
|---|---|
| New session with `account` | that one |
| New session without | the default |
| Reply (`resume`) without `account` | the one the session is on now, **never the default** |
| Continue (`resume` and `account`) | that one, same session id |
| Copy (`resume`, `account` and `copy`) | that one, as a new session; the original is only read |

On a machine that knows one account, a session of that account runs on its folder, and any other session where a new one would. With one account listed beside
[removed](#removing) ones it is the same for a session that no account can be named for, or only one this machine never held; the session of a removed account is
refused. With two or more listed, every one of these is refused, because nothing says whose limit the reply should spend.

An account that cannot be used is a 409 with its reason: `unknown account`, `account is not signed in`, `account folder holds another account`,
`account does not share its sessions` or `launches cannot be recorded`. A new session without `account` is also refused while the default
[cannot be read](#names-numbers-and-the-default). It never falls back to another account, which would spend the wrong limit without a word.

**Claude itself refuses to resume a session on another login than the one it began on**, because the history would go through an account whose organisation's
admins may be able to read it (2.1.354, exit 1 before anything is written). `--allow-account-switch` answers that refusal, and the dashboard passes it only on
the user's say-so: when the request names the account, and on later replies to a session moved that way. The launch they moved it with says so in the log
(`switched`); merely being in the log is no consent, as every launch is. With one known account it is never passed. Every other resume goes without it and is refused
by the CLI as before. The control says under the button that the account gets the whole conversation. A copy needs no flag.

**Continue on …** (`client/src/lib/continueOn.ts`) shows on a session that stopped at a usage limit, and on one whose own account is unknown or signed out,
where a plain reply is refused, as long as another account has a login here. With only one account left listed beside a [removed](#removing) one it shows on the
sessions of the removed account, and on those of an account this machine never held, whose plain reply Claude itself refuses. On a session nobody can be named
for it does not show then, because a plain reply runs. It offers the signed-in account with the most room, meaning the lowest value of its
fuller limit; the default account wins a tie, then the lowest number. An account at 100% is not offered, and one without a reading comes last as "limits
unknown". A spend limit looks the same on disk and gets the same button, though an organisation's limit will probably stop the second account too.

**Continue a copy on …** takes its place on a session the dashboard does not run itself: one the desktop app holds, or a terminal one. Two programs must never
write one conversation, so the copy is a new session (`--resume <original> --fork-session`, with an id the dashboard makes) and the original stays as it is. The
checks are `copyTarget`'s ([spawn-resume](spawn-resume.md#continuing-on-another-account-and-copies)). The copy's chat opens in
place of this one, unless the drawer still holds typed text or an unsent note: a copy starts with a fixed line, so that text would be lost. The drawer then
stays, and the control says that the copy is under Sessions (#889). A drawer closed before the start is answered opens nothing: another chat may be open by then.
A copy started from a card opens its chat only while no other chat shows, for the same reason.

In a desktop launch the picked account runs the first turn. Later turns use the account of whichever Claude window opens the session, which the dashboard cannot
choose.

## The launch log

`~/.claude/dashboard/account-launches.jsonl`, written by `server/lib/account-launches.ts`: one line `{ sessionId, accountUuid, atMs, copyOf?, switched? }` per
session started, continued or copied, and a second line `{ sessionId, atMs, failed: true }` for a launch taken back. A continued session's transcript keeps
naming its first account, so this log is the only thing on disk that knows the session moved. It is append-only and never trimmed; a line is about 150 bytes.
`switched` marks a move the user asked for and the replies after it ([Starting and continuing](#starting-and-continuing)).

The line is written once the process has started, with the time just before the start. A child that exits with an error *before it wrote anything* takes its
line back, so the session stays on its old account. The exit code alone does not decide that: `claude -p` also exits nonzero at a usage limit, after a turn that
did run on this account.

## Which account a session belongs to

`server/lib/account-of.ts`, per assistant record; the first match wins:

1. **The launch log:** the latest launch at or before the record. Records the desktop app wrote (`entrypoint` `claude-desktop`) in a session that has a launch
   go to rule 4 instead, because a session handed to the app runs on the app's login from there on.
2. **The original of a copy**, for records older than the copy: they came along with it, under their original times.
3. **The transcript's `session-owner`**, whose first line also covers the lines above it. It names only the first account, which is why the log comes before it.
4. **The desktop app's session store**, `claude-code-sessions/<accountUuid>/<organizationUuid>/`. The *first* segment is the account; two accounts of one
   organisation share the second. Most desktop transcripts have no `session-owner` (65 of 75 from the last 7 days, 2026-12-22), so this rule carries weight.
5. **The first account**, for a record older than the second account's entry in `accounts.json`, or when there is no second one. The first is the one with the
   lowest number that had a login here, whoever is signed in to `~/.claude` now. An account that came into the list from the desktop app alone (`desktopOnly` in
   the file) is passed over, because nothing in a terminal can have run on it. Where there is no main login and never was one, nobody is the first and the
   record is *Unknown*.
6. **Unknown.** Shown as such and never folded into another account, because its usage would be charged to the wrong one.

A session's badge is the account of its latest record, or of a launch newer than that, whose first turn has not written anything yet. The header's account
filter goes by the same answer, so an *Unknown* session shows only under *All accounts*.

**Known exception:** a session continued by hand in a terminal on another account stays with its first one. Nothing on disk shows such a move.

## Limits and recording

A machine that lists accounts but has never had a login folder signed in, such as a container over the host's `~/.claude`, reads and records usage as one
without accounts does, and the start panel and rows offer no account there (`usageAccounts` in `server/lib/account-usage.ts`, `anySignedIn` in the client). One
that is only signed out for now keeps its per-account files.

`server/lib/account-usage.ts` runs one fetch cycle (`usage.ts`) per login folder, each with its own cache, pace samples and recorder, so a login that is
expired, signed out or slow never hides or delays another's numbers. `CLAUDE_CREDENTIALS_JSON` belongs to the main account only. The default account's limits
are never replaced by another account's: a default that lost its login answers as `signed-out`, and one that cannot be read as `unavailable`. With
`SHOW_USAGE=false` no login is read, and `usageShown: false` in `GET /api/accounts` tells the client that a missing reading says nothing about the login.

`server/lib/account-state.ts` keeps each account's `.usage-history.jsonl`, `.usage-profile.json` and `.usage-ledger.jsonl` in `accounts/<accountUuid>/` of the
state folder. `accounts/unknown/` takes the tokens nobody here can place, and those of an account this machine does not know.

- **Takeover:** the files recorded before there were accounts move to the main account once, at the first start that knows an account.
  `accounts/taken-over.json` is written first, so a start cut short is finished by the next one, and files an older server writes again later are left alone.
  While the main login cannot be read or its `.claude.json` is no JSON (half-written), in `~/.claude` or in a `CLAUDE_CONFIG_DIR` folder that would be the
  main one, when the marker cannot be read
  and not every account's folder is seen to have the files that are still in the old place, or when the move fails (a full disk), the move waits: the main login
  and the ledger go on in the old files, all of them, and move with them later (#949). `takeOverUsageFiles` alone decides it, and is
  asked at each use, because any call may finish the move. Another folder that cannot be read holds nothing up.
- **Signed out without a chosen default**, the readers of the past still find it: the folder the takeover went to stands in for the default account's. Where
  there never was a main login it is the only account's folder; with several and none chosen there is no past to show.
- **The ledger ticks once per round for all accounts**, after the fetches but at most 10 s later. The transcripts are walked once however many accounts there
  are, and also when no login is usable, because the tokens were still spent. While the launch log cannot be read there is no tick, and the next one
  counts the same tokens over the longer stretch: a line is for good, and only that log knows that a session moved (#949). A log the
  server has no permission to read does not hold the tick up, because that would stop the recording for good: the records go by the other sources. Each record goes to its account's ledger by the order above. The records a copy
  brought along are skipped, so nothing counts twice.
- The [5-hour alerts](push-delivery.md#the-usage-events-usage-limit-and-usage-reset) watch every login, and name the account once two are listed.

### The Usage pages

`/api/usage/profile`, `/api/usage/rates` and `/api/usage/history` answer for `?account=<accountUuid>`, and without the parameter for the default account, so
callers from before accounts read what they did. An id this machine does not know is a 404 `unknown account`, never the default's numbers under another name
(`usageAccountParam` in `server/api.ts`).

`GET /api/usage/accounts` adds up each account's ledger over the last 7 days (`accountTokens` in `server/lib/account-usage.ts`): a count per known account,
removed ones included, and `unknown` for the sessions nobody can be named for. The counts come from the transcripts of this machine, so neither claude.ai nor
another machine is in
them. `fromT` is set where counting began less than 7 days ago, and the page then says since when. What the pages show is in
[usage-tab](usage-tab.md#several-accounts).

## Signing in

`server/lib/account-login.ts` runs `claude auth login` on the account's folder. It opens Claude's page in the browser of the machine the server runs on; the
password goes to that page and never through the dashboard. One sign-in at a time (409 for a second), for 10 minutes or until *Cancel*
(`POST /api/accounts/sign-in`, `…/cancel`).

The program is the `claude` of `CLAUDE_BIN`, or the one on `PATH` when that is empty (`claudeCommand`, `server/lib/config.ts`). The answer waits until Node says
whether it started: one that cannot be started is a 409 `claude could not be started` at once, the reason is in the server log, a folder made for it is gone,
and the last outcome stands as it was.

While no account is main and `~/.claude` has no login, *Add account* signs in there, so the first account is the main one. Otherwise, also when the server's own
folder is the main login, it makes `~/.claude-account<N>`, N being the
lowest free number from 2, and links the shared setup **before** Claude starts, because Claude makes its own `plugins/` and `skills/` on first run and a link
could no longer take their place. A folder made for a sign-in that brought no new account is removed again, and only that one: `rm` unlinks the links and never
follows them.

A sign-in counts as done when the folder names an account. *Sign in again* starts on a folder that already names one, so there it also takes a clean exit of the
command. *Cancel* undoes a sign-in only where the folder was made for it: a login that lands in `~/.claude` while the command is being stopped stays, and is
reported. Signing in to an account that has a folder already reports `already`; signing in again as somebody else reports `changed`, and the folder then belongs
to the new account. `other` is a sign-in for a listed account without a folder that brought a different, new one: that one is added. `reading` stands beside the
outcome until the new login's limits have been read once; the card keeps that row's button shut for as long, half a minute at most.

## Removing

*Remove* in the account's row in Settings › Shared › Accounts asks in the same row, then `POST /api/accounts/:uuid/remove` (body `{}`, behind the write gate)
runs `server/lib/account-remove.ts`. It takes an account off this machine's lists and signs its login out. It is not offered for an account that plain `claude`
may run on, because signing that out would sign out plain `claude`. That is every account with a login in one of these folders, one of which is always the
[main](#login-folders) one:

- `~/.claude`;
- the folder in the server's own `CLAUDE_CONFIG_DIR`, also when it is not the main one: the shell that started the server has the variable set as well. A
  server started without it can remove that account.

A folder counts as one of them when it is the same directory on disk, so a link to `~/.claude` or another spelling of its path is no way around it, and so does
one that cannot be looked at. This is checked again right before each sign-out.

In this order:

1. **Refuse**, with a 409 and the first reason that holds: `accounts cannot be edited here`; `unknown account` (not listed, or removed already); `the main
   account cannot be removed` (one of the accounts above); `a sign-in is already open`, or `an account is being removed` while another removal runs; a token
   renewal running in one of the account's folders, which could write the login back; and sessions running on the account.
2. **Sign out** every folder that holds the account (two can): `claude auth logout`, the program of `claudeCommand`, in the environment a sign-in gets, with
   20 s and then 3 s after its SIGTERM. An account without a folder skips this.
3. **Check** that each folder no longer names the account. That is what counts, not the exit code, which is 0 also where there was no login. One that still does
   is a 409 `<name> could not be signed out. Try again.`, or `<name> could not be signed out: claude could not be started.`; nothing is marked, and the server
   log says how the command ended.
4. **Mark** the entry in `accounts.json` with `removedAtMs`. A default choice naming it goes back to the main account,
   which the question says in that case (`mainAccountUuid`). Where the mark cannot be written, the
   answer is the store's reason, the account reads *Not signed in here*, and a second *Remove* only has to mark it. An account that has a login in a new folder
   by then is not marked: `<name> was signed in again meanwhile. Try again.`

While a removal runs, no sign-in starts, and **no token renewal** starts in any folder. An account can have two: signing the first one out makes the second the
account's, whose expired token would be renewed at once, and that could sign the account in again.

**Running sessions** are live processes, idle ones too, since they hold the login. One counts when it is in the `sessions/` registry of one of the account's
folders, or when the process list names it and its newest launch in the [launch log](#the-launch-log) names this account; a session with no launch goes by the
owner its transcript names. Each counts once. Sessions of the desktop app are not counted: they run on the app's own login, which removing does not touch. A
process list that cannot be read holds nothing up.

**What stays.** The dashboard deletes nothing in the login folder. `claude auth logout` takes the login out of it; what that does to the macOS Keychain entry
has not been tried with a real login. The entry in `accounts.json` keeps its number, date, name, badge and colour, so older records are still charged to this
account. Its usage history and learned week stay on disk, out of reach of the pages until it is back.

**Who still sees it.** `AccountsResponse.accounts` leaves it out, so Settings, the start panel, the header switcher and the Usage rows do not show it, and
nothing can be started on it. Besides:

- Its sessions keep their badge, also with one listed account, where the others show none. Where no other account is known, no session has one.
- A plain reply to them is refused (`account is not signed in`) while another account has a login here, and *Continue on …* is offered instead. With one account
  listed, a session nobody can be named for runs on that one ([Starting and continuing](#starting-and-continuing)).
- With two or more accounts listed, its tokens are a *<name> (removed)* share on [Usage](usage-tab.md#several-accounts) while it has any, or the other shares
  would be wrong. With one left, Usage is the ordinary one-account page, so they are shown nowhere.
- A [Lookout tile](hub-widgets.md#the-account-choice) is no longer offered it; one that names it already keeps its sessions.
- Renaming another account to its name is refused (`name is taken by a removed account`), and renaming it or making it the default answers `unknown account`.

**It comes back** by being signed in to again, in the dashboard or in a terminal, with its name, badge and history: an account is removed only while its entry
is marked *and* no login folder holds it, and the next read that finds such a folder deletes the mark. The desktop app naming it does not bring it back. *Add
account* makes a new folder even then; plans and file history of the old one stay where they are.

**Known limits.**

- Removal is per machine. Sessions of a terminal on another machine are not counted, and neither other machines nor claude.ai are touched.
- A second server on this machine is not held back: it may start a sign-in or a renewal meanwhile, or remove the same account, and then finds it gone.
- A session that starts between the count and the sign-out, or a later step of a routine that is between two steps, fails with a login error. It can be
  continued on another account. A session launched here and since resumed elsewhere on another login may be counted too.
- The page waits 5 minutes for the answer; a sign-out that hangs takes 23 s per login folder. A removal that takes longer still reads *Could not
  reach the server.* while it goes on; the list shows how it ended once it is read again.

Tests: `test/accounts/account-remove.test.ts` (with a fake `claude`), `account-store.test.ts`, `account-of.test.ts`, `test/api/api-accounts.test.ts` and
`test/settings/accounts-card-components.test.ts`.

<!-- docs-sync:
  sources:
    - server/lib/account-folders.ts
    - server/lib/account-links.ts
    - server/lib/account-store.ts
    - server/lib/launch-account.ts
    - server/lib/account-launches.ts
    - server/lib/account-of.ts
    - server/lib/account-usage.ts
    - server/lib/account-state.ts
    - server/lib/account-login.ts
    - server/lib/account-remove.ts
    - server/api.ts
    - client/src/lib/continueOn.ts
    - client/src/components/settings/AccountsCard.tsx
  kind: subsystem
  verified: f1bc258ed7decd5e52fa2e43c07bd4323f5e11c4
-->

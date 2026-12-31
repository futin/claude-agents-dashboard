# Accounts

Several Claude logins on one machine, each in its own config folder. The dashboard finds them, starts and continues sessions on any of them, and tells which
one a session belongs to. The user picks the account; nothing switches by itself, not even at a usage limit.

With one known account the dashboard looks and works as it did before there were accounts. With no account at all (a container that sees no `~/.claude.json`)
the limits come from `CLAUDE_CREDENTIALS_JSON`, a launch gets the environment it always got, and the usage files stay in the state folder itself. The same holds
for a launch on a machine whose `~/.claude` has no login while another `~/.claude-*` folder has one: until a default is picked, a new session runs on what plain
`claude` finds (an API key, Bedrock).

## Login folders

`server/lib/account-folders.ts` finds them; nothing is typed in. A **login folder** is a config folder holding a signed-in `oauthAccount`: `~/.claude`, every
`~/.claude-*`, and the folder in the server's own `CLAUDE_CONFIG_DIR`. `~/.claude` keeps its identity beside it, in `~/.claude.json`; every other folder keeps
it inside, in `<folder>/.claude.json`.

- An account **is** its `accountUuid`, not its folder. Two folders signed in to one account count once: the main folder wins, else the first by name.
- The **main** account is the one signed in to `~/.claude`, whatever `CLAUDE_CONFIG_DIR` the server was started with. In two cases it is the account of the
  server's own folder: when `~/.claude` has no login, and when that folder keeps its sessions apart, because the server reads the sessions of its own folder.
  Any account that does not share those sessions is then refused.
- A child runs on a folder through `CLAUDE_CONFIG_DIR`. For `~/.claude` the variable is *removed*, never set to that path (`folderEnv`).
- The Keychain entry is `Claude Code-credentials` for `~/.claude`. For any other folder it is that name plus `-` and the first 8 hex digits of the SHA-256 of
  the folder's path. `<folder>/.credentials.json` is the fallback, as it is for the main login.
- An account seen only in the desktop app's session store has no login folder. It is listed as *Not signed in here*: its sessions carry its badge, but it has
  no limits and nothing can be started on it.

## Shared setup

`server/lib/account-links.ts` links these items of every other login folder to `~/.claude`, so all accounts work with one setup: `settings.json`, `CLAUDE.md`,
`agents`, `commands`, `hooks`, `plugins`, `skills`, `projects` and `session-analytics-log.md`. A real file or folder in a link's place, or a link to somewhere
else, is the account's own: it is **never replaced**, and Settings names it. Only an unshared `projects` stops a launch
(409 `account does not share its sessions`), because the session would never show up on the board.

What a link cannot share is what claude.ai keeps per account: connectors, and plugins an organisation hands out. They have to be connected or enabled once on
each account.

## Names, numbers and the default

`~/.claude/dashboard/accounts.json`, written by `server/lib/account-store.ts`, holds every account this machine has seen: a number (one above the highest so
far, never reused), the time it was first seen, and the name, badge and colour the user gave it. An e-mail address is never used as a name, and only the default
account's address reaches the client, in `AccountResponse.profile.email`.

The file is per machine, not per checkout or login, so a production and a dev dashboard agree, and it is never resolved through `CLAUDE_CONFIG_DIR`. Several
servers write it, so a write takes a lock file and starts from a fresh read. No entry is ever dropped, and an account whose folder disappears stays listed.

Neither of two faults is ever "repaired", and in both the accounts cannot be edited:

- **A file that does not parse**, or is not one the server would have written: the accounts list under default names, and nothing tells which one the user
  chose. With more than one login here a new session that names no account is therefore refused (409), as is every step of a routine, and the readers below
  report no limits, until the file is mended. backlog-manager and audit-manager name none, so they stop too. A session started on an account picked by hand
  works, and so does a reply to a session whose account can be told; an older one that only rule 5 below could place reads *Unknown* and its replies are
  refused, because the file also held when each account was first seen. With one login here a new session still starts: the choice can only mean that one.
- **A folder that cannot be written:** a launch on any account but the main one is refused, because it could not be recorded. So is a reply on the main account
  to a session that would then go on reading as another account's.

**New sessions run on** is the default account, the main one until the user picks another. backlog-manager, audit-manager and every other caller that names no
account get it. So do [routines](routine-runs.md#the-account), and the readers that know only one account: `/api/sessions`, `/api/account`,
`/api/usage/profile` and `/api/hub/widgets` report its limits, because a caller that holds work back on those numbers needs the ones its sessions will use.

## Starting and continuing

`server/lib/launch-account.ts` decides the folder a launch runs in:

| Request | Account |
|---|---|
| New session with `account` | that one |
| New session without | the default |
| Reply (`resume`) without `account` | the one the session is on now, **never the default** |
| Continue (`resume` and `account`) | that one, same session id |
| Copy (`resume`, `account` and `copy`) | that one, as a new session; the original is only read |

With two or more accounts listed, a reply to a session that no listed account can be named for is refused, because nothing says whose limit it should spend.
With one listed it runs on that one, but for the session of a [removed](#removing) account, which is refused.

An account that cannot be used is a 409 with its reason: `unknown account`, `account is not signed in`, `account folder holds another account`,
`account does not share its sessions` or `launches cannot be recorded`. A new session without `account` is also refused while the default
[cannot be read](#names-numbers-and-the-default). It never falls back to another account, which would spend the wrong limit without a word.

**Claude itself refuses to resume a session on another login than the one it began on**, because the history would go through an account whose organisation's
admins may be able to read it (2.1.354, exit 1 before anything is written). `--allow-account-switch` answers that refusal, and the dashboard passes it only on
the user's say-so: when the request names the account, and on later replies to a session moved that way. The launch they moved it with says so in the log
(`switched`); merely being in the log is no consent, as every launch is. With one known account it is never passed. Every other resume goes without it and is
refused by the CLI as before.

**Continue on …** (`client/src/lib/continueOn.ts`) is offered on a session that stopped at a usage limit, and on one whose own account cannot be used here. A
spend limit looks the same on disk and gets the same button, though an organisation's limit will probably stop the second account too.

**Continue a copy on …** takes its place on a session the dashboard does not run itself: one the desktop app holds, or a terminal one. Two programs must never
write one conversation, so the copy is a new session and the original stays as it is. The checks are `copyTarget`'s
([spawn-resume](spawn-resume.md#continuing-on-another-account-and-copies)).

In a desktop launch the picked account runs the first turn. Later turns use the account of whichever Claude window opens the session, which the dashboard cannot
choose.

## The launch log

`~/.claude/dashboard/account-launches.jsonl`, written by `server/lib/account-launches.ts`: one line `{ sessionId, accountUuid, atMs, copyOf?, switched? }` per
session started, continued or copied, and a second line `{ sessionId, atMs, failed: true }` for a launch taken back. A continued session's transcript keeps
naming its first account, so this log is the only thing on disk that knows the session moved. It is append-only and never trimmed; a line is about 150 bytes.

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

A session's badge is the account of its latest record, or of a launch newer than that, whose first turn has not written anything yet.

**Known exception:** a session continued by hand in a terminal on another account stays with its first one. Nothing on disk shows such a move.

## Limits and recording

`server/lib/account-usage.ts` runs one fetch cycle (`usage.ts`) per login folder, each with its own cache, pace samples and recorder. `CLAUDE_CREDENTIALS_JSON`
belongs to the main account only. The default account's limits are never replaced by another account's: a default that lost its login answers as `signed-out`,
and one that cannot be read as `unavailable`.

`server/lib/account-state.ts` keeps each account's `.usage-history.jsonl`, `.usage-profile.json` and `.usage-ledger.jsonl` in `accounts/<accountUuid>/` of the
state folder. `accounts/unknown/` takes the tokens nobody here can place, and those of an account this machine does not know. A machine that lists accounts but
has never had a login folder signed in, such as a container over the host's `~/.claude`, records in the state folder itself.

**Takeover:** the files recorded before there were accounts move to the main account once, at the first start that knows an account.
`accounts/taken-over.json` is written first, so a start cut short is finished by the next one, and files an older server writes again later are left alone.
While the main login cannot be read or the move fails (a full disk), the move waits, and the main login and the ledger go on in the old files (#949).

### The Usage pages

`/api/usage/profile`, `/api/usage/rates` and `/api/usage/history` answer for `?account=<accountUuid>`, and without the parameter for the default account, so
callers from before accounts read what they did. An id this machine does not know is a 404 `unknown account`, never the default's numbers under another name.

`GET /api/usage/accounts` adds up each account's ledger over the last 7 days, removed accounts included, with `unknown` for the sessions nobody can be named
for. The counts come from the transcripts of this machine, so neither claude.ai nor another machine is in them.

## Signing in

`server/lib/account-login.ts` runs `claude auth login` on the account's folder. It opens Claude's page in the browser of the machine the server runs on; the
password goes to that page and never through the dashboard. One sign-in at a time, for 10 minutes or until *Cancel*.

The program is the `claude` of `CLAUDE_BIN`, or the one on `PATH` when that is empty (`claudeCommand`, `server/lib/config.ts`).

While no account is main and `~/.claude` has no login, *Add account* signs in there, so the first account is the main one. Otherwise, also when the server's own
folder is the main login, it makes `~/.claude-account<N>`, N being the lowest free number from 2, and links the shared setup **before** Claude starts, because
Claude makes its own `plugins/` and `skills/` on first run and a link could no longer take their place. A folder made for a sign-in that brought no new account
is removed again, and only that one.

Signing in again as somebody else is accepted: the folder then belongs to the new account.

## Removing

*Remove* in Settings › Shared › Accounts (`server/lib/account-remove.ts`) takes an account off this machine's lists and signs its login out. It is refused for
an account that plain `claude` may run on, because signing that out would sign out plain `claude`. That is every account with a login in one of these folders,
one of which is always the [main](#login-folders) one:

- `~/.claude`;
- the folder in the server's own `CLAUDE_CONFIG_DIR`, also when it is not the main one: the shell that started the server has the variable set as well. A
  server started without it can remove that account.

A folder counts as one of them when it is the same directory on disk, so a link to `~/.claude` or another spelling of its path is no way around it, and so does
one that cannot be looked at. This is checked again right before each sign-out.

It is also refused while a sign-in, another removal or a token renewal of the account runs, and while sessions run on it. Idle ones count, since they hold the
login; those of the desktop app do not, because they run on the app's own login. Then `claude auth logout` runs on every folder that holds the account, and only
when no folder names the account any more is its entry in `accounts.json` marked with `removedAtMs`. The folder's identity counts, not the exit code, which is 0
also where there was no login. A default choice naming the account goes back to the main one.

**What stays.** The dashboard deletes nothing in the login folder. `claude auth logout` takes the login out of it; what that does to the macOS Keychain entry
has not been tried with a real login. The entry in `accounts.json` keeps its number, date, name, badge and colour, so older records are still charged to this
account and its sessions keep their badge. Its usage history and learned week stay on disk; no page offers them until it is back.

**It comes back** by being signed in to again, in the dashboard or in a terminal, with its name, badge and history. The desktop app naming it does not bring it
back. *Add account* makes a new folder even then; plans and file history of the old one stay where they are.

**Known limits.**

- Removal is per machine. Sessions of a terminal on another machine are not counted, and neither other machines nor claude.ai are touched.
- A second server on this machine is not held back: it may start a sign-in or a renewal meanwhile, or remove the same account, and then finds it gone.
- A session that starts between the count and the sign-out, or a later step of a routine that is between two steps, fails with a login error. It can be
  continued on another account. A session launched here and since resumed elsewhere on another login may be counted too.
- The page waits 5 minutes for the answer; a sign-out that hangs takes 23 s per login folder. A removal that takes longer still reads *Could not
  reach the server.* while it goes on; the list shows how it ended once it is read again.
- With one account left listed, the tokens of a removed one are shown nowhere.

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
  verified: e999257e2149af2f44da80a1ed1ccc6fa0566e5b
-->

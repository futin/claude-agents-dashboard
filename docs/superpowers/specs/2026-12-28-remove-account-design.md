# Remove an account from the dashboard

Status: approved 2026-12-28 (by autopilot, on the user's choice). Builds on [accounts](2026-12-22-accounts-design.md); the living doc is
`docs/subsystems/accounts.md`.

## Intent

Settings › Shared › Accounts can add, rename and sign in an account, but never take one away. A user who no longer wants an account here should be able to
remove it with one button, without losing the sessions and usage it left behind.

**Decided by the user (2026-12-28):**

- Removing signs the login out on this machine. Its login folder stays on disk.
- The account is marked as removed, not dropped: it leaves the lists and pickers, and its old sessions keep their badge and can be continued on another account.
- Layout A of the [mockups](2026-12-28-remove-account-mockups/index.html): a quiet *Remove* in the account's row, with the question opening in the same row.

**Non-goals:** deleting the login folder, a *Removed accounts* list with *Restore*, removing the main account, removing anything on claude.ai.

**It fails if** plain `claude` in a terminal loses its login, if past usage is charged to another account, or if a removed account comes back by itself.

## Approaches

| Way | Trade-off | |
| - | - | - |
| **Mark the entry removed** | Old sessions stay readable. Each reader of the list has to be right about removed accounts. | **Picked** |
| Drop the entry | Smallest change. Old sessions lose their badge, Claude refuses replies to them, and their usage has no name. | No |
| *Sign out*, then *Remove from list* | Each step is simple. More buttons and states, and nearly everyone would click both. | No |

## Design

### D1. What is stored

An entry in `accounts.json` gains `removedAtMs?: number`. Number, `addedAtMs`, name, badge and colour stay, because the number and the date decide which account
older records belong to (`account-of.ts`, rule 5). `isStoredAccount` accepts the field only as a number, so `pnpm plugin:gen` has to run.

An account **is removed** when its entry has `removedAtMs` and no login folder holds it. So a sign-in brings it back, in the dashboard or in a terminal, with
its name, badge and history. The next read that sees such a folder also deletes `removedAtMs`, on the same terms as adding an entry (tries the lock once, never
waits). Otherwise a later sign-out in a terminal would hide the account again. The desktop app naming the account does not bring it back.

A server from before this change keeps the field when it writes, and lists the account as *Not signed in here*.

### D2. What removing does

`POST /api/accounts/:uuid/remove`, body `{}`, behind the write gate. It answers with the whole list, like the other account writes. New module:
`server/lib/account-remove.ts`. In this order:

1. **Refuse** with 409 and a reason, checked in this order:
   - `accounts cannot be edited here`: first, so that nobody is signed out of an account that then cannot be marked.
   - `unknown account`: not in the list, or removed already.
   - `the main account cannot be removed`: one of its folders is the main login folder, or `~/.claude`. Signing that out would sign out plain `claude`.
   - `a sign-in is already open`, or `an account is being removed` while another removal runs. A sign-in started during a removal gets the second reason too.
   - `the login of <name> is being renewed. Try again in a minute.`: a token renewal (`token-refresh.ts`) runs `claude` in the folder, and that could write the
     login back after the sign-out.
   - `N sessions are running on <name>. Stop them first, then remove it.`, or `1 session is running on <name>. Stop it first, then remove the account.` See D3.
2. **Sign out** every folder that holds the account (two can): `claude auth logout`, with the program of `claudeCommand` and the environment a sign-in gets
   (`folderEnv` over `withoutApiLogin`), through `runChild`, with stdin closed, limited to 20 s with SIGTERM and 3 s of grace. An account without a folder skips
   this step.
3. **Check** by reading each folder's identity again. What counts is that it is gone, not the exit code. Still there: 409 `<name> could not be signed out`,
   nothing is marked, and the reason goes to the server log.
4. **Mark** the entry. If it was the default, `defaultAccountUuid` becomes `null`, which means the main account, for routines too. Without a main login
   there is no main account, so nobody is the default and the card says *Pick an account*, as it does today. If the mark cannot be written, the
   answer is a 409 with the store's own reason; the account then reads *Not signed in here*, and a second *Remove* only has to mark it.

Nothing in the login folder is deleted by the dashboard.

### D3. Sessions running on the account

The count covers only what step 2 signs out, so an account without a login folder skips it. A session counts when its process is alive and one of these holds:

- its entry is in the `sessions/` registry of one of the account's folders;
- its id is in the process list and its newest launch in the launch log names this account. A session that is not in the log (a routine's) goes by the account
  its transcript names itself, unless the desktop app has the session.

It is counted once per session id. An idle terminal session counts too: it holds the login. A session of the desktop app does not count: it runs on the app's
own login, which removing does not touch. So the rule does not ask `currentAccount`, which also names accounts from the app's store.

If the process list cannot be read, removal goes on. The worst case is a session that stops with a login error and can be continued on another account. The same
is accepted for a session that starts between the count and the sign-out, and for the later steps of a routine that is between two steps. A session last
launched here and since resumed elsewhere on another login may be counted too: refusing is the safe mistake. Two servers on one machine may each remove the same
account at once; the second one finds it gone.

### D4. Who sees a removed account

On the server `KnownAccounts.accounts` keeps holding every account, with a new `removed: boolean`, because most readers need them all. In the API,
`AccountsResponse.accounts` holds only the listed ones, so every picker in the client leaves removed accounts out without a change. They come
in a new `removed: { accountUuid, name, badge, color }[]`.

| Place | A removed account |
|---|---|
| Settings, start panel, header switcher, Usage account rows | Not shown. A header pick that names it falls back to *All accounts*, as for any unlisted account today |
| Badge on a session | Kept. With fewer than two listed accounts, only sessions of a removed account carry a badge; the rest look as they do with one account. Where the removed account is the only one this machine knows, no session carries one, as today |
| *Continue on …* | Offered on its sessions as soon as one other account is signed in here. With none listed, not offered |
| Plain reply to its sessions | Refused with `account is not signed in` while another account is signed in here. With no login here at all, `claude` starts without one, as today |
| Which account a session belongs to | Unchanged: `accountContext`, `rowAccounts`, `launchAccount` and the ledger go on using every account |
| Tokens of the last 7 days (Usage › Forecast) | Kept as "<name> (removed)" while it has any, or the shares would be wrong. `AccountTokensResponse.accounts` then no longer matches the list one to one |
| Its usage history and learned week | Kept on disk and shown again when the account returns; not reachable in the UI until then |
| Lookout tile choices | Not offered. A tile that names it keeps its sessions and reads as signed out |
| 5-hour alerts | Name the account only while two are listed |
| Renaming another account to its name | Refused with `name is taken by a removed account`, its default name included, or two accounts would share a name when it returns |
| Renaming it, or making it the default | Refused with `unknown account` |
| Signing in on it | Allowed, and brings it back (D1) |

### D5. The Settings card

`AccountInfo` gains `removable: boolean`, false by the rule of D2 for the main account. The mockup's sections A and "The same in every version" are the
reference. They do not draw *Removing…*, the text for an account without a login, or "this machine"; those are fixed by the text below.

- *Remove* (`.sacc-rm`) stands after the status text in `.inf`, on every removable account, signed in or not. It is disabled when accounts cannot be edited and
  while a sign-in is open.
- A click opens `.sacc-ask` in the row and hides *Remove*. The text: **Remove <name>?** Its login on this Mac is signed out. Past sessions and usage stay. To
  use it again, sign in again. ("this machine" where it is not a Mac.) An account without a login here reads: It leaves this list. Its past sessions stay.
- *Remove account* sends; it reads *Removing…* and both buttons are disabled until the answer. *Cancel* and Escape close the question. One question is open at a
  time, and while one is being sent every other *Remove* is disabled.
- Focus moves to *Cancel* when the question opens, back to *Remove* when it closes, and to *Add account* once the row is gone.
- A refusal closes the question and shows in the row's `.sacc-err`.
- After it: "<name> was removed. Its past sessions keep their badge." in `.sacc-said`, until the next action on the card. It replaces the line about an ended
  sign-in.
- The app's font, tokens and `.stop-go` / `.stop-cancel` buttons are used. No new colour.

## Known limits

- *Add account* makes a new login folder even when the account that returns had one. Plans and file history in the old folder stay there. A signed-out account
  has this today.
- Removal is per machine. The account's other machines and claude.ai are not touched.

## Verification

- **Store:** mark, default falls back to main, a returning folder clears the mark on disk, a desktop-only account stays removed, numbers are never reused, name
  clash.
- **Running sessions:** a live and a dead registry entry, a launch in the launch log on this and on another account, a session only its transcript assigns, one
  session in both lists counted once, a desktop-app session that does not count, an account without a folder, an unreadable process list.
- **Removal**, with a fake `claude`: each refusal; order (nothing marked when the identity stays, nobody signed out when the store cannot be edited); two
  folders on one account; exit code 0 with the identity still there; a child that hangs; a mark that fails, then a second try.
- **Attribution:** the same records give the same account before and after a removal, including those older than the second account.
- **Client:** badge and *Continue on* with one listed and one removed account, with none listed and two removed, and with one removed account and nothing else;
  token shares add up to 100%; the card's states, focus and Escape.
- **Screen:** `/ui-verify` against the mockup at desktop and phone width; new visual baselines for the card.
- **Tried already:** `claude auth logout` (2.1.354) with `CLAUDE_CONFIG_DIR` on a throwaway folder and a fake login removed `oauthAccount` and
  `.credentials.json`, kept the folder and its other settings, and exited 0. It exits 0 with no login too, which is why D2 checks the identity.
- **Needs a person:** removing a real login, whose token is in the macOS Keychain and not in a file. Check that the entry is gone, that plain `claude` still
  works, and that the shared setup in `~/.claude`, which the folder links to, is untouched.

## Docs to change

`docs/subsystems/accounts.md` (a *Removing* section; "The server only adds entries" is no longer the whole truth), `hub-widgets.md`, `usage-tab.md`, and the
list of launched programs in `.claude/CLAUDE.md`, which `test/guards/outbound.test.ts` checks. Also the route table in `http-server.md`, the route header of
`server/index.ts`, the alerts line in `push-delivery.md`, and the header comment of `account-store.ts`. After the merge `pnpm plugin:sync` has to run.

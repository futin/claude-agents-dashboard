# Remove an account Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A *Remove* button in Settings › Shared › Accounts that signs an account out on this machine and takes it off the lists, while its old sessions keep
their badge.

**Architecture:** The entry in `accounts.json` stays and gets `removedAtMs`. The server keeps every account in `KnownAccounts.accounts` with a `removed` flag,
because attribution needs them all. The API lists only the others, and sends the removed ones in a separate short list that three client helpers read.

**Tech Stack:** Node + TypeScript under `tsx` (no new dependency), React, node-assert suites, Playwright for the visual shots.

**Spec:** [2026-12-28-remove-account-design.md](../specs/2026-12-28-remove-account-design.md)

**Mockup:** [index.html](../specs/2026-12-28-remove-account-mockups/index.html), sections **A** and **The same in every version**. Every task that draws a view follows it.

**Conventions of this plan** (they override the skill's "assertions as code"): it gives behaviour, signatures and exact test cases, never literal code. The
implementer writes the bodies and may disagree with a detail, saying so in the commit body. Size hints are soft.

## Global Constraints

- Work in `.worktrees/remove-account` on `feat/remove-account`. Commit by path; never `git add -A`, never a bare `git stash`.
- Never run `claude auth logout` against a real login. Every test uses a temporary home and a fake program.
- ESM; server imports end in `.js`; no new dependency; every bounded child goes through `server/lib/child-run.ts`.
- `shared/types.ts` first, then the server, then the client.
- No literal colour or shadow in `client/src/styles.css`; existing class names stay as they are.
- Comments say why, not what, and wrap at 160 columns. Code and lasting docs cite `docs/subsystems/`, never `docs/superpowers/`.
- Run only the touched suites, `pnpm typecheck` and `pnpm build`. CI runs the full suite.
- One suite alone: `node --import tsx -e "import('./test/<path>.test.ts').then(m => m.run()).then(n => process.exit(n ? 1 : 0))"`.
- Commit messages end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. A token renewal that is running when *Remove* is pressed could write the login back after the sign-out. Expected: the removal is refused. (Task 2)
2. A routine is running on the account; it is not in the launch log. Expected: it counts as a running session through its transcript's owner. (Task 2)
3. A second click, or two browser tabs, send *Remove* twice. Expected: one sign-out, and the second answer names the reason. (Task 2)
4. The account is removed from another browser while its question is open here. Expected: the row goes with the next poll, and nothing throws. (Task 5)
5. The account's name holds characters with a meaning in HTML, or 24 wide characters. Expected: it reads as typed, and the row does not overflow at 375 px.
   (Task 5 and Task 6)

---

### Task 1: The store knows removed accounts

**Files:**
- Modify: `server/lib/account-folders.ts` (`StoredAccount`, `isStoredAccount`)
- Modify: `server/lib/account-store.ts` (header comment, `KnownAccount`, `knownAccounts`, `applyPatch`, `editStore`, `patchAccount`, `setDefaultAccount`)
- Regenerate: `plugin/lib/account-folders.mjs` with `pnpm plugin:gen`
- Test: `test/accounts/account-store.test.ts`, `test/accounts/account-of.test.ts`

**Interfaces:**
- Produces: `StoredAccount.removedAtMs?: number`; `KnownAccount.removed: boolean`; `markRemoved(uuid: string, opts?: AccountStoreOptions): AccountEdit`,
  exported from `account-store.ts`.

**Behaviour:**
- `removed` is true when the entry has `removedAtMs` and no login folder holds the account.
- `knownAccounts` deletes `removedAtMs` from every entry whose account a login folder holds, inside the same lock attempt that adds missing entries, and so also
  when nothing is missing. When it cannot be written, the account still reads as not removed. `editStore` does the same to the copy it edits, so inside an edit
  "has `removedAtMs`" means "is removed".
- `desktopUuids` naming a removed account changes nothing.
- `markRemoved` goes through `editStore`: `unknown account` for no entry and for one removed already; `account is signed in here` while a login folder holds it;
  else it sets `removedAtMs` to `nowMs` and, if the account is the stored default, sets the default to `null`.
- `patchAccount` and `setDefaultAccount` answer `unknown account` for a removed one.
- `applyPatch`: a name (or default name) of a listed account stays `name is taken`; one that only a removed account has is `name is taken by a removed account`.

- [ ] **Step 1: Write the failing cases** in `account-store.test.ts`, on a home with A in `~/.claude`, B in `~/.claude-b`, and C where a third is needed:
  - marking B after its identity file is emptied: B has `removed: true`, keeps number 2, `addedAtMs`, name, badge and colour; A has `removed: false`; the file
    holds `removedAtMs` equal to the `nowMs` passed.
  - B was the default: `defaultAccountUuid` on disk is `null` and `defaultUuid` is A. With C the default, removing B leaves C.
  - B was the default and there is no main login: `defaultUuid` is `null`.
  - marking B while its folder still holds it: `account is signed in here`, file unchanged byte for byte. Marking an unknown uuid, and B twice: `unknown
    account`.
  - B signs in again, in the old folder and in a new one: `removed` is false and `removedAtMs` is gone from the file after one read; signing out again then
    leaves `removed` false.
  - the same return while another process holds the lock, and with the folder read-only: `removed` is false, the file is unchanged.
  - `desktopUuids: [B]` keeps B removed. A new account after the removal of number 2 of 2 gets number 3.
  - patching a removed account, and making it the default: `unknown account`.
  - renaming A to B's chosen name in another case, and to `Account 2` after B was renamed: `name is taken by a removed account`; to listed C's name: `name is
    taken`.
  - a file whose `removedAtMs` is a string is not trusted: `editable` is false.
- [ ] **Step 2: Add to `account-of.test.ts`:** the same records (older than the second account, on each account, with a launch, with an owner, from the desktop
  app) give the same account from `accountAt` and `currentAccount` before and after B is removed, and `rowAccounts` still answers with one listed account left.
- [ ] **Step 3: Run both suites;** the new cases fail.
- [ ] **Step 4: Implement**, then `pnpm plugin:gen`.
- [ ] **Step 5: Run** both suites, `test/accounts/account-folders.test.ts`, `test/guards/plugin-manifest.test.ts` and `pnpm typecheck`: all pass.
- [ ] **Step 6: Commit** `feat(accounts): mark a removed account in the store`.

### Task 2: Removing: refuse, sign out, check, mark

**Files:**
- Create: `server/lib/account-remove.ts`
- Modify: `server/lib/account-login.ts` (`startSignIn` and a hold), `server/lib/token-refresh.ts` (one reader), `server/lib/session-registry.ts` (one folder's
  registry)
- Modify: `.claude/CLAUDE.md` (the launch list: `lib/account-remove.ts` launches that one's `claude auth logout`)
- Test: create `test/accounts/account-remove.test.ts`; extend `test/accounts/account-login.test.ts`

**Interfaces:**
- Consumes: `markRemoved`, `KnownAccount.removed` (Task 1).
- Produces:
  - `account-login.ts`: `holdLogins(): { ok: true; release: () => void } | { ok: false; error: string }`
  - `token-refresh.ts`: `renewalRunning(dir: string): boolean`
  - `session-registry.ts`: `folderSessions(dir: string): Map<string, string[]>` (session id → pids; empty when it cannot be read)
  - `account-remove.ts`: `removable(uuid: string): boolean`; `runningOn(uuid: string, probe: ProcProbe | null): number`; `removeAccount(uuid: string, opts: {
    command: string; probe: () => Promise<ProcProbe | null> }): Promise<{ ok: true } | { ok: false; error: string }>`; test seam `setRemoveDeps(d: Partial<{
    timeoutMs: number; graceMs: number }> | null): void`.

**Behaviour:**
- Refusals in the order of spec D2. Everything up to and including the hold happens before the first `await`, so two calls cannot both pass. The hold is
  released in a `finally`.
- `holdLogins` refuses with `a sign-in is already open` or `an account is being removed`; `startSignIn` refuses with `an account is being removed` while it is
  held.
- `removable`: false when a folder of the account is `main` or is `plainFolder()`, over `signedInFolders`, since two folders can hold one account. True for a
  listed account without a folder.
- `runningOn`: spec D3. The count is over distinct session ids. A session in the process list belongs to the account of its newest launch
  (`launchesOf(id).at(-1)`); with no launch, to its transcript's owner, unless the desktop app's store has the session.
- Sign out: `runChild(command, ['auth', 'logout'], …)` for each folder, one after another, `cwd` the home, 20 000 ms, grace 3 000 ms, SIGTERM, `input: ''`,
  `folderEnv(withoutApiLogin(process.env), dir)`.
- Check with `folderAccountUuid`: an identity that is still this account's fails. The log line names the exit code, a timeout or the start error, never the
  folder's e-mail address.
- Mark with `markRemoved` and the desktop uuids, as the other account writes pass them.

- [ ] **Step 1: Write the failing cases** in `account-remove.test.ts`. The fake `claude` is a script in the temporary home that appends its arguments,
  `CLAUDE_CONFIG_DIR` and the four API-login variables to a log, then does what the case wants:
  - happy path: B's identity emptied, exit 0 → ok, one call `auth logout` with B's folder and no API-login variable, B removed, A untouched, B's folder and a
    file in it still there.
  - B in two folders → two calls, both identities gone, then marked. The second one keeps its identity → `Account 2 could not be signed out`, not marked.
  - exit 0 with the identity still there → that reason, not marked. Exit 1 with the identity gone → ok.
  - a child that ignores SIGTERM, with short limits → the same reason within `timeoutMs + graceMs` plus one second. A program that does not exist → the same
    reason.
  - an account without a folder → no call, marked.
  - each refusal, with no call and nothing marked: a file that does not parse and a read-only folder (`accounts cannot be edited here`), an unknown uuid and an
    account removed before (`unknown account`), A (`the main account cannot be removed`), an account in both `~/.claude-b` and `~/.claude` while
    `CLAUDE_CONFIG_DIR` keeps its sessions apart (the same), an open sign-in, a running renewal of B's folder (`the login of Account 2 is being renewed. Try
    again in a minute.`).
  - two calls at once → one ok, one `an account is being removed`, one call to `claude`. A sign-in started during a removal → `an account is being removed`;
    after it, a sign-in can start. The hold is also released after a refusal and after a failed sign-out.
  - the store becomes read-only during the sign-out → `accounts cannot be edited here`; once it is writable a second removal is ok and makes no call.
- [ ] **Step 2: Write the cases of `runningOn`:** a live and a dead pid in B's registry (1); a registry entry in A's folder (0); a listed id whose newest launch
  is B, then one moved from B to A (1, then 0); no launch and an owner of B (1); the same with the desktop store holding the session (0); one id in both the
  registry and the list (1); two ids (2); probe `null`, and a probe with both sets `null` (0); B
  without a login folder and a live id whose newest launch names B (0, because `runningOn` itself answers 0 without a folder: nothing is signed out). Through `removeAccount`: `1 session is running on Account 2. Stop
  it first, then remove the account.` and `2 sessions are running on Account 2. Stop them first, then remove it.`
- [ ] **Step 3: Run;** they fail. **Step 4: Implement.**
- [ ] **Step 5: Run** the new suite, `account-login`, `test/guards/outbound.test.ts`, `test/guards/exec-timeout.test.ts`, `test/guards/import-cycles.test.ts`,
  `test/sessions/session-registry.test.ts`, `test/spawn/token-refresh.test.ts` and `pnpm typecheck`: all pass.
- [ ] **Step 6: Commit** `feat(accounts): sign out and remove an account`.

### Task 3: The API

**Files:**
- Modify: `shared/types.ts`, `server/api.ts` (`accountsBody`, a new handler), `server/index.ts` (route and header), `server/lib/hub-widgets.ts`,
  `server/lib/usage-alerts.ts`
- Modify: `test/accounts-fixture.ts`, `test/visual/fixtures/accounts.ts`, `test/visual/fixtures/two-accounts.ts` (the new required fields)
- Test: `test/api/api-accounts.test.ts`, `test/infra/hub-widgets.test.ts`, `test/usage/usage-alerts.test.ts`; the gate-only list in
  `test/guards/write-paths.test.ts` and the handler list in `test/api/api-write-trust.test.ts` gain `serveAccountRemove`

**Interfaces:**
- Consumes: `removeAccount`, `removable` (Task 2).
- Produces: `AccountInfo.removable: boolean`; `RemovedAccount { accountUuid: string; name: string; badge: string; color: AccountColor }`;
  `AccountsResponse.removed: RemovedAccount[]` by number; `serveAccountRemove(config, uuid, req, res)`. Fixtures: `account()` has `removable: number !== 1`,
  `accountsOf()` has `removed: []`.

- [ ] **Step 1: Write the failing cases:**
  - `POST /api/accounts/<B>/remove` with a fake `claude` → 200 with the whole list: `accounts` is A alone, `removed` is B's uuid, name, badge and colour, and
    nothing else. No path and no address in the answer (`assertPrivate`).
  - `GET /api/accounts` before: `removable` is false for A and true for B; `removed` is `[]`.
  - refusals are 409 `{ error }`: A, an unknown uuid. The write gate refuses as it does for the other account writes. `GET` on the path is refused as on the
    other write paths. An account called `remove` or `default` cannot be reached by mistake: `/api/accounts/default/remove` is `unknown account`.
  - `POST /api/accounts/<B>` (rename) after the removal → 400 `unknown account`.
  - `GET /api/usage/accounts` after the removal still holds B's tokens.
  - hub: the account options leave a removed account out; a sessions tile that names it still answers with its sessions, and a usage tile fails with `usage
    signed-out`.
  - alerts: with one listed and one removed account the title has no name; with two listed it has.
- [ ] **Step 2: Run;** they fail. **Step 3: Implement.** The comment on `AccountTokensResponse.accounts` changes too: every account this machine knows, removed
  ones included.
- [ ] **Step 4: Run** those suites, every suite that uses `accountsOf` or `AccountsResponse` (`grep -rl`), the guards `write-paths`, `contract-types` and
  `import-cycles`, and `pnpm typecheck`: all pass.
- [ ] **Step 5: Commit** `feat(accounts): serve the removal and the removed accounts`.

### Task 4: Badges, *Continue on* and token shares

**Files:**
- Modify: `client/src/lib/accounts.ts` (`accountTagOf`), `client/src/lib/continueOn.ts` (`continueOffer`), `client/src/lib/usageAccounts.ts` (`tokenShare`),
  `client/src/components/usage/UsageAccounts.tsx` (`Tokens`)
- Test: `test/sessions/account-tag-components.test.ts`, `test/sessions/continue-on.test.ts`, `test/usage/usage-accounts.test.ts`,
  `test/usage/usage-accounts-components.test.ts`

**Interfaces:**
- Consumes: `AccountsResponse.removed` (Task 3).
- Produces: `tokenShare(t, accounts, removed)`; `TokenShare.tag: { badge: string; color: AccountColor } | null` in place of `account`.

- [ ] **Step 1: Write the failing cases:**
  - badge: two listed and one removed → the removed account's own badge, colour and `Account <name>`. One listed and one removed → a badge on the removed
    account's session, none on the listed one's, none on a session of no known account. None listed and two removed → a badge on both. One removed account and nothing else, whose rows carry no `accountUuid` → none.
  - continue: one listed account with a login and one removed → a session of the removed account is offered the listed one, also without a limit; a session of
    the listed account, also at its limit, and one of no known account are offered nothing. None listed → nothing.
  - shares: A 60, B removed 30, unknown 10 → 60, 30 and 10 per cent, in the order listed, removed, unknown, and B is `Personal (removed)` with its badge. B with
    0 tokens is left out. Two removed accounts with tokens are both there.
- [ ] **Step 2: Run;** they fail. **Step 3: Implement. Step 4: Run** the four suites, `test/usage/usage-view-components.test.ts` and `pnpm typecheck`: all pass.
- [ ] **Step 5: Commit** `feat(accounts): keep a removed account's badge, continue and tokens`.

### Task 5: The Settings card

**Files:**
- Modify: `client/src/components/settings/AccountsCard.tsx`, `client/src/styles.css`
- Test: `test/settings/accounts-card-components.test.ts`

**Mockup:** `docs/superpowers/specs/2026-12-28-remove-account-mockups/index.html`, sections A and *The same in every version*. Its `.sacc-rm`, `.sacc-ask` and `.sacc-acts` rules move into `styles.css` beside the other `.sacc` rules, with tokens only. *Removing…*, the text for an account without a login, and "this machine" are not drawn there; the spec's D5 gives them.

**Interfaces:**
- Consumes: `AccountInfo.removable`, `POST /api/accounts/:uuid/remove` (Task 3).

- [ ] **Step 1: Write the failing cases:**
  - *Remove* is in `.inf` of B and of an account without a login, not of the main one; its accessible name is `Remove Personal`. Disabled when `editable` is
    false and while a sign-in waits.
  - a click opens `.sacc-ask` in that row with the texts of D5, `Mac` and `machine`, hides that *Remove*, and focuses *Cancel*. An account without a login has
    its own text. Opening another row's question closes the first; opening one closes the *Add account* steps.
  - *Cancel* and Escape close it, send nothing, and focus *Remove* again.
  - *Remove account* posts `{}` to `/api/accounts/acct-2/remove` once, also on two clicks. Until the answer it reads *Removing…*, both buttons and every other
    *Remove* are disabled, and Escape does nothing.
  - after it: the row is gone, `.sacc-said` with `role="status"` reads `Personal was removed. Its past sessions keep their badge.`, and *Add account* has the
    focus. A sign-in
    this card watched and that ended `unfinished` before it leaves one `.sacc-said`, the removal's. The line goes when *Add account* is pressed, when another question opens, and with the next write.
  - a 409 closes the question, shows its text in the row's `.sacc-err` and focuses *Remove*. A missing token and a network failure read as they do for the other
    writes of the card.
  - the poll takes the row away while its question is open: no error, and no question is left over when the account comes back.
  - a name of `<b>&"` reads as typed in the question and in the line after.
- [ ] **Step 2: Run;** they fail. **Step 3: Implement. Step 4: Run** the suite, the guards `account-contrast`, `theme-colours`, `daylight-contrast`,
  `breakpoints`, `ui-kit-guard`, `request-types` and `typed-text`, `pnpm typecheck` and `pnpm build`: all pass.
- [ ] **Step 5: Commit** `feat(accounts): remove an account from Settings`.

### Task 6: Docs, visual baselines and `/ui-verify`

**Files:**
- Modify: `docs/subsystems/accounts.md` (a *Removing* section; "The server only adds entries"; the routes; its list of source files and tests),
  `hub-widgets.md`, `usage-tab.md`, `http-server.md`, `remote-access.md` (the list of account writes), `push-delivery.md`, and `account-header.md` where it
  counts accounts
- Modify: `test/visual/fixtures/two-accounts.ts`: *Side projects*, a removable account, gets a name of 24 wide characters (`W` × 24), so that the existing 375 px
  overflow check covers *Remove* beside it; and the screenshots this changes

- [ ] **Step 1: Write the docs.** The *Removing* section says what is signed out, what stays, what refuses, how an account returns, and the known limits of the
  spec. Lasting docs do not link to the spec.
- [ ] **Step 2: Run** `test/guards/docs-links.test.ts`, `guide-tools`, `outbound` and `write-paths`: all pass.
- [ ] **Step 3: `pnpm test:visual --update-snapshots -g accounts`** (macOS), then look at every changed screenshot: only the *Remove* link and that name are new. Run the
  layout and contrast specs for the Settings card.
- [ ] **Step 4: Commit** `docs(accounts): describe removing an account` and `test(visual): shots with the Remove link`.
- [ ] **Step 5: Invoke `/ui-verify`** against the mockup at 1280 px and 375 px: *Remove* in the row, the question, *Removing…*, the refusal, the line after, and
  an account without a login; with a 24-character name; overflow numbers for each. Use a temporary home and a fake `claude`, never this machine's logins. Fix
  what it finds.

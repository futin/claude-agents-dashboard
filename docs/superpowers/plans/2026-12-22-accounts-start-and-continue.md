# Accounts, PR 1: start and continue — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (recommended here) or superpowers:subagent-driven-development to implement this
> plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Start a session on any signed-in Claude account from the dashboard, and continue a session that stopped at a limit on another account with one click.

**Architecture:** One config folder per account. A new set of small server modules finds the folders, keeps names and the default in `accounts.json`, records
every launch, and answers "which account does this belong to". `launch()` stays the single place that spawns and only gains the account's folder. Usage reading
and recording, today one set of module variables, become one instance per account. The client gets a badge, a picker, the *Continue on …* button and a Settings
card.

**Tech Stack:** Node + TypeScript through `tsx`, no runtime dependencies; Vite + React; node-assert tests.

**Spec:** [`docs/superpowers/specs/2026-12-22-accounts-design.md`](../specs/2026-12-22-accounts-design.md). This plan covers the first of its three PRs. The
Usage screens and alerts per account (PR 2) and the header switcher with filtering (PR 3) get their own plans.

**Mockups:** [`2026-12-22-accounts-mockups/frame.html`](../specs/2026-12-22-accounts-mockups/frame.html). Copy `client/dist/assets/index-*.css` beside it as
`app.css` and open `frame.html#<section>-<accounts>-badge-<open>`: `a` Sessions, `n` start panel, `l` account at its limit, `s` Settings card (`s-2-badge-1`
with Add account open). Example: `frame.html#l-2-badge-0`.

**How this plan is written:** it states behaviour, signatures, exact values and test cases, never function bodies. If a stated approach does not fit the code
you find, choose better and say so in the commit. Line numbers were read at `d19306b2`; find the name, not the number. Sizes are not budgets.

**Where to build:** a new branch from this one, in its own worktree: `git worktree add .worktrees/accounts-start -b feat/accounts-start docs/accounts-spec`,
then `pnpm install && pnpm build` there.

## Global Constraints

- The server gets no new dependency and launches no new program. A file that newly launches `claude` is named in the launch list of `.claude/CLAUDE.md` and in
  `COMMANDS` of `test/guards/outbound.test.ts`, in the same commit.
- `shared/types.ts` first, then the server, then the client. ESM, `.js` suffix on server imports, `import type` across the boundary.
- Account data lives in `$HOME/.claude/dashboard/` (`accounts.json`, `account-launches.jsonl`), never resolved through `claudeHome()`.
- A launch on `~/.claude` **deletes** `CLAUDE_CONFIG_DIR` from the child's environment; a launch on another folder sets it to that folder.
- A request never falls back to another account. 409 texts, exact: `unknown account`, `account is not signed in`, `account folder holds another account`,
  `account does not share its sessions`, `launches cannot be recorded`.
- The client sends an `accountUuid`, never a path. No response carries an e-mail address except `AccountResponse.profile.email`, and no folder path.
- With no account found, and with one known account, every existing route and screen behaves as today. Only the Settings card is new.
- An existing login folder is never deleted, and a real file or folder in a link's place is never replaced.
- Colours are theme tokens with a value in all five themes. `styles.css` never styles a `.uk-*` class. Existing CSS class names stay.
- Tests never touch the real home: each points `HOME` at a tmpdir (or passes `homeDir`), uses `setSpawner`, and reads no Keychain.
- Lasting docs and code comments cite `docs/subsystems/`, never `docs/superpowers/`. Task 2 starts `docs/subsystems/accounts.md` with a short outline, so
  comments can cite it; Task 15 finishes it. New text wraps at 160 columns.
- Run single suites with `npx tsx test/run-some.ts <files>`; CI is the full gate.

## Review Focus

1. **`accounts.json` is damaged or half-written by hand.** It is not overwritten; accounts show default names, the card says "Accounts cannot be edited here.",
   the default is the main account, and every signed-in account can still be started on. (Tasks 3 and 5)
2. **The dashboard restarts right after a continue.** The badge and the next reply stay on the new account, because both come from the launch log. (Task 5)
3. **The default account is signed out when the start panel opens.** Nothing is preselected and *Launch* waits for a pick; no other account is chosen silently.
   (Task 12)
4. **Another process carries the original's id in its arguments, because it is the running copy.** The original does not read as "still running". (Task 6)
5. **A limit reading is older than its reset time.** It counts as 0%, so an account that has recovered is offered. (Task 13)

## File map

| File | | Responsibility |
| - | - | - |
| `server/lib/account-folders.ts` | Create | Find login folders, their identity, Keychain name and child environment. Node built-ins and `paths.ts` only; generated for the plugin. |
| `server/lib/account-links.ts` | Create | Create and check the shared links of a folder. |
| `server/lib/account-store.ts` | Create | `accounts.json`: numbers, names, badges, colours, default. |
| `server/lib/account-launches.ts` | Create | `account-launches.jsonl`: append and read. |
| `server/lib/account-of.ts` | Create | Which account a record and a session belong to. |
| `server/lib/launch-account.ts` | Create | The account rules of a launch request, ending in a folder or a refusal. |
| `server/lib/account-login.ts` | Create | Run and watch one `claude auth login`. |
| `server/lib/account-usage.ts` | Create | One usage cycle and recorder per account, the default's state, takeover of today's files. |
| `client/src/lib/accounts.ts`, `client/src/lib/continueOn.ts` | Create | Pure rules: tag visibility, ordering, what *Continue* offers. |
| `client/src/hooks/useAccounts.ts` | Create | Poll `/api/accounts`, post edits, sign-in. |
| `client/src/components/AccountTag.tsx`, `ContinueOn.tsx`, `settings/AccountsCard.tsx` | Create | The three new views. |
| `shared/types.ts`, `server/api.ts`, `server/index.ts` | Modify | Contract and routes. |
| `server/lib/{spawn,scan,transcript,archived,paths,session-registry,plugin-trim,usage,usage-pace,usage-history,usage-ledger,token-refresh,session-spend,hub-widgets,account}.ts` | Modify | As named per task. |
| `plugin/lib/run-routine.mjs`, `scripts/gen-plugin-lib.ts` | Modify | Routines follow the default account. |

---

### Task 1: Prove the two open mechanisms

Nothing here is product code. Write probes in the scratchpad and record the outcome in the spec's proof table.

- [ ] **Step 1: The dashboard's own usage request for account 2.** With `security find-generic-password -s "Claude Code-credentials-<hash>" -w` (hash: the first
  8 hex characters of SHA-256 of `$HOME/.claude-account2`) read the entry inside a script that passes the token to `fetchUsage` of `server/lib/usage.ts` and
  prints only the two percentages and reset times. Never print the entry or the token. Expected: numbers matching `/usage` of account 2. If it fails: Task 7
  reads that account's limits from `claude -p "/usage"` in the folder, at most every 5 minutes, and `account-usage.ts` joins the launch list.
- [ ] **Step 2: `claude auth login` without a terminal.** Run it with stdin closed, output to a file and `CLAUDE_CONFIG_DIR` set to an empty scratchpad folder.
  Expected: after 10 s it is still running and a sign-in page has opened. Stop it by its recorded pid; do not finish the sign-in. If it exits at once: Task 9
  returns the command to copy instead of starting it, and the card shows that command in step 1.
- [ ] **Step 3: Plugins.** Ask the user to enable `timify-core` and `timify-experimental` for account 2 on claude.ai, and list it as open if they have not. It
  blocks nothing.
- [ ] **Step 4:** Update the spec: move what is proven into the table, write down each fallback taken. Commit `docs: record the account proofs`.

### Task 2: Login folders and shared links

**Files:** Create `docs/subsystems/accounts.md` (outline), `server/lib/account-folders.ts`, `server/lib/account-links.ts`,
`test/accounts/account-folders.test.ts`, `test/accounts/account-links.test.ts`.

**Interfaces — Produces:**

- `interface LoginFolder { dir: string; main: boolean; accountUuid: string }`
- `listLoginFolders(homeDir?: string, env?: NodeJS.ProcessEnv): LoginFolder[]` — main first, then by folder name, one per account.
- `folderAccountUuid(dir: string, homeDir?: string): string | null` — a fresh read of the folder's identity.
- `keychainService(dir: string, homeDir?: string): string`
- `folderEnv(base: NodeJS.ProcessEnv, dir: string, homeDir?: string): NodeJS.ProcessEnv` — a copy, with the variable set or deleted.
- `accountDataDir(homeDir?: string): string` — `<home>/.claude/dashboard`.
- `SHARED_ITEMS: readonly string[]` — `settings.json`, `CLAUDE.md`, `agents`, `commands`, `hooks`, `plugins`, `skills`, `projects`, `session-analytics-log.md`.
- `sharesProjects(dir: string, homeDir?: string): boolean` — in `account-folders.ts`, so the routine wrapper has it too.
- `ensureLinks(dir: string, homeDir?: string): { ownItems: string[]; sharesProjects: boolean }`

- [ ] **Step 1: Failing tests, folders.** In a tmp home:
  - `~/.claude` with `~/.claude.json` naming account A, `~/.claude-b` naming B, `~/.claude-c` with no `oauthAccount`, a plain file `~/.claude-x`: exactly A
    (main) and B.
  - `CLAUDE_CONFIG_DIR` = `~/.claude-b`: A is still main.
  - `~/.claude` without a login and `CLAUDE_CONFIG_DIR` = an own folder outside the pattern, naming D: D is main. The same folder beside a signed-in
    `~/.claude`: A is main and D is a second account.
  - `~/.claude-a2` also naming A: one entry, the main folder. `~/.claude-b` and `~/.claude-a` both naming B, neither main: `~/.claude-a` wins.
  - No folder has a login: `[]`. A damaged identity file: that folder is skipped, the others stay.
  - `keychainService`: `~/.claude` gives `Claude Code-credentials`; for the path `/Users/x/.claude-account2` compute the expected suffix in the test from
    `node:crypto`, and also pin its literal 8 characters.
  - `folderEnv`: with `CLAUDE_CONFIG_DIR=/other` in the base, the main folder yields an environment **without the key** (`'CLAUDE_CONFIG_DIR' in env` is false)
    and folder B yields B's path. The base object is unchanged.
- [ ] **Step 2: Failing tests, links.** A missing item is linked; an item `~/.claude` lacks is skipped and not reported; a real `CLAUDE.md` stays byte-identical
  and is in `ownItems`; a link pointing somewhere else counts as own; `sharesProjects` is true for the main folder and for a link to `~/.claude/projects`, false
  for a real folder and for a missing one; `~/.claude/agents` being a link itself still counts as shared; a second run changes nothing; the main folder is never
  touched.
- [ ] **Step 3:** Run both suites, see them fail, implement, see them pass.
- [ ] **Step 4:** Commit `feat(accounts): find login folders and share the setup`.

### Task 3: The account list and the launch log

**Files:** Create `server/lib/account-store.ts`, `server/lib/account-launches.ts`, `test/accounts/account-store.test.ts`,
`test/accounts/account-launches.test.ts`; modify `shared/types.ts`.

**Interfaces — Consumes:** `listLoginFolders`, `accountDataDir`. **Produces:**

- In `shared/types.ts`: `type AccountColor = 'a1' | 'a2' | 'a3' | 'a4' | 'a5' | 'a6'`; `interface AccountPatch { name?: string | null; badge?: string | null;
  color?: AccountColor | null }` (`null` clears).
- File: `{ version: 1, defaultAccountUuid: string | null, accounts: { accountUuid, number, addedAtMs, name?, badge?, color? }[] }`.
- `interface KnownAccount { accountUuid: string; number: number; addedAtMs: number; name: string; badge: string; color: AccountColor; nameSet: boolean;
  badgeSet: boolean; folder: LoginFolder | null }`
- `knownAccounts(opts?): { accounts: KnownAccount[]; mainUuid: string | null; defaultUuid: string | null; editable: boolean }` — adds entries for new accounts;
  `defaultUuid` is the stored one, else `mainUuid`. `opts` carries `homeDir` and `nowMs` for tests, and `desktopUuids`, the accounts of the desktop store (Task
  4 passes them).
- `patchAccount(uuid, patch: AccountPatch): { ok: true } | { ok: false; error: string }`, `setDefaultAccount(uuid): same`.
- `interface LaunchRecord { sessionId: string; accountUuid: string; atMs: number; copyOf?: string }`
- `launchesOf(sessionId: string): readonly LaunchRecord[]` oldest first, `recordLaunch(rec: LaunchRecord): boolean`, `cancelLaunch(sessionId, atMs): void`,
  `canRecordLaunches(): boolean`.

- [ ] **Step 1: Failing tests, store.**
  - First run with folders A and B, times 1000: numbers 1 and 2, names "Account 1"/"Account 2", badges "1"/"2", colours `a1`/`a2`. A seventh account gets `a1`.
  - B's folder disappears: B stays, `folder: null`. A new account C then gets 3, not 2. `addedAtMs` of A and B is unchanged by later runs.
  - A desktop-only account from `desktopUuids` is listed with `folder: null`.
  - Patch rules: name trimmed, 1–24 characters, unique without regard to case (`name is taken`), badge 1–2 characters and may repeat, colour one of the six,
    `null` returns to the default. A name equal to another account's *default* name is taken too. Errors: `name must be 1 to 24 characters`, `name is taken`,
    `badge must be 1 or 2 characters`, `unknown colour`, `unknown account`.
  - `setDefaultAccount` on an account without a folder: `account is not signed in`.
  - Two processes, started together with `tsx`, each patch a different account 20 times: both last values are present and the file parses. A fresh read before
    an atomic rename is not enough for this; use an exclusive lock file beside it (wait up to 1 s, treat one older than 10 s as abandoned). The child script is
    written outside the repo, so it is `.mts`.
  - Review Focus 1: the file holds `{"version":1,`: it is byte-identical afterwards, `editable` is false, names are defaults, `patchAccount` returns `accounts
    cannot be edited here`. The same for a read-only `dashboard/` folder.
  - No folders and no desktop accounts: no file is created, `mainUuid` and `defaultUuid` are null.
- [ ] **Step 2: Failing tests, launch log.** Records come back in time order per session, with two sessions present; a damaged line is skipped; `cancelLaunch`
  appends `{ sessionId, atMs, failed: true }` and that one record is gone while an earlier one stays; the reader re-reads only when size or mtime moved;
  `recordLaunch` returns false in a read-only folder and does not throw.
- [ ] **Step 3:** Fail, implement, pass. The log is never trimmed: a line is about 150 bytes.
- [ ] **Step 4:** Commit `feat(accounts): keep names, the default and a launch log`.

### Task 4: Which account a session belongs to

**Files:** Create `server/lib/account-of.ts`, `test/accounts/account-of.test.ts`. Modify `server/lib/archived.ts`, `paths.ts` (`defaultClaudeRoots`),
`session-registry.ts`, `transcript.ts`, `scan.ts` (`sessionFromRef`, `scanSessions`), `scan-snapshot.ts`, `shared/types.ts` (`Session`), and the matching suites
`test/sessions/{archived,session-registry,scan,transcript}.test.ts`.

**Interfaces — Consumes:** `launchesOf`, `knownAccounts`. **Produces:**

- `interface AccountContext { launches(id: string): readonly LaunchRecord[]; desktopAccount(id: string): string | null; ownerOf(id: string): string | null;
  mainUuid: string | null; secondAddedAtMs: number | null }` and `accountContext(): AccountContext | null` (null when no account is known).
- `accountAt(ctx, rec: { sessionId: string; atMs: number; desktop: boolean; owner: string | null }): string | null`
- `currentAccount(ctx, s: { sessionId: string; lastRecordMs: number | null; desktop: boolean; owner: string | null }): string | null` — a launch record newer
  than the last record wins, whatever program wrote that record; otherwise `accountAt` of the last record.
- `ParsedTranscript.owner: string | null` — the last `session-owner` in the tail window, else the first in the head window. On 2026-12-22 all 179 transcripts of
  the last 7 days that had one had it in the first 16 KB, and none named two accounts.
- `Session.accountUuid?: string | null` — absent with fewer than two known accounts, null for Unknown.
- `desktopStoreIds()` also returns `accounts: ReadonlyMap<string, string>` (`cliSessionId` → first path segment, archived records included) and
  `desktopAccountUuids(): string[]`, which `knownAccounts` receives.

- [ ] **Step 1: Failing tests, one per D4 rule**, always with two accounts whose ids differ in every fixture:
  1. A launch record at 1000 for B, owner A: a record at 999 → A, at 1000 → B, at 2000 → B. A session moved twice (B at 1000, A at 2000): 1500 → B, 2500 → A. A
     `claude-desktop` record in a session with a launch record → the desktop store's account, not the owner's.
  2. A copy made at 1000 on B from a session owned by A: 500 → A, 1500 → B. A copy of a copy resolves through both. A copy whose `copyOf` points at itself ends
     in Unknown and does not hang.
  3. Owner only → owner. 4. Desktop store only → its account.
  5. No evidence and older than the second entry → main; newer → null; no second entry → main at any time.
  - `currentAccount`: launched on B at 2000, last record at 1500 → B.
- [ ] **Step 2: Failing tests, readers.** Two data folders `Claude` and `Claude-Second`, each with an own account segment: both sets of ids are found, and
  `defaultClaudeRoots` lists both folders and every login folder. The registry unites `sessions/` of all login folders; a login folder without `sessions/` adds
  nothing, and an unreadable main one still gives null. The verdict cache still opens an unchanged record once.
- [ ] **Step 3: Failing tests, owner and rows.** `ParsedTranscript.owner` on files longer than both windows together: named only in the head → that one; only in
  the tail → that one; A in the head and B in the tail → B; nowhere → null. `scanSessions` over two accounts gives each row its own `accountUuid`; with one
  known account the field is absent.
- [ ] **Step 4:** Implement. The scan stays free of these stores: `scan-snapshot.ts` builds the context once per poll and passes it in, as it does
  `archivedIds`. Correct the comments in `archived.ts:12,109` (`<accountUuid>/<organizationUuid>`).
- [ ] **Step 5:** Run the five suites and `test/guards/{import-cycles,transcript-walks}.test.ts`. Commit `feat(accounts): tell which account a session belongs
  to`.

### Task 5: Launch on an account

**Files:** Create `server/lib/launch-account.ts`, `test/spawn/launch-account.test.ts`. Modify `shared/types.ts` (`SpawnRequest`), `server/lib/spawn.ts`
(`parseSpawnRequest`, `SpawnInput`, `spawnEnv`, `launch`), `server/lib/plugin-trim.ts` (`inventoryFor`), `server/api.ts` (`serveSpawn`, `launchForDesktop`),
`server/index.ts` (links at boot), `test/spawn/{spawn,spawn-request,spawn-endpoint,plugin-trim}.test.ts`.

**Interfaces — Consumes:** Tasks 2–4. **Produces:**

- `SpawnRequest.account?: string`, `SpawnRequest.copy?: boolean`.
- `launchAccount(req: { account?: string; resumeId?: string }): { folder: LoginFolder | null } | { refuse: { status: number; error: string } }` — `folder: null`
  only when no account is known at all.
- `SpawnInput.folder?: LoginFolder | null`; `spawnEnv(config, oneShot, handOverId?, folder?)`.

- [ ] **Step 1: Failing tests, parsing.** `account` empty or not a string → 400 `bad account`; `account` with `surface: 'desktop'` and `resume` → 400 `account
  cannot be set on a hand-over`; `copy: true` without `resume` or without `account` → 400 `copy needs resume and account`; `copy` other than `true` is ignored.
- [ ] **Step 2: Failing tests, the D3 table.** Main A, second B, spawned environment read from the fake spawner. The server's own `CLAUDE_CONFIG_DIR` is unset
  in one pass and set to B's folder in the other; every expectation holds in both.

  | Request | Child |
  | - | - |
  | new, `account: B` | `CLAUDE_CONFIG_DIR` = B's folder |
  | new, `account: A` | key absent |
  | new, no account, default A / default B | key absent / B's folder |
  | reply, no account, session on B, default A | B's folder |
  | reply, no account, session on A, default B | key absent |
  | continue, `account: B`, session on A | B's folder, `--resume <id>`, same session id |
  | desktop launch, `account: B` | B's folder |

- [ ] **Step 3: Failing tests, refusals.** Each spawns nothing and records nothing: account not in the list → `unknown account`; known, without a folder →
  `account is not signed in`; the folder's identity now names C → `account folder holds another account`; a real `projects` folder → `account does not share its
  sessions`; a reply on an Unknown session → `unknown account`; an unwritable launch log refuses B with 409 `launches cannot be recorded` and still allows A.
  Not a refusal: with a damaged `accounts.json` and a writable log, `account: B` starts on B and a request without an account starts on A.
- [ ] **Step 4: Failing tests, records.** One line per launch, continue and desktop launch, with `atMs` equal to the entry's `startedAtMs`, written on the
  child's `spawn` event. A synchronous throw or an `error` event without `spawn` leaves none. A child that exits nonzero while still launching: its record is
  cancelled when the transcript is missing or its mtime is not past `atMs`, and kept when the transcript grew, because `claude -p` also exits nonzero on a
  limit. Review Focus 2: after `resetLaunches()` (a restart) a reply on the continued session still gets B's folder.
- [ ] **Step 5: Failing tests, neighbours.** `inventoryFor` caches per folder and project: two accounts in one project list twice, each in its own environment
  (it is not exported; test through `trimMap`). Two continue requests at once, for B and for C: one child, the second 409.
- [ ] **Step 6:** Implement. Account checks come after `resumeTarget`'s and before the launch. `ensureLinks` runs for every folder but the main one at boot
  (`server/index.ts`) and again before each launch. With no account known, nothing here changes the environment the child gets today.
- [ ] **Step 7:** Run `test/spawn/*.test.ts` and `test/guards/request-types.test.ts`. Commit `feat(spawn): start, reply and continue on a chosen account`.

### Task 6: Continue a copy

**Files:** Modify `server/lib/resume-target.ts`, `spawn.ts` (`buildSpawnArgs`, `launch`, the entry), `scan.ts` (`parsePsSessionIds`), `session-spend.ts`,
`server/api.ts`; `test/spawn/{spawn,spawn-endpoint,resume-target}.test.ts`, `test/sessions/{proc-probe,session-spend}.test.ts`.

**Interfaces — Consumes:** `launchAccount`, `recordLaunch`. **Produces:** `copyTarget(rid: string, status: Session['status']): same result as resumeTarget`;
`SpawnInput.copyFrom?: string`; `readSessionSpendAsync(mainPath, sinceMs?)`.

- [ ] **Step 1: Failing tests, arguments.** `copyFrom` gives `--resume <original> --fork-session --session-id <new> -n "Copy of <name>"`, where the name is the
  original's session name, else its project, line breaks and control characters replaced by spaces, cut to `NAME_CAP` in total. It is one argv element, so other
  characters (umlauts, quotes) stay. The prompt goes to stdin as today. The record is `{ sessionId: <new>, accountUuid: B, atMs, copyOf: <original> }`. A copy
  onto B runs with B's folder and one onto A without the key, each with the server's own `CLAUDE_CONFIG_DIR` unset and set to B's folder.
- [ ] **Step 2: Failing tests, checks.** Refused as in `resumeTarget`: unknown session, no working directory, folder gone, a pending question, plan or message.
  Allowed: a terminal session, and one the desktop app holds. Status `working` or `question` → 409 `session is still running`; `idle` and `incomplete` pass. The
  status comes from the server's own scan, not from the request. While a copy of the same original onto the same account is launching → 409 `already resuming`;
  onto another account it starts.
- [ ] **Step 3: Failing test, Review Focus 4.** `parsePsSessionIds` on a line with `--resume O --fork-session --session-id N` yields only N, in either order of
  the flags; without `--fork-session` both, as today.
- [ ] **Step 4: Failing test, original untouched.** After a copy launch with the fake spawner nothing has opened the original for writing: same bytes, same
  mtime.
- [ ] **Step 5: Failing test, spend.** A copy with two copied turns before `atMs` and one after shows only the later one in its Spent figure; other sessions are
  unchanged. The cut happens in `session-spend.ts`; `spend-tally.ts` is generated for the plugin and stays.
- [ ] **Step 6:** Implement. A copy keeps the original's trim file and permission mode as a reply does. Run the suites, commit `feat(spawn): continue a copy of
  a session the dashboard does not run`.

### Task 7: Limits per account

**Files:** Create `server/lib/account-usage.ts`, `test/usage/account-usage.test.ts`. Modify `usage.ts`, `usage-pace.ts`, `token-refresh.ts`, `account.ts`,
`hub-widgets.ts`, `server/api.ts` (`serveSessions`, `serveAccount`, `serveUsageProfile`), `test/usage/usage-cycle.test.ts`, `test/spawn/token-refresh.test.ts`,
`test/api/api-account.test.ts`.

**Interfaces — Consumes:** `knownAccounts`, `keychainService`, `folderEnv`. **Produces:**

- `usage.ts`: `createUsageCycle(source: { key: string | null; folder: LoginFolder | null; dir?: string }): UsageCycle` with `refreshNow(force?)`, `state():
  UsageState & { readAtMs: number | null }`. The existing exports stay and act on the default account's cycle, so their callers and tests keep working.
- `account-usage.ts`: `accountUsage(uuid: string): UsageState & { readAtMs: number | null }`, `defaultUsage(): UsageState`, `refreshAllAccounts(force?:
  boolean): void`.
- `readAccountProfile(homeDir?, folder?: LoginFolder)`.

- [ ] **Step 1: Failing tests.**
  - Two accounts whose fake readers return 10%/42% and 1%/0%: each state has its own numbers. B's reader says signed out: B is `signed-out`, A keeps its
    numbers. A hanging request on A does not delay B.
  - Each cycle asks for its own Keychain name and falls back to its own folder's `.credentials.json`. `CLAUDE_CREDENTIALS_JSON` is used by the main account
    only.
  - Renewal for B runs `claude` with B's folder and A's without the key. A's backoff does not hold B back, and B's renewal starts while A's is still running.
  - Pace: samples of A and B do not mix. Feed A 10→20% and B 1→1% over the same hour and expect different projections.
  - A reading past its `resetsAt` reports 0% for that window and keeps its `readAtMs`.
  - Default B: `/api/account` returns B's profile and numbers, and `usage` on `/api/sessions`, `/api/usage/profile` and the hub's usage widget describe B. A at
    100% does not appear in any of them. Default B signed out: the answer of an expired login today.
  - No account known: one cycle with today's sources, and every body in `test/api/api-account.test.ts` is unchanged.
- [ ] **Step 2:** Fail, implement, pass. Turn the module variables of `usage.ts` (`cached` … `cycleSeq`), `usage-pace.ts` (`store`, `forecastProfile`,
  `activeTimeSource`) and `token-refresh.ts` (`gate` and `inFlight`) into state per instance.
- [ ] **Step 3:** Commit `feat(usage): read each account's limits`.

### Task 8: Record history and tokens per account

**Files:** Modify `usage-history.ts`, `usage-ledger.ts`, `usage.ts`, `account-usage.ts`, `server/index.ts`, `server/api.ts` (rates and history read the default
account's folder), `scripts/rates-audit.ts`, `scripts/probe-usage-split.ts`, `.gitignore`; create `test/usage/account-recording.test.ts`; extend
`test/usage/{usage-ledger-io,usage-history}.test.ts`.

**Interfaces — Consumes:** `accountContext`, `accountAt`. **Produces:** `accountStateDir(uuid: string | null): string` → `<state folder>/accounts/<uuid>`, or
`accounts/unknown`; `takeOverUsageFiles(mainUuid: string): void`; `createRecorder(dir?: string)`; `recordLedgerTick({ …, owners? })`.

The state folder is the repo root by default, so `/accounts/` goes into `.gitignore` in this task.

- [ ] **Step 1: Failing tests, takeover.** `.usage-history.jsonl`, `.usage-profile.json` and `.usage-ledger.jsonl` move to `accounts/<main>/`; a second start
  with another main account moves nothing, even when an older server has written the files again; a missing file is fine; a crash between two moves finishes at
  the next start (keep a marker file in `accounts/` naming the account). With no account known, nothing moves.
- [ ] **Step 2: Failing tests, ledger split.** One tick over two sessions, one per account, with different token counts, plus a subagent file under B's session:
  A's and B's lines hold exactly their own tokens and the subagent's go to B, because subagent files carry no `session-owner` (0 of 640, 2026-12-22). Every
  known account gets a line each tick, also an empty one; `unknown` only when it has tokens. A session that moves from A to B between two of its records in one
  tick is split at the launch time. A copy created inside the tick adds nothing for its copied records and does not count the original's twice.
- [ ] **Step 3: Failing tests, cadence.** With two cycles in the same minute the transcripts are walked once. With A signed out the ledger is still written.
  Switching recording off resets every recorder, as today.
- [ ] **Step 4: Failing tests, history.** Samples of A and B land in their own files and profiles; `/api/usage/profile` follows the default. Alerts fire for the
  main account only (PR 2 changes that): B crossing the threshold sends nothing.
- [ ] **Step 5:** Fail, implement, pass. `ledger` reads `session-owner` lines as they pass and starts each file with the transcript's owner. Commit
  `feat(usage): record each account's history and tokens separately`.

### Task 9: Account routes and sign-in

**Files:** Create `server/lib/account-login.ts`, `test/accounts/account-login.test.ts`, `test/api/api-accounts.test.ts`. Modify `shared/types.ts`,
`server/api.ts`, `server/index.ts`, `test/guards/{write-paths,outbound}.test.ts`, `.claude/CLAUDE.md`, `docs/subsystems/remote-access.md` (gate-only writes).

**Interfaces — Produces**, in `shared/types.ts`:

- `interface AccountInfo { accountUuid: string; number: number; name: string; badge: string; color: AccountColor; nameSet: boolean; badgeSet: boolean; plan:
  string | null; signedIn: boolean; usage: UsageLimits | null; usageStatus: UsageStatus; readAtMs: number | null; ownItems: string[] }`
- `interface AccountSignIn { accountUuid: string | null; state: 'waiting' | 'done' | 'already' | 'changed' | 'unfinished'; name: string | null }`
- `interface AccountsResponse { accounts: AccountInfo[]; defaultAccountUuid: string | null; editable: boolean; machine: string; mac: boolean; signIn:
  AccountSignIn | null }` — `machine` is `os.hostname()` without a trailing `.local`, `mac` is true on macOS
- `interface AccountDefaultRequest { accountUuid: string }`, `interface AccountSignInRequest { accountUuid?: string }`

| Route | Does |
| - | - |
| `GET /api/accounts` | the response above; `signIn` keeps the last result until the next start |
| `POST /api/accounts/:uuid` (`AccountPatch`) | edit; 400 with the store's error |
| `POST /api/accounts/default` | set the default |
| `POST /api/accounts/sign-in` | a new folder, or the account's own folder when it has one; 409 `a sign-in is already open` |
| `POST /api/accounts/sign-in/cancel` | stop it |

- [ ] **Step 1: Failing tests, sign-in** with a fake spawner and a short poll interval: with `~/.claude-account2` and `-account4` present, `~/.claude-account3`
  is made and linked **before** the start; `claude auth login` gets that folder and no API-key variables; an identity appearing → `done`; the identity of a
  listed account → `already` with its name, the new folder is gone, and `~/.claude/projects` and its files are still there; signing in again on B's folder and
  getting C → `changed`; Cancel, the 10-minute limit and an early exit → `unfinished`, the folder is removed only when this sign-in made it, and only the child
  it started is stopped.
- [ ] **Step 2: Failing tests, routes.** All four POSTs go through `refuseWrite`; the body never contains a path or an e-mail address (the fixture identities
  hold an address; search the serialised answer for the home path and for `@`); with `SHOW_USAGE` off `usage` is null; no account → an empty list and
  `defaultAccountUuid: null`.
- [ ] **Step 3:** Implement; the handlers stay in `server/api.ts`, where the write guard test reads them. Add `account-login.ts` to both launch lists. Run the
  suites, the two guards and `test/api/api-write-trust.test.ts`. Commit `feat(accounts): list, edit and sign in accounts`.

### Task 10: Routines follow the default account

**Files:** Modify `scripts/gen-plugin-lib.ts` (add `server/lib/account-folders.ts` → `account-folders.mjs`), `plugin/lib/run-routine.mjs`,
`test/routines/run-routine.test.ts`, `test/guards/plugin-manifest.test.ts`; generate with `pnpm plugin:gen`.

**Interfaces — Consumes:** `listLoginFolders`, `folderAccountUuid`, `folderEnv`, `sharesProjects`, `accountDataDir`, and `defaultAccountUuid` of the file format
in Task 3.

- [ ] **Step 1: Failing tests**, with the suite's fake `claude` printing its environment: default B → `when:`, a script step and a claude step all get B's
  folder; default A, or no file → the key is absent even if the wrapper's own environment has it; default without a folder → every step ends `failed` with
  `account is not signed in` and nothing is launched; the folder now names C → `account folder holds another account`; a real or missing `projects` folder →
  `account does not share its sessions` (the wrapper creates no links; the server does); a damaged file → the main account.
- [ ] **Step 2:** Implement. The account is read once per run, after the lock. Run the suite and the guard. Commit `feat(routines): run on the default account`.

### Task 11: Badge

**Mock:** `frame.html#a-2-badge-0` — the tag before the session name (`.atag` with `<i>` holding the badge), colours per account.

**Files:** Create `client/src/lib/accounts.ts`, `client/src/hooks/useAccounts.ts`, `client/src/components/AccountTag.tsx`, `test/ui/accounts.test.ts`,
`test/sessions/account-tag-components.test.ts`. Modify `client/src/App.tsx`, `SessionsView.tsx`, `sessions/atoms.tsx` (`Title`), `client/src/styles.css`.

**Interfaces — Produces:** `useAccounts(): { data: AccountsResponse | null; reload(): void; … }` held by one provider in `App` so all views share a poll;
`accountTagOf(data, accountUuid: string | null | undefined): { badge: string; color: AccountColor | null; label: string } | null`.

- [ ] **Step 1: Failing tests.** No tag with one account, with no data, or when `accountUuid` is absent. Two accounts: the badge text, `aria-label` "Account
  Timify 2". Null → badge "?" and label "Unknown account". All five views render the tag before the name. The poll goes through `pollFetch` and
  `startVisiblePoll`, every 30 s.
- [ ] **Step 2:** Implement. Tokens `--a1` … `--a6` in the token block of all five themes, copying the four the mock defines and adding two; text on them is
  `var(--strip)` as in the mock and reaches 4.5:1 in every theme; add `test/guards/account-contrast.test.ts` for all six, in the way of
  `test/guards/daylight-contrast.test.ts`.
- [ ] **Step 3:** Run the suites and `pnpm typecheck`. Commit `feat(sessions): show which account a session runs on`.

### Task 12: Account in the start panel

**Mock:** `frame.html#n-2-badge-0` and `#n-4-badge-0`; click *Desktop* for the note. The panel stays exactly as it is today. The one addition is an *account*
field between *open in* and *project*, built like *project*: `.sp-field`, `.sp-label`, `.sp-select` around a native `select`. No new styles.

**Files:** Modify `client/src/components/SpawnPanel.tsx`, `client/src/hooks/useSpawn.ts` if it narrows the body, `test/spawn/spawn-panel-components.test.ts`.

- [ ] **Step 1: Failing tests.** Fewer than two known accounts: no field, and the body carries no `account`. Two or more: a dropdown with the default selected
  and options reading "Timify 1 · 5h 42% · week 41%", or "Timify 1 · limits unknown" without a reading; the body carries the picked uuid. Accounts without a
  login are not listed; with only the default signed in the dropdown has that one option. It is disabled while a launch is pending. *Desktop* selected: under
  the field, a `.sp-note` "Later turns use the account of the Claude window that opens it." Review Focus 3: default signed out, B signed in → an empty first
  option "Timify 1 is not signed in" is selected and *Launch* is disabled until another is picked. A 409 text appears in the panel's error line. Every other
  field keeps its place and its text.
- [ ] **Step 2:** Implement. Run the suite, commit `feat(spawn): pick the account when starting a session`.

### Task 13: Continue on another account

**Mock:** `frame.html#l-2-badge-0` and `#l-4-badge-0`, before and after the click — a wide primary button above *Chat*.

**Files:** Create `client/src/lib/continueOn.ts`, `client/src/components/ContinueOn.tsx`, `test/sessions/continue-on.test.ts`,
`test/sessions/continue-on-components.test.ts`. Modify the five views in `client/src/components/sessions/`, `ResumePanel.tsx`, `ChatDrawer.tsx`, `styles.css`.

**Interfaces — Produces:** `continueOffer(session, accounts: AccountsResponse | null, holds, spawnAvailable, nowMs): { copy: boolean; targets: AccountInfo[] } |
null` — `targets` best first, empty for "No other account has room".

- [ ] **Step 1: Failing tests, the rule.** Accounts A 100/40, B 1/0, C 30/80, D without a reading, default A.
  - Session on A with `rate_limit`: B, C, D. On B: C, D; its own account is never offered, also when its own limits read 1/0 (a spend limit).
  - C at 30/80 ranks behind an account at 50/50, because the fuller limit counts. Tie: the default first, then the lowest number.
  - Accounts at 100% in either window are left out. All out → `targets: []`. Review Focus 5: A at 100% whose reset time has passed is offered as 0%.
  - `apiError` null, or `server_error`: null, unless the session's account is unknown or has no login; then the offer appears although there was no limit stop.
  - Dashboard session that passes `resumeEligible` → `copy: false`. A `surface: 'local'` session (terminal or app), or a dashboard one the app holds
    (`desktopOwned`), `idle` or `incomplete` → `copy: true`. `working`, `question`, or anything held → null for both. `stopState` or `processLive` → null for a
    session the dashboard would continue; a copy ignores `processLive` (but not `stopState`), because the app's own process on a handed-over session sets it.
  - Fewer than two known accounts → null.
- [ ] **Step 2: Failing tests, the control.** "Continue on Timify 2", for a copy "Continue a copy on Timify 2"; with two or more targets a menu lists the rest
  with their limits; D reads "limits unknown"; without targets the text "No other account has room" stands in the button's place. The click sends `{ prompt:
  "Continue where you stopped.", resume, account }`, plus `copy: true` for a copy, does not toggle the card, and is disabled while pending, so two quick clicks
  send one request. A refusal shows as visible text. The same control stands in the chat's resume panel, and in the drawer for sessions that only allow a copy,
  where there is no resume panel. After a copy the drawer opens the new session.
- [ ] **Step 3:** Implement in all five views, beside `ChatButton`. A 24-character name must not overflow a 375 px card. Run the suites, commit `feat(sessions):
  continue on another account after a limit`.

### Task 14: Accounts card in Settings

**Mock:** `frame.html#s-2-badge-0`, `#s-4-badge-0` and `#s-2-badge-1` (Add account open), also at phone width.

**Files:** Create `client/src/components/settings/AccountsCard.tsx`, `test/settings/accounts-card-components.test.ts`; modify
`client/src/components/settings/SettingsView.tsx` (Shared tab, before *Push notifications*), `styles.css`.

- [ ] **Step 1: Failing tests.** Title "Accounts", subtitle "Claude logins on this Mac" (`mac` false: "Claude logins on this machine"). *New sessions run on*
  with "Also used by routines, backlog-manager and audit-manager", listing signed-in accounts only. Per account: colour button opening six swatches, name,
  badge, plan and "Limits read 4m ago". A field saves on blur and Enter, an emptied one returns to the default text, a refused one shows the server's text and
  keeps what was typed.
  - *Not signed in here* row with *Sign in*; a login reading `token-expired` or `signed-out` shows *Sign in again*.
  - Sign-in: the texts of the spec's D7 (table and bullets), word for word, with `machine` in step 1; *Cancel* while waiting; the messages for `already`,
    `changed` and `unfinished`; `done` puts the cursor in the new account's name field.
  - `ownItems: ['CLAUDE.md']` → "CLAUDE.md is this account's own copy. Changes to your main setup do not reach it."
  - Below the accounts, with two or more: "Connectors from claude.ai belong to one account. Connect them once on each." and "Sessions you move between accounts
    in a terminal are counted for the first account."
  - `editable: false` → "Accounts cannot be edited here." and disabled fields. One account: the card with that account and *Add account*.
- [ ] **Step 2:** Implement; the card polls every 2 s only while a sign-in is open. Run the suite and `test/settings/settings-view-shared.test.ts`. Commit
  `feat(settings): name accounts and add one`.

### Task 15: Docs and guards

**Files:** Finish `docs/subsystems/accounts.md`. Modify `docs/overview.md` (map), `docs/subsystems/{session-scan,spawn,spawn-resume,usage-limits,usage-ledger,
usage-forecast,settings,routine-runs,account-header,http-server}.md`, `docs/workflows/docker.md` (usage files), `.claude/CLAUDE.md` (generated modules list,
"any of the ten" → eleven), `server/index.ts` header (routes).

- [ ] **Step 1:** `accounts.md` explains folders, links, `accounts.json`, the launch log, the D4 order with its reasons, the per-account state folder and
  takeover, sign-in, and the known exception for sessions moved in a terminal. It cites no spec. Correct the path segments in `session-scan.md:40`.
- [ ] **Step 2:** Run every suite in `test/guards/`; if `guide-tools` fails, run that guide's `citations.mjs --fix` and `build.mjs`. Run `pnpm typecheck` and
  `pnpm build`. Commit `docs: describe accounts`.

### Task 16: Look at it, and try it for real

- [ ] **Step 1:** Run `/ui-verify` against `frame.html` sections `a`, `n`, `l` and `s` with fixture data for 2 and 4 accounts, at desktop and 375 px, in all
  five themes. Also check the states the mock does not draw: *Continue a copy on …*, "No other account has room", "limits unknown", *Sign in again*, *Not signed
  in here*, and the sign-in messages. Fix what differs.
- [ ] **Step 2:** `pnpm test:visual`: with the one-account fixture no baseline changes. A changed baseline is a defect, not a reason to update it.
- [ ] **Step 3: By hand, on this Mac,** with the worktree's server on ports 4273/5273 and `DASHBOARD_STATE_DIR` set to a scratch folder, so the running
  dashboard's usage files are not taken over. The account data in `~/.claude/dashboard/` is real and shared; that is intended.
  - Start a haiku session on account 2: the row shows its badge and the transcript's `session-owner` names account 2. Reply to it: still account 2.
  - Set the default to account 2: `/api/account` reports account 2, a backlog-manager launch and a routine run there. Set it back.
  - Continue a copy of an idle desktop session; the original's checksum is unchanged.
  - Continue a session that really hit a limit, if one exists. Otherwise it goes on the PR's *Unproven* list.
- [ ] **Step 4:** Stop only the processes started here, by pid. The PR body lists what was not seen, says that routines follow the setting only after `pnpm
  plugin:sync`, and that today's usage files move into `accounts/<uuid>/` on first start.

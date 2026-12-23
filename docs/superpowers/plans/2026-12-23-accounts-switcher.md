# Accounts, PR 3: header switcher and session filter — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (recommended here) or superpowers:subagent-driven-development to implement this
> plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** With two or more accounts, the header shows every account's limits, and picking one filters Sessions and its counts to that account.

**Architecture:** The pick is one browser-stored value held by `AccountsProvider`. `SessionsView` sends it as `?account=` and the server applies it before its row
limit, as it does the project filter. A new `AccountSwitcher` takes the header chip's place from two accounts on; `HeaderAccount` stays for one account.

**Tech Stack:** Node + TypeScript through `tsx`; Vite + React; node-assert tests with the happy-dom harness; Playwright shots.

**Spec:** [`2026-12-22-accounts-design.md`](../specs/2026-12-22-accounts-design.md), D1, D5 and D6. Its three PRs are built in the order 1, 3, 2: per-account
Usage screens are **not** in this plan.

**Mockup:** [`frame.html`](../specs/2026-12-22-accounts-mockups/frame.html). Copy `client/dist/assets/index-*.css` beside it as `app.css` (do not commit it),
serve the folder over HTTP and open `frame.html#a-2-badge-1` (list open), `#a-2-badge-0` (closed), `#a-4-badge-1` (four accounts), each at 1280 and 375.

**How this plan is written:** it states behaviour, signatures, exact values and test cases, never function bodies. This overrides the `writing-plans` template.
If an approach does not fit the code you find, choose better and say so in the commit. Sizes are not budgets.

## Global Constraints

- With fewer than two known accounts nothing changes: same chip, same requests, same visual baselines. The Settings card is untouched.
- `/api/account` and every other caller of `/api/sessions` (hub widgets, Git Sync, backlog-manager) behave as today. Only `SessionsView` sends `account`.
- The client sends an `accountUuid`, never a path. *Unknown* sessions show only under *All accounts*.
- Existing CSS class names stay. Colours are theme tokens. No `title` attributes: the header is read on a phone.
- ESM, `.js` suffix on server imports, `import type` across the boundary. Comments and docs wrap at 160.
- Run only the suites a task touches: `pnpm exec tsx` on the suite the way `test/run-all.ts` does. CI runs the full suite.

## Deviations from the mockup

- The scope line reads `Applies to Sessions. Usage shows <default account's name> for now.` The mock's "Sessions and Usage" is not true until PR 2.
- Clicking the picked row again keeps it picked; *All accounts* is the way back.
- An amber pip and one sentence say when the account in focus needs a sign-in. The mock draws only healthy accounts.

## Review Focus

1. **The picked account's sessions are all older than the newest few rows** (7 of the newest 50 on the maintainer's machine, 2026-12-23): they must still show.
   Task 1.
2. **A stored pick this machine does not know** (another machine's dashboard on the same address, a list down to one account): all sessions, chip says *All
   accounts*. Tasks 1 and 2.
3. **A picked account with no recent sessions:** the board says which account is empty and offers the way back, not "No recent sessions". Task 4.
4. **A reading older than its window's reset:** counts as 0%, in the chip, the rows and the gauges alike. Tasks 2 and 3.
5. **`SHOW_USAGE=false`, or an account never read:** the switcher still filters; no meters, no "NaN%". Task 3.

---

### Task 1: `?account=` on `GET /api/sessions`

**Files:** Modify `server/lib/scan.ts`, `server/lib/scan-snapshot.ts`, `server/api.ts`. Test: `test/sessions/scan.test.ts`, `test/sessions/scan-snapshot.test.ts`,
`test/settings/settings.test.ts`.

**Interfaces — produces:**
- `ScanOptions.account?: string | null` — read only together with `accountOf`; without that reader it filters nothing.
- `interface ScanFilter { projects?: ReadonlySet<string> | null; account?: string | null }` and `scanSnapshot(config: Config, filter?: ScanFilter)`, replacing
  the bare `projects` argument.
- `accountParam(params?: URLSearchParams): string | null` beside `projectParams`: the first non-empty `account`.

**Behaviour:** the account is known only from the parsed tail (`accountEvidence`), so `scanCandidates` asks it per lookback ref, newest first, after the cheaper
project test, and stops at the pool's size. The poll must not parse those tails in one turn: `warmPoll` first runs `warmTranscripts` over the whole lookback when
an account filter is on, and task folds only for the resulting candidates. `scanSnapshot` drops an account that `machineAccounts()` does not list. `projects`
in the answer stays lookback-wide.

- [ ] **Step 1: Failing tests.**
  - `scan.test.ts`, cap 2, newest first `A1 A2 A3 A4 A5 B1 B2 B3` with owners A and B: `account: 'B'` → `['B1','B2']`; no `account` → `['A1','A2']`;
    `account: 'B'` without `accountOf` → `['A1','A2']`; a row whose reader answers null is in neither `'A'` nor `'B'`; `account: 'B'` with
    `projects: {beta}` → only rows matching both; `projects` in the answer lists every project in each case.
  - `scan-snapshot.test.ts`, two login folders as in the existing two-account case: `{ account: B }` serves only B's row; an unknown uuid serves both; with one
    login folder `{ account: A }` serves both and no row has `accountUuid`. Over HTTP, `?account=<B>` serves B's row alone.
  - Same suite, the warm (#721): after `resetOriginCache` and `resetTranscriptMemo`, a poll for B whose rows are older than A's whole pool ends with
    `warmScans === scans`.
  - `settings.test.ts`: `accountParam` of `account=x` → `'x'`; of `account=`, no param, undefined → null.
- [ ] **Step 2: Run them; they fail** on the missing filter.
- [ ] **Step 3: Implement.** Update the doc comments of `ScanOptions`, `scanCandidates` and `warmPoll`.
- [ ] **Step 4: Run the three suites plus `transcript-warm` and `listing-warm`; they pass.**
- [ ] **Step 5: Commit** `feat(accounts): filter the sessions poll by account`.

### Task 2: The pick, and what the client reads from it

**Files:** Modify `client/src/lib/accounts.ts`, `client/src/hooks/useAccounts.ts`, `client/src/hooks/useSessions.ts`, `client/src/lib/settings.ts`,
`client/src/hooks/useSettings.tsx`. Test: `test/ui/accounts.test.ts`, `test/sessions/session-hooks.test.ts`, `test/settings/client-settings.test.ts`.

**Interfaces — produces:**
- `AccountsState` gains `picked: string | null` (as stored, unchecked) and `pick(accountUuid: string | null): void`. Stored through `usePersistedState` under
  `dashboard.account`, added to `OWNED_KEYS`. Outside the provider: null and a no-op.
- In `lib/accounts.ts`:
  - `severalAccounts(data): boolean` — two or more listed.
  - `pickedAccount(data: AccountsResponse | null, picked: string | null): AccountInfo | null` — null for no data, fewer than two accounts, or an unlisted uuid.
  - `filterAccount(data, picked): string | null` — what to ask the server for: the stored string while `data` is null (so the first board is already filtered),
    then `pickedAccount(...)?.accountUuid ?? null`. A stored non-string is null.
  - `currentUsage(a: AccountInfo, nowMs): UsageLimits | null` — a window past its reset becomes `utilization: 0, resetsAt: null` with no pace fields; the other
    is untouched. `limitsOf` uses the same rule.
  - `fullestLimits(accounts, nowMs): AccountLimits | null` — the highest of each window over the accounts that have a reading.
  - `accountLine(a, usageShown: boolean, nowMs: number): string` — `Not signed in here`; `Signed out`; `Token expired`; else plan and reading joined by ` · `:
    `Team · read 4m ago` (`readAtMs = nowMs - 240_000`), `Team · limits not read yet`, and only `Team` when `usageShown` is false. No leading ` · ` without a plan.
- `scanQuery(s, limit?, projects?, account?: string | null)` appends `&account=<encoded>` last; `useSessions` options gain `account?: string | null`.

- [ ] **Step 1: Failing tests**, one per rule above with exact values. Also: `pick('acct-2')` is seen by a second consumer and written to `localStorage`; a
  remount reads it back; `resetPersisted(OWNED_KEYS)` clears it; `fullestLimits` of 5h 42/1 and week 3/41 is `{fiveHour: 42, week: 41}`, of an expired 100 and a
  live 12 is 12, of accounts without readings null; changing `account` in `useSessions` polls again at once.
- [ ] **Step 2: Run; fail. Step 3: Implement. Step 4: Run; pass.**
- [ ] **Step 5: Commit** `feat(accounts): keep the picked account per browser`.

### Task 3: The header switcher

**Mock:** `frame.html#a-2-badge-1`, `#a-2-badge-0`, `#a-4-badge-1`, at 1280 and 375 (`chip()`, and the `.alist .arow .mm .avs .scope .gsep` rules).

**Files:** Create `client/src/components/AccountSwitcher.tsx` and `client/src/components/AccountGauges.tsx` (`UsageBar` and `TimeStrip` moved out of
`HeaderAccount.tsx` unchanged, and the chip's meters as `ChipMeters`). Modify `HeaderAccount.tsx`, `App.tsx`, `styles.css`. Test: create
`test/ui/account-switcher-components.test.ts`; `test/ui/header-account-components.test.ts` must pass unedited.

**Interfaces — consumes** Task 2. **Produces** `AccountSwitcher({ data, narrow, onGo }: { data: AccountsResponse; narrow: boolean; onGo: (s: Section) => void })`,
drawn by `App` in the chip's slot when `severalAccounts(data)`, otherwise `HeaderAccount`.

**Behaviour**
- Chip, *All*: one overlapping avatar per account (`.avs`), on a phone a single avatar holding the number of accounts; `All accounts`; meters from
  `fullestLimits`. Picked: the account's badge on its colour, its name, its own meters. A missing window draws no meter.
- `aria-label`: `Account, All accounts` or `Account, <name>`; with the pip, `, <accountLine>` is appended.
- Popover (`role="dialog"`, `aria-label="Accounts"`): row *All accounts* / `Chip shows the fullest`, then one row per account in list order with badge, name,
  `accountLine`, both mini meters and a tick. Rows are buttons with `aria-pressed`. A pick keeps the popover open and draws that account's two `UsageBar`s from
  `currentUsage` below a rule. Then the footer, *Usage detail* and *Settings*, as today.
- Pip and sentence: for the picked account, or with *All* the default one, in one of three states. The sentences:
  - no folder here (`signedIn` false): `<name> has no login here. Sign in under Settings › Shared › Accounts.`
  - `signed-out`: `<name> is signed out. Sign in again under Settings › Shared › Accounts.`
  - `token-expired`: `<name>'s token expired. The dashboard renews it on one of the next polls.`
- `Escape` and an outside press close it (`useDismiss`).

- [ ] **Step 1: Failing component tests:** *All* chip with 5h 42/1, week 3/41 → meters `5H42%`, `WK41%`, two avatars (the maxima sit on different accounts); `narrow` → one avatar reading `2`; the
  rows' names, lines, percentages and `aria-pressed`; no *Unknown* row; picking the second row → chip name, meters `5H1%` `WK41%`, gauges and storage change, popover still open; *All* undoes it;
  a stored unknown uuid → *All accounts*; an expired reading shows 0% in all three places; `usageShown: false` and `usage: null` → no meters, rows still pick;
  each of the three states on the default account → pip, sentence and `aria-label` suffix under *All*, gone when a healthy account is picked, and there again
  for a picked account in that state; footer goes to `usage` and `settings`. In `App`: one account draws
  `HeaderAccount`, two draw the switcher.
- [ ] **Step 2: Run; fail. Step 3: Implement**, styles from the mock under the app's own tokens. **Step 4: Run both header suites and `test/guards/`; pass.** Moving
  code a guide quotes trips `guide-tools.test.ts`; the fix is in `.claude/CLAUDE.md` §Where things go.
- [ ] **Step 5: Commit** `feat(accounts): switch accounts from the header`.

### Task 4: Sessions follow the pick

**Mock:** `frame.html#a-2-badge-0`, pick an account in the open list. The empty state is not drawn: build it from today's `EmptyState`.

**Files:** Modify `client/src/components/SessionsView.tsx`, `client/src/components/sessions/EmptyState.tsx`, `client/src/lib/accounts.ts`. Test:
`test/sessions/sessions-view-components.test.ts`.

**Interfaces — produces:** `onAccount(rows: Session[], accountUuid: string | null): Session[]` — all rows for null; keeps a row without the field; drops other
accounts and null. `EmptyState` gains `account?: { name: string; onShowAll: () => void }`.

**Behaviour:** `SessionsView` passes `filterAccount(...)` to `useSessions` and runs `onAccount`, given `pickedAccount(...)?.accountUuid ?? null`, before `applyView` and `describeEmpty`, which covers the poll
still in flight. The Board card's counts come from the filtered answer, so for the one poll in flight they are still the old ones. With an account picked and nothing hidden by a facet, the empty state reads
`No recent sessions on <name> in the lookback window.` with a button `Show all accounts`. Phantom launches show whatever is picked, as with the project filter.

- [ ] **Step 1: Failing tests:** with a pick, the poll URL ends `&account=acct-2` and only its cards and its count draw; before the new answer lands the other account's rows
  are already gone; clearing the pick polls without it; one account and a stored pick → no `account=` once the list is known, all rows drawn;
  two accounts and an unlisted stored uuid → all rows drawn, before the list is known and after; the empty state's
  text and its button, which clears the pick; a status filter that hides the rows still says so.
- [ ] **Step 2: Run; fail. Step 3: Implement. Step 4: Run it with `filter-sort` and `session-cards-components`; pass.**
- [ ] **Step 5: Commit** `feat(accounts): show one account's sessions`.

### Task 5: Shots and docs

**Files:** `test/visual/views.spec.ts` (and `EXPECTED_SHOTS`), `test/visual/layout.spec.ts`, their baselines; `docs/subsystems/account-header.md`, `accounts.md`,
`session-scan.md`, `sessions.md`, `settings.md`, `view-persistence.md`, `push-notify.md`, `visual-tests.md`; the spec's *Delivery* and the last
paragraph of D6 (order 1, 3, 2).

- [ ] **Step 1:** Add three `twoAccounts` shots, viewport not full page: list open at 1280 and at 375, and at 1280 with the second account picked. Add the open
  list to the overflow and contrast checks. `EXPECTED_SHOTS` becomes 109.
- [ ] **Step 2:** `pnpm build`, then `pnpm test:visual`. Only shots with several accounts may differ; look at each, then update those baselines alone.
- [ ] **Step 3:** Update the docs: the switcher and its states, `?account=` and its warm, `dashboard.account`, and that browser notifications follow the pick
  as they follow the project filter. Run `test/guards/`; fix quoted guide code the way `.claude/CLAUDE.md` says.
- [ ] **Step 4: Commit** `docs(accounts): describe the switcher`.

### Task 6: Check it on screen

- [ ] **Step 1:** Run `/ui-verify` against the mock URLs above at 1280 and 375.
- [ ] **Step 2:** Run the branch against this machine's two real accounts on ports 4273/5273. Compare each account's rows with an unfiltered 50-row answer, and
  time the first and the second filtered poll after a restart.
- [ ] **Step 3:** `pnpm typecheck` and `pnpm build` are clean. Fix what the checks found, then open the PR.

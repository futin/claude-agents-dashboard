# Accounts, PR 2: usage per account — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (recommended here) or superpowers:subagent-driven-development to implement this
> plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Usage section follows the account picked in the header, *All accounts* compares them, and limit alerts work for every account.

**Architecture:** Limits, history, profile and ledger are already recorded per account (`server/lib/account-usage.ts`). The three usage routes learn an
`?account=` parameter, one new read-only route sums the ledgers of the last 7 days, and the alert detector drops its main-login gate and keys its records by
account. `UsageView` picks between today's page, one account's page and the comparison, from the pick `AccountsProvider` already holds.

**Tech Stack:** Node + TypeScript through `tsx`; Vite + React; node-assert tests with the happy-dom harness; Playwright shots.

**Spec:** [`2026-12-22-accounts-design.md`](../specs/2026-12-22-accounts-design.md): *Delivery* item 2, D5, the Usage row of D6, *Checks that must exist*.
The spec's PRs are built in the order 1, 3, 2, so this is the last one and builds on the header switcher.

**Mockup:** [`frame.html`](../specs/2026-12-22-accounts-mockups/frame.html). Copy `client/dist/assets/index-*.css` beside it as `app.css` (do not commit it),
serve the folder over HTTP and open `frame.html#u-2-badge-0` (two accounts) and `#u-4-badge-0` (four), at 1280 and 375. Click a row for one account's page.

**How this plan is written:** it states behaviour, signatures, exact values and test cases, never function bodies. This overrides the `writing-plans` template.
If an approach does not fit the code you find, choose better and say so in the commit. Sizes are not budgets.

## Global Constraints

- With fewer than two known accounts nothing changes: same page, same requests (no `account`), same visual baselines, same push text.
- `usage` on `/api/sessions`, `/api/account`, `/api/usage/profile` without `account`, and the usage part of `/api/hub/widgets` stay the default account's.
- No accounts endpoint carries a folder path or an e-mail address, except `AccountResponse.profile.email`. The client sends an `accountUuid`, never a path.
- *Unknown* cannot be picked. A pick this machine does not list counts as *All accounts*. A pick never decides where a new session runs.
- No percentage that combines accounts, anywhere on the Usage pages.
- Existing CSS class names stay. Colours are theme tokens. No `title` attributes. Text scales with `--font-scale`.
- ESM, `.js` suffix on server imports, `import type` across the boundary, `shared/types.ts` first. No new dependency. Comments and docs wrap at 160.
- Run only the suites a task touches: `pnpm exec tsx test/run-some.ts <files>`. CI runs the full suite.

## Deviations from the mockup

- One account's Forecast keeps today's five figures and sheets; the mock sketches three. The spec asks for "today's Forecast".
- The mock draws no page for Token value or History under *All accounts*; the spec says they ask for an account. They show the same rows as *Pick
  an account*.
- A row whose account needs a sign-in, or was never read, has no gauges and says why. The mock draws only healthy accounts.
- The wordings for a used-up week and for limits that were not read are not drawn; they are in Task 5's table.
- *Unknown* is in the token split only when it has tokens; a "0" would name something the reader cannot act on.
- The gauges use the header's own level classes, so 90% and more is red. The mock's stylesheet stops at amber.

## Review Focus

1. **An account id the server does not list** (removed while the page is open): 404 and "could not be read", never the default account's numbers. Task 1.
2. **Two accounts at 100% at once, then both reset:** two *reached* and two *reset* pushes, each naming its account; neither deletes the other's record. Task 3.
3. **The upgrade happens while a window is recorded as reached under its e-mail:** no second *reached*, and the *reset* still arrives. Task 3.
4. **Switching from account A to B while A's answer is still on its way:** A's numbers never appear under B's name. Task 4.
5. **Recorded for less than 7 days, recording off, or no tokens at all:** a sentence says so; no empty bar, no "NaN". Tasks 2 and 5.

---

### Task 1: The usage routes answer for one account

**Files:** Modify `server/lib/account-usage.ts`, `server/api.ts`, `server/index.ts`. Test: `test/usage/account-usage.test.ts`,
`test/usage/account-recording.test.ts`.

**Interfaces — produces:**
- `accountProfile(uuid: string): ProfileState` — the account's cycle, or its saved profile when no folder holds it. `defaultProfile()` goes through it.
- `servedUsageDir(uuid?: string | null): string | undefined` — with an id, that account's folder, after the same hand-over; without, as today.
- `serveUsageProfile(config: Config, res: ServerResponse, account?: string | null)`. `serveUsageRates` and `serveUsageHistory` keep their `dir` parameter;
  `server/index.ts` passes `servedUsageDir(account)`.
- `usageAccountParam(params: URLSearchParams): { ok: true; account: string | null } | { ok: false }` in `server/api.ts`: absent or empty is `null`; an id
  `machineAccounts()` does not list is not ok. `server/index.ts` answers that with 404 `{ error: 'unknown account' }`, in one place for the three routes.

**Behaviour:** the weekly reading behind an account's walk is `accountUsage(uuid)`'s, and only with `config.showUsage`. An account without a login still
serves what was recorded for it.

- [ ] **Step 1: Failing tests,** on the bed's accounts A (default) and B with different readings and files, over HTTP:
  - `/api/usage/profile?account=<B>` holds B's cells and B's walk; without `account` and with `account=` it holds A's.
  - `/api/usage/history?account=<B>` and `/rates?account=<B>` hold B's samples; without, A's.
  - an unlisted uuid and `account=../x` → 404 `{ error: 'unknown account' }` on all three.
  - B signed out: its history and learned cells are still served, with no walk.
  - `SHOW_USAGE=false`: `?account=<B>` answers, with no walk and no login read.
- [ ] **Step 2: Run them; they fail** because the parameter is ignored.
- [ ] **Step 3: Implement.** Update the doc comments and the endpoint list in the header of `server/index.ts`.
- [ ] **Step 4: Run the two suites plus `test/api/api-usage-rates.test.ts` and `test/api/api-usage-history.test.ts`; they pass.**
- [ ] **Step 5: Commit** `feat(accounts): serve the usage pages for one account`.

### Task 2: Tokens of the last 7 days by account

**Files:** Modify `shared/types.ts`, `server/lib/account-usage.ts`, `server/api.ts`, `server/index.ts`. Test: `test/usage/account-tokens.test.ts` (new).

**Interfaces — produces:**
- `interface AccountTokensResponse { recording: boolean; sinceT: number; nowT: number; fromT: number | null; accounts: { accountUuid: string;
  tokens: number }[]; unknown: number; error?: true }`. `fromT` is when recording provably began, if later than `sinceT`; else null.
- `accountTokens(nowMs: number): Omit<AccountTokensResponse, 'recording' | 'error'>` and `serveAccountTokens(res, nowMs?)` for `GET /api/usage/accounts`.

**Behaviour:** the sum of `rawTokens` over `readLedgerSince(nowMs - 7 days, dir)` for every listed account, in list order, and for `accountStateDir(null)`.
A line reaching back past the cutoff counts whole. `fromT` is the earliest `ledgerStartMs` over the ledgers that have lines; null as soon as one of them cannot
prove its start. The hand-over of the one-account files runs first. Recorded tokens are served with recording off too. Fails open to zeros with `error: true`.

- [ ] **Step 1: Failing tests:** two ledgers and the unknown one with three different sums → each its own, in list order; a line older than 7 days is left out;
  a listed account without a
  ledger is 0; `fromT` with a ledger begun 2 days ago → that instant, begun 9 days ago → null, one of two rotated → null; recording off →
  `recording: false` with the sums kept; the body has no `/`-path and no `@`.
- [ ] **Step 2: Run; fails** on the missing route.
- [ ] **Step 3: Implement.** Time the route on this machine's real ledgers (read-only copies); above 200 ms, say so in the commit.
- [ ] **Step 4: Run; passes. Step 5: Commit** `feat(accounts): add up each account's tokens of the last 7 days`.

### Task 3: Limit alerts for every account

**Files:** Modify `server/lib/usage-alerts.ts`, `server/lib/usage.ts`. Test: `test/usage/usage-alerts.test.ts`, `test/usage/account-recording.test.ts`.

**Interfaces — produces:**
- In `usage-alerts.ts`, `UsageReading.account` is the `accountUuid`, or the e-mail where no login folder is known. `UsageReading.was?: string` is the e-mail an
  older record of the
  same account is filed under.
- `usageAlertCopy(kind, { resetsAt, extraUsage, now, account? })`: with `account`, the title is `<account>: 5-hour limit reached` / `<account>: 5-hour limit
  reset`. The body never changes.

**Behaviour:** `usage.ts` reports every login's fetch. A reading touches its own record only; the rule that an account switch deletes the others goes, since
`RESET_STALE_MS` already retires a reset that is found late. A record under `was` is moved to the new key once, and the old key removed. The name comes from
`knownAccounts` and is passed only when it lists two or more. An account the user has not named reads *Account 2*. A login whose identity file cannot be read
stays "not a
reading", as today. An older server running beside this one still rebuilds the shared file from its e-mail key, so until it is restarted a hit can be pushed
twice;
say so in `push-delivery.md`.

- [ ] **Step 1: Failing tests.**
  - Pure: A at 100, then B at 100 → two *reached*, both records kept; A resets → *reset* for A, B's record untouched; B resets → *reset* for B. Replaces
    *account switch deletes the
    pending record*. A returning after 61 minutes past its reset → no push, record retired.
  - Pure: a record under the e-mail with `pushed: true`, then a reading `{ account: uuid, was: email }` at 100 of the same window → no push, one record under
    the uuid; after its reset → *reset*.
  - Copy: with and without `account`, all four titles; the body the same in both.
  - Shell, two accounts: B's push names B; one account: title as today; no folder known: keyed by e-mail as today. The ledger file has no e-mail once a folder
    is known.
  - Recording bed: a fetch of B reaches the detector with B's folder. Replaces *the limit alerts watch the main account only*.
- [ ] **Step 2: Run; they fail. Step 3: Implement,** with `test/guards/import-cycles.test.ts` green.
- [ ] **Step 4: Run; they pass. Step 5: Commit** `feat(accounts): alert on every account's limit and name it`.

### Task 4: One account's Usage pages

**Mock:** `frame.html#u-2-badge-0`, then click the first row (an account with a forecast) and the second (a new one).

**Files:** Modify `client/src/hooks/{useUsageProfile,useUsageRates,useUsageHistory,useAccounts}.ts`, `client/src/components/usage/{UsageView,UsageProfile,
UsageRates,UsageHistory}.tsx`, `client/src/lib/{usageBody,walkChart}.ts`, `client/src/components/AccountSwitcher.tsx`. Test: `test/usage/usage-hooks.test.ts`,
`test/usage/usage-profile-components.test.ts`,
`test/usage/usage-view-components.test.ts` (new), `test/ui/account-switcher-components.test.ts`.

**Interfaces — produces:**
- `useUsageProfile(account?: string | null)`, `useUsageRates(account?)`, `useUsageHistory(days, account?)`; the three views take `account?: AccountInfo`.
- In `usageBody.ts`: `usageUrl(path: string, account?: string | null, query?: Record<string, string>): string`, which adds `account` only when set.
- `AccountsState.asked: boolean` — the first read of the list has settled, good or not. True outside the provider, where no read will come.

**Behaviour:**
- Until `asked`, only the band shows. A list that could not be read gives today's page, as does a machine where `switchable` is false.
- *All accounts* with a switcher shows today's page until Task 5 replaces it.
- The switcher's note is always `Applies to Sessions and Usage.`
- Picked: the views are keyed by `accountUuid`, so another account starts empty and a failed read has nothing of the old one to keep. Title `Usage · <tab> ·
  <name>`. The Forecast's sub line is `Only this
  account's sessions and limits`; Token value and History keep theirs. `signInNote(account)` stands above the page when it has one.
- A picked account whose weekly limit is read but has no walk for reason `no-rate` and no trusted hour shows, in the walk's sheet, **Not enough history yet**
  and `The forecast starts once this account has been recorded for a while. Its limits above are live.` Every other absent walk keeps today's text.

- [ ] **Step 1: Failing tests.** Hooks: the url with and without an account; a late answer for A after the switch to B is not applied. View: one account →
  today's title and a request without `account`; picked → title and `?account=`; A shown, then B picked and B's read fails or answers 404 → *could not be read*
  and nothing of A's; list unread → no usage request yet; list
  failed → today's page; the sign-in note; the switcher's note; the new-account text, and today's text with recording off.
- [ ] **Step 2: Run; they fail. Step 3: Implement. Step 4: Run; they pass.**
- [ ] **Step 5: Commit** `feat(accounts): show one account's forecast, token value and history`.

### Task 5: All accounts side by side

**Mock:** `frame.html#u-2-badge-0` and `#u-4-badge-0`, 1280 and 375; its styles are lines 36 to 45 of the file.

**Files:** Create `client/src/components/usage/UsageAccounts.tsx`, `client/src/lib/usageAccounts.ts`, `client/src/hooks/useUsageByAccount.ts`. Modify
`UsageView.tsx`, `client/src/styles.css`. Test: `test/usage/usage-accounts.test.ts`, `test/usage/usage-accounts-components.test.ts` (both new).

**Interfaces — produces:**
- `forecastOf(a: AccountInfo, usageShown: boolean, nowMs: number): { head: string; sub: string; out: boolean }`
- `tokenShare(t: AccountTokensResponse, accounts: readonly AccountInfo[]): { key: string; name: string; account: AccountInfo | null; tokens: number;
  pct: number }[]`
- `useUsageByAccount(): { tokens: AccountTokensResponse | null; loading: boolean; error: boolean }`, one fetch per mount.

**Behaviour, Forecast:** band sub `Each account has its own limits and its own reset times`. Sheet *Limits by account*, sub `Pick one for its full forecast`,
one `button.urow` per listed account: avatar, name, `accountLine`; gauges *5-hour* and *Week*; the weekly forecast. A click calls `pick(accountUuid)`.

`forecastOf` reads `currentUsage(a).sevenDay`, where a passed reset stands at 0% with no reset time. The first row that fits wins. `<time>` and `<reset>` are
`formatResetTime`'s, in the reader's own clock: `Sat 3:00pm`, or `3:00pm` today.

| Weekly reading | `head` | `sub` | red |
| - | - | - | - |
| none, or usage off | `No forecast` | `limits not read` | no |
| at 100% | `Used up` | `until the <reset> reset`; `until it resets` with no reset time | yes |
| `paceView` says `wall` | `Runs out <time>` | `before the <reset> reset` | yes |
| `paceView` says `lasts` | `Lasts to the reset` | `<reset>` | no |
| anything else: no pace yet, or no reset time | `No forecast yet` | `still learning this account` | no |

Second sheet *Tokens on this machine, last 7 days*, sub `Counted from session transcripts, so claude.ai use is not included`: the bar `.share`, one segment per
account in its own colour and *Unknown* in `--ink3`, and the key `.skey` with badge, name and amount (`fmtTok`). The bar is decoration for a screen reader; the
key carries the numbers. Notes under the key (`p.note`):

- `fromT` set: `Recorded since <time>, so this is less than 7 days.`, the time as above.
- Recording off: `Usage recording is off, so nothing new is counted.`
- A total of 0, in place of bar and key: `No tokens recorded in the last 7 days.`
- A failed read, in place of all of it: `The token counts could not be read.`; while loading: `adding up the tokens…`

A row without gauges says why in its `accountLine`: *Not signed in here*, *Signed out*, *Token expired* or *limits not read yet*.

**Behaviour, Token value and History:** one sheet *Pick an account* with the same rows. Sub for Token value: `Each account has its own limit, so what one
percent costs is worked out per account`; for History: `Each account has its own recorded limits`.

- [ ] **Step 1: Failing tests.** `forecastOf`: the five rows, 100% with no reset time, plus a reading whose reset has passed (0%, no pace → *No forecast yet*).
  `tokenShare`:
  percentages sum to 100; *Unknown* absent at 0; an account missing from the answer is 0; a total of 0 → every `pct` 0, never NaN. Components: rows in list
  order, a click
  picks, no gauge without a reading, no percentage outside the rows, each sentence of the second sheet, the two *Pick an account* pages send no usage request; a
  pick that is not listed
  shows the comparison.
- [ ] **Step 2: Run; they fail. Step 3: Implement. Step 4: Run; they pass,** with `test/guards/` green.
- [ ] **Step 5: Commit** `feat(accounts): compare all accounts on the Usage page`.

### Task 6: Docs and screenshots

**Mock:** `frame.html#u-2-badge-1` for the note in the open list.

**Files:** Modify `test/visual/views.spec.ts`,
`test/visual/layout.spec.ts`, `test/visual/fixtures/{index,two-accounts}.ts`, `docs/subsystems/{accounts,account-header,usage-tab,usage-limits,usage-forecast,
usage-rates-card,push-delivery,http-server}.md`, `docs/overview.md` where a list needs the new route or files.

- [ ] **Step 1:** shots with the two-accounts fixture: Forecast under *All accounts*, Token value under *All accounts*, Forecast with the second account picked,
  and that one as a new account. Add each to the layout suite's staged list and correct `EXPECTED_SHOTS`. The one-account baselines must not change.
- [ ] **Step 2:** the docs say what is true now: alerts per account and their name, the `account` parameter, the new route, what the pick reaches. Made
  false by this branch: `accounts.md:163`, `usage-forecast.md:166`, `push-delivery.md`'s *Account switch* bullet, and `account-header.md` on the note.
- [ ] **Step 3:** `pnpm typecheck`, `pnpm build`, the touched suites, `test/guards/`, `pnpm test:visual`. Guide excerpts whose lines moved get new line labels,
  never a new provenance stamp.
- [ ] **Step 4: Commit** `docs(accounts): describe usage per account`.

### Task 7: `/ui-verify` and the real accounts

- [ ] **Step 1:** `/ui-verify docs/superpowers/plans/2026-12-23-accounts-usage.md` against the mock states of Tasks 4, 5 and 6, at 1280 and 375. Fix and
  re-measure.
- [ ] **Step 2:** the branch's API on `PORT=4273 WEB_PORT=5273 USAGE_AUTO_REFRESH=false` with `DASHBOARD_STATE_DIR` on a scratch copy of the state folder's
  `accounts/`. Both real accounts: limits as in the header, their own history, the token split, a pick kept over a reload. The alert file is machine-wide and
  not
  moved by that variable, so run with recording off and `NTFY_TOPIC=` empty. Stop only the pids started here.
- [ ] **Step 3:** commit the fixes; the review of the whole branch gets the mock path and the report's path.

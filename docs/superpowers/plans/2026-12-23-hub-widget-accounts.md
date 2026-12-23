# Accounts in the Lookout tiles — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (recommended here) or superpowers:subagent-driven-development to implement this
> plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Lookout usage or sessions tile can be set to one Claude account, and an unfiltered sessions tile says which account each row is on.

**Architecture:** Both widgets declare one optional `choice` param whose options are loaded from the machine's account list. The two getters in `HubSources` take
the chosen account; `hub-widgets.ts` checks it against the list before it calls either. Nothing changes in Lookout or in `lookout-widgets`.

**Tech Stack:** Node + TypeScript through `tsx`; `lookout-widgets` v0.1.0; node-assert tests.

**Spec:** [`2026-12-23-hub-widget-accounts-design.md`](../specs/2026-12-23-hub-widget-accounts-design.md)

**How this plan is written:** it states behaviour, signatures, exact values and test cases, never function bodies. This overrides the `writing-plans` template.
If an approach does not fit the code you find, choose better and say so in the commit. Sizes are not budgets.

## Global Constraints

- With no `account` in the request, `usage` answers exactly as before. `git` is untouched.
- Exact strings: param id `account`, label `Account`; error `unknown account`; row text `Unknown account`; separator ` · `.
- A tile set to one account never shows another's numbers or sessions. No second filter over the scan's rows (spec, *sessions*).
- No new dependency, no outbound call, no change to `shared/types.ts`. ESM, `.js` suffix on server imports, `import type` where only a type is used.
- Comments and docs wrap at 160. Run only the suites a task touches; CI runs the full suite.

## Review Focus

1. `?account=` sent empty, as a hand-made link would: the default account and every session, not `unknown account`. Tasks 1 and 2.
2. An account renamed after the server started: the options and the row text show the new name. Tasks 1 and 2.
3. A machine with one account and the tile set to it: its sessions, not an empty tile. Task 2.
4. An account with no login here, picked on a sessions tile: its sessions, although its usage tile is a 500. Task 2.
5. Two accounts with the tile set to the second while the first is default: discriminating numbers, so a swapped getter fails. Task 1.

---

### Task 1: Account choice on `usage`

**Files:**
- Modify: `server/lib/hub-widgets.ts`
- Test: `test/infra/hub-widgets.test.ts`, `test/api/api-hub.test.ts`

**Interfaces:**
- Consumes: `machineAccounts(): KnownAccounts` (`account-of.ts`), `accountUsage(uuid): UsageReading` and `defaultUsage(): UsageState` (`account-usage.ts`).
- Produces: `HubSources.accounts?: () => readonly HubAccount[]`, with `HubAccount = Pick<KnownAccount, 'accountUuid' | 'name'>`, default the machine's list;
  `HubSources.usage?: (account: string | null) => UsageState`; one shared param declaration and one shared check, both used by Task 2. The check turns the param
  value into `string | null`, throws `unknown account` for a value the list does not hold, and does not read the list when no account is given.

- [ ] **Step 1: Write the failing tests.** In `hub-widgets.test.ts`, with accounts `u-a` "Main" and `u-b` "Spare" and a `usage` getter that answers 42/10 for
  null, 11/12 for `u-a` and 21/22 for `u-b`:
  - the catalog's `usage` widget has `params` equal to
    `[{ id: 'account', label: 'Account', type: 'choice', optionsFrom: '/api/hub/widgets/usage/params/account/options', optional: true }]`
  - the options path answers `{ options: [{ value: 'u-a', label: 'Main' }, { value: 'u-b', label: 'Spare' }] }`; after a third account is pushed to the list
    and `u-a` is renamed, the same handler answers all three with the new name; with no accounts it answers `{ options: [] }`
  - no `account` and `account=''` both give bars 42/10; `u-b` gives 21/22; labels are `5-hour` and `Weekly` every time
  - `u-x` is `{ status: 500, json: { error: 'unknown account' } }` and the usage getter was not called
  - `u-b` answering `{ usage: null, status: 'signed-out' }` is 500 `usage signed-out`
  - `checkWidgets(hub, [{ widget: 'usage', params: {} }, { widget: 'usage', params: { account: 'u-b' } }])` is `[]`

  In `api-hub.test.ts`, over `bed()` (`test/account-bed.ts`: A 10/42 is the default, B 1/0) after `refreshAllAccounts()` and `settled(A, B)`, through `h.req`:
  no account gives 10/42, `?account=<B>` gives 1/0, the options route answers `[{ value: A, label: 'Account 1' }, { value: B, label: 'Account 2' }]`; with B's folder signed out, `?account=<B>` is 500 `usage signed-out`.
- [ ] **Step 2: Run both suites.** Expected: the new cases fail (no `params`, B answers the default's numbers), the old ones pass.
- [ ] **Step 3: Implement** in `hub-widgets.ts`.
- [ ] **Step 4: Run both suites and `pnpm typecheck`.** Expected: `ALL PASS`, no type error.
- [ ] **Step 5: Commit** `feat(hub): choose the account of a Lookout usage tile`.

### Task 2: Account choice and account names on `sessions`

**Files:**
- Modify: `server/lib/hub-widgets.ts`
- Test: `test/infra/hub-widgets.test.ts`, `test/api/api-hub.test.ts`

**Interfaces:**
- Consumes: Task 1's param declaration, check and `HubSources.accounts`; `scanSnapshot(config, { account })`.
- Produces: `HubSources.sessions?: (account: string | null) => Session[] | Promise<Session[]>`.

- [ ] **Step 1: Write the failing tests.** In `hub-widgets.test.ts`, accounts as in Task 1:
  - `sessions` declares the same param with its own options path, which answers the same two options as Task 1's, also with `showUsage` false, where `usage` stays absent
  - unfiltered subtitles: `u-a` on branch `main` → `Main · main · opus · ctx 42%`; `u-b` without a branch → `Spare · opus · ctx 42%`; `accountUuid: null` and
    `accountUuid: 'u-x'` → `Unknown account · opus · ctx 42%`; a session without the field → `opus · ctx 42%`
  - renaming `u-a` between two reads changes the row's first part
  - `account=u-b` calls the getter with `'u-b'`, and its rows, which carry `accountUuid: 'u-b'`, read `opus · ctx 42%`; `account=''` and no account call it with null
  - `account=u-x` is 500 `unknown account` and the getter was not called
  - rows none of which carry the field do not read the account list

  In `api-hub.test.ts`, over `withServer` with two logins and planted `session-owner` transcripts, the way `test/sessions/scan-snapshot.test.ts` does it:
  `?account=<B>` serves B's row only; an unlisted uuid is 500 and no rows; no account serves both, A's subtitle starting `Account 1 · ` and B's `Account 2 · `; after B's
  login folder loses its identity file, `?account=<B>` still serves B's row; on a machine with one login, `?account=<A>` serves its row.
- [ ] **Step 2: Run both suites.** Expected: the new cases fail, the old ones pass.
- [ ] **Step 3: Implement** in `hub-widgets.ts`.
- [ ] **Step 4: Run both suites, `test/sessions/scan-snapshot.test.ts` and `pnpm typecheck`.** Expected: `ALL PASS`, no type error.
- [ ] **Step 5: Commit** `feat(hub): filter a Lookout sessions tile by account and name the account on each row`.

### Task 3: Docs and the check against real accounts

**Files:**
- Modify: `docs/subsystems/hub-widgets.md` (routes table: the options route; *The widgets*: the param, both tables, the row subtitle, the check before the scan),
  `docs/subsystems/accounts.md:67-69` (the hub reports the default account unless the tile names one), the comment on `defaultUsage` in
  `server/lib/account-usage.ts`

- [ ] **Step 1: Write the docs.** Leave the `verified:` stamps alone; `/docs-sync` owns them.
- [ ] **Step 2: Run the suites that read docs**: `test/guards/docs-links.test.ts` and any other `scripts/ci-scope.ts` names for these files. Expected: `ALL PASS`.
- [ ] **Step 3: Check against the real accounts, read-only.** Start this checkout's server on a free port, kept by pid. For each account compare
  `/api/hub/widgets/usage?account=` with `/api/accounts`, and the ids of `/api/hub/widgets/sessions?account=` with `/api/sessions?account=`.
- [ ] **Step 4: Check in Lookout.** Start the Lookout checkout beside the main checkout (`../../../lookout` from this worktree) with a temp `LOOKOUT_HOME` on free ports, register this server, and in the browser place two usage tiles,
  one per account, and one sessions tile. Expected: Tile settings offers both names, the tiles show each account's numbers, rows start with the account name.
- [ ] **Step 5: Stop both servers by pid. Commit** `docs(hub): describe the account choice on the Lookout tiles`.

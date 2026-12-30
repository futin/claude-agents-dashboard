# Docs cut — design

Date: 2026-12-30. Status: draft, awaiting approval. Counts are from this repo and this machine on that date.

## Intent

The user wants the reference docs cut to what is worth keeping up to date: "What is not really useful, no reason to keep it up to date, everything can be
understood from code." audit-manager made this decision on 2026-12-11 (futin/audit-manager#186, 10 tracked docs to 6). This applies the same rule here.

What the docs cost today:

- 44 subsystem docs hold about 142,500 words, and 9 workflow docs about 16,000.
- 345 of the 619 commits since 2026-10-01 touch `docs/subsystems/`, `docs/workflows/` or `docs/overview.md`.
- 53 of the 55 tracked docs are stale by their stamps.

They are read: transcripts of the last 60 days hold about 7,100 tool calls that name a reference doc against about 33,300 that name a code file. Part of that
is `.claude/CLAUDE.md`, which tells every session to read the overview and the subsystem doc first.

## The rule

A section stays when it holds at least one of these. The three tests are docs-sync's own (`references/trim.md` in audit-manager's copy); its procedure is
not followed here where it says to edit only the doc and never to merge docs. The move pass writes comments and section 3 merges on purpose, and the stale
stamps this makes are redone in PR 7.

1. **Contract** — the shape of something that crosses a boundary the code on one side does not show: a file one program writes and another reads, a hook
   payload, an HTTP route another program calls.
2. **Decision** — why something is the way it is: the failure it prevents, the alternative rejected, the rule that must not be broken, a measurement that a
   constant rests on.
3. **Operational fact** — what someone must do or know to run, release, recover or configure the system.

Everything else restates code: what a screen shows, which component draws it, call flows, lists of routes, props and storage keys.

## Goals

- About 24 subsystem docs instead of 44, each holding only what the rule keeps.
- No reason lost. Each decision or rule found only in a cut section has a new home before the section goes.
- A doc path named in code cannot go dead without a test failing.
- One copy of the docs-sync skill.

## Non-goals

- Behaviour changes. Code edits are comments and doc paths only.
- The workflow docs, beyond repairing links and taking in a fact that moves there.
- `docs/superpowers/`, `docs/guides/`, `docs/learning-notes/`, `audits/` and `.claude/DESIGN.md`, beyond repairing links into what was cut.
- New docs-sync features. Its three tests and size caps are used as they are.

## Anti-goals

- **Losing a reason to reach a number.** The sizes below are soft; a doc that is long because of real decisions stays long.
- **Moving the prose into the code.** The code is already about 30% comment lines (`server/`, `client/src/`, `shared/`). A moved reason is one to three lines at
  the line it protects, not a pasted section.

## Approaches

| Approach | Trade-off |
|---|---|
| **Delete, merge, trim (picked by the user, 2026-12-30)** | Removes the docs that change most and say least; several PRs, and each needs the move pass below |
| Delete the 15 screen docs only | Smaller and safer; leaves the usage-maths docs and the long hook docs to maintain |
| The same cut as audit-manager: formats, setup, CI and security only | Least upkeep; far more reasons to move at once, so the likeliest to lose some |
| Trim only | Nothing breaks; every doc still goes stale |

docs-sync's size cap cannot do this alone. It flags 10 docs here, each at 302 to 318 lines against a cap of 300.

## Design

### 1. The move pass, before every cut

For each section to be cut, list its decisions, rules, measurements and operational facts. For each one, find where it already lives: a test that would fail, a
comment at the enforcing code, a kept doc, or `DESIGN.md`. If it has no home, it gets one, in this order of preference: a short comment at the code that
enforces it, then a line in the kept doc that owns the contract.

- **Check each claim against the code before moving it.** 53 docs are stale, so some claims will be false. A false description is dropped and listed. A false
  **rule** ("never X", "must Y") may mean that the code broke it, so it is not dropped: it gets a backlog item (`/backlog-capture`) with the doc's text and the code's `file:line`,
  and the PR names the item.
- **Each PR body carries the move table:** the fact, its home (`file:line`, test or doc), and whether it was already there, moved, dropped as false, or filed as
  an item. That table is what a reviewer checks, since a lost reason is invisible in a diff that only deletes.

### 2. Delete: 15 screen and layout docs

About 43,700 words, 31% of the subsystem docs. 23 code files name them, 29 times in all. "Likely to move" is where the move pass should look first, not a full
list.

| Doc | Likely to move | Likely home |
|---|---|---|
| `sessions` | hidden-tab polling and its one exception, `serverNow()` over `Date.now()`, phantom rows | `visiblePoll.ts`, `serverClock.ts`, `useSessions` |
| `session-detail` | plan-first task source, which signals count, known limits | the task fold in `server/lib/` |
| `git-view` | the `?fresh=1` and `?stale=ok` rules | `gitPoll.ts`; `git-stats` where the server side is meant |
| `chat-panels` | spacer instead of padding, `offsetHeight` under `zoom` | `ChatDrawer.tsx`, `styles.css` |
| `usage-tab` | no combined percentage; never raw samples or paths in the answer | `usageAccounts.ts`, `usage-shape.ts` |
| `usage-rates-card` | what each `/api/usage/rates` field means, where the type does not say | `shared/types.ts` |
| `account-header` | one chip rendered once, never hidden by CSS; where the identity is read | the chip component, `accounts` |
| `appearance` | the pre-paint stamp | `client/index.html`, `settings.ts` |
| `view-persistence` | storage keys, stale project names, no write-back from another tab | `usePersistedState.ts`, `persistedValue.ts`, `filterSort.ts` |
| `breakpoints` | the tier table, which `styles.css` already carries | `styles.css` |
| `configs` | which files are served and why the path check is safe | the config reader in `server/lib/` |
| `settings` | which settings are per device; the two hook numbers | `settings.ts`; `workflows/configuration` for the hook numbers |
| `releases` | the empty answer, the baseline tag | `server/lib/releases.ts` |
| `hub-widgets` | why a usage failure is a 500; the dependency exception | the widget module, `server-deps.test.ts` |
| `http-server` | the order of the guards before a route | `remote-access`, which owns who may write |

### 3. Merge: 6 usage-maths docs into one

`usage-ledger`, `usage-rate-fit`, `usage-rate-splits`, `usage-weekly-rate`, `usage-boost` and `usage-forecast` (about 14,900 words) become
`docs/subsystems/usage-rates.md`. It keeps why there are ratios and not dollars, which intervals each estimator may read and why, the measurements each constant
rests on with their dates, what is still provisional, and the format of the recording files. How each function works goes. Soft size: under the 300-line cap.

### 4. Trim: the 23 that stay

`accounts`, `analytics`, `chat`, `dictation`, `git-stats`, `permission-notify`, `push-delivery`, `push-notify`, `remote-access`, `remote-answer`,
`remote-message`, `remote-plan`, `routine-runs`, `routines`, `session-scan`, `session-status`, `session-surfaces`, `spawn`, `spawn-lifecycle`, `spawn-options`,
`spawn-resume`, `usage-limits`, `visual-tests`.

Each keeps its contracts, decisions, security posture, accepted limits and gotchas, and loses its tours of components and functions. No doc is split, renamed or
merged here. `chat` and `analytics` lose the most, since much of both describes a screen; `analytics` keeps the kaizen log grammar, which `CLAUDE.md` names as a
contract. Soft target: about half of today's 83,900 words.

If a full read shows that a doc in this list holds nothing the rule keeps, or that one from section 2 is mostly contract, it is left out of the PR and listed
for the user (see *Order*). The groups were made from a sample of 19 docs and the headings of the rest.

### 5. The entry points

- **`docs/overview.md`** keeps the opening, the principles (the read-only charter and its list of writes above all) and the map, now shorter. *Repo layout*
  goes, since `CLAUDE.md` §Orientation has it (its `scripts/` line moves there in PR 1), and so does *HTTP server*, in PR 2, since it only links to a doc
  that PR 2 deletes. *Data flow* shrinks to what no single file says: no
  database, no cache beyond memory, no server build, and only the last 256 KB of a transcript read on each poll.
- **`.claude/CLAUDE.md`** states the rule in one line under *Where things go*, so that new docs follow it, and says that anything with no doc is read from the
  code. "Read the subsystem doc before changing an area" stays, for the areas that have one.
- **`README.md`** keeps its feature list; an entry whose doc is gone loses its link, not its text.
- **`.github/pull_request_template.md`** drops the *Subsystem doc* slot in the `Spec:` line, which asks for one on every PR.
- **`docs/.docs-sync.yml`** drops the deleted and the merged docs and gains `usage-rates` and `accounts`. `accounts` is missing from it today, which makes the
  checker exit 1, so PR 1 adds it. The file says to edit it only through docs-sync's bootstrap, whose point is the user's sign-off on the layout. The user's
  pick of this cut is that sign-off, so its `docs:` entries are edited by hand; no `budget:` exemption is written.
- **Links from kept records** (`docs/superpowers/`, `docs/guides/`, `docs/learning-notes/`) to a cut doc become GitHub links pinned to the last commit that has
  it, as `docs/superpowers/README.md` already does for pruned plans. That covers real markdown links only; a path in backticks or plain text stays, as a record
  of its moment, in the tutor decks too. A guide's stamp does not move.
- **`.claude/DESIGN.md`** names `account-header` and `configs` in backticks. It is live, so both mentions go, in the PR that deletes the doc.

### 6. A guard for doc paths in code

`test/guards/docs-links.test.ts` checks links between markdown files only. A path in a comment or a string is unchecked, and 106 files under `server/`,
`client/`, `shared/`, `scripts/`, `plugin/` and `test/` name a reference doc. A new guard fails on any `docs/subsystems/`, `docs/workflows/` or
`docs/overview.md` path in those folders that does not exist. A path counts only when it ends in a literal file name (`<name>.md`): a glob
(`docs/subsystems/*.md`), a template (`docs/subsystems/${name}`) and a bare folder name no file and are skipped. The guard's own fixtures build their paths
from parts, so that its scan does not read them. It passes today except for the made-up `docs/subsystems/x.md` in `test/infra/ci-scope.test.ts`,
its one exception.

It also reads `.claude/*.md`, and it checks the section a path names (`docs/workflows/ci.md §Scoped checks`): about 25 such references exist, most into docs
that PRs 5 and 6 trim, and nothing would notice a heading that went away. The name must match the start of a heading or of a bold lead-in in that doc. Any
reference that is already wrong is fixed in PR 1.

The same PR lowers the floor in `docs-links.test.ts` that proves its scan works. It wants more than 200 links to a heading; 281 are checked today and about 182
would be left after the merge, before any trim. The new floor is 50, which still catches a broken scan.

Cases: an existing path passes; a missing one fails and names file and line; a path in a comment, in a string and before a `§` or `#` are all read; a section
that exists passes, one that does not fails; the exception holds only for that file and that path; a glob, a template and a bare folder are skipped.

### 7. docs-sync itself

Two copies exist. `~/claude-global/skills/docs-sync` is the older: it has no trim step and no size caps. audit-manager's plugin ships the maintained one,
installed here as 0.4.0. The old copy goes, in two steps:

1. **`ixray` first.** Its `.claude/CLAUDE.md` and `docs/overview.md` run the checker from `~/.claude/skills/docs-sync/`. They change to
   `~/.claude/plugins/marketplaces/audit-manager-marketplace/skills/docs-sync/tools/provenance.mjs`, which has no version in its path.
2. **Then `claude-global`:** delete `skills/docs-sync`, after confirming that it holds nothing audit-manager's lacks. Fix the text in `bootstrap.sh`, the
   README's skill table and the backlog-manager memory note that names the old path, and make both copies of the `weekly-houskeeping` job name
   `audit-manager:docs-sync`. The installed job is switched off today and stays so.

These are two PRs in two other repos, independent of the ones below. Both machines get the plugin from `settings/base.json`; without it there is no
`/docs-sync`.

## Order

| PR | Holds |
|---|---|
| 1 | The guard and the lower link floor (section 6), the rule in `CLAUDE.md`, the PR template line, `accounts` in `.docs-sync.yml` |
| 2 | Delete `account-header`, `appearance`, `breakpoints`, `http-server`, `hub-widgets`, `releases`, `view-persistence` |
| 3 | Delete `chat-panels`, `configs`, `git-view`, `session-detail`, `sessions`, `settings` |
| 4 | Delete `usage-tab` and `usage-rates-card`; the usage merge |
| 5 | Trim the write paths: `remote-*`, `spawn*`, `permission-notify`, `push-*`, `dictation` |
| 6 | Trim the other kept docs; the rest of the overview |
| 7 | After 6 merges: restamp every kept doc that was read in full, in one `docs:` PR |

Each PR repairs its own links, in `README.md`, the overview, the kept docs, the records and `.docs-sync.yml`, because `docs-links` or the docs-sync checker
fails otherwise. No CI job runs that checker, so each PR runs it locally and wants exit 0; `stale` and
`budget` lines do not fail it and are expected until PR 7. `README.md` may stay over its line cap. Stamps wait for PR 7 because a squash merge orphans any
stamp set on a branch: PR 7 is cut from `main` after PR 6 and stamps that commit. PRs 2
to 6 run one after another: they share the overview, `.docs-sync.yml` and links in kept docs. Titles are `docs:` or `test:`, so none of them cuts a release.

The user merges each PR, or turns on auto-merge for it. A doc whose group is in question stays as it is and is left out of that PR, so it never holds up the
rest; such docs are listed for the user and handled in one PR before the restamp.

## Verification

- Every PR: `pnpm typecheck`, the `docs-links` suite and the new guard locally; the full suite in CI.
- PRs 2 to 6: `guide-tools` locally, since a comment added above code that a guide quotes moves its line numbers (`tools/citations.mjs --fix`, then
  `tools/build.mjs`), and `pnpm plugin:gen` when a moved comment lands in a file that has a generated copy in `plugin/lib/`.
- PRs 2 to 6: a check that the diff outside `docs/` and markdown files changes only comments and doc-path strings. PR 1 is the only one that changes
  what a test does; three test files that name a deleted doc get a new path or comment.
- PRs 2 to 6: one fresh reviewer per PR gets the deleted text and the move table, and looks for a decision that is in neither the table nor the kept docs.
- At the end: docs-sync reports no dead link and no plan drift, and the word and doc counts are printed beside the ones above.

What this cannot prove is that no reason was lost. The move table and the reviewer lower the risk, and git history keeps every deleted doc.

## Decided by the user

- Delete, merge, trim (2026-12-30), over the three other approaches above.

## My calls, to correct

- `http-server` and `hub-widgets` are in the delete group although both describe HTTP routes. The route table repeats `server/index.ts`, and the widget contract
  belongs to the `lookout-widgets` package.
- `overview` stays, unlike in audit-manager. It is the most-read doc here, and it holds the read-only charter.
- The merged doc is named `usage-rates.md`.
- Workflow docs are not trimmed: they are setup steps and CI facts. They only take in moved facts and link repairs.
- The two docs-sync PRs touch `ixray` and `claude-global`. `ixray` is included because deleting the old copy breaks the command its docs give.
- A false rule becomes a backlog item rather than being dropped.

## Left to the builder

The wording of moved comments, the exact cut inside each kept doc, the guard's file name and how it reads paths, and whether PR 5 or 6 is split in two if its
diff is too large to review.

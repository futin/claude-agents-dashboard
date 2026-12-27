/**
 * Client domain logic of the Sync menu's quick Pull and Push (`client/src/lib/gitQuick.ts`, quick pull/push spec §Copy table and §Precedence): which item
 * is enabled and why not, and the one result line a finished op leaves. Pure, so no React and no DOM.
 */
import assert from 'node:assert';

import {
  QUICK_NOTE_TTL_MS, quickFailureKind, quickFailureLine, quickMenu, quickNoteExpired, quickResultLine, quickSyncState, syncPlanText,
  type QuickCtx,
} from '../../client/src/lib/gitQuick.js';
import { assessGitRepo, isOkAssessed, type OkAssessed } from '../../client/src/lib/gitLevels.js';
import type { OkRepo } from '../../client/src/lib/gitSync.js';
import { READ_ONLY_TEXT } from '../../client/src/lib/writeRefusal.js';
import type { GitQuickPart, GitQuickResponse, Session } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; } catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** On `main` (the trunk), with an origin, level with it, no upstream row, the trunk checked out nowhere else. */
function ok(over: Partial<OkRepo> = {}): OkRepo {
  const branch = over.branch === undefined ? 'main' : over.branch;
  return {
    dirName: '-r', name: 'repo', path: '/r', state: 'ok', toplevel: '/r', branch, detachedSha: branch === null ? 'abc1234' : null,
    onTrunk: branch === 'main', uncommitted: 0, trunk: 'main', hasOrigin: true, originUrl: null, trunkVsOrigin: { ahead: 0, behind: 0 },
    trunkRefs: { local: true, origin: true }, trunkCheckedOutElsewhere: false, mainWorktree: null, syncBlocked: null, currentVsUpstream: null, fetchedAtMs: null, lastFetch: null,
    branches: [], unmergedTotal: 0, mergedCount: 0, ...over,
  };
}

const ctx = (over: Partial<QuickCtx> = {}): QuickCtx => ({
  writeAccess: 'open', tokenRequired: false, tokenStored: false, syncAvailable: true, syncState: 'idle', quickRunning: false, syncPending: false, ...over,
});

const up = (upstream: string, counts: { ahead: number; behind: number } | null) => ({ currentVsUpstream: { upstream, counts } });
const tvo = (ahead: number, behind: number) => ({ trunkVsOrigin: { ahead, behind } });

/** A repo as the views hand it over, with `sessions` for the agent that calms a commit. */
function as(repo: OkRepo, sessions: Session[] = []): OkAssessed {
  const a = assessGitRepo(repo, sessions, Date.now());
  if (!isOkAssessed(a)) throw new Error('not an ok repo');
  return a;
}
const planOf = (repo: OkRepo, sessions: Session[] = []) => syncPlanText(as(repo, sessions).steps);
const working = (branch: string) => [{ id: 's', status: 'working', gitBranch: branch, projectPath: '/r', updatedMs: 0 } as Session];

const on = (sub: string) => ({ enabled: true, sub });
const off = (sub: string) => ({ enabled: false, sub });
const SYNC_SUB = 'Commit, check, push, prune branches';

function res(op: 'pull' | 'push', over: Partial<GitQuickResponse> = {}, repo = 'guide-manager'): GitQuickResponse {
  return { op, repo, parts: [], refusal: null, detail: null, timedOut: false, ...over };
}
const okPart = (kind: GitQuickPart['kind'], branch: string, target: string, commits: number): GitQuickPart => ({ kind, branch, target, ok: true, commits });
const badPart = (kind: GitQuickPart['kind'], branch: string, target: string, detail: string, timedOut = false): GitQuickPart =>
  ({ kind, branch, target, ok: false, timedOut, detail });
const refused = (refusal: GitQuickResponse['refusal'], over: Partial<GitQuickResponse> = {}, op: 'pull' | 'push' = 'pull') =>
  quickResultLine(res(op, { refusal, ...over }, 'claude-global'));

export async function run(): Promise<number> {
  console.log('\n=== git quick client (lib/gitQuick.ts) ===\n');
  let pass = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) pass++; };
  const pull = (r: OkRepo, c = ctx()) => quickMenu(as(r), c).pull;
  const push = (r: OkRepo, c = ctx()) => quickMenu(as(r), c).push;

  // Pull sub-lines
  check(test('pull on the trunk 1 behind → Fast-forward main by 1 commit', () => {
    assert.deepStrictEqual(pull(ok(tvo(0, 1))), on('Fast-forward main by 1 commit'));
  }));
  check(test('pull on fix/x 3 behind origin/fix/x, trunk level → Fast-forward fix/x by 3 commits', () => {
    assert.deepStrictEqual(pull(ok({ branch: 'fix/x', ...up('origin/fix/x', { ahead: 0, behind: 3 }) })), on('Fast-forward fix/x by 3 commits'));
  }));
  check(test('pull on fix/x with no upstream, trunk 5 behind → Move main forward 5 commits', () => {
    assert.deepStrictEqual(pull(ok({ branch: 'fix/x', ...tvo(0, 5) })), on('Move main forward 5 commits'));
  }));
  check(test('pull with both parts → fix/x by 3 · main by 5', () => {
    assert.deepStrictEqual(pull(ok({ branch: 'fix/x', ...tvo(0, 5), ...up('origin/fix/x', { ahead: 0, behind: 3 }) })), on('fix/x by 3 · main by 5'));
  }));

  // No trunk: the server refuses both ops, since nobody can say the branch is not the trunk
  for (const [side, counts] of [['ahead', { ahead: 2, behind: 0 }], ['behind', { ahead: 0, behind: 2 }]] as const) {
    check(test(`no trunk found, develop 2 ${side} of origin/develop → pull and push both off; Sync stays; trunk main → unchanged`, () => {
      const r = ok({ branch: 'develop', trunk: null, trunkVsOrigin: null, trunkRefs: null, ...up('origin/develop', counts) });
      const none = off('No trunk found: no main, master or origin/HEAD');
      assert.deepStrictEqual(pull(r), none);
      assert.deepStrictEqual(push(r), none);
      assert.strictEqual(quickMenu(as(r), ctx()).sync.enabled, true);
      const withTrunk = ok({ branch: 'develop', ...up('origin/develop', counts) });
      assert.deepStrictEqual(side === 'ahead' ? push(withTrunk) : pull(withTrunk),
        on(side === 'ahead' ? '2 commits to origin/develop' : 'Fast-forward develop by 2 commits'));
    }));
  }
  check(test('a payload without currentVsUpstream (an older server) → no throw, push says No upstream', () => {
    const { currentVsUpstream: _, ...old } = ok({ branch: 'fix/x' });
    assert.deepStrictEqual(push(old as OkRepo), off('No upstream — use Sync'));
    assert.deepStrictEqual(pull(old as OkRepo), off('Nothing to pull'));
  }));
  check(test('an upstream on another remote → push says No upstream', () => {
    assert.deepStrictEqual(push(ok({ branch: 'fix/x', ...up('fork/fix/x', { ahead: 2, behind: 0 }) })), off('No upstream — use Sync'));
  }));

  // Pull blocked
  check(test('pull on fix/x, no upstream, trunk 5 behind but checked out elsewhere → main is checked out in another worktree', () => {
    assert.deepStrictEqual(pull(ok({ branch: 'fix/x', ...tvo(0, 5), trunkCheckedOutElsewhere: true })), off('main is checked out in another worktree'));
  }));
  check(test('same with upstream origin/fix/x gone → Upstream gone — use Sync (the current branch reason wins)', () => {
    assert.deepStrictEqual(pull(ok({ branch: 'fix/x', ...tvo(0, 5), trunkCheckedOutElsewhere: true, ...up('origin/fix/x', null) })),
      off('Upstream gone — use Sync'));
  }));
  check(test('same with upstream diverged → fix/x has diverged — use Sync', () => {
    assert.deepStrictEqual(pull(ok({ branch: 'fix/x', ...tvo(0, 5), trunkCheckedOutElsewhere: true, ...up('origin/fix/x', { ahead: 1, behind: 1 }) })),
      off('fix/x has diverged — use Sync'));
  }));
  check(test('pull on a diverged trunk → main has diverged — use Sync', () => {
    assert.deepStrictEqual(pull(ok(tvo(1, 1))), off('main has diverged — use Sync'));
  }));
  check(test('pull on a level trunk, or a trunk only ahead → Nothing to pull', () => {
    assert.deepStrictEqual(pull(ok()), off('Nothing to pull'));
    assert.deepStrictEqual(pull(ok(tvo(2, 0))), off('Nothing to pull'));
  }));
  check(test('fix/x diverged from its upstream but the trunk is 5 behind and free → enabled Move main forward 5 commits', () => {
    assert.deepStrictEqual(pull(ok({ branch: 'fix/x', ...tvo(0, 5), ...up('origin/fix/x', { ahead: 1, behind: 1 }) })), on('Move main forward 5 commits'));
  }));
  check(test('fix/x tracking upstream/fix/x 2 behind, trunk level → Nothing to pull (another remote is not eligible)', () => {
    assert.deepStrictEqual(pull(ok({ branch: 'fix/x', ...up('upstream/fix/x', { ahead: 0, behind: 2 }) })), off('Nothing to pull'));
  }));

  // Push
  check(test('push feat/x 2 ahead of origin/feat/x → 2 commits to origin/feat/x; 1 ahead → 1 commit', () => {
    assert.deepStrictEqual(push(ok({ branch: 'feat/x', ...up('origin/feat/x', { ahead: 2, behind: 0 }) })), on('2 commits to origin/feat/x'));
    assert.deepStrictEqual(push(ok({ branch: 'feat/x', ...up('origin/feat/x', { ahead: 1, behind: 0 }) })), on('1 commit to origin/feat/x'));
  }));
  check(test('push on the trunk 1 ahead → main is PR-only — use Sync; level → Nothing to push', () => {
    assert.deepStrictEqual(push(ok(tvo(1, 0))), off('main is PR-only — use Sync'));
    assert.deepStrictEqual(push(ok()), off('Nothing to push'));
  }));
  check(test('push with no upstream, an upstream on another remote, or origin/main → No upstream — use Sync', () => {
    assert.deepStrictEqual(push(ok({ branch: 'feat/x' })), off('No upstream — use Sync'));
    assert.deepStrictEqual(push(ok({ branch: 'feat/x', ...up('upstream/feat/x', { ahead: 1, behind: 0 }) })), off('No upstream — use Sync'));
    assert.deepStrictEqual(push(ok({ branch: 'feat/x', ...up('origin/main', { ahead: 1, behind: 0 }) })), off('No upstream — use Sync'));
  }));
  check(test('push with the upstream gone, diverged, or level → its reason', () => {
    assert.deepStrictEqual(push(ok({ branch: 'feat/x', ...up('origin/feat/x', null) })), off('Upstream gone — use Sync'));
    assert.deepStrictEqual(push(ok({ branch: 'feat/x', ...up('origin/feat/x', { ahead: 1, behind: 1 }) })), off('feat/x has diverged — use Sync'));
    assert.deepStrictEqual(push(ok({ branch: 'feat/x', ...up('origin/feat/x', { ahead: 0, behind: 0 }) })), off('Nothing to push'));
  }));

  // Precedence
  check(test('write access none → both disabled with READ_ONLY_TEXT; token required and not stored → Needs the Answer token', () => {
    const r = ok(tvo(0, 1));
    assert.deepStrictEqual(pull(r, ctx({ writeAccess: 'none' })), off(READ_ONLY_TEXT));
    assert.deepStrictEqual(push(r, ctx({ writeAccess: 'none' })), off(READ_ONLY_TEXT));
    assert.deepStrictEqual(pull(r, ctx({ tokenRequired: true, tokenStored: false })), off('Needs the Answer token'));
    assert.deepStrictEqual(pull(r, ctx({ tokenRequired: true, tokenStored: true })), on('Fast-forward main by 1 commit'));
  }));
  check(test('a running sync → Sync is running; detached → Detached HEAD, for both items', () => {
    assert.deepStrictEqual(pull(ok(tvo(0, 1)), ctx({ syncState: 'running' })), off('Sync is running'));
    const d = ok({ branch: null, ...tvo(0, 1) });
    assert.deepStrictEqual(pull(d), off('Detached HEAD'));
    assert.deepStrictEqual(push(d), off('Detached HEAD'));
  }));

  // Sync item
  check(test('sync item: no spawn → disabled This host can\'t start sessions and pull still enabled; otherwise enabled', () => {
    const m = quickMenu(as(ok(tvo(0, 1))), ctx({ syncAvailable: false }));
    assert.deepStrictEqual(m.sync, off("This host can't start sessions"));
    assert.strictEqual(m.pull.enabled, true);
    assert.deepStrictEqual(quickMenu(as(ok()), ctx()).sync, on(SYNC_SUB));
  }));
  check(test('sync item: running → enabled (it opens the chat), pull and push Sync is running; busy, quick running or pending → disabled', () => {
    const m = quickMenu(as(ok(tvo(0, 1))), ctx({ syncState: 'running' }));
    assert.deepStrictEqual(m.sync, on('Pulls main'));
    assert.deepStrictEqual(m.pull, off('Sync is running'));
    assert.deepStrictEqual(m.push, off('Sync is running'));
    assert.deepStrictEqual(quickMenu(as(ok()), ctx({ syncState: 'busy' })).sync, off(SYNC_SUB));
    assert.deepStrictEqual(quickMenu(as(ok()), ctx({ quickRunning: true })).sync, off(SYNC_SUB));
    assert.deepStrictEqual(quickMenu(as(ok()), ctx({ syncPending: true })).sync, off(SYNC_SUB));
  }));

  check(test('sync item: a blocked repo → Sync off with the reason, over the busy states too; Pull and Push unchanged; no host still wins', () => {
    const WORKTREE = "This pin is a git worktree. Sync runs only in the repo's main checkout.";
    const over = { branch: 'feat/x', ...tvo(0, 4), ...up('origin/feat/x', { ahead: 2, behind: 0 }) };
    const free = quickMenu(as(ok(over)), ctx());
    const blocked = ok({ ...over, syncBlocked: 'worktree' });
    const m = quickMenu(as(blocked), ctx());
    assert.deepStrictEqual(m.sync, off(WORKTREE));
    assert.deepStrictEqual([m.pull, m.push], [free.pull, free.push]);
    assert.deepStrictEqual([m.pull.enabled, m.push.enabled], [true, true]);
    for (const c of [ctx({ syncState: 'busy' }), ctx({ quickRunning: true }), ctx({ syncPending: true })]) {
      assert.deepStrictEqual(quickMenu(as(blocked), c).sync, off(WORKTREE));
    }
    assert.deepStrictEqual(quickMenu(as(blocked), ctx({ syncAvailable: false })).sync, off("This host can't start sessions"));
    assert.deepStrictEqual(quickMenu(as(ok({ syncBlocked: 'unlisted' })), ctx()).sync, off("Sessions can't start from this pin, so Sync can't run here."));
  }));

  // Sync plan: what Sync would do for this repo, said in the Sync item's sub
  check(test('sync plan: clean and level → null, and the item keeps its generic sub', () => {
    assert.strictEqual(planOf(ok()), null);
    assert.deepStrictEqual(quickMenu(as(ok()), ctx()).sync, on(SYNC_SUB));
  }));
  check(test('sync plan: main 1 ahead, 2 merged → "Pushes main, prunes 2 merged branches"', () => {
    assert.strictEqual(planOf(ok({ ...tvo(1, 0), mergedCount: 2 })), 'Pushes main, prunes 2 merged branches');
  }));
  check(test('sync plan: 3 uncommitted, main 4 behind, feat/x 2 ahead → "Commits 3 files, pulls main, pushes feat/x"', () => {
    assert.strictEqual(planOf(ok({ branch: 'feat/x', uncommitted: 3, ...tvo(0, 4), ...up('origin/feat/x', { ahead: 2, behind: 0 }) })),
      'Commits 3 files, pulls main, pushes feat/x');
  }));
  check(test('sync plan: main 4 behind and feat/x 5 behind → "Pulls main and feat/x"', () => {
    assert.strictEqual(planOf(ok({ branch: 'feat/x', ...tvo(0, 4), ...up('origin/feat/x', { ahead: 0, behind: 5 }) })), 'Pulls main and feat/x');
  }));
  check(test('sync plan: singulars → "Commits 1 file, prunes 1 merged branch"', () => {
    assert.strictEqual(planOf(ok({ uncommitted: 1, mergedCount: 1 })), 'Commits 1 file, prunes 1 merged branch');
  }));
  check(test('sync plan: a calm commit is named with the agent, since git-sync commits whatever is in the tree', () => {
    const r = ok({ branch: 'feat/x', uncommitted: 3 });
    assert.strictEqual(planOf(r, working('feat/x')), 'Commits 3 files an agent is working on');
    assert.strictEqual(quickMenu(as(r, working('feat/x')), ctx()).sync.sub, 'Commits 3 files an agent is working on');
    assert.strictEqual(planOf({ ...r, mergedCount: 1 }, working('feat/x')), 'Commits 3 files an agent is working on, prunes 1 merged branch');
  }));
  check(test('sync plan and key: over every mix of work, the menu names what the key names, and a calm commit beside it', () => {
    for (const branch of ['main', 'feat/x']) for (const uncommitted of [0, 3]) for (const agent of [false, true]) for (const mergedCount of [0, 2]) {
      for (const t of [tvo(0, 0), tvo(1, 0), tvo(0, 1), tvo(1, 1)]) for (const u of [null, { ahead: 0, behind: 0 }, { ahead: 1, behind: 0 }, { ahead: 0, behind: 1 }, { ahead: 2, behind: 1 }]) {
        const repo = ok({ branch, uncommitted, mergedCount, ...t, ...(branch === 'main' ? {} : up('origin/feat/x', u)) });
        const a = as(repo, agent ? working(branch) : []);
        const text = syncPlanText(a.steps) ?? '';
        const says = (re: RegExp) => re.test(text);
        const want: string[] = [];
        if (says(/commits? \d+ files?/i) && !says(/an agent is working on/)) want.push('commit');
        if (says(/pulls [^,]*feat\/x/i)) want.push('pull');
        if (says(/pushes [^,]*feat\/x/i)) want.push('push');
        if (says(/(pulls|pushes) main/i)) want.push('update main');
        if (says(/prunes/i)) want.push('prune');
        assert.deepStrictEqual(a.verbs, want, `${JSON.stringify({ branch, uncommitted, agent, mergedCount, t, u })}: ${text}`);
      }
    }
  }));
  check(test('sync item: carries the plan when there is one, enabled or not; no host still wins', () => {
    const r = ok({ ...tvo(1, 0), mergedCount: 2 });
    assert.deepStrictEqual(quickMenu(as(r), ctx()).sync, on('Pushes main, prunes 2 merged branches'));
    assert.deepStrictEqual(quickMenu(as(r), ctx({ syncPending: true })).sync, off('Pushes main, prunes 2 merged branches'));
    assert.deepStrictEqual(quickMenu(as(r), ctx({ syncAvailable: false })).sync, off("This host can't start sessions"));
  }));

  // Result lines
  check(test('result: one ff, one move, both', () => {
    assert.deepStrictEqual(quickResultLine(res('pull', { parts: [okPart('ff', 'main', 'origin/main', 1)] }, 'claude-global')),
      { text: 'claude-global: pulled 1 commit into main.', tone: 'ok' });
    assert.deepStrictEqual(quickResultLine(res('pull', { parts: [okPart('move', 'main', 'origin/main', 5)] })),
      { text: 'guide-manager: moved main forward 5 commits.', tone: 'ok' });
    assert.deepStrictEqual(quickResultLine(res('pull', { parts: [okPart('ff', 'fix/x', 'origin/fix/x', 3), okPart('move', 'main', 'origin/main', 5)] })),
      { text: 'guide-manager: pulled 3 commits into fix/x, moved main forward 5.', tone: 'ok' });
  }));
  check(test('result: one part ok and one refused → one warn line, the ok part first', () => {
    assert.deepStrictEqual(quickResultLine(res('pull', { parts: [badPart('ff', 'fix/x', 'origin/fix/x', 'D'), okPart('move', 'main', 'origin/main', 5)] })),
      { text: 'guide-manager: moved main forward 5 commits; fix/x refused — D. Use Sync.', tone: 'warn' });
    assert.deepStrictEqual(quickResultLine(res('pull', { parts: [okPart('ff', 'fix/x', 'origin/fix/x', 3), badPart('move', 'main', 'origin/main', 'D')] })),
      { text: 'guide-manager: pulled 3 commits into fix/x; main refused — D. Use Sync.', tone: 'warn' });
    assert.deepStrictEqual(quickResultLine(res('pull', { parts: [okPart('ff', 'fix/x', 'origin/fix/x', 3), badPart('move', 'main', 'origin/main', '', true)] })),
      { text: 'guide-manager: pulled 3 commits into fix/x; main took over 60s and was stopped. Use Sync.', tone: 'warn' });
    assert.deepStrictEqual(quickResultLine(res('pull', { parts: [badPart('ff', 'fix/x', 'origin/fix/x', ''), okPart('move', 'main', 'origin/main', 5)] })),
      { text: 'guide-manager: moved main forward 5 commits; fix/x refused. Use Sync.', tone: 'warn' });
  }));
  check(test('result: both parts refused → the first one\'s detail, one sentence', () => {
    assert.deepStrictEqual(quickResultLine(res('pull', { parts: [badPart('ff', 'fix/x', 'origin/fix/x', 'D1'), badPart('move', 'main', 'origin/main', 'D2')] })),
      { text: 'guide-manager: git refused — D1. Use Sync.', tone: 'warn' });
  }));
  check(test('result: pushed; a single refused part; an empty detail; a timeout', () => {
    assert.deepStrictEqual(quickResultLine(res('push', { parts: [okPart('push', 'feat/x', 'origin/feat/x', 2)] }, 'claude-agents-dashboard')),
      { text: 'claude-agents-dashboard: pushed 2 commits to origin/feat/x.', tone: 'ok' });
    assert.deepStrictEqual(quickResultLine(res('push', { parts: [badPart('push', 'feat/x', 'origin/feat/x', 'D')] }, 'claude-global')),
      { text: 'claude-global: git refused — D. Use Sync.', tone: 'warn' });
    assert.deepStrictEqual(quickResultLine(res('push', { parts: [badPart('push', 'feat/x', 'origin/feat/x', '')] }, 'claude-global')),
      { text: 'claude-global: git refused. Use Sync.', tone: 'warn' });
    assert.deepStrictEqual(quickResultLine(res('push', { parts: [badPart('push', 'feat/x', 'origin/feat/x', '', true)] }, 'claude-global')),
      { text: 'claude-global: git took over 60s and was stopped. Use Sync.', tone: 'warn' });
  }));
  check(test('result: every refusal is one warn line', () => {
    const warn = (text: string) => ({ text, tone: 'warn' });
    assert.deepStrictEqual(refused('fetch-running'), warn('claude-global: a fetch is running — try again in a moment.'));
    assert.deepStrictEqual(refused('fetch-failed', { timedOut: true, detail: '' }), warn('claude-global: git took over 60s and was stopped. Use Sync.'));
    assert.deepStrictEqual(refused('fetch-failed', { detail: 'D' }), warn('claude-global: fetch failed — D. Use Sync.'));
    assert.deepStrictEqual(refused('fetch-failed', { detail: '' }), warn('claude-global: fetch failed. Use Sync.'));
    assert.deepStrictEqual(refused('busy'), warn('claude-global: another pull or push is running on this repo — try again in a moment.'));
    assert.deepStrictEqual(refused('in-progress'), warn('claude-global: a merge, rebase or similar is in progress. Use Sync.'));
    assert.deepStrictEqual(refused('detached'), warn('claude-global: detached HEAD. Use Sync.'));
    assert.deepStrictEqual(refused('nothing'), warn('claude-global: nothing to pull.'));
    assert.deepStrictEqual(refused('nothing', {}, 'push'), warn('claude-global: nothing to push.'));
    assert.deepStrictEqual(refused('not-ok'), warn("claude-global: can't read this repo. Use Sync."));
    assert.deepStrictEqual(refused('no-origin'), warn("claude-global: can't read this repo. Use Sync."));
  }));

  // Request failures
  check(test('failure lines: read-only, bad token, failed; a 403 maps through refusalKind', () => {
    assert.deepStrictEqual(quickFailureLine('claude-global', 'read-only'), { text: `claude-global: ${READ_ONLY_TEXT}`, tone: 'warn' });
    assert.deepStrictEqual(quickFailureLine('claude-global', 'bad-token'), { text: 'claude-global: the server refused the Answer token — set it under Settings › Local › Connection.', tone: 'warn' });
    assert.deepStrictEqual(quickFailureLine('claude-global', 'failed'), { text: 'claude-global: the request failed.', tone: 'warn' });
    assert.strictEqual(quickFailureKind(403, { error: 'read-only from this network' }), 'read-only');
    assert.strictEqual(quickFailureKind(403, { error: 'bad token' }), 'bad-token');
    assert.strictEqual(quickFailureKind(500, { error: 'git quick failed' }), 'failed');
  }));

  check(test('a request-guard 403 is a failure that shows the guard text, never the token text', () => {
    for (const error of ['host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)', 'cross-site request refused']) {
      const kind = quickFailureKind(403, { error });
      assert.strictEqual(kind, 'failed');
      assert.deepStrictEqual(quickFailureLine('claude-global', kind, { error }), { text: `claude-global: ${error}`, tone: 'warn' });
    }
    assert.deepStrictEqual(quickFailureLine('claude-global', 'failed', { error: 'git quick failed' }), { text: 'claude-global: the request failed.', tone: 'warn' });
  }));

  // Note expiry
  check(test('the note expires strictly after 30s on the client clock', () => {
    assert.strictEqual(QUICK_NOTE_TTL_MS, 30_000);
    assert.strictEqual(quickNoteExpired(0, 30_000), false);
    assert.strictEqual(quickNoteExpired(0, 30_001), true);
  }));

  // quickSyncState: the remembered sync's phase, read into the menu's syncState
  check(test('quickSyncState: no remembered run and no POST out is idle', () => assert.strictEqual(quickSyncState(null, false), 'idle')));
  check(test('quickSyncState: an ended or failed run is idle', () => {
    assert.strictEqual(quickSyncState({ kind: 'ended' }, false), 'idle');
    assert.strictEqual(quickSyncState({ kind: 'failed', error: 'boom' }, false), 'idle');
  }));
  check(test('quickSyncState: a live session is running, even with a POST out', () => {
    const session = { id: 's1' } as Session;
    assert.strictEqual(quickSyncState({ kind: 'running', session }, false), 'running');
    assert.strictEqual(quickSyncState({ kind: 'running', session }, true), 'running');
  }));
  check(test('quickSyncState: launching, unseen or this repo\'s own POST out is busy', () => {
    assert.strictEqual(quickSyncState({ kind: 'launching' }, false), 'busy');
    assert.strictEqual(quickSyncState({ kind: 'unseen' }, false), 'busy');
    assert.strictEqual(quickSyncState(null, true), 'busy');
    assert.strictEqual(quickSyncState({ kind: 'ended' }, true), 'busy');
  }));
  check(test('quickSyncState: running and busy both block quick pull and push; idle does not', () => {
    const repo = ok({ trunkVsOrigin: { ahead: 1, behind: 1 } });
    for (const phase of [{ kind: 'running' as const, session: { id: 's1' } as Session }, { kind: 'launching' as const }]) {
      const m = quickMenu(as(repo), ctx({ syncState: quickSyncState(phase, false) }));
      assert.deepStrictEqual([m.pull, m.push], [off('Sync is running'), off('Sync is running')]);
    }
    const idle = quickMenu(as(repo), ctx({ syncState: quickSyncState(null, false) }));
    assert.notStrictEqual(idle.pull.sub, 'Sync is running');
    assert.notStrictEqual(idle.push.sub, 'Sync is running');
  }));

  console.log(`\ngit-quick-client: ${pass}/${total} passed`);
  return total - pass;
}

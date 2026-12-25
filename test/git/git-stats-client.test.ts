/**
 * Client domain logic of the Git sub-view (`client/src/lib/gitLayouts.ts`, `gitStatsText.ts`, `gitBar.ts`, `gitPoll.ts`, `gitClock.ts`): the layout switcher's
 * rules, every string of spec §6's copy table, the divergence bar's scale and the poll schedule. All pure, so no React and no
 * DOM.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FetchClock, GitBranch, GitStatsResponse, RepoGitStats } from '../../shared/types.js';
import { OWNED_KEYS } from '../../client/src/hooks/useSettings.js';
import { DEFAULT_GIT_LAYOUT, GIT_LAYOUTS, WIDE_ONLY_GIT_LAYOUTS, drawableGitLayout, gitLayoutsFor, isGitLayout, parseGitLayout } from '../../client/src/lib/gitLayouts.js';
import {
  FETCH_NEEDS_TOKEN, GIT_BAND_SUB, GIT_CLOCK_NAME, GIT_LOAD_FAILED, GIT_LOADING, GIT_NO_OPEN_BRANCHES, GIT_NO_PINS, GIT_POP_LABEL, GIT_UPDATE_FAILED,
  KEY_NOW, METER_FETCH, METER_NEXT, METER_SYNC, READ_FAILED, READ_FETCHING, READ_OFF, READ_OVERDUE, READ_PENDING, READ_SYNCING, ROW_FETCH_ALL, ROW_LOCAL_SYNC,
  GIT_CLEAN_LINE, SYNC_ROW_FAILED_SUB, SYNC_ROW_SUB,
  fetchPeriodText, fetchRowSub, fetchTroubleWord,
  gitBranchChipText, gitFirstLoadText, gitBranchCounts, gitFetchedAgeText, gitFetchedText, gitMergedText, gitMoreText, gitNotShownText, gitStateSentence,
  gitInspectorAgoText, gitTroubleLines, gitTrunkVsOriginText, gitWhyLine, gitUncommittedText, gitUpstreamText, gitVisibleBranches,
} from '../../client/src/lib/gitStatsText.js';
import { formatAgo } from '../../client/src/lib/format.js';
import type { GitAssessed, GitLevel, GitProblem } from '../../client/src/lib/gitLevels.js';
import { GIT_BAR_HALF_PX, GIT_BAR_MIN_PX, gitBarMax, gitBarWidth } from '../../client/src/lib/gitBar.js';
import { GIT_POLL_MS, gitStatsAnswer, gitStatsUrl, isGitStatsBody, startGitPoll } from '../../client/src/lib/gitPoll.js';
import {
  FETCH_FOLLOW_MS, GIT_FETCH_OPTIONS, countdownText, createFollowTracker, createPollGate, fetchFailureOf, fetchKeyState, fetchKeyStateOf, fetchReading, fetchStartBlocked, followUp, skewOf,
  syncReading,
} from '../../client/src/lib/gitClock.js';
import { SYNC_NEEDS_TOKEN } from '../../client/src/lib/gitSync.js';
import { READ_ONLY_TEXT } from '../../client/src/lib/writeRefusal.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

type Ok = Extract<RepoGitStats, { state: 'ok' }>;

/** A clean, level, no-branch repo on main with an origin: the quiet baseline every case overrides one field of. */
function okRepo(name: string, over: Partial<Ok> = {}): Ok {
  return {
    dirName: name, name, path: `/p/${name}`, state: 'ok', toplevel: `/p/${name}`,
    branch: 'main', detachedSha: null, onTrunk: true, uncommitted: 0,
    trunk: 'main', hasOrigin: true, originUrl: null,
    trunkVsOrigin: { ahead: 0, behind: 0 }, trunkRefs: { local: true, origin: true }, trunkCheckedOutElsewhere: false, mainWorktree: null, syncBlocked: null, currentVsUpstream: null,
    fetchedAtMs: null, lastFetch: null, branches: [], unmergedTotal: 0, mergedCount: 0,
    ...over,
  };
}

function branch(name: string, over: Partial<GitBranch> = {}): GitBranch {
  return { name, ahead: 1, behind: 0, lastCommitMs: 0, worktreePath: null, ...over };
}

export function run(): number {
  let p = 0, f = 0;
  console.log('\ngit stats client logic');

  // ── layouts ────────────────────────────────────────────────────────────────
  if (test('GIT_LAYOUTS lists Inbox, Matrix, Inspector, Branches in order; inbox is the default; matrix is wide-only', () => {
    assert.deepStrictEqual(GIT_LAYOUTS, [
      { key: 'inbox', label: 'Inbox' }, { key: 'matrix', label: 'Matrix' }, { key: 'inspector', label: 'Inspector' }, { key: 'branches', label: 'Branches' },
    ]);
    assert.strictEqual(DEFAULT_GIT_LAYOUT, 'inbox');
    assert.deepStrictEqual([...WIDE_ONLY_GIT_LAYOUTS], ['matrix']);
  })) p++; else f++;

  if (test('drawableGitLayout: matrix on a phone draws inbox, on a laptop matrix; inbox, inspector and branches are never coerced', () => {
    assert.strictEqual(drawableGitLayout('matrix', true), 'inbox');
    assert.strictEqual(drawableGitLayout('matrix', false), 'matrix');
    assert.strictEqual(drawableGitLayout('inbox', true), 'inbox');
    assert.strictEqual(drawableGitLayout('inspector', true), 'inspector');
    assert.strictEqual(drawableGitLayout('branches', true), 'branches');
  })) p++; else f++;

  if (test('gitLayoutsFor: narrow drops matrix (inbox, inspector, branches), wide keeps all four', () => {
    assert.deepStrictEqual(gitLayoutsFor(true).map(l => l.key), ['inbox', 'inspector', 'branches']);
    assert.deepStrictEqual(gitLayoutsFor(false).map(l => l.key), ['inbox', 'matrix', 'inspector', 'branches']);
  })) p++; else f++;

  if (test('isGitLayout accepts the four keys and rejects cards, table, triage, grid and undefined', () => {
    for (const k of ['inbox', 'matrix', 'inspector', 'branches']) assert.strictEqual(isGitLayout(k), true);
    for (const k of ['cards', 'table', 'triage', 'grid', undefined]) assert.strictEqual(isGitLayout(k), false);
  })) p++; else f++;

  if (test('parseGitLayout: cards, table and triage read as inbox; matrix stays matrix; "grid", 42, null and undefined read as inbox', () => {
    for (const k of ['cards', 'table', 'triage', 'grid', 42, null, undefined]) assert.strictEqual(parseGitLayout(k), 'inbox');
    assert.strictEqual(parseGitLayout('matrix'), 'matrix');
    assert.strictEqual(parseGitLayout('branches'), 'branches');
  })) p++; else f++;

  if (test('OWNED_KEYS contains management.gitLayout, so Reset clears the choice', () => {
    assert.ok(OWNED_KEYS.includes('management.gitLayout'));
  })) p++; else f++;

  // ── copy ───────────────────────────────────────────────────────────────────
  if (test('trunk vs origin: {0,0} / {0,2} / {3,0} / {3,2}', () => {
    const t = (a: number, b: number) => gitTrunkVsOriginText(okRepo('a', { trunkVsOrigin: { ahead: a, behind: b } }));
    assert.strictEqual(t(0, 0), 'main = origin');
    assert.strictEqual(t(0, 2), 'main 2 behind origin');
    assert.strictEqual(t(3, 0), 'main 3 ahead of origin');
    assert.strictEqual(t(3, 2), 'main 3 ahead, 2 behind origin');
  })) p++; else f++;

  if (test('trunk vs origin: no remote / not on origin / only on origin / no trunk', () => {
    assert.strictEqual(
      gitTrunkVsOriginText(okRepo('a', { hasOrigin: false, trunkVsOrigin: null, trunkRefs: { local: true, origin: false } })), 'no remote');
    assert.strictEqual(
      gitTrunkVsOriginText(okRepo('a', { trunkVsOrigin: null, trunkRefs: { local: true, origin: false } })), 'main not on origin');
    assert.strictEqual(
      gitTrunkVsOriginText(okRepo('a', { trunk: 'develop', trunkVsOrigin: null, trunkRefs: { local: false, origin: true } })), 'develop only on origin');
    assert.strictEqual(
      gitTrunkVsOriginText(okRepo('a', { trunk: null, trunkVsOrigin: null, trunkRefs: null })), 'no main branch');
  })) p++; else f++;

  if (test('trunk vs origin: no trunk wins over no remote; a trunk-less repo with an origin still says "no main branch"', () => {
    assert.strictEqual(gitTrunkVsOriginText(okRepo('a', { trunk: null, hasOrigin: false, trunkVsOrigin: null, trunkRefs: null })), 'no main branch');
    assert.strictEqual(gitTrunkVsOriginText(okRepo('a', { trunk: null, hasOrigin: true, trunkVsOrigin: null, trunkRefs: null })), 'no main branch');
  })) p++; else f++;

  if (test('branch chip: the branch name, or "detached at <sha>"', () => {
    assert.strictEqual(gitBranchChipText(okRepo('a', { branch: 'feat/x' })), 'feat/x');
    assert.strictEqual(gitBranchChipText(okRepo('a', { branch: null, detachedSha: 'a1b2c3d', onTrunk: false })), 'detached at a1b2c3d');
  })) p++; else f++;

  if (test('uncommitted: 4 → "4 uncommitted", 0 → "clean"', () => {
    assert.strictEqual(gitUncommittedText(4), '4 uncommitted');
    assert.strictEqual(gitUncommittedText(0), 'clean');
  })) p++; else f++;

  if (test('fetched: null → never fetched, 2h ago → "fetched 2h ago", a future mtime clamps to "fetched 0s ago"', () => {
    assert.strictEqual(gitFetchedAgeText(null), 'never fetched');
    assert.strictEqual(gitFetchedAgeText(Date.now() - 2 * 3_600_000), 'fetched 2h ago');
    assert.strictEqual(gitFetchedAgeText(Date.now() + 5 * 60_000), 'fetched 0s ago');
  })) p++; else f++;

  if (test('more / not shown / merged counters', () => {
    assert.strictEqual(gitMoreText(8), '+3 more');
    assert.strictEqual(gitNotShownText(60), '10 more not shown (over 50)');
    assert.strictEqual(gitMergedText(7), '7 merged branches hidden');
    assert.strictEqual(gitMergedText(1), '1 merged branch hidden');
  })) p++; else f++;

  if (test('non-ok states: missing with a path, missing without, not-git, error', () => {
    assert.strictEqual(gitStateSentence({ dirName: 'a', name: 'a', path: '/x/y', state: 'missing' }), 'Folder is gone — /x/y. Unpin it under Projects.');
    assert.strictEqual(gitStateSentence({ dirName: 'a', name: 'a', path: null, state: 'missing' }), 'No session is left to tell where its folder is. Unpin it under Projects.');
    assert.strictEqual(gitStateSentence({ dirName: 'a', name: 'a', path: '/x', state: 'not-git' }), 'Not a git repository.');
    assert.strictEqual(gitStateSentence({ dirName: 'a', name: 'a', path: '/x', state: 'error', message: 'timed out' }), "Couldn't read: timed out");
  })) p++; else f++;

  if (test('page-level copy: no open branches, no pins, first fetch failed, later fetch failed', () => {
    assert.strictEqual(GIT_NO_OPEN_BRANCHES, 'no open branches');
    assert.strictEqual(GIT_NO_PINS, 'No pinned projects yet. Pin one under Projects.');
    assert.strictEqual(GIT_LOAD_FAILED, "Couldn't load git stats. Retrying every 30s.");
    assert.strictEqual(GIT_UPDATE_FAILED, "couldn't update");
  })) p++; else f++;

  if (test('before the first payload: "Loading…" while waiting, the failure sentence once the first fetch failed', () => {
    assert.strictEqual(GIT_LOADING, 'Loading…');
    assert.strictEqual(gitFirstLoadText(false), 'Loading…');
    assert.strictEqual(gitFirstLoadText(true), "Couldn't load git stats. Retrying every 30s.");
  })) p++; else f++;

  // ── branch helpers ─────────────────────────────────────────────────────────
  if (test('gitBranchCounts: numbers when ahead and behind are known, null when either is null (trunk named but no base ref, or no trunk)', () => {
    assert.deepStrictEqual(gitBranchCounts(branch('x', { ahead: 3, behind: 2 })), { ahead: 3, behind: 2 });
    assert.deepStrictEqual(gitBranchCounts(branch('x', { ahead: 0, behind: 0 })), { ahead: 0, behind: 0 });
    assert.strictEqual(gitBranchCounts(branch('x', { ahead: null, behind: null })), null);
  })) p++; else f++;

  if (test('gitVisibleBranches: newest 5 collapsed, all when expanded', () => {
    const bs = Array.from({ length: 8 }, (_, i) => branch('b' + i));
    assert.strictEqual(gitVisibleBranches(bs, false).length, 5);
    assert.strictEqual(gitVisibleBranches(bs, true).length, 8);
    assert.strictEqual(gitVisibleBranches(bs.slice(0, 5), false).length, 5);
    assert.deepStrictEqual(gitVisibleBranches(bs, false).map(b => b.name), ['b0', 'b1', 'b2', 'b3', 'b4']);
  })) p++; else f++;

  // ── divergence bar ─────────────────────────────────────────────────────────
  if (test('gitBarMax: the largest ahead or behind over every listed branch; count-less branches ignored; 0 when none carry counts', () => {
    assert.strictEqual(gitBarMax([branch('a', { ahead: 3, behind: 0 }), branch('b', { ahead: 1, behind: 12 }), branch('c', { ahead: 2, behind: 88 })]), 88);
    assert.strictEqual(gitBarMax([branch('a', { ahead: 9, behind: 2 }), branch('b', { ahead: null, behind: null })]), 9);
    assert.strictEqual(gitBarMax([branch('a', { ahead: null, behind: null })]), 0);
    assert.strictEqual(gitBarMax([]), 0);
  })) p++; else f++;

  if (test('gitBarWidth: the largest fills its half, the rest proportional, a non-zero count at least the minimum, zero draws nothing', () => {
    assert.strictEqual(GIT_BAR_HALF_PX, 44);
    assert.strictEqual(gitBarWidth(88, 88), 44);
    assert.strictEqual(gitBarWidth(44, 88), 22);
    assert.strictEqual(gitBarWidth(12, 88), 6);
    assert.strictEqual(gitBarWidth(1, 88), GIT_BAR_MIN_PX);
    assert.strictEqual(gitBarWidth(0, 88), 0);
    assert.strictEqual(gitBarWidth(0, 0), 0);
    assert.strictEqual(gitBarWidth(500, 88), 44, 'never wider than its half');
  })) p++; else f++;

  // ── poll schedule ──────────────────────────────────────────────────────────
  /** Fake clock + visibility: timers are recorded, never run on their own; `fire` runs every live one. */
  function fakePoll(visible: boolean) {
    const s = { visible, polls: 0, timers: new Map<number, { fn: () => void; ms: number }>(), next: 1, listeners: new Set<() => void>() };
    const deps = {
      poll: () => { s.polls++; },
      isVisible: () => s.visible,
      onVisibilityChange: (cb: () => void) => { s.listeners.add(cb); return () => { s.listeners.delete(cb); }; },
      setTimer: (fn: () => void, ms: number) => { const id = s.next++; s.timers.set(id, { fn, ms }); return id; },
      clearTimer: (id: unknown) => { s.timers.delete(id as number); },
    };
    const setVisible = (v: boolean) => { s.visible = v; for (const l of [...s.listeners]) l(); };
    const fire = () => { for (const t of [...s.timers.values()]) t.fn(); };
    return { s, deps, setVisible, fire };
  }

  if (test('poll: one fetch on start, then one 30s timer while visible; each tick polls', () => {
    const { s, deps, fire } = fakePoll(true);
    startGitPoll(deps);
    assert.strictEqual(s.polls, 1);
    assert.strictEqual(s.timers.size, 1);
    assert.strictEqual([...s.timers.values()][0].ms, GIT_POLL_MS);
    assert.strictEqual(GIT_POLL_MS, 30_000);
    fire(); fire();
    assert.strictEqual(s.polls, 3);
  })) p++; else f++;

  if (test('poll: started hidden fetches once and arms no timer', () => {
    const { s, deps } = fakePoll(false);
    startGitPoll(deps);
    assert.strictEqual(s.polls, 1);
    assert.strictEqual(s.timers.size, 0);
  })) p++; else f++;

  if (test('poll: going hidden drops the timer; going visible polls at once and re-arms exactly one timer', () => {
    const { s, deps, setVisible } = fakePoll(true);
    startGitPoll(deps);
    setVisible(false);
    assert.strictEqual(s.timers.size, 0);
    assert.strictEqual(s.polls, 1, 'hiding does not poll');
    setVisible(true);
    assert.strictEqual(s.polls, 2);
    assert.strictEqual(s.timers.size, 1);
    setVisible(true);
    assert.strictEqual(s.timers.size, 1, 'a repeated visible event never stacks timers');
  })) p++; else f++;

  if (test('poll: stop clears the timer and the listener, so nothing polls after unmount', () => {
    const { s, deps, setVisible, fire } = fakePoll(true);
    const stop = startGitPoll(deps);
    stop();
    assert.strictEqual(s.timers.size, 0);
    assert.strictEqual(s.listeners.size, 0);
    setVisible(true); fire();
    assert.strictEqual(s.polls, 1);
  })) p++; else f++;

  if (test('fetch options: the six intervals and their segment labels', () => {
    assert.deepStrictEqual(GIT_FETCH_OPTIONS.map(o => o.value), [0, 30, 60, 120, 300, 600]);
    assert.deepStrictEqual(GIT_FETCH_OPTIONS.map(o => o.label), ['Off', '30s', '1m', '2m', '5m', '10m']);
  })) p++; else f++;

  // ── fetch clock: readings, follow-ups, key state, copy ─────────────────────
  const NOW = 1_000_000;
  const clockOf = (over: Partial<FetchClock> = {}): FetchClock => ({ intervalSecs: 300, nextAtMs: null, runningSinceMs: null, lastEndedMs: null, ...over });
  const fread = (over: Partial<FetchClock>, extra: { ownPost?: boolean; skewMs?: number; now?: number } = {}) =>
    fetchReading({ clock: clockOf(over), ownPost: extra.ownPost ?? false, skewMs: extra.skewMs ?? 0, now: extra.now ?? NOW });

  if (test('fetchReading: countdown, fraction and tone off the next-fetch time', () => {
    const a = fread({ intervalSecs: 300, nextAtMs: NOW + 192_000 });
    assert.strictEqual(a.value, '3:12'); assert.ok(Math.abs(a.fraction - 0.36) < 0.01); assert.strictEqual(a.tone, 'green');
    assert.deepStrictEqual(fread({ intervalSecs: 30, nextAtMs: NOW + 12_000 }), { value: '12s', fraction: 0.6, tone: 'green' });
    assert.deepStrictEqual(fread({ intervalSecs: 300, nextAtMs: NOW }), { value: '0s', fraction: 1, tone: 'green' });
  })) p++; else f++;

  if (test('fetchReading: overdue only past one whole interval; a hair inside it still reads 0s', () => {
    assert.deepStrictEqual(fread({ intervalSecs: 300, nextAtMs: NOW - 300_001 }), { value: 'overdue', fraction: 1, tone: 'amber' });
    assert.strictEqual(fread({ intervalSecs: 300, nextAtMs: NOW - 299_999 }).value, '0s');
  })) p++; else f++;

  if (test('fetchReading: off, running, own POST (beats off), pending, undefined clock — and never "overdue" off a null next time', () => {
    assert.deepStrictEqual(fread({ intervalSecs: 0 }), { value: 'off', fraction: 0, tone: 'amber' });
    assert.deepStrictEqual(fread({ intervalSecs: 300, runningSinceMs: NOW - 500 }), { value: 'fetching…', fraction: 1, tone: 'live' });
    assert.strictEqual(fread({ intervalSecs: 0 }, { ownPost: true }).value, 'fetching…');
    assert.deepStrictEqual(fread({ intervalSecs: 60, nextAtMs: null }), { value: '…', fraction: 0, tone: 'green' });
    assert.strictEqual(fread({ intervalSecs: 60, nextAtMs: null }, { now: 9_000_000_000_000 }).value, '…');
    assert.deepStrictEqual(fetchReading({ clock: undefined, ownPost: false, skewMs: 0, now: NOW }), { value: '…', fraction: 0, tone: 'green' });
    assert.strictEqual(fetchReading({ clock: undefined, ownPost: true, skewMs: 0, now: NOW }).value, 'fetching…');
  })) p++; else f++;

  if (test('skew: a client clock behind the server reads the same countdown once corrected', () => {
    const S = 5_000_000;
    const skew = skewOf(S, S - 5_000);
    assert.strictEqual(skew, -5_000);
    assert.strictEqual(fetchReading({ clock: clockOf({ intervalSecs: 60, nextAtMs: S + 10_000 }), ownPost: false, skewMs: skew, now: S - 5_000 }).value, '10s');
    assert.strictEqual(fetchReading({ clock: clockOf({ intervalSecs: 60, nextAtMs: S + 10_000 }), ownPost: false, skewMs: 0, now: S - 5_000 }).value, '15s');
  })) p++; else f++;

  if (test('countdownText: ceils to whole seconds, m:ss from a minute up, floors at 0s', () => {
    const c = countdownText;
    assert.deepStrictEqual([c(60_000), c(59_400), c(58_900), c(600_000), c(0), c(-5), c(3_599_000)], ['1:00', '1:00', '59s', '10:00', '0s', '0s', '59:59']);
  })) p++; else f++;

  if (test('syncReading: syncing beats failed beats pending; a countdown fills with elapsed time', () => {
    const s = (over: Partial<Parameters<typeof syncReading>[0]>) => syncReading({ polling: false, error: false, nextPollAtMs: null, now: NOW, ...over });
    assert.deepStrictEqual(s({ polling: true, error: true }), { value: 'syncing…', fraction: 1, tone: 'live' });
    assert.deepStrictEqual(s({ error: true }), { value: 'failed', fraction: 1, tone: 'amber' });
    assert.deepStrictEqual(s({ nextPollAtMs: NOW + 12_000 }), { value: '12s', fraction: 0.6, tone: 'green' });
    assert.deepStrictEqual(s({}), { value: '…', fraction: 0, tone: 'green' });
    assert.strictEqual(s({ nextPollAtMs: NOW - 2_000 }).fraction, 1, 'a late timer clamps to full');
  })) p++; else f++;

  if (test('followUp: hidden is always null; running re-keys on each payload; due keys on the next time; the rest is null', () => {
    const fu = (over: Partial<FetchClock> | undefined, extra: { generatedAt?: number; skewMs?: number; visible?: boolean } = {}) =>
      followUp({ clock: over === undefined ? undefined : clockOf(over), generatedAt: extra.generatedAt ?? 7, skewMs: extra.skewMs ?? 0, now: NOW, visible: extra.visible ?? true });
    for (const over of [{ runningSinceMs: NOW - 1 }, { nextAtMs: NOW - 1 }, { intervalSecs: 0 }, undefined]) assert.strictEqual(fu(over, { visible: false }), null);
    assert.deepStrictEqual(fu({ runningSinceMs: 42 }, { generatedAt: 9 }), { key: 'run:42:9', delayMs: 3_000 });
    assert.notStrictEqual(fu({ runningSinceMs: 42 }, { generatedAt: 9 })!.key, fu({ runningSinceMs: 42 }, { generatedAt: 10 })!.key);
    assert.deepStrictEqual(fu({ nextAtMs: NOW - 10 }), { key: `due:${NOW - 10}`, delayMs: 3_000 });
    assert.deepStrictEqual(fu({ nextAtMs: NOW - 10 }, { generatedAt: 1 }), fu({ nextAtMs: NOW - 10 }, { generatedAt: 2 }));
    assert.strictEqual(fu({ nextAtMs: NOW + 1 }), null);
    assert.strictEqual(fu({ intervalSecs: 0, nextAtMs: NOW - 10 }), null);
    assert.strictEqual(fu({ nextAtMs: null }), null);
    assert.strictEqual(fu(undefined), null);
    assert.notStrictEqual(fu({ nextAtMs: NOW + 1_000 }, { skewMs: -2_000 }), null, 'the skew moves a time that looks future into the past');
    assert.strictEqual(FETCH_FOLLOW_MS, 3_000);
  })) p++; else f++;

  if (test('createFollowTracker: a key fires once per prefix until a different one arrives; prefixes are independent', () => {
    const t = createFollowTracker();
    assert.deepStrictEqual([t.arm('due:1'), t.arm('due:1'), t.arm('due:2'), t.arm('due:1')], [true, false, true, true]);
    assert.strictEqual(t.arm('run:1:9'), true, 'independent of the due: state');
    assert.strictEqual(t.arm('due:1'), false);
    assert.strictEqual(t.arm('run:1:9'), false);
  })) p++; else f++;

  if (test('createPollGate: one in flight, one queued, the rest dropped; end() says whether to start the queued one', () => {
    const g = createPollGate();
    assert.deepStrictEqual([g.request(), g.request(), g.request()], ['run', 'queued', 'dropped']);
    assert.strictEqual(g.end(), true);
    assert.strictEqual(g.request(), 'run');
    assert.strictEqual(g.end(), false);
  })) p++; else f++;

  if (test('fetchKeyState: the five states, against the literal copy', () => {
    const k = (over: Partial<Parameters<typeof fetchKeyState>[0]>) =>
      fetchKeyState({ tokenRequired: false, writeAccess: undefined, tokenStored: false, failure: null, pending: false, running: false, intervalSecs: 300, ...over });
    assert.deepStrictEqual(k({ tokenRequired: true }), { disabled: true, label: 'now', sub: 'Fetch all needs the Answer token — set it under Settings › Local › Connection.', subTone: 'amber' });
    assert.deepStrictEqual(k({ tokenRequired: true, tokenStored: true }), { disabled: false, label: 'now', sub: 'git fetch origin · every 5 min', subTone: null });
    assert.deepStrictEqual(k({ failure: 'refused' }), { disabled: true, label: 'now', sub: 'fetch refused: bad token — check it under Settings › Local › Connection.', subTone: 'amber' });
    assert.deepStrictEqual(k({ running: true }), { disabled: true, label: 'fetching…', sub: 'git fetch origin · every 5 min', subTone: null });
    assert.deepStrictEqual(k({ pending: true, intervalSecs: 0 }), { disabled: true, label: 'fetching…', sub: 'auto-fetch off · Settings › Shared', subTone: 'amber' });
    assert.deepStrictEqual(k({ failure: 'failed' }), { disabled: false, label: 'now', sub: "couldn't start the fetch", subTone: 'amber' });
    assert.deepStrictEqual(k({}), { disabled: false, label: 'now', sub: 'git fetch origin · every 5 min', subTone: null });
    assert.deepStrictEqual(k({ intervalSecs: 0 }), { disabled: false, label: 'now', sub: 'auto-fetch off · Settings › Shared', subTone: 'amber' });
    assert.deepStrictEqual(k({ intervalSecs: undefined }), { disabled: false, label: 'now', sub: 'git fetch origin', subTone: null });
    assert.deepStrictEqual(k({ tokenRequired: undefined, tokenStored: false }), { disabled: false, label: 'now', sub: 'git fetch origin · every 5 min', subTone: null });
    assert.strictEqual(k({ tokenRequired: true, failure: 'refused' }).sub, 'Fetch all needs the Answer token — set it under Settings › Local › Connection.', 'no token outranks a refusal');
    assert.deepStrictEqual(k({ writeAccess: 'none' }), { disabled: true, label: 'now', sub: READ_ONLY_TEXT, subTone: 'amber' });
    assert.strictEqual(k({ writeAccess: 'none', failure: 'refused' }).sub, READ_ONLY_TEXT, 'read-only outranks a refusal');
    assert.deepStrictEqual([fetchFailureOf(403), fetchFailureOf(500), fetchFailureOf('network')], ['refused', 'failed', 'failed']);
    // A read-only network's 403 is not a token refusal: its body says so, and the key reads READ_ONLY_TEXT rather than FETCH_REFUSED.
    assert.strictEqual(fetchFailureOf(403, { error: 'read-only from this network' }), 'read-only');
    assert.strictEqual(fetchFailureOf(403, { error: 'bad token' }), 'refused');
    assert.deepStrictEqual(k({ failure: 'read-only' }), { disabled: false, label: 'now', sub: READ_ONLY_TEXT, subTone: 'amber' }, 'the next press asks the server again');
    assert.strictEqual(k({ failure: 'read-only', writeAccess: 'none' }).disabled, true);
    assert.strictEqual(k({ failure: 'read-only', pending: true }).label, 'fetching…', 'a press out outranks the last answer');
    assert.strictEqual(k({ failure: 'read-only', running: true }).label, 'fetching…');
  })) p++; else f++;

  if (test('fetchKeyStateOf: the fetch control, health and clock read as fetchKeyState — a refusal disables, no failure does not', () => {
    const ctl = (failure: 'refused' | 'read-only' | 'failed' | null) => ({ tokenStored: true, failure, pending: false });
    const clock = { runningSinceMs: null, intervalSecs: 300 } as unknown as FetchClock;
    assert.strictEqual(fetchKeyStateOf(ctl('refused'), true, 'token', clock).disabled, true);
    assert.strictEqual(fetchKeyStateOf(ctl(null), true, 'token', clock).disabled, false);
    assert.strictEqual(fetchKeyStateOf(ctl('read-only'), undefined, undefined, undefined).disabled, false);
    assert.strictEqual(fetchKeyStateOf(ctl(null), undefined, undefined, { runningSinceMs: 1, intervalSecs: 300 } as unknown as FetchClock).disabled, true, 'running');
    assert.deepStrictEqual(fetchKeyStateOf(ctl('refused'), true, 'token', clock),
      fetchKeyState({ tokenRequired: true, writeAccess: 'token', tokenStored: true, failure: 'refused', pending: false, running: false, intervalSecs: 300 }));
  })) p++; else f++;

  if (test('fetchStartBlocked: a press sends nothing while pending, read-only, tokenless or refused; a read-only answer and a plain failure retry', () => {
    const b = (over: Partial<Parameters<typeof fetchStartBlocked>[0]>) =>
      fetchStartBlocked({ pending: false, writeAccess: undefined, tokenRequired: false, tokenStored: true, failure: null, ...over });
    assert.strictEqual(b({}), false);
    assert.strictEqual(b({ failure: 'failed' }), false);
    assert.strictEqual(b({ failure: 'refused' }), true);
    assert.strictEqual(b({ failure: 'read-only' }), false);
    assert.strictEqual(b({ pending: true }), true);
    assert.strictEqual(b({ writeAccess: 'none' }), true);
    assert.strictEqual(b({ tokenRequired: true, tokenStored: false }), true);
  })) p++; else f++;

  if (test('GitParts.tsx: the Retry fetch key reads the shared gate, with no inline copy of it', () => {
    const src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/src/components/management/GitParts.tsx'), 'utf8');
    const retry = src.slice(src.indexOf('{retry && ('), src.indexOf("'Retry fetch'"));
    assert.ok(retry.length > 0, 'the Retry fetch key was not found');
    assert.match(retry, /disabled=\{[^}]*fetchKeyStateOf\(/, 'the Retry key\'s disabled must come from fetchKeyStateOf');
    assert.ok(!src.includes("writeAccess === 'none'"), "GitParts.tsx carries its own writeAccess === 'none' gate");
  })) p++; else f++;

  if (test('useGitFetch.ts: start() refuses through fetchStartBlocked, reading the last failure', () => {
    const src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/src/hooks/useGitFetch.ts'), 'utf8');
    assert.match(src, /if \(fetchStartBlocked\(\{[^}]*\bfailure\b[^}]*\}\)\) return;/);
  })) p++; else f++;

  if (test('gitFetchedText: trouble word with the age, lock and old payloads read plain, running + origin reads fetching…', () => {
    const clock = clockOf();
    const day2 = Date.now() - 2 * 86_400_000;
    const err = (error: 'auth' | 'offline' | 'timeout' | 'other' | 'lock', fetchedAtMs: number | null = day2) => okRepo('a', { fetchedAtMs, lastFetch: { atMs: 1, error } });
    assert.deepStrictEqual(gitFetchedText(err('auth'), clock), { text: 'needs auth · fetched 2d ago', tone: 'warn' });
    assert.deepStrictEqual(gitFetchedText(err('auth', null), clock), { text: 'needs auth · never fetched', tone: 'warn' });
    assert.strictEqual(gitFetchedText(err('offline'), clock).text, 'offline · fetched 2d ago');
    assert.strictEqual(gitFetchedText(err('timeout'), clock).text, 'fetch timed out · fetched 2d ago');
    assert.strictEqual(gitFetchedText(err('other'), clock).text, 'fetch failed · fetched 2d ago');
    assert.deepStrictEqual(gitFetchedText(err('lock'), clock), { text: 'fetched 2d ago', tone: null });
    const running = clockOf({ runningSinceMs: NOW });
    assert.deepStrictEqual(gitFetchedText(err('auth'), running), { text: 'fetching…', tone: 'live' }, 'running outranks trouble');
    assert.deepStrictEqual(gitFetchedText(okRepo('a', { fetchedAtMs: day2 }), running), { text: 'fetching…', tone: 'live' });
    assert.deepStrictEqual(gitFetchedText(okRepo('a', { fetchedAtMs: day2, hasOrigin: false }), running), { text: 'fetched 2d ago', tone: null });
    assert.deepStrictEqual(gitFetchedText(okRepo('a', { fetchedAtMs: day2, lastFetch: { atMs: 1, error: null } }), clock), { text: 'fetched 2d ago', tone: null });
    // Review Focus 5: an older server's payload has neither `lastFetch` nor a clock.
    const old = okRepo('a', { fetchedAtMs: day2 }) as Partial<Ok>; delete old.lastFetch;
    assert.deepStrictEqual(gitFetchedText(old as Ok, undefined), { text: 'fetched 2d ago', tone: null });
    assert.deepStrictEqual(gitTroubleLines([old as Ok], undefined), []);
  })) p++; else f++;

  if (test('fetchTroubleWord and gitTroubleLines: skips lock and non-ok repos, keeps pin order', () => {
    assert.deepStrictEqual((['auth', 'offline', 'timeout', 'other', 'lock'] as const).map(fetchTroubleWord), ['needs auth', 'offline', 'fetch timed out', 'fetch failed', '']);
    const gone: RepoGitStats = { dirName: 'g', name: 'g', path: null, state: 'missing' };
    const lines = gitTroubleLines([
      okRepo('z', { lastFetch: { atMs: 1, error: 'offline' }, fetchedAtMs: null }), gone, okRepo('lk', { lastFetch: { atMs: 1, error: 'lock' } }),
      okRepo('fine', { lastFetch: { atMs: 1, error: null } }), okRepo('a', { lastFetch: { atMs: 1, error: 'auth' }, fetchedAtMs: Date.now() - 3_600_000 }),
    ], clockOf());
    assert.deepStrictEqual(lines, [
      { dirName: 'z', name: 'z', word: 'offline', age: 'never fetched' },
      { dirName: 'a', name: 'a', word: 'needs auth', age: 'fetched 1h ago' },
    ]);
  })) p++; else f++;

  if (test('fetchRowSub and fetchPeriodText: exact strings; the two token sentences share their tail', () => {
    assert.deepStrictEqual([30, 60, 120, 300, 600].map(fetchPeriodText), ['every 30s', 'every 1 min', 'every 2 min', 'every 5 min', 'every 10 min']);
    assert.deepStrictEqual([undefined, 0, 30, 60, 600].map(fetchRowSub),
      ['git fetch origin', 'auto-fetch off · Settings › Shared', 'git fetch origin · every 30s', 'git fetch origin · every 1 min', 'git fetch origin · every 10 min']);
    assert.ok(FETCH_NEEDS_TOKEN.endsWith('Settings › Local › Connection.') && SYNC_NEEDS_TOKEN.endsWith('Settings › Local › Connection.'));
  })) p++; else f++;

  if (test('chip copy table: meter words, labels, row names, band sub', () => {
    assert.deepStrictEqual([READ_SYNCING, READ_FETCHING, READ_FAILED, READ_OFF, READ_OVERDUE, READ_PENDING], ['syncing…', 'fetching…', 'failed', 'off', 'overdue', '…']);
    assert.deepStrictEqual([METER_SYNC, METER_FETCH, METER_NEXT, ROW_LOCAL_SYNC, ROW_FETCH_ALL, KEY_NOW], ['SYNC', 'FETCH', 'next', 'Local sync', 'Fetch all', 'now']);
    assert.deepStrictEqual([GIT_CLOCK_NAME, GIT_POP_LABEL], ['Sync and fetch clocks', 'Sync and fetch']);
    assert.deepStrictEqual([SYNC_ROW_SUB, SYNC_ROW_FAILED_SUB], ['re-reads the repos on disk · every 30s', "couldn't update · retrying every 30s"]);
    assert.strictEqual(GIT_BAND_SUB, 'Local state of your pinned repos. Fetches from origin on the timer set in Settings; pulls and pushes only when you pick them.');
  })) p++; else f++;

  if (test('poll schedule report: arm, every fire, hide, show and stop say when the next poll is — and null only when a timer was cleared', () => {
    const { s, deps, setVisible, fire } = fakePoll(true);
    let t = 500;
    const seen: (number | null)[] = [];
    const stop = startGitPoll({ ...deps, now: () => t, onSchedule: n => { seen.push(n); } });
    assert.deepStrictEqual(seen, [30_500]);
    t = 30_500; fire();
    assert.deepStrictEqual(seen, [30_500, 60_500], 'a repeating timer reports again on each fire');
    assert.strictEqual(s.polls, 2);
    setVisible(false);
    assert.deepStrictEqual(seen, [30_500, 60_500, null]);
    t = 40_000; setVisible(true);
    assert.deepStrictEqual(seen, [30_500, 60_500, null, 70_000], 'the show-side disarm found no timer, so no second null');
    stop();
    assert.deepStrictEqual(seen, [30_500, 60_500, null, 70_000, null]);
    stop();
    assert.strictEqual(seen.length, 5, 'a second stop clears nothing, so says nothing');
  })) p++; else f++;

  if (test('poll schedule report: both hooks are optional, and started hidden reports nothing', () => {
    const { deps } = fakePoll(true);
    startGitPoll(deps);
    const seen: (number | null)[] = [];
    startGitPoll({ ...fakePoll(false).deps, onSchedule: n => { seen.push(n); } });
    assert.deepStrictEqual(seen, []);
  })) p++; else f++;

  // ── current branch vs its upstream ─────────────────────────────────────────
  const onFeat = (up: Ok['currentVsUpstream'], over: Partial<Ok> = {}) =>
    okRepo('a', { branch: 'feat', onTrunk: false, currentVsUpstream: up, ...over });
  const featUp = (ahead: number, behind: number): Ok['currentVsUpstream'] => ({ upstream: 'origin/feat', counts: { ahead, behind } });

  if (test('gitUpstreamText: behind, ahead, both, gone; level, absent and origin/<trunk> hide; origin/main shown when there is no trunk', () => {
    assert.strictEqual(gitUpstreamText(onFeat(featUp(0, 2))), '2 behind origin/feat');
    assert.strictEqual(gitUpstreamText(onFeat(featUp(1, 0))), '1 ahead of origin/feat');
    assert.strictEqual(gitUpstreamText(onFeat(featUp(1, 2))), '1 ahead, 2 behind origin/feat');
    assert.strictEqual(gitUpstreamText(onFeat({ upstream: 'origin/feat', counts: null })), 'origin/feat gone');
    assert.strictEqual(gitUpstreamText(onFeat(featUp(0, 0))), null);
    assert.strictEqual(gitUpstreamText(onFeat(null)), null);
    const older = onFeat(null) as Partial<Ok>;
    delete older.currentVsUpstream; // a payload from a server that predates the field
    assert.strictEqual(gitUpstreamText(older as Ok), null);
    const onMain = { upstream: 'origin/main', counts: { ahead: 0, behind: 3 } };
    assert.strictEqual(gitUpstreamText(onFeat(onMain, { trunk: 'main' })), null);
    assert.strictEqual(gitUpstreamText(onFeat(onMain, { trunk: null, trunkVsOrigin: null, trunkRefs: null })), '3 behind origin/main');
  })) p++; else f++;

  // ── Inspector row: why line and fetch age ────────────────────────────────
  const why = (level: GitLevel, problems: GitProblem[]): GitAssessed => ({ repo: okRepo('w'), problems, level, weight: 0, verbs: [] });
  const note: GitProblem = { sev: 1, k: 'stale', short: '2 stale branches', text: '2 branches are stale' };
  const worst: GitProblem = { sev: 3, k: 'dirty', short: 'dirty', text: '3 files uncommitted' };

  if (test('gitWhyLine: quiet → the first note in short, else the clean line; needs and look → the worst problem in full', () => {
    assert.strictEqual(gitWhyLine(why('quiet', [])), GIT_CLEAN_LINE);
    assert.strictEqual(GIT_CLEAN_LINE, 'clean · in step');
    assert.strictEqual(gitWhyLine(why('quiet', [note])), '2 stale branches');
    assert.strictEqual(gitWhyLine(why('quiet', [{ sev: 1, k: 'stale', text: 'no short' } as GitProblem])), GIT_CLEAN_LINE);
    assert.strictEqual(gitWhyLine(why('needs', [worst, note])), '3 files uncommitted');
    assert.strictEqual(gitWhyLine(why('look', [note])), '2 branches are stale');
  })) p++; else f++;

  if (test('gitInspectorAgoText: unreadable → empty; live fetch → fetching…; never fetched → never; else the bare age', () => {
    assert.strictEqual(gitInspectorAgoText({ dirName: 'g', name: 'g', path: '/p/g', state: 'missing' } as RepoGitStats, clockOf()), '');
    assert.strictEqual(gitInspectorAgoText(okRepo('a', { fetchedAtMs: Date.now() - 60_000 }), clockOf({ runningSinceMs: Date.now() })), READ_FETCHING);
    assert.strictEqual(gitInspectorAgoText(okRepo('a', { fetchedAtMs: null }), clockOf()), 'never');
    const at = Date.now() - 5 * 60_000;
    assert.strictEqual(gitInspectorAgoText(okRepo('a', { fetchedAtMs: at }), clockOf()), formatAgo(at));
  })) p++; else f++;

  // ── the stale-first poll: what each request asks for, what each answer does ─
  if (test('case 22 — gitStatsUrl: the first poll takes the stale read; later ones ask fresh=1 only when the user asked', () => {
    assert.strictEqual(gitStatsUrl(true), '/api/git-stats?stale=ok');
    assert.strictEqual(gitStatsUrl(true, true), '/api/git-stats?stale=ok');
    assert.strictEqual(gitStatsUrl(true, false), '/api/git-stats?stale=ok');
    assert.strictEqual(gitStatsUrl(false, true), '/api/git-stats?fresh=1');
    assert.strictEqual(gitStatsUrl(false, false), '/api/git-stats');
    assert.strictEqual(gitStatsUrl(false), '/api/git-stats');
  })) p++; else f++;

  const T = 1_700_000_000_000;
  const body: GitStatsResponse = { repos: [okRepo('a')], fetch: clockOf(), generatedAt: T - 2_000 };

  if (test('gitStatsAnswer: a stale body stamps nothing and polls again at once', () => {
    assert.deepStrictEqual(gitStatsAnswer({ ...body, stale: true }, T), { stamp: null, followUp: true });
  })) p++; else f++;

  if (test('gitStatsAnswer: a fresh body stamps the receipt and the skew, and asks for nothing more', () => {
    assert.deepStrictEqual(gitStatsAnswer(body, T), { stamp: { updatedAt: T, skewMs: skewOf(T - 2_000, T) }, followUp: false });
    assert.strictEqual(skewOf(T - 2_000, T), 2_000);
  })) p++; else f++;

  if (test('isGitStatsBody: only an object with a repos array', () => {
    for (const x of [null, {}, { repos: 'x' }]) assert.strictEqual(isGitStatsBody(x), false, JSON.stringify(x));
    assert.strictEqual(isGitStatsBody({ repos: [], fetch: clockOf(), generatedAt: T }), true);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

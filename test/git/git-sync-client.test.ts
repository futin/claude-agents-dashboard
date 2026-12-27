/**
 * Client domain logic of the Git Sync button (`client/src/lib/gitSync.ts`, git-stats spec §9): who gets a button, the spawn request it posts, the phase
 * of a remembered run, the stored-runs parser and every string the button and its note show. All pure, so no React and no DOM.
 */
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assessGitRepo, isOkAssessed } from '../../client/src/lib/gitLevels.js';
import { quickMenu, quickSyncState, type QuickCtx } from '../../client/src/lib/gitQuick.js';
import { reconcileRuns } from '../../client/src/lib/gitSyncRuns.js';
import type { LaunchingSession, RepoGitStats, Session, SessionsResponse } from '../../shared/types.js';
import { DEFAULT_SETTINGS } from '../../client/src/lib/settings.js';
import { EFFORTS, MODELS, NAME_CAP, NAME_RE } from '../../client/src/lib/spawnOptions.js';
import {
  GIT_SYNC_PROMPT, SYNC_NEEDS_TOKEN, SYNC_NEVER_SEEN_TTL_MS, SYNC_RUNS_KEY, SYNC_UNSEEN_TTL_MS,
  canSync, parseSyncRuns, runFor, syncFailedText, syncKeyDisabled, syncKeyLabel, syncLaunchErrorText, syncOffText, syncPhase, syncRequest, syncSessionName,
  type SyncPhase, type SyncRun,
} from '../../client/src/lib/gitSync.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

type Ok = Extract<RepoGitStats, { state: 'ok' }>;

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

/** Only the fields `syncPhase` reads are meaningful; the rest satisfy the type. */
function session(id: string, status: Session['status']): Session {
  return { id, status } as Session;
}

function payload(sessions: Session[], launching?: LaunchingSession[]): SessionsResponse {
  return { sessions, launching } as SessionsResponse;
}

function launchingEntry(sessionId: string, state: LaunchingSession['state'], error?: string): LaunchingSession {
  const l: LaunchingSession = { sessionId, projectName: 'repo', projectPath: '/p/repo', prompt: GIT_SYNC_PROMPT, startedAtMs: 0, state };
  if (error !== undefined) l.error = error;
  return l;
}

/** A run whose session row has been seen at least once; `RUN_NEW` is one fresh from its launch. */
const RUN: SyncRun = { sessionId: 's1', dirName: 'd1', name: 'repo', launchedAtMs: 1_000_000, seen: true };
const RUN_NEW: SyncRun = { ...RUN, seen: false };
const MIN = 60 * 1000;
const HOUR = 60 * 60 * 1000;
const SYNC_DEFAULTS = { syncModel: DEFAULT_SETTINGS.syncModel, syncEffort: DEFAULT_SETTINGS.syncEffort };
/** What `/api/health` says on a stock host with Remote answers on. */
const HOST = { syncPermissionMode: 'auto', remoteAnswer: true } as const;

export function run(): number {
  console.log('\n=== client/lib/gitSync.ts ===\n');
  let p = 0;
  let f = 0;

  if (test('syncOffText: worktree and unlisted say why; null, or a repo from an older server without the field, says nothing', () => {
    assert.strictEqual(syncOffText(okRepo('a', { syncBlocked: 'worktree' })), "This pin is a git worktree. Sync runs only in the repo's main checkout.");
    assert.strictEqual(syncOffText(okRepo('a', { syncBlocked: 'unlisted' })), "Sessions can't start from this pin, so Sync can't run here.");
    assert.strictEqual(syncOffText(okRepo('a')), null);
    const { syncBlocked: _, ...old } = okRepo('a');
    assert.strictEqual(syncOffText(old as Ok), null);
  })) p++; else f++;

  if (test('a blocked repo still passes canSync, so Pull and Push keep their menu', () => {
    assert.strictEqual(canSync(okRepo('a', { syncBlocked: 'worktree' })), true);
    assert.strictEqual(canSync(okRepo('a', { syncBlocked: 'unlisted' })), true);
  })) p++; else f++;

  if (test('only an ok repo with an origin can sync', () => {
    assert.strictEqual(canSync(okRepo('a')), true);
    assert.strictEqual(canSync(okRepo('a', { hasOrigin: false })), false);
    assert.strictEqual(canSync({ dirName: 'a', name: 'a', path: null, state: 'missing' }), false);
    assert.strictEqual(canSync({ dirName: 'a', name: 'a', path: '/p/a', state: 'not-git' }), false);
    assert.strictEqual(canSync({ dirName: 'a', name: 'a', path: '/p/a', state: 'error', message: 'git status timed out after 5s' }), false);
  })) p++; else f++;

  if (test('defaults post the pin, the prompt, the name, the host mode, remote control and one-shot, and no model or effort key', () => {
    assert.deepStrictEqual(syncRequest(okRepo('repo', { dirName: 'd1' }), SYNC_DEFAULTS, HOST), {
      project: 'd1', prompt: GIT_SYNC_PROMPT, name: 'git-sync repo', permissionMode: 'auto', remoteControl: true, oneShot: true,
    });
  })) p++; else f++;

  if (test('every sync launch is one-shot, so the run ends when its last turn does', () => {
    assert.strictEqual(syncRequest(okRepo('repo'), SYNC_DEFAULTS, HOST).oneShot, true);
    assert.strictEqual(syncRequest(okRepo('repo'), SYNC_DEFAULTS, { syncPermissionMode: 'plan', remoteAnswer: false }).oneShot, true);
  })) p++; else f++;

  if (test('session name keeps a plain repo name and dashes every character the server rejects', () => {
    assert.strictEqual(syncSessionName('claude-agents-dashboard'), 'git-sync claude-agents-dashboard');
    assert.strictEqual(syncSessionName('café+ü'), 'git-sync caf---');
  })) p++; else f++;

  if (test('a 70-character repo name is cut to the 60-character cap', () => {
    const name = syncSessionName('x'.repeat(70));
    assert.strictEqual(name.length, 60);
    assert.strictEqual(NAME_CAP, 60);
    assert.ok(name.startsWith('git-sync '));
  })) p++; else f++;

  if (test('every session name passes NAME_RE, and NAME_RE matches the server literal', () => {
    for (const n of ['claude-agents-dashboard', 'café+ü', 'x'.repeat(70)]) assert.ok(NAME_RE.test(syncSessionName(n)), n);
    const src = readFileSync(resolve(ROOT, 'server/lib/spawn.ts'), 'utf8');
    const m = src.match(/^const NAME_RE = \/(.+)\/;$/m);
    assert.ok(m, 'found the server NAME_RE line');
    assert.strictEqual(NAME_RE.source, m[1]);
  })) p++; else f++;

  if (test('a picked model and effort are both sent', () => {
    const req = syncRequest(okRepo('repo'), { syncModel: MODELS[0], syncEffort: EFFORTS[0] }, HOST);
    assert.strictEqual(req.model, MODELS[0]);
    assert.strictEqual(req.effort, EFFORTS[0]);
  })) p++; else f++;

  if (test('the host SYNC_PERMISSION_MODE is sent as published', () => {
    assert.strictEqual(syncRequest(okRepo('repo'), SYNC_DEFAULTS, { ...HOST, syncPermissionMode: 'plan' }).permissionMode, 'plan');
  })) p++; else f++;

  if (test('an older server with no syncPermissionMode gets no permissionMode key', () => {
    assert.strictEqual('permissionMode' in syncRequest(okRepo('repo'), SYNC_DEFAULTS, { remoteAnswer: true }), false);
  })) p++; else f++;

  if (test('remote control follows Remote answers: off when it is off or not known yet', () => {
    assert.strictEqual(syncRequest(okRepo('repo'), SYNC_DEFAULTS, { ...HOST, remoteAnswer: false }).remoteControl, false);
    assert.strictEqual(syncRequest(okRepo('repo'), SYNC_DEFAULTS, { syncPermissionMode: 'auto' }).remoteControl, false);
  })) p++; else f++;

  if (test('no payload yet reads unseen, never ended', () => {
    assert.deepStrictEqual(syncPhase(RUN, null, RUN.launchedAtMs + 48 * HOUR), { kind: 'unseen' });
  })) p++; else f++;

  if (test('a launching entry reads launching', () => {
    assert.deepStrictEqual(syncPhase(RUN, payload([], [launchingEntry('s1', 'launching')]), RUN.launchedAtMs), { kind: 'launching' });
  })) p++; else f++;

  if (test('a failed launch reads failed with its error, or null without one', () => {
    assert.deepStrictEqual(syncPhase(RUN, payload([], [launchingEntry('s1', 'failed', 'boom')]), RUN.launchedAtMs), { kind: 'failed', error: 'boom' });
    assert.deepStrictEqual(syncPhase(RUN, payload([], [launchingEntry('s1', 'failed')]), RUN.launchedAtMs), { kind: 'failed', error: null });
  })) p++; else f++;

  if (test('a working or question row reads running and carries the row', () => {
    const working = session('s1', 'working');
    assert.deepStrictEqual(syncPhase(RUN, payload([working]), RUN.launchedAtMs), { kind: 'running', session: working });
    assert.strictEqual(syncPhase(RUN, payload([session('s1', 'question')]), RUN.launchedAtMs).kind, 'running');
  })) p++; else f++;

  if (test('a run missing from the payload an hour in reads unseen', () => {
    assert.deepStrictEqual(syncPhase(RUN, payload([]), RUN.launchedAtMs + HOUR), { kind: 'unseen' });
  })) p++; else f++;

  if (test('unseen holds until exactly 24h, then ends', () => {
    assert.strictEqual(SYNC_UNSEEN_TTL_MS, 24 * HOUR);
    assert.deepStrictEqual(syncPhase(RUN, payload([]), RUN.launchedAtMs + 24 * HOUR - 1), { kind: 'unseen' });
    assert.deepStrictEqual(syncPhase(RUN, payload([]), RUN.launchedAtMs + 24 * HOUR), { kind: 'ended' });
  })) p++; else f++;

  if (test('an idle or incomplete row reads ended', () => {
    assert.deepStrictEqual(syncPhase(RUN, payload([session('s1', 'idle')]), RUN.launchedAtMs), { kind: 'ended' });
    assert.deepStrictEqual(syncPhase(RUN, payload([session('s1', 'incomplete')]), RUN.launchedAtMs), { kind: 'ended' });
  })) p++; else f++;

  const serverError = { kind: 'server_error', text: 'API Error: 529', resetsAtMs: null };

  if (test('an API-error row with a live process is still running: a retry may follow, and it must not re-arm Sync', () => {
    const held = { ...session('s1', 'incomplete'), apiError: serverError, stopState: 'ready' } as Session;
    assert.deepStrictEqual(syncPhase(RUN, payload([held]), RUN.launchedAtMs), { kind: 'running', session: held });
    const foreign = { ...session('s1', 'incomplete'), apiError: serverError, processLive: true } as Session;
    assert.deepStrictEqual(syncPhase(RUN, payload([foreign]), RUN.launchedAtMs), { kind: 'running', session: foreign });
  })) p++; else f++;

  if (test('an API-error row ends the run once no process is left, or once the row has gone stale', () => {
    const gone = { ...session('s1', 'incomplete'), apiError: serverError } as Session;
    assert.deepStrictEqual(syncPhase(RUN, payload([gone]), RUN.launchedAtMs), { kind: 'ended' });
    const stale = { ...session('s1', 'idle'), apiError: serverError, stopState: 'ready' } as Session;
    assert.deepStrictEqual(syncPhase(RUN, payload([stale]), RUN.launchedAtMs), { kind: 'ended' });
  })) p++; else f++;

  if (test('a live process alone does not hold a run: a finished turn lingers without being a retry', () => {
    const lingering = { ...session('s1', 'incomplete'), stopState: 'ready' } as Session;
    assert.deepStrictEqual(syncPhase(RUN, payload([lingering]), RUN.launchedAtMs), { kind: 'ended' });
  })) p++; else f++;

  // #940: `verify` runs for minutes inside one tool call and writes nothing, so the row goes stale in the middle of its turn.
  const silent = { ...session('s1', 'incomplete'), turnOpen: true, stopState: 'ready' } as Session;

  if (test('a silent turn with a live process is still running: the turn is open, so Sync is not offered beside the child', () => {
    assert.deepStrictEqual(syncPhase(RUN, payload([silent]), RUN.launchedAtMs), { kind: 'running', session: silent });
    const foreign = { ...session('s1', 'incomplete'), turnOpen: true, processLive: true } as Session;
    assert.deepStrictEqual(syncPhase(RUN, payload([foreign]), RUN.launchedAtMs), { kind: 'running', session: foreign });
  })) p++; else f++;

  if (test('a silent turn ends the run once no process is left', () => {
    const gone = { ...session('s1', 'incomplete'), turnOpen: true } as Session;
    assert.deepStrictEqual(syncPhase(RUN, payload([gone]), RUN.launchedAtMs), { kind: 'ended' });
  })) p++; else f++;

  if (test('reconcileRuns keeps a run across a silent turn, and ends it once when the row goes idle', () => {
    const runs = { '/p/a': RUN };
    const held = reconcileRuns(runs, payload([silent]), RUN.launchedAtMs);
    assert.strictEqual(held.runs, runs);
    assert.deepStrictEqual(held.ended, []);
    const idle = payload([session('s1', 'idle')]);
    const over = reconcileRuns(held.runs, idle, RUN.launchedAtMs);
    assert.deepStrictEqual(over.runs, {});
    assert.deepStrictEqual(over.ended, ['/p/a']);
    assert.deepStrictEqual(reconcileRuns(over.runs, idle, RUN.launchedAtMs).ended, []);
  })) p++; else f++;

  if (test('reconcileRuns keeps a run across the poll that shows a retryable API error', () => {
    const runs = { '/p/a': RUN };
    const r = reconcileRuns(runs, payload([{ ...session('s1', 'incomplete'), apiError: serverError, stopState: 'ready' } as Session]), RUN.launchedAtMs);
    assert.strictEqual(r.runs, runs);
    assert.deepStrictEqual(r.ended, []);
  })) p++; else f++;

  if (test("another session's row does not decide this run", () => {
    assert.deepStrictEqual(syncPhase(RUN, payload([session('s2', 'idle')]), RUN.launchedAtMs + HOUR), { kind: 'unseen' });
  })) p++; else f++;

  if (test('a launching entry beats a row for the same id', () => {
    assert.deepStrictEqual(
      syncPhase(RUN, payload([session('s1', 'idle')], [launchingEntry('s1', 'launching')]), RUN.launchedAtMs), { kind: 'launching' }
    );
  })) p++; else f++;

  if (test('two pins on one toplevel share one run; a non-ok repo has none', () => {
    const runs = { '/p/root': RUN };
    const a = okRepo('a', { dirName: 'da', toplevel: '/p/root' });
    const b = okRepo('b', { dirName: 'db', toplevel: '/p/root' });
    assert.strictEqual(runFor(runs, a), RUN);
    assert.strictEqual(runFor(runs, b), RUN);
    assert.strictEqual(runFor(runs, { dirName: 'da', name: 'a', path: null, state: 'missing' }), null);
  })) p++; else f++;

  if (test('a stored blob that is not a plain object parses to {}', () => {
    for (const raw of [null, 'x', [], 42]) assert.deepStrictEqual(parseSyncRuns(raw), {}, JSON.stringify(raw));
  })) p++; else f++;

  if (test('a valid two-entry blob parses unchanged', () => {
    const raw = { '/p/a': RUN, '/p/b': { ...RUN, sessionId: 's2', dirName: 'd2' } };
    assert.deepStrictEqual(parseSyncRuns(raw), raw);
  })) p++; else f++;

  if (test('an entry with a non-number launchedAtMs is dropped, its sibling kept', () => {
    assert.deepStrictEqual(parseSyncRuns({ '/p/a': RUN, '/p/b': { ...RUN, launchedAtMs: 'soon' } }), { '/p/a': RUN });
  })) p++; else f++;

  if (test('an entry missing name is dropped', () => {
    const { name: _drop, ...noName } = RUN;
    assert.deepStrictEqual(parseSyncRuns({ '/p/a': noName }), {});
  })) p++; else f++;

  if (test('an entry under the empty key is dropped', () => {
    assert.deepStrictEqual(parseSyncRuns({ '': RUN }), {});
  })) p++; else f++;

  if (test('failed-launch note, with and without an error', () => {
    assert.strictEqual(syncFailedText('repo', 'boom'), 'git-sync in repo failed to start: boom');
    assert.strictEqual(syncFailedText('repo', null), 'git-sync in repo failed to start.');
  })) p++; else f++;

  if (test('launch-error note', () => {
    assert.strictEqual(syncLaunchErrorText('repo', 'unknown project'), "Sync in repo couldn't start: unknown project");
  })) p++; else f++;

  if (test('an unreadable launch reply never says the sync could not start: it may be running', () => {
    assert.strictEqual(
      syncLaunchErrorText('repo', 'The launch reply could not be read — check Sessions before trying again.'),
      'Sync in repo: The launch reply could not be read — check Sessions before trying again.'
    );
  })) p++; else f++;

  if (test('the 403 note names where the token is set', () => {
    assert.strictEqual(SYNC_NEEDS_TOKEN, 'Sync needs the Answer token — set it under Settings › Local › Connection.');
  })) p++; else f++;

  if (test('the runs key is management.syncRuns', () => {
    assert.strictEqual(SYNC_RUNS_KEY, 'management.syncRuns');
  })) p++; else f++;

  const RUN2: SyncRun = { ...RUN, sessionId: 's2', dirName: 'd2', name: 'other' };

  if (test('reconcile keeps a running run and returns the same object', () => {
    const runs = { '/p/a': RUN };
    const r = reconcileRuns(runs, payload([session('s1', 'working')]), RUN.launchedAtMs);
    assert.strictEqual(r.runs, runs);
    assert.deepStrictEqual(r.ended, []);
    assert.deepStrictEqual(r.failed, []);
  })) p++; else f++;

  if (test('reconcile drops an idle run and reports its toplevel', () => {
    const r = reconcileRuns({ '/p/a': RUN, '/p/b': RUN2 }, payload([session('s1', 'working'), session('s2', 'idle')]), RUN.launchedAtMs);
    assert.deepStrictEqual(r.runs, { '/p/a': RUN });
    assert.deepStrictEqual(r.ended, ['/p/b']);
  })) p++; else f++;

  if (test('reconcile ends a run whose repo is gone; repos are not an input', () => {
    const r = reconcileRuns({ '/p/moved': RUN }, payload([session('s1', 'incomplete')]), RUN.launchedAtMs);
    assert.deepStrictEqual(r.runs, {});
    assert.deepStrictEqual(r.ended, ['/p/moved']);
  })) p++; else f++;

  if (test('reconcile drops a failed launch into failed, not ended', () => {
    const r = reconcileRuns({ '/p/a': RUN }, payload([], [launchingEntry('s1', 'failed', 'boom')]), RUN.launchedAtMs);
    assert.deepStrictEqual(r.runs, {});
    assert.deepStrictEqual(r.ended, []);
    assert.deepStrictEqual(r.failed, [{ name: 'repo', error: 'boom' }]);
  })) p++; else f++;

  if (test('reconcile before any payload changes nothing', () => {
    const runs = { '/p/a': RUN };
    assert.strictEqual(reconcileRuns(runs, null, RUN.launchedAtMs + 48 * HOUR).runs, runs);
  })) p++; else f++;

  if (test('reconcile ends a run unseen past 24h', () => {
    const r = reconcileRuns({ '/p/a': RUN }, payload([]), RUN.launchedAtMs + 24 * HOUR);
    assert.deepStrictEqual(r.runs, {});
    assert.deepStrictEqual(r.ended, ['/p/a']);
  })) p++; else f++;

  if (test('a run whose row was never seen holds unseen until exactly 10 min, then ends', () => {
    assert.strictEqual(SYNC_NEVER_SEEN_TTL_MS, 10 * MIN);
    assert.deepStrictEqual(syncPhase(RUN_NEW, payload([]), RUN.launchedAtMs + 10 * MIN - 1), { kind: 'unseen' });
    assert.deepStrictEqual(syncPhase(RUN_NEW, payload([]), RUN.launchedAtMs + 10 * MIN), { kind: 'ended' });
  })) p++; else f++;

  if (test('a never-seen run with a launching entry reads launching an hour in', () => {
    assert.deepStrictEqual(syncPhase(RUN_NEW, payload([], [launchingEntry('s1', 'launching')]), RUN.launchedAtMs + HOUR), { kind: 'launching' });
  })) p++; else f++;

  if (test('reconcile marks a never-seen run seen once its row is running', () => {
    const runs = { '/p/a': RUN_NEW };
    const r = reconcileRuns(runs, payload([session('s1', 'working')]), RUN.launchedAtMs);
    assert.notStrictEqual(r.runs, runs);
    assert.deepStrictEqual(r.runs, { '/p/a': RUN });
    assert.deepStrictEqual(r.ended, []);
    assert.deepStrictEqual(r.failed, []);
  })) p++; else f++;

  if (test('reconcile leaves a never-seen run alone while only its launching entry shows', () => {
    const runs = { '/p/a': RUN_NEW };
    assert.strictEqual(reconcileRuns(runs, payload([], [launchingEntry('s1', 'launching')]), RUN.launchedAtMs).runs, runs);
  })) p++; else f++;

  if (test('reconcile ends a never-seen run missing past 10 min (its failure expired off the server unseen)', () => {
    const r = reconcileRuns({ '/p/a': RUN_NEW }, payload([]), RUN.launchedAtMs + 10 * MIN);
    assert.deepStrictEqual(r.runs, {});
    assert.deepStrictEqual(r.ended, ['/p/a']);
  })) p++; else f++;

  if (test('a stored entry without a boolean seen parses as never seen', () => {
    const { seen: _seen, ...old } = RUN;
    assert.deepStrictEqual(parseSyncRuns({ '/p/a': old, '/p/b': { ...old, seen: 'yes' } }), { '/p/a': RUN_NEW, '/p/b': RUN_NEW });
  })) p++; else f++;

  if (test('syncKeyLabel: pending, running, launching and unseen ignore verbs and label', () => {
    const running: SyncPhase = { kind: 'running', session: session('s1', 'working') };
    assert.strictEqual(syncKeyLabel(null, true), 'Starting…');
    assert.strictEqual(syncKeyLabel(running, true), 'Starting…');
    assert.strictEqual(syncKeyLabel(running, false), 'Syncing');
    assert.strictEqual(syncKeyLabel(running, false, { verbs: ['commit'], label: 'x' }), 'Syncing');
    assert.strictEqual(syncKeyLabel({ kind: 'launching' }, false), 'Syncing…');
    assert.strictEqual(syncKeyLabel({ kind: 'unseen' }, false), 'Syncing…');
  })) p++; else f++;

  if (test('syncKeyLabel: idle reads the label, else the verbs, else Sync', () => {
    assert.strictEqual(syncKeyLabel(null, false), 'Sync');
    assert.strictEqual(syncKeyLabel(null, false, { verbs: ['commit', 'pull'] }), 'Sync · commit + pull');
    assert.strictEqual(syncKeyLabel({ kind: 'ended' }, false), 'Sync');
    assert.strictEqual(syncKeyLabel({ kind: 'failed', error: null }, false), 'Sync');
    assert.strictEqual(syncKeyLabel({ kind: 'ended' }, false, { verbs: [] }), 'Sync');
    assert.strictEqual(syncKeyLabel({ kind: 'failed', error: null }, false, { label: 'Clean up via Sync' }), 'Clean up via Sync');
    assert.strictEqual(syncKeyLabel(null, false, { verbs: ['push'], label: 'Clean up via Sync' }), 'Clean up via Sync');
  })) p++; else f++;

  // ── syncKeyDisabled: the Sync key's rule, and its twin in the quick menu ───
  const PHASES: (SyncPhase | null)[] = [
    null, { kind: 'launching' }, { kind: 'unseen' }, { kind: 'running', session: session('s1', 'working') }, { kind: 'ended' }, { kind: 'failed', error: null },
  ];
  const kindOf = (ph: SyncPhase | null) => ph?.kind ?? 'null';
  const phaseOf = (k: string) => PHASES.find(ph => kindOf(ph) === k) ?? null;

  if (test('syncKeyDisabled: null, ended and failed with nothing pending or blocked → enabled', () => {
    for (const k of ['null', 'ended', 'failed']) assert.strictEqual(syncKeyDisabled(phaseOf(k), { pending: false, blocked: false }), false, k);
  })) p++; else f++;

  if (test('syncKeyDisabled: launching and unseen → disabled even with nothing pending', () => {
    for (const k of ['launching', 'unseen']) assert.strictEqual(syncKeyDisabled(phaseOf(k), { pending: false, blocked: false }), true, k);
  })) p++; else f++;

  if (test('syncKeyDisabled: idle with a launch POST pending → disabled', () => {
    assert.strictEqual(syncKeyDisabled(null, { pending: true, blocked: false }), true);
  })) p++; else f++;

  if (test('syncKeyDisabled: running with another POST pending → enabled (the key opens its chat)', () => {
    assert.strictEqual(syncKeyDisabled(phaseOf('running'), { pending: true, blocked: false }), false);
  })) p++; else f++;

  if (test('syncKeyDisabled: blocked → disabled in every phase', () => {
    for (const ph of PHASES) {
      for (const pending of [false, true]) assert.strictEqual(syncKeyDisabled(ph, { pending, blocked: true }), true, `${kindOf(ph)} pending=${pending}`);
    }
  })) p++; else f++;

  const menuRepo = assessGitRepo(okRepo('r'), [], Date.now());
  if (!isOkAssessed(menuRepo)) throw new Error('not an ok repo');
  const menuCtx = (ph: SyncPhase | null, pending: boolean, quickRunning: boolean): QuickCtx => ({
    writeAccess: 'open', tokenRequired: false, tokenStored: true, syncAvailable: true, syncState: quickSyncState(ph, false), quickRunning, syncPending: pending,
  });

  if (test('syncKeyDisabled vs quickMenu: KNOWN DISAGREEMENT pinned — running + a POST pending leaves the key enabled and the menu item disabled', () => {
    const ph = phaseOf('running');
    assert.strictEqual(syncKeyDisabled(ph, { pending: true, blocked: false }), false);
    assert.strictEqual(quickMenu(menuRepo, menuCtx(ph, true, false)).sync.enabled, false);
  })) p++; else f++;

  if (test('syncKeyDisabled vs quickMenu: agree on every other phase × pending × quick-op combination', () => {
    for (const ph of PHASES) {
      for (const pending of [false, true]) {
        for (const quickRunning of [false, true]) {
          if (kindOf(ph) === 'running' && pending && !quickRunning) continue;
          const key = !syncKeyDisabled(ph, { pending, blocked: quickRunning });
          assert.strictEqual(key, quickMenu(menuRepo, menuCtx(ph, pending, quickRunning)).sync.enabled, `${kindOf(ph)} pending=${pending} quick=${quickRunning}`);
        }
      }
    }
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

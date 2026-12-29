import assert from 'node:assert';

import {
  goneFolderText, goneNote, HANDOVER_NEEDS_TOKEN_TEXT, handOverErrorText, handOverFailedText, handOverNote, handOverState, resumeEligible, resumeErrorText,
  stillRunningNote, STILL_RUNNING_DETAIL,
} from '../../client/src/lib/resume.js';
import {
  DESKTOP_FAILED_TEXT, DESKTOP_HANDOVER_FAILED_TEXT, DESKTOP_OPENED_TEXT, DESKTOP_OWNED_TEXT, DESKTOP_STOP_FIRST_TEXT,
} from '../../client/src/lib/launchSurface.js';
import { NEEDS_TOKEN_TEXT } from '../../client/src/lib/answerToken.js';
import type { Session } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const NO_HOLDS = { question: false, plan: false, message: false };

// Records, not arrays: a value added to one of these unions fails the typecheck until the combinations case covers it.
const SURFACES: Record<Session['surface'], true> = { dashboard: true, local: true, cloud: true };
const STATUSES: Record<Session['status'], true> = { working: true, idle: true, question: true, incomplete: true };
const STOP_STATES: Record<NonNullable<Session['stopState']>, true> = { ready: true, stopping: true };
const NO_HOLDS_KEYS: Record<keyof typeof NO_HOLDS, true> = { question: true, plan: true, message: true };
const keys = <K extends string>(r: Record<K, true>): K[] => Object.keys(r) as K[];

export function run(): number {
  console.log('\n=== client/lib/resume.ts ===\n');
  let p = 0, f = 0;

  if (test('an ended dashboard session with nothing pending is eligible', () => {
    assert.strictEqual(resumeEligible({ surface: 'dashboard', status: 'idle' }, NO_HOLDS, true), true);
  })) p++; else f++;

  if (test('an incomplete (interrupted) dashboard session is eligible too', () => {
    assert.strictEqual(resumeEligible({ surface: 'dashboard', status: 'incomplete' }, NO_HOLDS, true), true);
  })) p++; else f++;

  if (test('a working session is not — resuming would double-run it', () => {
    assert.strictEqual(resumeEligible({ surface: 'dashboard', status: 'working' }, NO_HOLDS, true), false);
  })) p++; else f++;

  if (test('a question-status session is not — it is alive and waiting', () => {
    assert.strictEqual(resumeEligible({ surface: 'dashboard', status: 'question' }, NO_HOLDS, true), false);
  })) p++; else f++;

  if (test('terminal and cloud sessions are never eligible — dashboard-only by design', () => {
    assert.strictEqual(resumeEligible({ surface: 'local', status: 'idle' }, NO_HOLDS, true), false);
    assert.strictEqual(resumeEligible({ surface: 'local', status: 'idle', desktopOwned: true }, NO_HOLDS, true), false);
    assert.strictEqual(resumeEligible({ surface: 'cloud', status: 'idle' }, NO_HOLDS, true), false);
  })) p++; else f++;

  if (test('any held panel (question/plan/reply window) suppresses the composer', () => {
    const s = { surface: 'dashboard', status: 'idle' } as const;
    assert.strictEqual(resumeEligible(s, { ...NO_HOLDS, question: true }, true), false);
    assert.strictEqual(resumeEligible(s, { ...NO_HOLDS, plan: true }, true), false);
    assert.strictEqual(resumeEligible(s, { ...NO_HOLDS, message: true }, true), false);
  })) p++; else f++;

  if (test('spawn unavailable (or unknown yet) hides it — strict true only', () => {
    const s = { surface: 'dashboard', status: 'idle' } as const;
    assert.strictEqual(resumeEligible(s, NO_HOLDS, false), false);
    assert.strictEqual(resumeEligible(s, NO_HOLDS, undefined), false);
  })) p++; else f++;

  if (test('a live child (stopState present) suppresses the composer — a second writer on one transcript', () => {
    const s = { surface: 'dashboard', status: 'incomplete' } as const;
    assert.strictEqual(resumeEligible({ ...s, stopState: 'ready' }, NO_HOLDS, true), false);
    assert.strictEqual(resumeEligible({ ...s, stopState: 'stopping' }, NO_HOLDS, true), false);
    assert.strictEqual(resumeEligible({ ...s, status: 'idle', stopState: 'ready' }, NO_HOLDS, true), false);
  })) p++; else f++;

  if (test('a live process this server cannot signal (processLive) suppresses the composer; the same row without it is eligible', () => {
    for (const status of ['idle', 'incomplete'] as const) {
      const s = { surface: 'dashboard', status } as const;
      assert.strictEqual(resumeEligible({ ...s, processLive: true }, NO_HOLDS, true), false, status + ' with processLive');
      assert.strictEqual(resumeEligible(s, NO_HOLDS, true), true, status + ' without processLive');
    }
  })) p++; else f++;

  if (test('stillRunningNote: shown for an ended dashboard row with processLive, nowhere else', () => {
    const s = { surface: 'dashboard', status: 'idle', processLive: true } as const;
    assert.strictEqual(stillRunningNote(s, NO_HOLDS), true);
    assert.strictEqual(stillRunningNote({ ...s, status: 'incomplete' }, NO_HOLDS), true);
    // mirror: no processLive, no note
    assert.strictEqual(stillRunningNote({ surface: 'dashboard', status: 'idle' }, NO_HOLDS), false);
    // alive already says so elsewhere: working, a held panel, a stoppable child
    assert.strictEqual(stillRunningNote({ ...s, status: 'working' }, NO_HOLDS), false);
    assert.strictEqual(stillRunningNote(s, { ...NO_HOLDS, message: true }), false);
    assert.strictEqual(stillRunningNote({ ...s, stopState: 'ready' }, NO_HOLDS), false);
    assert.strictEqual(stillRunningNote({ ...s, surface: 'local' }, NO_HOLDS), false);
  })) p++; else f++;

  if (test('stillRunningNote: not drawn for a row the desktop app holds, whose composer does not come back; the same row without it is', () => {
    const s = { surface: 'dashboard', status: 'idle', processLive: true } as const;
    assert.strictEqual(stillRunningNote({ ...s, desktopOwned: true }, NO_HOLDS), false);
    assert.strictEqual(stillRunningNote(s, NO_HOLDS), true);
  })) p++; else f++;

  if (test('a row whose folder is gone offers no composer and no still-running note; the same row without the field offers each', () => {
    const folderGone = { path: '/a/repo/.worktrees/x', worktree: true };
    for (const status of ['idle', 'incomplete'] as const) {
      const ended = { surface: 'dashboard', status } as const;
      assert.strictEqual(resumeEligible(ended, NO_HOLDS, true), true, status);
      assert.strictEqual(resumeEligible({ ...ended, folderGone }, NO_HOLDS, true), false, status);
      const running = { ...ended, processLive: true } as const;
      assert.strictEqual(stillRunningNote(running, NO_HOLDS), true, status);
      assert.strictEqual(stillRunningNote({ ...running, folderGone }, NO_HOLDS), false, status);
    }
  })) p++; else f++;

  if (test('goneNote: for a session on this machine whose turn is over, whoever still holds it', () => {
    const folderGone = { path: '/a/plain', worktree: false };
    for (const surface of ['dashboard', 'local'] as const) for (const status of ['idle', 'incomplete'] as const) {
      for (const held of [{}, { processLive: true }, { desktopOwned: true }] as Partial<Session>[]) {
        assert.strictEqual(goneNote({ surface, status, folderGone, ...held }, NO_HOLDS), true, `${surface} ${status} ${JSON.stringify(held)}`);
      }
    }
  })) p++; else f++;

  if (test('goneNote: not while the session is alive, not for cloud, not with the folder there', () => {
    const s = { surface: 'dashboard', status: 'idle', folderGone: { path: '/a/plain', worktree: false } } as const;
    assert.strictEqual(goneNote(s, NO_HOLDS), true);
    for (const status of ['working', 'question'] as const) assert.strictEqual(goneNote({ ...s, status }, NO_HOLDS), false, status);
    for (const held of keys(NO_HOLDS_KEYS)) assert.strictEqual(goneNote(s, { ...NO_HOLDS, [held]: true }), false, held);
    for (const stopState of keys(STOP_STATES)) assert.strictEqual(goneNote({ ...s, stopState }, NO_HOLDS), false, stopState);
    assert.strictEqual(goneNote({ ...s, surface: 'cloud' }, NO_HOLDS), false);
    assert.strictEqual(goneNote({ ...s, folderGone: undefined }, NO_HOLDS), false);
  })) p++; else f++;

  if (test('goneFolderText: a worktree reads from its worktrees folder on, any other path in full', () => {
    assert.strictEqual(goneFolderText('/a/repo/.claude/worktrees/x/client'), '.claude/worktrees/x/client');
    assert.strictEqual(goneFolderText('/a/repo/.worktrees/x'), '.worktrees/x');
    assert.strictEqual(goneFolderText('/a/plain'), '/a/plain');
  })) p++; else f++;

  if (test('every combination of row and held window: at most one of composer, still-running note and "owned by the app"', () => {
    const seen = { composer: 0, note: 0, owned: 0 };
    for (const surface of keys(SURFACES)) for (const status of keys(STATUSES)) for (const stopState of [undefined, ...keys(STOP_STATES)])
      for (const processLive of [undefined, true] as const) for (const desktopOwned of [undefined, true] as const)
        for (const held of [null, 'question', 'plan', 'message'] as const) {
          const row = { surface, status, stopState, processLive, desktopOwned };
          const holds = held ? { ...NO_HOLDS, [held]: true } : NO_HOLDS;
          const says = {
            composer: resumeEligible(row, holds, true),
            note: stillRunningNote(row, holds),
            owned: handOverState(row, holds, true) === 'owned'
          };
          const on = keys({ composer: true, note: true, owned: true }).filter(k => says[k]);
          assert.ok(on.length <= 1, `${on.join(' + ')} for ${JSON.stringify({ ...row, held })}`);
          for (const k of on) seen[k]++;
        }
    for (const [k, n] of Object.entries(seen)) assert.ok(n > 0, `no combination reached ${k}`);
  })) p++; else f++;

  if (test('resumeErrorText: the 409 for a live session reads plainly; other errors pass through unchanged', () => {
    assert.strictEqual(resumeErrorText('session is still running'), STILL_RUNNING_DETAIL);
    assert.strictEqual(resumeErrorText('already resuming'), 'already resuming');
    assert.strictEqual(resumeErrorText('unknown session'), 'unknown session');
  })) p++; else f++;

  if (test('a desktop-owned session is not resume-eligible; the same row without it is', () => {
    const s = { surface: 'dashboard', status: 'idle' } as const;
    assert.strictEqual(resumeEligible({ ...s, desktopOwned: true }, NO_HOLDS, true), false);
    assert.strictEqual(resumeEligible(s, NO_HOLDS, true), true);
  })) p++; else f++;

  if (test('handOverState: hidden unless the desktop is available (strict true) and the session is dashboard-surface', () => {
    const d = { surface: 'dashboard', status: 'idle' } as const;
    assert.strictEqual(handOverState({ surface: 'local', status: 'idle' }, NO_HOLDS, true), 'hidden');
    // A `local` row the app lists carries `desktopOwned` (scan.ts) for /api/sessions consumers; the drawer still treats it as local.
    assert.strictEqual(handOverState({ surface: 'local', status: 'idle', desktopOwned: true }, NO_HOLDS, true), 'hidden');
    assert.strictEqual(handOverState({ surface: 'cloud', status: 'idle' }, NO_HOLDS, true), 'hidden');
    assert.strictEqual(handOverState(d, NO_HOLDS, undefined), 'hidden');
    assert.strictEqual(handOverState(d, NO_HOLDS, false), 'hidden');
    assert.strictEqual(handOverState(d, NO_HOLDS, true), 'offer');
  })) p++; else f++;

  if (test('handOverState: a desktop-owned session is owned, even when otherwise busy', () => {
    assert.strictEqual(handOverState({ surface: 'dashboard', status: 'idle', desktopOwned: true }, NO_HOLDS, true), 'owned');
    assert.strictEqual(handOverState({ surface: 'dashboard', status: 'working', desktopOwned: true }, NO_HOLDS, true), 'owned');
    assert.strictEqual(handOverState({ surface: 'dashboard', status: 'idle', desktopOwned: true }, { ...NO_HOLDS, plan: true }, true), 'owned');
  })) p++; else f++;

  if (test('handOverState: a live process, held panel, or stopState says stop it first', () => {
    const s = { surface: 'dashboard', status: 'idle' } as const;
    assert.strictEqual(handOverState({ ...s, processLive: true }, NO_HOLDS, true), 'stop-first');
    assert.strictEqual(handOverState({ ...s, stopState: 'ready' }, NO_HOLDS, true), 'stop-first');
    assert.strictEqual(handOverState(s, { ...NO_HOLDS, question: true }, true), 'stop-first');
    assert.strictEqual(handOverState(s, { ...NO_HOLDS, plan: true }, true), 'stop-first');
    assert.strictEqual(handOverState(s, { ...NO_HOLDS, message: true }, true), 'stop-first');
  })) p++; else f++;

  if (test('handOverState: only idle and incomplete offer; working, question and any other status say stop it first', () => {
    assert.strictEqual(handOverState({ surface: 'dashboard', status: 'idle' }, NO_HOLDS, true), 'offer');
    assert.strictEqual(handOverState({ surface: 'dashboard', status: 'incomplete' }, NO_HOLDS, true), 'offer');
    assert.strictEqual(handOverState({ surface: 'dashboard', status: 'working' }, NO_HOLDS, true), 'stop-first');
    assert.strictEqual(handOverState({ surface: 'dashboard', status: 'question' }, NO_HOLDS, true), 'stop-first');
  })) p++; else f++;

  if (test('handOverErrorText: the 500 reads as the fixed copy; every other server text passes through', () => {
    assert.strictEqual(handOverErrorText('open failed'), DESKTOP_FAILED_TEXT);
    assert.strictEqual(handOverErrorText('already resuming'), 'already resuming');
    assert.strictEqual(handOverErrorText('session is open in the desktop app'), 'session is open in the desktop app');
  })) p++; else f++;

  if (test('handOverFailedText: a row still running also says to stop it; an offered one says only what failed', () => {
    assert.strictEqual(handOverFailedText('stop-first'), `${DESKTOP_HANDOVER_FAILED_TEXT} Stop it first`);
    assert.strictEqual(handOverFailedText('offer'), DESKTOP_HANDOVER_FAILED_TEXT);
  })) p++; else f++;

  // Each rank's case sets every lower-ranked input too, so it proves the order and not only the leaf string.
  const ALL = { handOverFailed: false, needsToken: true, error: 'boom', handedOver: true };

  if (test('handOverNote: stop-first wins — its failed text when the last hand-over failed, else the stop-first copy', () => {
    assert.strictEqual(handOverNote({ ...ALL, handOver: 'stop-first', handOverFailed: true }), handOverFailedText('stop-first'));
    assert.strictEqual(handOverNote({ ...ALL, handOver: 'stop-first' }), DESKTOP_STOP_FIRST_TEXT);
  })) p++; else f++;

  if (test('handOverNote: owned beats a needed token and a spawn error', () => {
    assert.strictEqual(handOverNote({ ...ALL, handOver: 'owned', handOverFailed: true }), DESKTOP_OWNED_TEXT);
  })) p++; else f++;

  if (test('handOverNote: a needed token beats a spawn error and a finished hand-over', () => {
    assert.strictEqual(handOverNote({ ...ALL, handOver: 'offer', handOverFailed: true }), HANDOVER_NEEDS_TOKEN_TEXT);
  })) p++; else f++;

  if (test('handOverNote: a spawn error beats a finished hand-over', () => {
    assert.strictEqual(handOverNote({ ...ALL, handOver: 'offer', handOverFailed: true, needsToken: false }), handOverErrorText('boom'));
  })) p++; else f++;

  if (test('handOverNote: a finished hand-over beats an offered row whose last hand-over failed', () => {
    assert.strictEqual(handOverNote({ handOver: 'offer', handOverFailed: true, needsToken: false, error: null, handedOver: true }), DESKTOP_OPENED_TEXT);
  })) p++; else f++;

  if (test('handOverNote: an offered row says its last hand-over failed, else nothing', () => {
    assert.strictEqual(handOverNote({ handOver: 'offer', handOverFailed: true, needsToken: false, error: null, handedOver: false }), handOverFailedText('offer'));
    assert.strictEqual(handOverNote({ handOver: 'offer', handOverFailed: false, needsToken: false, error: null, handedOver: false }), null);
  })) p++; else f++;

  if (test('the hand-over note is the one token sentence every panel prompt shows', () => {
    assert.strictEqual(HANDOVER_NEEDS_TOKEN_TEXT, NEEDS_TOKEN_TEXT);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

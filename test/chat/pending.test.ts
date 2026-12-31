import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { setIdleReader } from '../../server/lib/idle.js';
import {
  DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS, SELECTED_CAP,
  answer, cancel, clampTimeout, composeReason, getPending, noteUserActive, pendingSessionIds,
  register, resetStore, unheldResult, sanitizeQuestions, sweepDecided, validateAnswer
} from '../../server/lib/pending.js';
import { handedToTerminal, resetPermissions } from '../../server/lib/permissions.js';
import { setSettings, resetSettings } from '../../server/lib/settings.js';
import { resetStore as resetMessages } from '../../server/lib/messages.js';
import { resetStore as resetPlans } from '../../server/lib/plans.js';
import { reapIdle } from '../../server/lib/wait-store.js';
import type { PendingQuestionItem, WaitResult } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A collector standing in for the hook's held HTTP response. */
function waiter(): { results: WaitResult[]; resolve: (r: WaitResult) => void } {
  const results: WaitResult[] = [];
  return { results, resolve: r => { results.push(r); } };
}

/** Run a test in isolation: tmpdir cwd so the settings file is unshared with the real one. */
function inTmpCwd(fn: () => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-pending-'));
  const prev = process.cwd();
  const prevStateDir = process.env.DASHBOARD_STATE_DIR;
  try {
    process.chdir(dir);
    process.env.DASHBOARD_STATE_DIR = dir;
    resetSettings();
    fn();
  } finally {
    process.chdir(prev);
    if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir;
    resetSettings();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** `inTmpCwd` for a case whose body awaits — the idle sweep is async. */
async function inTmpCwdAsync(fn: () => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-pending-'));
  const prev = process.cwd();
  const prevStateDir = process.env.DASHBOARD_STATE_DIR;
  try {
    process.chdir(dir);
    process.env.DASHBOARD_STATE_DIR = dir;
    resetSettings();
    await fn();
  } finally {
    process.chdir(prev);
    if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir;
    resetSettings();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const AUTH: PendingQuestionItem = {
  header: 'Auth', question: 'Which auth method?', multiSelect: false,
  options: [{ label: 'OAuth', description: 'redirect flow' }, { label: 'JWT' }]
};
const LANGS: PendingQuestionItem = {
  header: 'Langs', question: 'Which languages?', multiSelect: true,
  options: [{ label: 'TypeScript' }, { label: 'Python' }]
};

export async function run(): Promise<number> {
  console.log('\n=== pending.ts ===\n');
  let p = 0, f = 0;
  // `reapIdle` sweeps all three stores, so a hold another suite left would be counted here.
  resetMessages();
  resetPlans();
  resetStore();

  /* ---------------------------------------------- sanitizeQuestions (pure) */

  if (test('sanitizes a well-formed tool input', () => {
    const out = sanitizeQuestions({
      questions: [{
        question: 'Which auth method?', header: 'Auth', multiSelect: false,
        options: [{ label: 'OAuth', description: 'redirect flow' }, { label: 'JWT' }]
      }]
    });
    assert.deepStrictEqual(out, [AUTH]);
  })) p++; else f++;

  if (test('defaults header to empty and multiSelect to false', () => {
    const out = sanitizeQuestions({ questions: [{ question: 'Deploy now?' }] });
    assert.deepStrictEqual(out, [{ header: '', question: 'Deploy now?', multiSelect: false, options: [] }]);
  })) p++; else f++;

  if (test('clips to 4 questions and 4 options', () => {
    const out = sanitizeQuestions({
      questions: Array.from({ length: 7 }, (_, i) => ({
        question: 'q' + i,
        options: Array.from({ length: 9 }, (_, j) => ({ label: 'o' + j }))
      }))
    });
    assert.strictEqual(out.length, 4);
    assert.strictEqual(out[0].options.length, 4);
  })) p++; else f++;

  if (test('drops malformed questions and options', () => {
    const out = sanitizeQuestions({
      questions: [
        null, 'nope', { header: 'no question here' }, { question: 42 },
        { question: 'real', options: [{ label: '' }, { label: 7 }, 'x', null, { label: 'keep' }] }
      ]
    });
    assert.strictEqual(out.length, 1);
    assert.deepStrictEqual(out[0].options, [{ label: 'keep' }]);
  })) p++; else f++;

  if (test('nothing usable yields an empty list', () => {
    for (const input of [undefined, null, 42, {}, { questions: 'x' }, { questions: [] }, { questions: [{ header: 'H' }] }]) {
      assert.deepStrictEqual(sanitizeQuestions(input), [], JSON.stringify(input));
    }
  })) p++; else f++;

  if (test('applies length caps', () => {
    const out = sanitizeQuestions({
      questions: [{
        question: 'q'.repeat(5000), header: 'h'.repeat(500),
        options: [{ label: 'l'.repeat(500), description: 'd'.repeat(2000) }]
      }]
    });
    assert.strictEqual(out[0].question.length, 2000);
    assert.strictEqual(out[0].header.length, 200);
    assert.strictEqual(out[0].options[0].label.length, 200);
    assert.strictEqual(out[0].options[0].description!.length, 500);
  })) p++; else f++;

  const capped = (question: string, label = 'l', description = 'd') =>
    sanitizeQuestions({ questions: [{ question, options: [{ label, description }] }] })[0];

  if (test('a question of 2,001 characters is cut to 2,000 and ends with …; one of 2,000 is unchanged', () => {
    assert.strictEqual(capped('q'.repeat(2001)).question, `${'q'.repeat(1999)}…`);
    assert.strictEqual(capped('q'.repeat(2000)).question, 'q'.repeat(2000));
  })) p++; else f++;

  if (test('a description of 501 characters is cut to 500 and ends with …; one of 500 is unchanged', () => {
    assert.strictEqual(capped('q', 'l', 'd'.repeat(501)).options[0].description, `${'d'.repeat(499)}…`);
    assert.strictEqual(capped('q', 'l', 'd'.repeat(500)).options[0].description, 'd'.repeat(500));
  })) p++; else f++;

  if (test('a label of 201 characters is cut to 200 with no …: it goes back to the model as the answer', () => {
    assert.strictEqual(capped('q', 'l'.repeat(201)).options[0].label, 'l'.repeat(200));
  })) p++; else f++;

  /* ---------------------------------------------- clampTimeout (pure) */

  if (test('clamps the wait window into range', () => {
    assert.strictEqual(clampTimeout(60_000), 60_000);
    assert.strictEqual(clampTimeout(10), MIN_TIMEOUT_MS);
    assert.strictEqual(clampTimeout(99_999_999), MAX_TIMEOUT_MS);
    assert.strictEqual(clampTimeout(undefined), DEFAULT_TIMEOUT_MS);
    assert.strictEqual(clampTimeout('nope'), DEFAULT_TIMEOUT_MS);
  })) p++; else f++;

  /* ---------------------------------------------- validateAnswer (pure) */

  if (test('accepts one selection per single-select question', () => {
    assert.strictEqual(validateAnswer([AUTH], [{ index: 0, selected: ['OAuth'] }]), 'ok');
  })) p++; else f++;

  if (test('accepts several selections for multiSelect', () => {
    assert.strictEqual(validateAnswer([LANGS], [{ index: 0, selected: ['TypeScript', 'Python'] }]), 'ok');
  })) p++; else f++;

  if (test('accepts free text that matches no option ("Other")', () => {
    assert.strictEqual(validateAnswer([AUTH], [{ index: 0, selected: ['mTLS, actually'] }]), 'ok');
  })) p++; else f++;

  if (test('caps a question at its own options plus one "Other" value', () => {
    const FOUR: PendingQuestionItem = {
      header: 'Four', question: 'Which of four?', multiSelect: true,
      options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }, { label: 'd' }]
    };
    const FREE: PendingQuestionItem = { header: '', question: 'Anything else?', multiSelect: true, options: [] };
    const answer = (selected: string[]) => [{ index: 0, selected }];
    assert.strictEqual(validateAnswer([FOUR], answer(['a', 'b', 'c', 'd', 'my own'])), 'ok', 'every option plus Other');
    assert.strictEqual(validateAnswer([FOUR], answer(['a', 'b', 'c', 'd', 'e', 'f'])), 'malformed', 'six values on four options');
    assert.strictEqual(validateAnswer([LANGS], answer(['TypeScript', 'Python', 'Go'])), 'ok', 'two options plus Other');
    assert.strictEqual(validateAnswer([LANGS], answer(['TypeScript', 'Python', 'Go', 'Rust'])), 'malformed', 'two options, four values');
    assert.strictEqual(validateAnswer([FREE], answer(['just this'])), 'ok', 'an option-less question takes its Other answer');
    assert.strictEqual(validateAnswer([FREE], answer(['one', 'two'])), 'malformed', 'an option-less question takes only one');
  })) p++; else f++;

  if (test('rejects malformed answer shapes', () => {
    const cases: Array<[string, unknown]> = [
      ['not an array', { index: 0, selected: ['OAuth'] }],
      ['wrong length', [] as unknown],
      ['missing index', [{ selected: ['OAuth'] }]],
      ['out-of-range index', [{ index: 5, selected: ['OAuth'] }]],
      ['non-integer index', [{ index: 0.5, selected: ['OAuth'] }]],
      ['empty selected', [{ index: 0, selected: [] }]],
      ['blank string', [{ index: 0, selected: ['   '] }]],
      ['non-string value', [{ index: 0, selected: [7] }]],
      ['over-cap value', [{ index: 0, selected: ['x'.repeat(SELECTED_CAP + 1)] }]],
      ['multi on single-select', [{ index: 0, selected: ['OAuth', 'JWT'] }]]
    ];
    for (const [label, answers] of cases) {
      assert.strictEqual(validateAnswer([AUTH], answers), 'malformed', label);
    }
  })) p++; else f++;

  if (test('rejects a duplicated index instead of a missing one', () => {
    assert.strictEqual(
      validateAnswer([AUTH, LANGS], [{ index: 0, selected: ['OAuth'] }, { index: 0, selected: ['JWT'] }]),
      'malformed'
    );
  })) p++; else f++;

  /* ---------------------------------------------- composeReason (pure) */

  if (test('single question reads as one sentence', () => {
    const reason = composeReason([AUTH], [{ index: 0, selected: ['OAuth'] }]);
    assert.ok(reason.includes('Auth: OAuth'), reason);
    assert.ok(reason.includes('do not ask again'), reason);
    assert.ok(!reason.includes('\n'), 'single-question reason should stay on one line');
  })) p++; else f++;

  if (test('several questions read as bullets, multiSelect joined', () => {
    const reason = composeReason([AUTH, LANGS], [
      { index: 0, selected: ['OAuth'] },
      { index: 1, selected: ['TypeScript', 'Python'] }
    ]);
    assert.ok(reason.includes('- Auth: OAuth'), reason);
    assert.ok(reason.includes('- Langs: TypeScript, Python'), reason);
  })) p++; else f++;

  if (test('a header-less question falls back to its text', () => {
    const q: PendingQuestionItem = { header: '', question: 'Deploy now?', multiSelect: false, options: [] };
    assert.ok(composeReason([q], [{ index: 0, selected: ['Yes'] }]).includes('Deploy now?: Yes'));
  })) p++; else f++;

  if (test('free text is carried verbatim', () => {
    const reason = composeReason([AUTH], [{ index: 0, selected: ['use mTLS via the mesh'] }]);
    assert.ok(reason.includes('Auth: use mTLS via the mesh'), reason);
  })) p++; else f++;

  /* ---------------------------------------------- store state machine */

  if (test('register exposes the question and returns a fresh id', () => {
    resetStore();
    const w = waiter();
    const id = register('s1', [AUTH], 20_000, w.resolve);
    const pending = getPending('s1')!;
    assert.strictEqual(pending.questionId, id);
    assert.deepStrictEqual(pending.questions, [AUTH]);
    assert.ok(Date.parse(pending.askedAt) > 0);
    assert.strictEqual(w.results.length, 0, 'must still be waiting');
    assert.strictEqual(getPending('other-session'), null);
    resetStore();
  })) p++; else f++;

  if (test('pendingSessionIds lists every held wait and drops resolved ones', () => {
    resetStore();
    assert.deepStrictEqual([...pendingSessionIds()], []);
    const w1 = waiter(), w2 = waiter();
    const id1 = register('s1', [AUTH], 20_000, w1.resolve);
    register('s2', [LANGS], 20_000, w2.resolve);
    assert.deepStrictEqual([...pendingSessionIds()].sort(), ['s1', 's2']);
    // Answering s1 clears it; s2 is still held.
    assert.strictEqual(answer('s1', { questionId: id1, answers: [{ index: 0, selected: ['OAuth'] }] }), 'ok');
    assert.deepStrictEqual([...pendingSessionIds()], ['s2']);
    // The returned Set is a copy — mutating it must not touch the store.
    const snapshot = pendingSessionIds();
    snapshot.delete('s2');
    assert.deepStrictEqual([...pendingSessionIds()], ['s2']);
    resetStore();
    assert.deepStrictEqual([...pendingSessionIds()], []);
  })) p++; else f++;

  if (test('answering resolves once, composes the reason, and clears the entry', () => {
    resetStore();
    const w = waiter();
    const id = register('s1', [AUTH], 20_000, w.resolve);
    assert.strictEqual(answer('s1', { questionId: id, answers: [{ index: 0, selected: ['OAuth'] }] }), 'ok');
    assert.strictEqual(w.results.length, 1);
    assert.strictEqual(w.results[0].status, 'answered');
    assert.ok(w.results[0].reason!.includes('Auth: OAuth'));
    assert.deepStrictEqual(w.results[0].answers, [{ index: 0, selected: ['OAuth'] }]);
    assert.strictEqual(getPending('s1'), null);
    // The second tab's submit finds nothing — no double resolve.
    assert.strictEqual(answer('s1', { questionId: id, answers: [{ index: 0, selected: ['JWT'] }] }), 'not-found');
    assert.strictEqual(w.results.length, 1);
    resetStore();
  })) p++; else f++;

  if (test('a stale questionId is a mismatch and leaves the entry intact', () => {
    resetStore();
    const w = waiter();
    register('s1', [AUTH], 20_000, w.resolve);
    assert.strictEqual(answer('s1', { questionId: 'from-an-old-question', answers: [{ index: 0, selected: ['OAuth'] }] }), 'mismatch');
    assert.strictEqual(w.results.length, 0);
    assert.ok(getPending('s1'));
    resetStore();
  })) p++; else f++;

  if (test('a malformed body is rejected without resolving', () => {
    resetStore();
    const w = waiter();
    const id = register('s1', [AUTH], 20_000, w.resolve);
    assert.strictEqual(answer('s1', null), 'malformed');
    assert.strictEqual(answer('s1', { answers: [] }), 'malformed');
    assert.strictEqual(answer('s1', { questionId: id, answers: [{ index: 0, selected: [] }] }), 'malformed');
    assert.strictEqual(w.results.length, 0);
    assert.ok(getPending('s1'));
    resetStore();
  })) p++; else f++;

  if (test('dismiss releases the waiter for the terminal dialog', () => {
    resetStore();
    const w = waiter();
    const id = register('s1', [AUTH], 20_000, w.resolve);
    assert.strictEqual(answer('s1', { questionId: id, dismiss: true }), 'ok');
    assert.deepStrictEqual(w.results, [{ status: 'dismissed' }]);
    assert.strictEqual(getPending('s1'), null);
    resetStore();
  })) p++; else f++;

  if (test('re-registering supersedes the previous wait', () => {
    resetStore();
    const first = waiter();
    const second = waiter();
    const id1 = register('s1', [AUTH], 20_000, first.resolve);
    const id2 = register('s1', [LANGS], 20_000, second.resolve);
    assert.deepStrictEqual(first.results, [{ status: 'superseded' }]);
    assert.strictEqual(second.results.length, 0);
    assert.notStrictEqual(id1, id2);
    assert.deepStrictEqual(getPending('s1')!.questions, [LANGS]);
    resetStore();
  })) p++; else f++;

  if (test('cancel drops the entry without resolving', () => {
    resetStore();
    const w = waiter();
    const id = register('s1', [AUTH], 20_000, w.resolve);
    cancel('s1', id);
    assert.strictEqual(getPending('s1'), null);
    assert.strictEqual(w.results.length, 0, 'nobody is listening — must not resolve');
    resetStore();
  })) p++; else f++;

  if (test('a stale cancel cannot evict a newer wait', () => {
    resetStore();
    const first = waiter();
    const second = waiter();
    const id1 = register('s1', [AUTH], 20_000, first.resolve);
    register('s1', [LANGS], 20_000, second.resolve);
    cancel('s1', id1); // the superseded hook's socket closing, late
    assert.ok(getPending('s1'), 'the newer wait must survive');
    assert.deepStrictEqual(getPending('s1')!.questions, [LANGS]);
    resetStore();
  })) p++; else f++;

  if (test('sessions are independent', () => {
    resetStore();
    const a = waiter();
    const b = waiter();
    const idA = register('s1', [AUTH], 20_000, a.resolve);
    register('s2', [LANGS], 20_000, b.resolve);
    answer('s1', { questionId: idA, answers: [{ index: 0, selected: ['OAuth'] }] });
    assert.strictEqual(a.results.length, 1);
    assert.strictEqual(b.results.length, 0);
    assert.ok(getPending('s2'));
    resetStore();
  })) p++; else f++;

  if (await testAsync('the deadline resolves as a timeout and reaps the entry', async () => {
    resetStore();
    // register() takes the raw window (the handler is what clamps), so a real
    // timer can be waited out in milliseconds.
    const result = await new Promise<WaitResult>(res => register('s1', [AUTH], 20, res));
    assert.deepStrictEqual(result, { status: 'timeout' });
    assert.strictEqual(getPending('s1'), null);
    // A submit racing the expiry loses cleanly.
    assert.strictEqual(answer('s1', { questionId: 'whatever', answers: [{ index: 0, selected: ['OAuth'] }] }), 'not-found');
    resetStore();
  })) p++; else f++;


  /* ------------------------------------------------ sweepDecided (the terminal won) */

  if (test('sweepDecided releases a wait whose session moved on — the card was answered', () => {
    resetStore();
    const w = waiter();
    register('s1', [AUTH], 60_000, w.resolve);
    assert.strictEqual(sweepDecided(() => true), 1);
    assert.deepStrictEqual(w.results, [{ status: 'dismissed' }]);
    assert.strictEqual(getPending('s1'), null);
    assert.strictEqual(pendingSessionIds().size, 0);
  })) p++; else f++;

  if (test('sweepDecided leaves a wait that is still genuinely open', () => {
    resetStore();
    const w = waiter();
    register('s1', [AUTH], 60_000, w.resolve);
    assert.strictEqual(sweepDecided(() => false), 0);
    assert.strictEqual(w.results.length, 0);
    assert.ok(getPending('s1'));
  })) p++; else f++;

  if (test('sweepDecided hands the predicate the sessionId and askedAt in ms', () => {
    resetStore();
    const w = waiter();
    register('s7', [AUTH], 60_000, w.resolve);
    const asked = getPending('s7')!.askedAt;
    const seen: Array<[string, number]> = [];
    sweepDecided((sessionId, askedAtMs) => { seen.push([sessionId, askedAtMs]); return false; });
    assert.deepStrictEqual(seen, [['s7', Date.parse(asked)]]);
  })) p++; else f++;

  if (test('sweepDecided with nothing held is free — the predicate never runs', () => {
    resetStore();
    let calls = 0;
    assert.strictEqual(sweepDecided(() => { calls++; return true; }), 0);
    assert.strictEqual(calls, 0);
  })) p++; else f++;

  if (test('an answer sent after the sweep 404s instead of feeding an orphaned hook', () => {
    resetStore();
    const w = waiter();
    const questionId = register('s1', [AUTH], 60_000, w.resolve);
    sweepDecided(() => true);
    assert.strictEqual(
      answer('s1', { questionId, answers: [{ index: 0, selected: ['OAuth'] }] }),
      'not-found'
    );
  })) p++; else f++;

  if (test('sweepDecided sweeps only the sessions the predicate names', () => {
    resetStore();
    const a = waiter(), b = waiter();
    register('gone', [AUTH], 60_000, a.resolve);
    register('live', [AUTH], 60_000, b.resolve);
    assert.strictEqual(sweepDecided(sessionId => sessionId === 'gone'), 1);
    assert.deepStrictEqual(a.results, [{ status: 'dismissed' }]);
    assert.strictEqual(b.results.length, 0);
    assert.deepStrictEqual([...pendingSessionIds()], ['live']);
    resetStore();
  })) p++; else f++;

  /* ------------------------------------------- a session with no terminal (headless) */

  if (test('headless: an unanswered end carries words for the model, by who ended it; an answer does not', () => {
    const end = (finish: (id: string) => void): WaitResult => {
      resetStore();
      const w = waiter();
      finish(register('s1', [AUTH], 60_000, w.resolve, true));
      assert.strictEqual(w.results.length, 1);
      return w.results[0];
    };
    const skipped = end(questionId => { answer('s1', { questionId, dismiss: true }); });
    assert.strictEqual(skipped.status, 'dismissed');
    assert.match(skipped.unansweredReason ?? '', /skipped/);
    assert.match(skipped.unansweredReason ?? '', /nothing was approved/);
    const answered = end(questionId => { answer('s1', { questionId, answers: [{ index: 0, selected: ['OAuth'] }] }); });
    assert.strictEqual(answered.status, 'answered');
    assert.ok(!('unansweredReason' in answered));
  })) p++; else f++;

  if (await testAsync('headless: a deadline says nobody answered', async () => {
    resetStore();
    const w = waiter();
    register('s1', [AUTH], 5, w.resolve, true);
    await new Promise(r => setTimeout(r, 40));
    assert.strictEqual(w.results[0]?.status, 'timeout');
    assert.match(w.results[0]?.unansweredReason ?? '', /Nobody answered/);
    assert.match(w.results[0]?.unansweredReason ?? '', /nothing was approved/);
  })) p++; else f++;

  if (test('headless: the browser is told, a terminal-backed question carries no flag', () => {
    resetStore();
    register('s1', [AUTH], 60_000, waiter().resolve, true);
    register('s2', [AUTH], 60_000, waiter().resolve);
    assert.strictEqual(getPending('s1')?.headless, true);
    assert.ok(!('headless' in getPending('s2')!));
    resetStore();
  })) p++; else f++;

  if (test('headless: sweepDecided leaves it, there is no card in a terminal that could have won', () => {
    resetStore();
    const w = waiter(), t = waiter();
    register('s1', [AUTH], 60_000, w.resolve, true);
    register('s2', [AUTH], 60_000, t.resolve);
    assert.strictEqual(sweepDecided(() => true), 1);
    assert.strictEqual(w.results.length, 0);
    assert.strictEqual(t.results.length, 1);
    resetStore();
  })) p++; else f++;

  if (test('headless: an unanswered end is no hand-off to a terminal dialog', () => {
    resetStore();
    resetPermissions();
    for (const [id, headless] of [['s1', true], ['s2', false]] as const) {
      answer(id, { questionId: register(id, [AUTH], 60_000, waiter().resolve, headless), dismiss: true });
    }
    assert.strictEqual(handedToTerminal('s1'), false);
    assert.strictEqual(handedToTerminal('s2'), true);
    resetPermissions();
  })) p++; else f++;

  if (await testAsync('headless: reapIdle keeps it when you are back at the keyboard, and releases the terminal-backed one', async () => {
    await inTmpCwdAsync(async () => {
      resetStore();
      setSettings({ idleSecs: 60 });
      const w = waiter(), t = waiter();
      register('s1', [AUTH], 60_000, w.resolve, true);
      register('s2', [AUTH], 60_000, t.resolve);
      setIdleReader(() => 3);
      try {
        assert.strictEqual(await reapIdle(), 1);
        assert.strictEqual(w.results.length, 0);
        assert.deepStrictEqual(t.results, [{ status: 'released' }]);
      } finally { setIdleReader(null); resetStore(); }
    });
  })) p++; else f++;

  /* one wait per session: nobody answered once, so nothing more is held until the user shows up */

  if (await testAsync('cap: after a deadline the session is not held again, and other sessions are', async () => {
    resetStore();
    assert.strictEqual(unheldResult('s1'), null, 'the first question is held');
    register('s1', [AUTH], 5, waiter().resolve, true);
    await new Promise(r => setTimeout(r, 40));
    const r = unheldResult('s1');
    assert.strictEqual(r?.status, 'timeout');
    assert.match(r?.unansweredReason ?? '', /^Nobody answered/);
    assert.match(r?.unansweredReason ?? '', /earlier question/);
    assert.match(r?.unansweredReason ?? '', /nothing was approved/);
    assert.strictEqual(unheldResult('s2'), null);
    resetStore();
  })) p++; else f++;

  if (test('cap: a hook that went away unanswered counts too; a stale cancel does not', () => {
    resetStore();
    const id = register('s1', [AUTH], 60_000, waiter().resolve, true);
    cancel('s1', 'some-older-question');
    assert.strictEqual(unheldResult('s1'), null);
    cancel('s1', id);
    assert.strictEqual(unheldResult('s1')?.status, 'timeout');
    resetStore();
  })) p++; else f++;

  if (test('cap: an answer or a skip shows someone is there, so the next question is held', () => {
    for (const body of [{ dismiss: true }, { answers: [{ index: 0, selected: ['OAuth'] }] }]) {
      resetStore();
      answer('s1', { questionId: register('s1', [AUTH], 60_000, waiter().resolve, true), ...body });
      assert.strictEqual(unheldResult('s1'), null, JSON.stringify(body));
    }
  })) p++; else f++;

  if (test('cap: the user turning up lifts it', () => {
    resetStore();
    cancel('s1', register('s1', [AUTH], 60_000, waiter().resolve, true));
    assert.ok(unheldResult('s1'));
    noteUserActive('s1');
    assert.strictEqual(unheldResult('s1'), null);
  })) p++; else f++;

  if (await testAsync('cap: a question with a terminal behind it never sets it', async () => {
    resetStore();
    register('s1', [AUTH], 5, waiter().resolve);
    await new Promise(r => setTimeout(r, 40));
    assert.strictEqual(unheldResult('s1'), null);
    cancel('s1', register('s1', [AUTH], 60_000, waiter().resolve));
    assert.strictEqual(unheldResult('s1'), null);
  })) p++; else f++;

  /* ----------------------------------------------------- idle auto-release */

  if (await testAsync('reapIdle releases a held question when you are back at the keyboard', async () => {
    await inTmpCwdAsync(async () => {
      resetStore();
      setSettings({ idleSecs: 60 });
      const w = waiter();
      register('s1', [AUTH], 60_000, w.resolve);
      setIdleReader(() => 3); // 3s idle < 60s threshold
      try {
        assert.strictEqual(await reapIdle(), 1);
        assert.deepStrictEqual(w.results, [{ status: 'released' }]);
        assert.strictEqual(getPending('s1'), null);
      } finally {
        setIdleReader(null);
      }
    });
  })) p++; else f++;

  if (await testAsync('reapIdle leaves a held question alone while still away', async () => {
    await inTmpCwdAsync(async () => {
      resetStore();
      setSettings({ idleSecs: 60 });
      const w = waiter();
      register('s1', [AUTH], 60_000, w.resolve);
      setIdleReader(() => 9999); // 9999s idle >= 60s threshold
      try {
        assert.strictEqual(await reapIdle(), 0);
        assert.strictEqual(w.results.length, 0);
      } finally {
        setIdleReader(null);
      }
    });
  })) p++; else f++;

  if (await testAsync('unreadable idle never auto-releases a question (Docker/non-macOS)', async () => {
    await inTmpCwdAsync(async () => {
      resetStore();
      setSettings({ idleSecs: 60 });
      const w = waiter();
      register('s1', [AUTH], 60_000, w.resolve);
      setIdleReader(() => null); // unreadable idle
      try {
        assert.strictEqual(await reapIdle(), 0);
        assert.strictEqual(w.results.length, 0);
      } finally {
        setIdleReader(null);
      }
    });
  })) p++; else f++;

  if (await testAsync('reapIdle returns 0 when idleSecs is 0 (idle check disabled)', async () => {
    await inTmpCwdAsync(async () => {
      resetStore();
      setSettings({ idleSecs: 0 });
      const w = waiter();
      register('s1', [AUTH], 60_000, w.resolve);
      setIdleReader(() => 3);
      try {
        assert.strictEqual(await reapIdle(), 0);
        assert.strictEqual(w.results.length, 0);
      } finally {
        setIdleReader(null);
      }
    });
  })) p++; else f++;

  if (await testAsync('reapIdle with nothing held never reads idle', async () => {
    await inTmpCwdAsync(async () => {
      resetStore();
      setSettings({ idleSecs: 60 });
      let reads = 0;
      setIdleReader(() => { reads++; return 3; });
      try {
        assert.strictEqual(await reapIdle(), 0);
        assert.strictEqual(reads, 0);
      } finally {
        setIdleReader(null);
      }
    });
  })) p++; else f++;

  if (await testAsync('reapIdle releases every held question, not just the first', async () => {
    await inTmpCwdAsync(async () => {
      resetStore();
      setSettings({ idleSecs: 60 });
      const a = waiter(), b = waiter();
      register('s1', [AUTH], 60_000, a.resolve);
      register('s2', [AUTH], 60_000, b.resolve);
      setIdleReader(() => 3);
      try {
        assert.strictEqual(await reapIdle(), 2);
        assert.deepStrictEqual(a.results, [{ status: 'released' }]);
        assert.deepStrictEqual(b.results, [{ status: 'released' }]);
        assert.deepStrictEqual([...pendingSessionIds()], []);
      } finally {
        setIdleReader(null);
      }
    });
  })) p++; else f++;

  // --- terminal handoff wiring -------------------------------------------
  //
  // `settle` is what tells the permission store that a dialog is about to open
  // because the user asked for it. Without these the suppression in
  // permissions.ts would be dead code nothing ever calls.

  if (test('dismissing a question records a terminal handoff', () => {
    resetStore();
    resetPermissions();
    const w = waiter();
    const id = register('s1', [AUTH], 20_000, w.resolve);
    assert.strictEqual(answer('s1', { questionId: id, dismiss: true }), 'ok');
    assert.strictEqual(w.results[0]?.status, 'dismissed');
    assert.strictEqual(handedToTerminal('s1'), true);
  })) p++; else f++;

  if (test('answering a question records no handoff', () => {
    resetStore();
    resetPermissions();
    const w = waiter();
    const id = register('s1', [AUTH], 20_000, w.resolve);
    assert.strictEqual(answer('s1', { questionId: id, answers: [{ index: 0, selected: ['OAuth'] }] }), 'ok');
    assert.strictEqual(w.results[0]?.status, 'answered');
    assert.strictEqual(handedToTerminal('s1'), false);
  })) p++; else f++;

  if (test('a superseded question records a handoff for its session', () => {
    resetStore();
    resetPermissions();
    const w1 = waiter(), w2 = waiter();
    register('s1', [AUTH], 20_000, w1.resolve);
    register('s1', [LANGS], 20_000, w2.resolve);
    assert.strictEqual(w1.results[0]?.status, 'superseded');
    assert.strictEqual(handedToTerminal('s1'), true);
  })) p++; else f++;

  resetPermissions();
  resetStore();

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

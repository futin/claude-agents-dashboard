/** What a start of a proposed task sends (`server/lib/task-launch.ts`): the text, the name, the worktree name, and the rules for what the panel says. Pure. */
import assert from 'node:assert';

import type { FoldedProposal } from '../../server/lib/proposals.js';
import { parseSpawnRequest } from '../../server/lib/spawn.js';
import {
  TASK_PROMPT_CAP, baseNote, blockedReason, opensWorktree, shownBrief, taskPrompt, taskSessionName, taskWorktreeName
} from '../../server/lib/task-launch.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const JOIN = '\n\nBackground (from the session that proposed this one):\n';

const task = (over: Partial<FoldedProposal> = {}): FoldedProposal => ({
  taskId: 'task_1a2b3c4d', title: 'Build invoice export', prompt: 'do it', background: 'why', proposedAtMs: 1, cwd: '/w/billing-api', useWorktree: null,
  sourceBranch: null, elsewhere: null, status: 'open', startedLocalId: null, startedAtMs: null, ...over
});
const OPEN = { remoteAnswer: true, canSpawn: true, storeRead: true };

const FORK = 'This task needs the whole conversation. Start it in the desktop app.';
const PLACE = 'This task runs somewhere else. Start it in the desktop app.';
const LONG = 'This task’s text is over 16,000 characters. Start it in the desktop app.';
const NO_FOLDER = 'This task’s folder is unknown. Start it in the desktop app.';
const NO_SPAWN = 'This dashboard can’t start sessions. Start it in the desktop app.';
const ANSWERS_OFF = 'Remote answers are off, so nothing can be started here.';
const STORE = 'The dashboard can’t read its list of started tasks. Start it in the desktop app.';

export function run(): number {
  console.log('\n=== task-launch.ts ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };

  tally(test('the prompt is the brief, a blank line, the heading and the background', () => {
    assert.strictEqual(taskPrompt('Fix the import.', 'It broke in May.'), `Fix the import.${JOIN}It broke in May.`);
  }));

  tally(test('no background gives the brief alone', () => {
    assert.strictEqual(taskPrompt('Fix the import.', ''), 'Fix the import.');
    assert.strictEqual(taskPrompt('Fix the import.', ' \n'), 'Fix the import.');
  }));

  tally(test('a slash command stays the first thing in the text', () => {
    assert.ok(taskPrompt('/backlog-execute 12', 'x').startsWith('/backlog-execute 12\n'));
  }));

  tally(test('a whole text of 16,000 characters passes and 16,001 is blocked', () => {
    assert.strictEqual(TASK_PROMPT_CAP, 16_000);
    const room = 16_000 - JOIN.length - 'why'.length;
    assert.strictEqual(taskPrompt('x'.repeat(room), 'why').length, 16_000);
    assert.strictEqual(blockedReason(task({ prompt: 'x'.repeat(room) }), OPEN), null);
    assert.strictEqual(blockedReason(task({ prompt: 'x'.repeat(room + 1) }), OPEN), LONG);
  }));

  tally(test('the shown brief is cut to 16,000 characters, never through the middle of one', () => {
    assert.strictEqual(shownBrief('a'.repeat(16_000)).length, 16_000);
    assert.strictEqual(shownBrief('a'.repeat(20_000)).length, 16_000);
    assert.strictEqual(shownBrief('a'.repeat(15_999) + '😀'), 'a'.repeat(15_999));
  }));

  tally(test('the session name: refused characters go with the spaces around them', () => {
    assert.strictEqual(taskSessionName('Fix #12: the `ledger` import'), 'Fix 12 the ledger import');
    assert.strictEqual(taskSessionName('— draft'), 'draft');
    assert.strictEqual(taskSessionName('-p --model x'), 'p --model x');
    assert.strictEqual(taskSessionName('a\n\tb'), 'a b');
    assert.strictEqual(taskSessionName('修正'), undefined);
    assert.strictEqual(taskSessionName(''), undefined);
  }));

  tally(test('the session name is cut to 60 and trimmed after the cut', () => {
    assert.strictEqual(taskSessionName('x'.repeat(61)), 'x'.repeat(60));
    assert.strictEqual(taskSessionName('x'.repeat(59) + ' yz'), 'x'.repeat(59));
  }));

  tally(test('every session name passes the launch form’s own rule', () => {
    const titles = ['Fix #12: the `ledger` import', '— draft', '.hidden', '_x', 'a;rm -rf /', '"quoted") as session local_1', 'x'.repeat(200), 'Grün & blau'];
    for (const title of titles) {
      const name = taskSessionName(title);
      const parsed = parseSpawnRequest({ prompt: 'x', name }, 'auto');
      assert.ok(name && parsed.ok && parsed.input.name === name, title);
    }
  }));

  tally(test('the worktree name', () => {
    const named = (title: string) => taskWorktreeName(title, () => 'ab12');
    assert.strictEqual(named('Build invoice export'), 'build-invoice-export-ab12');
    assert.strictEqual(named('修正'), 'task-ab12');
    assert.strictEqual(named('--worktree ../../etc'), 'worktree-etc-ab12');
    assert.strictEqual(named('x'.repeat(40)), 'x'.repeat(32) + '-ab12');
    assert.strictEqual(named('x'.repeat(31) + ' and more'), 'x'.repeat(31) + '-ab12', 'a cut that lands on a dash');
  }));

  tally(test('a worktree of its own: as asked, and left out as the proposing session had it', () => {
    assert.strictEqual(opensWorktree(true, false), true);
    assert.strictEqual(opensWorktree(false, true), false);
    assert.strictEqual(opensWorktree(null, false), false);
    assert.strictEqual(opensWorktree(null, true), true);
  }));

  tally(test('each blocked reason, alone', () => {
    assert.strictEqual(blockedReason(task(), OPEN), null);
    assert.strictEqual(blockedReason(task({ elsewhere: 'fork' }), OPEN), FORK);
    assert.strictEqual(blockedReason(task({ elsewhere: 'place' }), OPEN), PLACE);
    assert.strictEqual(blockedReason(task({ cwd: null }), OPEN), NO_FOLDER);
    assert.strictEqual(blockedReason(task({ cwd: 'billing-api' }), OPEN), NO_FOLDER, 'a path that is not absolute names no folder');
    assert.strictEqual(blockedReason(task(), { ...OPEN, canSpawn: false }), NO_SPAWN);
    assert.strictEqual(blockedReason(task(), { ...OPEN, remoteAnswer: false }), ANSWERS_OFF);
    assert.strictEqual(blockedReason(task(), { ...OPEN, storeRead: false }), STORE);
  }));

  tally(test('the base note: a source asked for, a session in a worktree, both, and neither', () => {
    const ASKED = 'asked to start from `release/2`, which the dashboard can’t choose';
    const OWN = 'starts from the default branch, not from this session’s branch';
    const wt = { linked: true, hasOrigin: true };
    assert.strictEqual(baseNote('release/2', true, { linked: false, hasOrigin: false }), ASKED);
    assert.strictEqual(baseNote(null, true, wt), OWN);
    assert.strictEqual(baseNote('release/2', true, wt), ASKED);
    assert.strictEqual(baseNote(null, true, { linked: true, hasOrigin: false }), null);
    assert.strictEqual(baseNote(null, true, { linked: false, hasOrigin: true }), null);
    assert.strictEqual(baseNote('release/2', false, wt), null, 'no new worktree, no note');
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

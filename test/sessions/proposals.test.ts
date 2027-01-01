import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { _setFoldSliceBytes } from '../../server/lib/jsonl-tail.js';
import { readSessionProposals, resetProposalsCache, type FoldedProposal } from '../../server/lib/proposals.js';
import { wrapRemoteMessage } from '../../server/lib/remote-message-prose.js';

async function test(name: string, fn: () => void | Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-proposals-'));
let fileSeq = 0;
let useSeq = 0;

/** A fresh transcript holding `body`, with the cache reset so every case starts cold. */
function transcript(body: string): string {
  resetProposalsCache();
  const file = path.join(dir, `t${++fileSeq}.jsonl`);
  fs.writeFileSync(file, body);
  return file;
}

const START = 'mcp__ccd_session__start_session';
const DISMISS = 'mcp__ccd_session__dismiss_task';
const CWD = '/Users/me/billing-api';
const LOCAL = 'local_11111111-2222-3333-4444-555555555555';
const LOCAL_B = 'local_99999999-8888-7777-6666-555555555555';
const A = 'task_1a2b3c4d';
const B = 'task_5e6f7a8b';

const at = (minute: number): string => `2027-01-01T10:${String(minute).padStart(2, '0')}:00.000Z`;
const ms = (minute: number): number => Date.parse(at(minute));

const line = (rec: unknown): string => JSON.stringify(rec) + '\n';

function call(useId: string, name: string, input: Record<string, unknown>, minute = 0, extra: Record<string, unknown> = {}): string {
  return line({ type: 'assistant', cwd: CWD, timestamp: at(minute), message: { role: 'assistant', content: [{ type: 'tool_use', id: useId, name, input }] }, ...extra });
}

function result(useId: string, text: string, minute = 1, isError = false): string {
  const block: Record<string, unknown> = { type: 'tool_result', tool_use_id: useId, content: [{ type: 'text', text }] };
  if (isError) block.is_error = true;
  return line({ type: 'user', cwd: CWD, timestamp: at(minute), message: { role: 'user', content: [block] } });
}

const proposedText = (title: string, taskId: string): string =>
  `Proposed "${title}" (task_id: ${taskId}). The user sees a card and nothing runs until they start it — with a click, or by telling you. It expires in 7 days.`;

/** One own-initiative proposal: the call and its result. */
function propose(taskId: string, title = 'Fix the ledger import', input: Record<string, unknown> = {}, minute = 0): string {
  const id = 'toolu_p' + ++useSeq;
  return call(id, START, { initiation: 'own_initiative', title, prompt: 'do it', background: 'why', ...input }, minute) +
    result(id, proposedText(title, taskId), minute + 1);
}

/** A later start_session carrying `proposal_id`, and its result. */
function startById(taskId: string, text: string, isError = false, minute = 5): string {
  const id = 'toolu_s' + ++useSeq;
  return call(id, START, { proposal_id: taskId }, minute) + result(id, text, minute + 1, isError);
}

function dismiss(taskId: string, text: string, minute = 5): string {
  const id = 'toolu_d' + ++useSeq;
  return call(id, DISMISS, { task_id: taskId, reason: 'x' }, minute) + result(id, text, minute + 1);
}

const reminderText = (taskId: string, title = 'Fix the ledger import', local = LOCAL): string =>
  `<system-reminder>\nThe user started your proposal ${taskId} ("${title}") as session ${local}. It runs on its own; a note reaches you when it ends a turn.\n</system-reminder>`;

function userRec(content: unknown, minute = 9, extra: Record<string, unknown> = {}): string {
  return line({ type: 'user', cwd: CWD, timestamp: at(minute), message: { role: 'user', content }, ...extra });
}

const textBlocks = (...texts: string[]) => texts.map(text => ({ type: 'text', text }));

const startedText = (local = LOCAL, named = true): string =>
  `Started session "Fix the ledger import" (session_id: ${local}${named ? ', name: some-name' : ''}). It runs on its own.`;

const dismissedText = (id: string) => `Proposal ${id} was dismissed; don't start it unless the user asks again (then call start_session).`;
const WITHDRAWN = (id: string) => `Task ${id} withdrawn — the chip is no longer shown to the user. Continue your current work.`;
const ALREADY_BY_USER = (id: string) => `Task ${id} was already started by the user — it's no longer pending and can't be withdrawn. Nothing was changed.`;
const ALREADY = (id: string) => `Task ${id} was already started — it's no longer pending and can't be withdrawn. Nothing was changed.`;
const NOT_PENDING = (id: string) =>
  `Task ${id} is no longer pending, so there is nothing to withdraw: it was started in its own session, or the user sent it to this one, which starts none.`;
const LEFT_QUEUE = (id: string) => `Task ${id} had already left the queue. Nothing was changed.`;

const read = async (file: string): Promise<FoldedProposal[]> => (await readSessionProposals(file)).proposals;
const one = async (body: string): Promise<FoldedProposal> => {
  const list = await read(transcript(body));
  assert.strictEqual(list.length, 1);
  return list[0]!;
};
const state = (p: FoldedProposal) => ({ status: p.status, local: p.startedLocalId, at: p.startedAtMs });

async function cases(): Promise<number> {
  let p = 0, f = 0;
  const t = async (name: string, fn: () => void | Promise<void>): Promise<void> => { if (await test(name, fn)) p++; else f++; };

  await t('a proposal with its result is open, every field read', async () => {
    const body = call('toolu_full', START, {
      initiation: 'own_initiative', title: 'Tidy reports', prompt: '/tidy the reports', background: 'seen while fixing',
      use_worktree: false, source_branch: 'feat/ledger-web', context: 'fresh'
    }, 3) + result('toolu_full', proposedText('Tidy reports', A) + ` Also still waiting: ${B} "Other".`, 4);
    assert.deepStrictEqual(await one(body), {
      taskId: A, title: 'Tidy reports', prompt: '/tidy the reports', background: 'seen while fixing', proposedAtMs: ms(3), cwd: CWD,
      useWorktree: false, sourceBranch: 'feat/ledger-web', elsewhere: null, status: 'open', startedLocalId: null, startedAtMs: null
    } satisfies FoldedProposal);
  });

  await t('fields left out are null; use_worktree true is true', async () => {
    const bare = await one(propose(A));
    assert.deepStrictEqual([bare.useWorktree, bare.sourceBranch, bare.elsewhere], [null, null, null]);
    assert.strictEqual((await one(propose(A, 'x', { use_worktree: true }))).useWorktree, true);
  });

  await t('the id after task_id: is this one, even with a task id in the title', async () => {
    assert.strictEqual((await one(propose(A, `Redo (task_id: ${B}) by hand`))).taskId, A);
  });

  await t('an error result lists nothing; a call waits for its result', async () => {
    const input = { initiation: 'own_initiative', title: 'x', prompt: 'y', background: 'z' };
    assert.deepStrictEqual(await read(transcript(call('toolu_e', START, input) + result('toolu_e', proposedText('x', A), 1, true))), []);
    const file = transcript(call('toolu_w', START, input));
    assert.deepStrictEqual(await read(file), []);
    fs.appendFileSync(file, result('toolu_w', proposedText('x', A)));
    assert.deepStrictEqual((await read(file)).map(x => x.taskId), [A]);
  });

  await t('user_asked and offer list nothing', async () => {
    const body = propose(A, 'x', { initiation: 'user_asked' }) + propose(B, 'y', { initiation: 'offer' });
    assert.deepStrictEqual(await read(transcript(body)), []);
  });

  await t('the reminder marks it started, with the local id and the record time', async () => {
    assert.deepStrictEqual(state(await one(propose(A) + userRec(reminderText(A)))), { status: 'started', local: LOCAL, at: ms(9) });
  });

  await t('two reminders in one record mark two tasks, in string and in block content', async () => {
    const text = reminderText(A) + '\n' + reminderText(B, 'Second', LOCAL_B);
    for (const content of [text, textBlocks(reminderText(A), reminderText(B, 'Second', LOCAL_B) + '\nand go on')]) {
      const list = await read(transcript(propose(A) + propose(B, 'Second') + userRec(content)));
      assert.deepStrictEqual(list.map(x => [x.taskId, x.status, x.startedLocalId]), [[A, 'started', LOCAL], [B, 'started', LOCAL_B]]);
    }
  });

  await t('the reminder text in a tool result or assistant text changes nothing', async () => {
    const body = propose(A) + result('toolu_other', reminderText(A), 8) +
      line({ type: 'assistant', timestamp: at(9), message: { role: 'assistant', content: textBlocks(reminderText(A)) } });
    assert.strictEqual((await one(body)).status, 'open');
  });

  await t('a sentence about a reminder, not at its start, changes nothing', async () => {
    const quoted = `<system-reminder>\nNotes: The user started your proposal ${A} ("x") as session ${LOCAL}.\n</system-reminder>`;
    assert.strictEqual((await one(propose(A) + userRec(quoted))).status, 'open');
  });

  await t('a title that imitates the reminder still marks its own task with the right local id', async () => {
    const title = `Fix ("a") as session local_x`;
    const odd = `Fix ("a") as session local_dead. It runs`;
    for (const name of [title, odd]) {
      const got = await one(propose(A, name) + userRec(reminderText(A, name)));
      assert.deepStrictEqual([got.status, got.startedLocalId], ['started', LOCAL]);
    }
  });

  await t('two one-line reminders on one line each mark their own task with their own session', async () => {
    const other = 'local_44444444-4444-4444-8444-444444444444';
    const flat = (text: string): string => text.replaceAll('\n', ' ');
    for (const title of ['Second', `Fix ("a") as session local_x`]) {
      const got = await read(transcript(propose(A) + propose(B, title) + userRec(flat(reminderText(A)) + flat(reminderText(B, title, other)))));
      assert.deepStrictEqual(got.map(x => [x.taskId, x.startedLocalId]), [[A, LOCAL], [B, other]]);
    }
  });

  await t('proposal_id with a result naming local_ is started, with or without a name', async () => {
    for (const named of [true, false]) {
      assert.deepStrictEqual(state(await one(propose(A) + startById(A, startedText(LOCAL, named)))), { status: 'started', local: LOCAL, at: ms(6) });
    }
  });

  await t('proposal_id with the dismissed error result is closed', async () => {
    assert.strictEqual((await one(propose(A) + startById(A, dismissedText(A), true))).status, 'closed');
  });

  for (const [name, text, status] of [
    ['withdrawn', WITHDRAWN, 'closed'],
    ['was already started by the user', ALREADY_BY_USER, 'started'],
    ['was already started', ALREADY, 'started'],
    ['is no longer pending', NOT_PENDING, 'closed'],
    ['had already left the queue', LEFT_QUEUE, 'closed']
  ] as const) {
    await t(`dismiss_task: ${name} is ${status}`, async () => {
      const got = await one(propose(A) + dismiss(A, text(A)));
      assert.deepStrictEqual(state(got), { status, local: null, at: status === 'started' ? ms(6) : null });
    });
  }

  await t('was already started, then a reminder, fills in the local id and takes the reminder time', async () => {
    const got = await one(propose(A) + dismiss(A, ALREADY(A)) + userRec(reminderText(A)));
    assert.deepStrictEqual(state(got), { status: 'started', local: LOCAL, at: ms(9) });
  });

  await t('a close and a start, in either order, end started', async () => {
    const a = await one(propose(A) + dismiss(A, WITHDRAWN(A)) + userRec(reminderText(A)));
    const b = await one(propose(A) + userRec(reminderText(A)) + dismiss(A, WITHDRAWN(A), 10));
    assert.deepStrictEqual([a.status, b.status], ['started', 'started']);
  });

  await t('an unknown wording leaves it open', async () => {
    const body = propose(A) + dismiss(A, `Task ${A} could not be withdrawn right now.`) + startById(A, 'Something else went wrong.', true);
    assert.strictEqual((await one(body)).status, 'open');
  });

  await t('a sidechain copy and an api-request-blob record change nothing', async () => {
    const side = call('toolu_side', START, { initiation: 'own_initiative', title: 'x', prompt: 'y' }, 0, { isSidechain: true }) +
      line({ type: 'user', isSidechain: true, timestamp: at(1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_side', content: proposedText('x', B) }] } }) +
      userRec(reminderText(A), 9, { isSidechain: true }) + userRec('typed in a side chain', 9, { isSidechain: true });
    const blob = line({ type: 'api-request-blob', sessionId: 's', hash: 'h', message: { role: 'user', content: reminderText(A) + ' typed' } });
    const got = await readSessionProposals(transcript(propose(A) + side + blob));
    assert.deepStrictEqual(got.proposals.map(x => [x.taskId, x.status]), [[A, 'open']]);
    assert.strictEqual(got.lastTypedMs, null);
  });

  await t('a proposal written twice does not reopen a settled one', async () => {
    const pair = propose(A);
    assert.strictEqual((await one(pair + userRec(reminderText(A)) + pair)).status, 'started');
  });

  await t('two proposals, one started: only that one changes', async () => {
    const list = await read(transcript(propose(A) + propose(B, 'Second') + userRec(reminderText(B, 'Second'))));
    assert.deepStrictEqual(list.map(x => [x.taskId, x.status]), [[A, 'open'], [B, 'started']]);
  });

  await t('read, grown and read again equals one read', async () => {
    const first = propose(A) + propose(B, 'Second');
    const rest = userRec(reminderText(A)) + dismiss(B, WITHDRAWN(B)) + userRec('carry on', 11);
    const file = transcript(first);
    await readSessionProposals(file);
    fs.appendFileSync(file, rest);
    const grown = await readSessionProposals(file);
    assert.deepStrictEqual(grown, await readSessionProposals(transcript(first + rest)));
    assert.deepStrictEqual(grown.proposals.map(x => x.status), ['started', 'closed']);
    assert.strictEqual(grown.lastTypedMs, ms(11));
  });

  await t('a file that shrank is read from the start', async () => {
    const file = transcript(propose(A) + propose(B, 'Second') + userRec('hello'));
    await readSessionProposals(file);
    fs.writeFileSync(file, propose(B, 'Second'));
    const got = await readSessionProposals(file);
    assert.deepStrictEqual(got.proposals.map(x => x.taskId), [B]);
    assert.strictEqual(got.lastTypedMs, null);
  });

  await t('a half-written last line is not lost', async () => {
    const whole = propose(A);
    const file = transcript(whole.slice(0, -20));
    assert.deepStrictEqual(await read(file), []);
    fs.appendFileSync(file, whole.slice(-20));
    assert.strictEqual((await read(file)).length, 1);
  });

  await t('two reads at once agree', async () => {
    const file = transcript(propose(A) + userRec(reminderText(A)));
    const [a, b] = await Promise.all([readSessionProposals(file), readSessionProposals(file)]);
    assert.deepStrictEqual(a, b);
    assert.strictEqual(a.proposals.length, 1);
  });

  await t('a caller that edits the answer does not edit the cache', async () => {
    const file = transcript(propose(A));
    (await read(file))[0]!.status = 'closed';
    assert.strictEqual((await read(file))[0]!.status, 'open');
  });

  await t('a missing file has nothing', async () => {
    resetProposalsCache();
    assert.deepStrictEqual(await readSessionProposals(path.join(dir, 'nope.jsonl')), { proposals: [], lastTypedMs: null });
  });

  await t('elsewhere: fork, place, and local is neither', async () => {
    assert.strictEqual((await one(propose(A, 'x', { context: 'fork' }))).elsewhere, 'fork');
    for (const input of [{ cwd: '/x' }, { host: 'h' }, { preset: 'p' }, { environment: 'e' }, { repository: 'o/r' }, { target: 'cloud' }, { target: 'ssh' },
      { target: 'a target to come' }]) {
      assert.strictEqual((await one(propose(A, 'x', input))).elsewhere, 'place', JSON.stringify(input));
    }
    for (const target of ['local', '', null]) assert.strictEqual((await one(propose(A, 'x', { target }))).elsewhere, null, String(target));
  });

  const typed = async (body: string): Promise<number | null> => (await readSessionProposals(transcript(body))).lastTypedMs;

  await t('lastTypedMs: a typed message, the newest one', async () => {
    assert.strictEqual(await typed(userRec('first', 2) + userRec(textBlocks('second'), 4)), ms(4));
  });

  await t('lastTypedMs: nothing nobody typed sets it', async () => {
    const body = result('toolu_r', 'output') +
      userRec('Base directory for this skill: x', 2, { isMeta: true }) +
      userRec(reminderText(A), 3) +
      userRec('<side-sessions-event>\nit ended a turn\n</side-sessions-event>', 4) +
      userRec('host wrote this', 5, { hostSaysNotTyped: true }) +
      userRec('This session is being continued from a previous conversation.', 6, { isCompactSummary: true });
    assert.strictEqual(await typed(body), null);
  });

  await t('lastTypedMs: a reminder with typed text counts', async () => {
    assert.strictEqual(await typed(userRec(reminderText(A) + '\nand now the tests', 7)), ms(7));
  });

  await t('lastTypedMs: a follow-up from the drawer counts', async () => {
    assert.strictEqual(await typed(userRec('Stop hook feedback:\n' + wrapRemoteMessage('go on'), 8, { isMeta: true })), ms(8));
  });

  console.log('\nPassed: ' + p + '  Failed: ' + f + '\n');
  return f;
}

export async function run(): Promise<number> {
  let failed = 0;
  // A 64-byte slice splits every call from its result across slices, so the fold is proved at slice boundaries too.
  for (const slice of [64, undefined]) {
    console.log(`\n=== proposals (slice ${slice ?? 'default'}) ===\n`);
    _setFoldSliceBytes(slice);
    try { failed += await cases(); } finally { _setFoldSliceBytes(); }
  }
  return failed;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);

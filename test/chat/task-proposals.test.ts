/** The suggested tasks' client logic (`lib/taskProposals.ts`) and their poll-and-write hook (`useTaskProposals`): what an answer changes, which writes ask for
 * the list again, and that an answer sent before a write can never undo it on screen. */
import assert from 'node:assert';

import { act } from 'react';

import { installDom, json, renderHook, settle, test, type Dom } from '../client-dom.js';
import { acceptProposals, afterWrite, currentTask, folderParts, taskWriteEnd } from '../../client/src/lib/taskProposals.js';
import type { WriteResult } from '../../client/src/lib/postWrite.js';
import type { SessionProposals, TaskProposal } from '../../shared/types.js';

const SID = '3f2a9c4e-7b1d-4e8a-9c2f-5d6e7a8b9c01';
const OTHER = '11111111-1111-4111-8111-111111111111';
const NEW = '44444444-4444-4444-8444-444444444444';

function task(taskId: string, over: Partial<TaskProposal> = {}): TaskProposal {
  return {
    taskId, title: `Title ${taskId}`, brief: 'Build it.', proposedAt: '2027-01-01T10:00:00.000Z', project: 'billing-api', folder: null, newWorktree: false,
    baseNote: null, state: 'open', startedIn: null, sessionId: null, startError: null, blocked: null, ...over
  };
}
const answer = (over: Partial<WriteResult>): WriteResult => ({ status: 200, ok: false, refusal: null, body: undefined, ...over });
const startEnd = (r: WriteResult) => taskWriteEnd('start', r);
const hideEnd = (r: WriteResult) => taskWriteEnd('hide', r);

export async function run(): Promise<number> {
  console.log('\n=== suggested tasks: client logic and hook ===\n');
  const dom: Dom = installDom();
  const { useTaskProposals } = await import('../../client/src/hooks/useTaskProposals.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  try {
    tally(await test('acceptProposals: an error, another session or a body of another shape keeps what is shown', () => {
      const prev = [task('a')];
      const next = [task('b')];
      assert.strictEqual(acceptProposals(SID, { id: SID, proposals: next }, prev), next);
      assert.strictEqual(acceptProposals(SID, { id: SID, proposals: [], error: true }, prev), prev);
      assert.strictEqual(acceptProposals(SID, { id: OTHER, proposals: next }, prev), prev);
      for (const body of [null, 'x', { id: SID }]) assert.strictEqual(acceptProposals(SID, body, prev), prev);
    }));

    tally(await test('folderParts: main checkout, linked worktree, a worktree of its own, no known project', () => {
      assert.deepStrictEqual(folderParts(task('a')), { lead: 'in ', project: 'billing-api', tail: '' });
      assert.deepStrictEqual(folderParts(task('a', { folder: '.worktrees/ledger' })), { lead: 'in ', project: 'billing-api', tail: ' · .worktrees/ledger' });
      assert.deepStrictEqual(folderParts(task('a', { folder: '.worktrees/ledger', newWorktree: true })), { lead: 'in a new worktree of ', project: 'billing-api', tail: '' });
      assert.strictEqual(folderParts(task('a', { project: '' })), null);
    }));

    tally(await test('currentTask: the newest open one, or the picked one while it is open', () => {
      const list = [task('s', { state: 'started', startedIn: 'app' }), task('new'), task('old')];
      assert.strictEqual(currentTask(list, null)?.taskId, 'new');
      assert.strictEqual(currentTask(list, 'old')?.taskId, 'old');
      assert.strictEqual(currentTask(list, 's')?.taskId, 'new');
      assert.strictEqual(currentTask([list[0]], null), null);
    }));

    tally(await test('a start\'s answer: started, a conflict that names the start, and every refusal with the server\'s own text', () => {
      assert.deepStrictEqual(startEnd(answer({ ok: true, body: { sessionId: NEW } })), { kind: 'started', startedIn: 'dashboard', sessionId: NEW });
      assert.deepStrictEqual(startEnd(answer({ status: 409, body: { error: 'already started', startedIn: 'app', sessionId: null } })),
        { kind: 'started', startedIn: 'app', sessionId: null });
      const text = (r: Partial<WriteResult>) => { const e = startEnd(answer(r)); assert.strictEqual(e.kind, 'refused'); return e.kind === 'refused' ? [e.text, e.reread] : []; };
      assert.deepStrictEqual(text({ status: 409, body: { error: 'no longer open' } }), ['no longer open', true]);
      assert.deepStrictEqual(text({ status: 400, body: { error: 'The folder is gone.' } }), ['The folder is gone.', false]);
      assert.deepStrictEqual(text({ status: 403, refusal: 'token' }), [null, false]);
    }));

    tally(await test('a start\'s answer: an answer that was lost, cut short or not the server\'s own asks again and never says it failed', () => {
      for (const r of [answer({ status: 0 }), answer({ ok: true, body: undefined }), answer({ status: 502, body: undefined })]) {
        const end = startEnd(r);
        assert.ok(end.kind === 'refused' && end.reread && end.text, JSON.stringify(end));
        assert.match(end.text, /check Sessions before trying again\.$/);
        assert.doesNotMatch(end.text, /fail/i);
      }
    }));

    tally(await test('a hide\'s answer and afterWrite: a hidden task leaves the list, a started one turns into its line, a refusal changes nothing', () => {
      const list = [task('a', { startError: 'boom' }), task('b')];
      const hidden = hideEnd(answer({ status: 204, ok: true }));
      assert.deepStrictEqual(afterWrite(list, 'a', hidden).map(t => t.taskId), ['b']);
      const [a, b] = afterWrite(list, 'a', { kind: 'started', startedIn: 'dashboard', sessionId: NEW });
      assert.deepStrictEqual([a.state, a.startedIn, a.sessionId, a.startError], ['started', 'dashboard', NEW, null]);
      assert.strictEqual(b, list[1]);
      assert.strictEqual(afterWrite(list, 'a', hideEnd(answer({ status: 500, body: { error: 'hide failed' } }))), list);
      assert.strictEqual(hideEnd(answer({ status: 409, body: { error: 'already started', startedIn: 'app', sessionId: NEW } })).kind, 'started');
    }));

    let list: TaskProposal[] = [];
    let onStart: () => unknown = () => ({ sessionId: NEW });
    let held: ((v: SessionProposals) => void) | null = null;
    let hold = false;
    dom.onFetch((url, init) => {
      if (init?.method === 'POST') return url.endsWith('/hide') ? new Response(null, { status: 204 }) : onStart();
      if (hold) { hold = false; return new Promise(r => { held = r; }); }
      const id = url.split('/')[3];
      return { id, proposals: list };
    });
    const posts = () => dom.calls.filter(c => c.init?.method === 'POST').map(c => c.url);
    const reads = () => dom.calls.filter(c => c.url.endsWith('/proposals')).length;
    const mount = async (asks = true) => { dom.calls.length = 0; return renderHook((a: { id: string; asks: boolean }) => useTaskProposals(a.id, a.asks), { id: SID, asks }); };

    tally(await test('hook: nothing is asked while it must not ask; turning it off drops the list', async () => {
      list = [task('a')];
      const r = await mount(false);
      await dom.tick();
      assert.strictEqual(dom.calls.length, 0);
      await r.rerender({ id: SID, asks: true });
      assert.strictEqual(r.result.current.proposals.length, 1);
      await r.rerender({ id: SID, asks: false });
      assert.strictEqual(r.result.current.proposals.length, 0);
      await r.unmount();
    }));

    tally(await test('hook: another session starts from an empty list', async () => {
      list = [task('a')];
      const r = await mount();
      hold = true;
      await r.rerender({ id: OTHER, asks: true });
      assert.deepStrictEqual(r.result.current.proposals, []);
      await act(async () => { held!({ id: SID, proposals: list }); });
      assert.deepStrictEqual(r.result.current.proposals, [], 'an answer for the last session');
      await r.unmount();
    }));

    tally(await test('hook: a start posts once without a body however often it is called, and an answer sent before it cannot take it back', async () => {
      list = [task('a')];
      const r = await mount();
      hold = true;
      await dom.tick();
      let release: (v: unknown) => void = () => {};
      onStart = () => new Promise(res => { release = res; });
      let ends: Promise<boolean>[] = [];
      await act(async () => { ends = [r.result.current.start('a'), r.result.current.start('a'), r.result.current.hide('a')]; });
      assert.deepStrictEqual(posts(), [`/api/sessions/${SID}/proposals/a/start`]);
      assert.strictEqual(dom.calls.find(c => c.init?.method === 'POST')!.init!.body, undefined);
      assert.strictEqual(r.result.current.busy.get('a'), 'start');
      const before = reads();
      const stale: SessionProposals = { id: SID, proposals: list };
      list = [task('a', { state: 'started', startedIn: 'dashboard', sessionId: NEW })];
      await act(async () => { release({ sessionId: NEW }); await ends[0]; });
      await settle();
      assert.strictEqual(reads(), before + 1, 'the list is asked for again');
      await act(async () => { held!(stale); });
      await settle();
      assert.strictEqual(r.result.current.proposals[0].state, 'started');
      assert.strictEqual(r.result.current.busy.size, 0);
      await r.unmount();
    }));

    tally(await test('hook: a refusal is kept for its own task and goes with the next try or with the task\'s own change', async () => {
      list = [task('a'), task('b')];
      onStart = () => json({ error: 'too many launches in flight' }, 429);
      const r = await mount();
      await act(async () => { assert.strictEqual(await r.result.current.start('a'), false); });
      assert.strictEqual(r.result.current.refused.a, 'too many launches in flight');
      assert.strictEqual(r.result.current.refused.b, undefined);
      await dom.tick();
      assert.strictEqual(r.result.current.refused.a, 'too many launches in flight', 'a poll keeps it');
      list = [task('a', { state: 'started', startedIn: 'app' }), task('b')];
      await dom.tick();
      assert.strictEqual(r.result.current.refused.a, undefined);
      await r.unmount();
    }));

    tally(await test('hook: a token refusal asks for the token, a read-only one says so, and a start that works clears both', async () => {
      list = [task('a')];
      onStart = () => json({ error: 'bad token' }, 403);
      const r = await mount();
      const start = () => act(async () => { await r.result.current.start('a'); });
      await start();
      assert.deepStrictEqual([r.result.current.needsToken, r.result.current.readOnly, r.result.current.refused.a], [true, false, undefined]);
      onStart = () => json({ error: 'read-only from this network' }, 403);
      await start();
      assert.deepStrictEqual([r.result.current.needsToken, r.result.current.readOnly], [false, true]);
      onStart = () => ({ sessionId: NEW });
      await start();
      assert.deepStrictEqual([r.result.current.needsToken, r.result.current.readOnly], [false, false]);
      await r.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);

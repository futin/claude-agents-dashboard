/** The chat drawer's three reply panels mounted in a browser, with the API answered by a stub: `usePendingQuestion`, `usePendingPlan` and
 * `usePendingMessage`, all three over `usePendingReply`. The URL each polls and posts to, the body each reply and dismissal sends, every answer and refusal
 * a POST can get back, the guards that refuse a send, what a later poll does to an accepted banner, a session switch, and the poll stopping on unmount.
 * The poll's ordering too: a tick is skipped while its request is out, a switched-from session's late answer never reaches the new one's panel, and an
 * accepted dismiss forces a read that supersedes the poll in flight. */
import assert from 'node:assert';

import { act } from 'react';

import { installDom, json, renderHook, test, type Dom } from '../client-dom.js';

const question = (questionId: string) => ({ questionId, askedAt: '2026-12-04T00:00:00Z', questions: [] });
const plan = (planId: string) => ({ planId, askedAt: '2026-12-04T00:00:00Z', plan: '# plan' });
const message = (messageId: string) => ({ messageId, askedAt: '2026-12-04T00:00:00Z', expiresAt: '2026-12-04T00:05:00Z' });

export async function run(): Promise<number> {
  console.log('\n=== reply hooks ===\n');
  const dom: Dom = installDom();
  const { usePendingQuestion } = await import('../../client/src/hooks/usePendingQuestion.js');
  const { usePendingPlan } = await import('../../client/src/hooks/usePendingPlan.js');
  const { usePendingMessage } = await import('../../client/src/hooks/usePendingMessage.js');
  const { answerTokenStore } = await import('../../client/src/lib/answerToken.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const flush = () => act(async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); });
  let visibility: 'visible' | 'hidden' = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  const bodyOf = (i = -1) => JSON.parse(String(dom.calls.at(i)!.init?.body)) as Record<string, unknown>;
  const auth = (i = -1) => (dom.calls.at(i)!.init?.headers as Record<string, string> | undefined)?.Authorization;
  const posts = () => dom.calls.filter(c => c.init?.method === 'POST');

  /** Route the poll to `poll()` and every POST to `answer()`, both swappable mid-case. */
  const routes = (poll: () => unknown, answer: () => unknown = () => json({ ok: true })) => {
    const r = { poll, answer };
    dom.onFetch((_url, init) => (init?.method === 'POST' ? r.answer() : r.poll()));
    return r;
  };

  // ── usePendingQuestion ──────────────────────────────────────────────────

  tally(await test('usePendingQuestion: polls the encoded session URL; a submit posts the answers with the token, lands submitted and keeps the labels', async () => {
    answerTokenStore.set('tok');
    dom.calls.length = 0;
    routes(() => ({ id: 's/1', pending: question('q1') }));
    const r = await renderHook((id: string) => usePendingQuestion(id), 's/1');
    assert.strictEqual(dom.calls[0]!.url, '/api/sessions/s%2F1/question');
    assert.deepStrictEqual(r.result.current.pending, question('q1'));
    assert.strictEqual(r.result.current.phase, 'idle');

    await act(async () => { await r.result.current.submit([{ index: 0, selected: ['A', 'B'] }, { index: 1, selected: ['C'] }]); });
    const post = dom.calls.at(-1)!;
    assert.strictEqual(post.url, '/api/sessions/s%2F1/answer');
    assert.deepStrictEqual(bodyOf(), { questionId: 'q1', answers: [{ index: 0, selected: ['A', 'B'] }, { index: 1, selected: ['C'] }] });
    assert.strictEqual(auth(), 'Bearer tok');
    assert.strictEqual(r.result.current.phase, 'submitted');
    assert.deepStrictEqual(r.result.current.sentLabels, ['A, B', 'C']);
    await r.unmount();
  }));

  tally(await test('usePendingQuestion: the submitted banner outlives the emptied store; a new question id resets the phase and clears the labels', async () => {
    const rt = routes(() => ({ id: 's1', pending: question('q1') }));
    const r = await renderHook((id: string) => usePendingQuestion(id), 's1');
    await act(async () => { await r.result.current.submit([{ index: 0, selected: ['Yes'] }]); });
    assert.strictEqual(r.result.current.phase, 'submitted');

    rt.poll = () => ({ id: 's1', pending: null });
    await dom.tick();
    assert.strictEqual(r.result.current.pending, null);
    assert.strictEqual(r.result.current.phase, 'submitted', 'an accepted banner stays once the entry clears');
    assert.deepStrictEqual(r.result.current.sentLabels, ['Yes']);

    rt.poll = () => ({ id: 's1', pending: question('q2') });
    await dom.tick();
    assert.strictEqual(r.result.current.phase, 'idle');
    assert.deepStrictEqual(r.result.current.sentLabels, [], 'a fresh question clears what was sent for the last one');
    await r.unmount();
  }));

  tally(await test('usePendingQuestion: a token 403, a read-only 403, a 409, a 404, a 500 and a network failure each leave their phase and flags', async () => {
    const rt = routes(() => ({ id: 's1', pending: question('q1') }));
    const r = await renderHook((id: string) => usePendingQuestion(id), 's1');
    const submit = () => act(async () => { await r.result.current.submit([{ index: 0, selected: ['x'] }]); });

    rt.answer = () => json({ error: 'bad token' }, 403);
    await submit();
    assert.deepStrictEqual([r.result.current.phase, r.result.current.needsToken, r.result.current.readOnly], ['idle', true, false]);
    assert.deepStrictEqual(r.result.current.sentLabels, [], 'a refused submit records no labels');

    rt.answer = () => json({ error: 'read-only from this network' }, 403);
    await submit();
    assert.deepStrictEqual([r.result.current.phase, r.result.current.needsToken, r.result.current.readOnly], ['idle', false, true]);

    rt.answer = () => json({}, 500);
    await submit();
    assert.deepStrictEqual([r.result.current.phase, r.result.current.readOnly], ['idle', true], 'a 500 leaves the flags as they were');

    rt.answer = () => { throw new Error('offline'); };
    await submit();
    assert.strictEqual(r.result.current.phase, 'idle');

    rt.answer = () => json({ ok: true });
    await submit();
    assert.deepStrictEqual([r.result.current.phase, r.result.current.needsToken, r.result.current.readOnly], ['submitted', false, false],
      'a success clears both flags');

    for (const status of [409, 404]) {
      rt.poll = () => ({ id: 's1', pending: question(`q-${status}`) });
      await dom.tick();
      assert.strictEqual(r.result.current.phase, 'idle');
      rt.answer = () => json({}, status);
      await submit();
      assert.strictEqual(r.result.current.phase, 'gone', `${status} means the question on screen is over`);
    }
    rt.poll = () => ({ id: 's1', pending: null });
    await dom.tick();
    assert.strictEqual(r.result.current.phase, 'idle', 'a gone panel resets once the store empties');
    await r.unmount();
  }));

  tally(await test('usePendingQuestion: nothing pending, or a POST already out, refuses the send without a fetch', async () => {
    dom.calls.length = 0;
    const rt = routes(() => ({ id: 's1', pending: null }));
    const r = await renderHook((id: string) => usePendingQuestion(id), 's1');
    await act(async () => { await r.result.current.submit([{ index: 0, selected: ['x'] }]); await r.result.current.dismiss(); });
    assert.strictEqual(posts().length, 0, 'no pending question, no POST');

    rt.poll = () => ({ id: 's1', pending: question('q1') });
    await dom.tick();
    let release: (res: Response) => void = () => {};
    rt.answer = () => new Promise<Response>(res => { release = res; });
    const before = posts().length;
    let first: Promise<void> = Promise.resolve();
    await act(async () => { first = r.result.current.submit([{ index: 0, selected: ['x'] }]); });
    assert.strictEqual(r.result.current.phase, 'submitting');
    await act(async () => { void r.result.current.submit([{ index: 0, selected: ['y'] }]); void r.result.current.dismiss(); });
    assert.strictEqual(posts().length, before + 1, 'a second press while submitting sends nothing');
    release(json({ ok: true }));
    await act(async () => { await first; });
    assert.strictEqual(r.result.current.phase, 'submitted');
    await r.unmount();
  }));

  tally(await test('usePendingQuestion: a request-guard 403 shows its text, not a token prompt; a token 403 or a success clears it', async () => {
    const rt = routes(() => ({ id: 's1', pending: question('q1') }));
    const r = await renderHook((id: string) => usePendingQuestion(id), 's1');
    const submit = () => act(async () => { await r.result.current.submit([{ index: 0, selected: ['x'] }]); });
    assert.strictEqual(r.result.current.refused, null);

    rt.answer = () => json({ error: 'host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)' }, 403);
    await submit();
    assert.deepStrictEqual([r.result.current.phase, r.result.current.needsToken, r.result.current.readOnly, r.result.current.refused],
      ['idle', false, false, 'host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)']);

    rt.answer = () => json({ error: 'bad token' }, 403);
    await submit();
    assert.deepStrictEqual([r.result.current.needsToken, r.result.current.refused], [true, null], 'a gate refusal replaces the guard text');

    rt.answer = () => json({ error: 'cross-site request refused' }, 403);
    await act(async () => { await r.result.current.dismiss(); });
    assert.deepStrictEqual([r.result.current.phase, r.result.current.refused], ['idle', 'cross-site request refused'], 'a refused dismiss shows it too');

    rt.answer = () => json({ ok: true });
    await submit();
    assert.deepStrictEqual([r.result.current.phase, r.result.current.refused], ['submitted', null], 'a success clears it');
    await r.unmount();
  }));

  tally(await test('usePendingQuestion: a guard note never outlives its request: a dismiss success, a dismiss refusal, a 409 and a new reply id each clear it', async () => {
    const rt = routes(() => ({ id: 's1', pending: question('q1') }));
    const r = await renderHook((id: string) => usePendingQuestion(id), 's1');
    const guard = async () => {
      rt.answer = () => json({ error: 'host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)' }, 403);
      await act(async () => { await r.result.current.submit([{ index: 0, selected: ['x'] }]); });
      assert.strictEqual(r.result.current.refused, 'host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)');
    };

    await guard();
    rt.answer = () => json({ ok: true });
    await act(async () => { await r.result.current.dismiss(); });
    assert.strictEqual(r.result.current.refused, null, 'a successful dismiss clears it');

    rt.poll = () => ({ id: 's1', pending: question('q2') });
    await dom.tick();
    await guard();
    rt.answer = () => json({ error: 'bad token' }, 403);
    await act(async () => { await r.result.current.dismiss(); });
    assert.deepStrictEqual([r.result.current.needsToken, r.result.current.refused], [true, null], 'a dismiss refusal replaces it');

    await guard();
    rt.answer = () => json({}, 409);
    await act(async () => { await r.result.current.dismiss(); });
    assert.deepStrictEqual([r.result.current.phase, r.result.current.refused], ['gone', null], 'a gone reply clears it');

    rt.poll = () => ({ id: 's1', pending: question('q3') });
    await dom.tick();
    await guard();
    rt.poll = () => ({ id: 's1', pending: question('q4') });
    await dom.tick();
    assert.deepStrictEqual([r.result.current.pending?.questionId, r.result.current.refused], ['q4', null], 'a new reply id clears it');
    await r.unmount();
  }));

  tally(await test('usePendingQuestion: a dismiss posts dismiss and drops the panel; a refused one sets its flag and clears the other; a 409 is gone', async () => {
    const rt = routes(() => ({ id: 's1', pending: question('q1') }));
    const r = await renderHook((id: string) => usePendingQuestion(id), 's1');
    rt.answer = () => json({ error: 'read-only from this network' }, 403);
    await act(async () => { await r.result.current.dismiss(); });
    assert.deepStrictEqual(bodyOf(), { questionId: 'q1', dismiss: true });
    assert.deepStrictEqual([r.result.current.phase, r.result.current.readOnly, r.result.current.needsToken], ['idle', true, false]);

    rt.answer = () => json({ error: 'bad token' }, 403);
    await act(async () => { await r.result.current.dismiss(); });
    assert.deepStrictEqual([r.result.current.readOnly, r.result.current.needsToken], [false, true], 'a dismiss refusal clears the other flag');

    rt.answer = () => json({}, 500);
    await act(async () => { await r.result.current.dismiss(); });
    assert.deepStrictEqual([r.result.current.phase, r.result.current.pending?.questionId], ['idle', 'q1'], 'a 500 keeps the panel');

    rt.answer = () => json({}, 409);
    await act(async () => { await r.result.current.dismiss(); });
    assert.strictEqual(r.result.current.phase, 'gone');

    rt.poll = () => ({ id: 's1', pending: question('q2') });
    await dom.tick();
    rt.answer = () => json({ ok: true });
    rt.poll = () => new Promise<Response>(() => {}); // the read a dismiss forces never answers, so only the dismiss itself can drop the panel
    await act(async () => { await r.result.current.dismiss(); });
    assert.deepStrictEqual([r.result.current.phase, r.result.current.pending], ['idle', null], 'a dismissed panel goes without waiting for the poll');
    assert.deepStrictEqual([r.result.current.readOnly, r.result.current.needsToken], [false, false], 'an accepted dismiss clears both flags');
    await r.unmount();
  }));

  tally(await test('usePendingQuestion: a failed or error poll keeps the last snapshot; setToken reaches the next POST', async () => {
    const rt = routes(() => ({ id: 's1', pending: question('q1') }));
    const r = await renderHook((id: string) => usePendingQuestion(id), 's1');
    rt.poll = () => { throw new Error('offline'); };
    await dom.tick();
    assert.strictEqual(r.result.current.pending?.questionId, 'q1');
    rt.poll = () => ({ id: 's1', pending: null, error: true });
    await dom.tick();
    assert.strictEqual(r.result.current.pending?.questionId, 'q1', 'an error body is not an empty store');
    rt.poll = () => new Response('not json', { status: 200 });
    await dom.tick();
    assert.strictEqual(r.result.current.pending?.questionId, 'q1');

    await act(async () => { r.result.current.setToken('fresh'); });
    await act(async () => { await r.result.current.submit([{ index: 0, selected: ['x'] }]); });
    assert.strictEqual(auth(), 'Bearer fresh');
    await r.unmount();
  }));

  tally(await test('usePendingQuestion: a session switch clears the panel and polls the new id; unmount and hidden drop the poll timer', async () => {
    const rt = routes(() => ({ id: 's1', pending: question('q1') }));
    const r = await renderHook((id: string) => usePendingQuestion(id), 's1');
    await act(async () => { await r.result.current.submit([{ index: 0, selected: ['x'] }]); });
    assert.strictEqual(r.result.current.phase, 'submitted');

    let release: (v: unknown) => void = () => {};
    rt.poll = () => new Promise(res => { release = res; });
    await r.rerender('s2');
    assert.strictEqual(dom.calls.at(-1)!.url, '/api/sessions/s2/question');
    assert.deepStrictEqual([r.result.current.pending, r.result.current.phase, r.result.current.sentLabels], [null, 'idle', []]);
    release({ id: 's2', pending: question('q9') });
    await flush();
    assert.strictEqual(r.result.current.pending?.questionId, 'q9');
    assert.strictEqual(dom.intervals(), 1);

    visibility = 'hidden';
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    assert.strictEqual(dom.intervals(), 0, 'a hidden tab drops the timer');
    visibility = 'visible';
    const before = dom.calls.length;
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await flush();
    assert.strictEqual(dom.calls.length, before + 1, 'coming back polls at once');
    assert.strictEqual(dom.intervals(), 1);

    await r.unmount();
    assert.strictEqual(dom.intervals(), 0);
  }));

  tally(await test('usePendingQuestion: a tick while the poll is out sends nothing; once it answers, the next tick polls again', async () => {
    dom.calls.length = 0;
    let release: (v: unknown) => void = () => {};
    const rt = routes(() => new Promise(res => { release = res; }));
    const polls = () => dom.calls.filter(c => c.init?.method !== 'POST').length;
    const r = await renderHook((id: string) => usePendingQuestion(id), 's1');
    assert.strictEqual(polls(), 1);
    await dom.tick();
    await dom.tick();
    assert.strictEqual(polls(), 1, 'a slow poll is not piled on');

    rt.poll = () => ({ id: 's1', pending: null });
    release({ id: 's1', pending: question('q1') });
    await flush();
    assert.strictEqual(r.result.current.pending?.questionId, 'q1');
    await dom.tick();
    assert.strictEqual(polls(), 2, 'an answered poll opens the skip again');
    await r.unmount();
  }));

  tally(await test("usePendingQuestion: a session switch polls the new id at once, and the old session's late answer is dropped", async () => {
    dom.calls.length = 0;
    let releaseS1: (v: unknown) => void = () => {};
    dom.onFetch(url => (url.includes('/s1/')
      ? new Promise(res => { releaseS1 = res; })
      : { id: 's2', pending: null }));
    const r = await renderHook((id: string) => usePendingQuestion(id), 's1');
    assert.deepStrictEqual(dom.calls.map(c => c.url), ['/api/sessions/s1/question']);

    await r.rerender('s2');
    assert.deepStrictEqual(dom.calls.map(c => c.url), ['/api/sessions/s1/question', '/api/sessions/s2/question'],
      "the new session's poll is not held behind the old one still out");
    assert.strictEqual(r.result.current.pending, null);

    releaseS1({ id: 's1', pending: question('q-old') });
    await flush();
    assert.strictEqual(r.result.current.pending, null, "s1's question must not appear on s2's panel");
    await r.unmount();
  }));

  /** What each failure that is no refusal must show, on a send and on a dismiss alike. */
  const FAILURES: Array<[string, () => unknown, string]> = [
    ['a network failure', () => { throw new Error('offline'); }, 'Could not reach the server.'],
    ['a 400', () => json({ error: 'bad answer' }, 400), 'bad answer'],
    ['a 500 without a body', () => new Response(null, { status: 500 }), 'Failed (500).'],
  ];
  /** Everything a POST's result can change on a panel. */
  const all = (c: { phase: string; refused: string | null; pending: unknown; needsToken: boolean; readOnly: boolean }): unknown[] =>
    [c.phase, c.refused, c.pending !== null, c.needsToken, c.readOnly];
  const PANELS: Array<[string, () => Promise<{ send(): Promise<void>; dismiss(): Promise<void>; seen(): unknown[]; all(): unknown[]; unmount(): Promise<void> }>]> = [
    ['question', async () => {
      const r = await renderHook((id: string) => usePendingQuestion(id), 's1');
      return { send: () => r.result.current.submit([{ index: 0, selected: ['x'] }]), dismiss: () => r.result.current.dismiss(),
        seen: () => [r.result.current.phase, r.result.current.refused, r.result.current.pending !== null], all: () => all(r.result.current), unmount: () => r.unmount() };
    }],
    ['plan', async () => {
      const r = await renderHook((id: string) => usePendingPlan(id), 's1');
      return { send: () => r.result.current.reject('again'), dismiss: () => r.result.current.dismiss(),
        seen: () => [r.result.current.phase, r.result.current.refused, r.result.current.pending !== null], all: () => all(r.result.current), unmount: () => r.unmount() };
    }],
    ['message', async () => {
      const r = await renderHook((id: string) => usePendingMessage(id), 's1');
      return { send: () => r.result.current.send('hi'), dismiss: () => r.result.current.dismiss(),
        seen: () => [r.result.current.phase, r.result.current.refused, r.result.current.pending !== null], all: () => all(r.result.current), unmount: () => r.unmount() };
    }],
  ];
  const POLLS: Record<string, unknown> = { question: question('q1'), plan: plan('p1'), message: message('m1') };

  for (const [what, answer, text] of FAILURES) {
    for (const press of ['send', 'dismiss'] as const) {
      tally(await test(`all three panels: ${press} that ends in ${what} goes back to idle and says "${text}"; the next accepted one clears it`, async () => {
        for (const [name, mount] of PANELS) {
          const rt = routes(() => ({ id: 's1', pending: POLLS[name] }));
          const panel = await mount();
          rt.answer = answer;
          await act(async () => { await panel[press](); });
          assert.deepStrictEqual(panel.seen(), ['idle', text, true], name);
          rt.answer = () => json({ ok: true });
          await act(async () => { await panel[press](); });
          assert.strictEqual(panel.seen()[1], null, `${name}: cleared`);
          await panel.unmount();
        }
      }));
    }
  }

  const NEXT: Record<string, unknown> = { question: question('q2'), plan: plan('p2'), message: message('m2') };
  /** How a POST held open while another reply came on screen can end; none of it is about the new reply. */
  const LATE: Array<[string, (end: { ok(res: Response): void; fail(e: Error): void }) => void]> = [
    ['a network failure', end => end.fail(new Error('offline'))],
    ['a timeout', end => end.fail(new DOMException('timed out', 'TimeoutError'))],
    ['a 500', end => end.ok(json({ error: 'write failed' }, 500))],
    ['a 409', end => end.ok(json({}, 409))],
    ['a token 403', end => end.ok(json({ error: 'bad token' }, 403))],
    ['a read-only 403', end => end.ok(json({ error: 'read-only from this network' }, 403))],
    ['a 200', end => end.ok(json({ ok: true }))],
  ];
  for (const [what, finish] of LATE) {
    for (const press of ['send', 'dismiss'] as const) {
      tally(await test(`all three panels: a ${press} that ends in ${what} once another reply is on screen changes nothing there, also while that one is being sent`, async () => {
        for (const [name, mount] of PANELS) {
          for (const nextOut of [false, true]) {
            const rt = routes(() => ({ id: 's1', pending: POLLS[name] }));
            const panel = await mount();
            let end = { ok: (_res: Response): void => {}, fail: (_e: Error): void => {} };
            rt.answer = () => new Promise<Response>((ok, fail) => { end = { ok, fail }; });
            let first: Promise<void> = Promise.resolve();
            await act(async () => { first = panel[press](); });
            assert.strictEqual(panel.seen()[0], 'submitting', name);
            const old = end;

            rt.poll = () => ({ id: 's1', pending: NEXT[name] });
            await dom.tick();
            assert.deepStrictEqual(panel.all(), ['idle', null, true, false, false], `${name}: the new reply starts clean`);
            let second: Promise<void> = Promise.resolve();
            if (nextOut) await act(async () => { second = panel.send(); });

            finish(old);
            await act(async () => { await first; });
            assert.deepStrictEqual(panel.all(), [nextOut ? 'submitting' : 'idle', null, true, false, false], `${name}: the old result is dropped`);
            if (nextOut) {
              end.ok(json({ error: 'its own' }, 500));
              await act(async () => { await second; });
              assert.deepStrictEqual(panel.seen(), ['idle', 'its own', true], `${name}: the new reply still gets its own result`);
            }
            await panel.unmount();
          }
        }
      }));
    }
  }

  tally(await test('usePendingQuestion: an accepted answer that ends late leaves no labels on the next question', async () => {
    const rt = routes(() => ({ id: 's1', pending: question('q1') }));
    const r = await renderHook((id: string) => usePendingQuestion(id), 's1');
    let release: (res: Response) => void = () => {};
    rt.answer = () => new Promise<Response>(res => { release = res; });
    let out: Promise<void> = Promise.resolve();
    await act(async () => { out = r.result.current.submit([{ index: 0, selected: ['old'] }]); });
    rt.poll = () => ({ id: 's1', pending: question('q2') });
    await dom.tick();
    release(json({ ok: true }));
    await act(async () => { await out; });
    assert.deepStrictEqual([r.result.current.phase, r.result.current.sentLabels], ['idle', []]);
    await r.unmount();
  }));

  tally(await test('onAccepted runs once the server took the reply, on screen or not, and never for a refused one', async () => {
    const hooks = [
      { name: 'question', entry: question,
        use: () => { const q = usePendingQuestion('s1'); return { phase: q.phase as string, send: (cb: () => void) => q.submit([{ index: 0, selected: ['x'] }], cb) }; } },
      { name: 'plan', entry: plan, use: () => { const q = usePendingPlan('s1'); return { phase: q.phase as string, send: (cb: () => void) => q.reject('x', cb) }; } },
      { name: 'message', entry: message, use: () => { const q = usePendingMessage('s1'); return { phase: q.phase as string, send: (cb: () => void) => q.send('x', cb) }; } },
    ];
    for (const { name, use, entry } of hooks) {
      let accepted = 0;
      const rt = routes(() => ({ id: 's1', pending: entry('a1') }), () => json({}, 500));
      const r = await renderHook(use, undefined);
      const go = () => act(async () => { await r.result.current.send(() => { accepted++; }); });
      await go();
      assert.strictEqual(accepted, 0, `${name}: a 500 took nothing`);
      let answer: (v: unknown) => void = () => {};
      rt.answer = () => new Promise(res => { answer = res; });
      let done: Promise<void> = Promise.resolve();
      await act(async () => { done = r.result.current.send(() => { accepted++; }); });
      rt.poll = () => ({ id: 's1', pending: entry('a2') });
      await dom.tick();
      await act(async () => { answer(json({ ok: true })); await done; });
      assert.strictEqual(accepted, 1, `${name}: the late answer still says the text arrived`);
      assert.strictEqual(r.result.current.phase, 'idle', `${name}: and leaves the next reply alone`);
      rt.answer = () => json({ ok: true });
      await go();
      assert.strictEqual(accepted, 2, name);
      await r.unmount();
    }
  }));

  tally(await test('usePendingQuestion: a poll that finds the store empty before the POST answers does not cost the accepted banner', async () => {
    const rt = routes(() => ({ id: 's1', pending: question('q1') }));
    const r = await renderHook((id: string) => usePendingQuestion(id), 's1');
    let release: (res: Response) => void = () => {};
    rt.answer = () => new Promise<Response>(res => { release = res; });
    let out: Promise<void> = Promise.resolve();
    await act(async () => { out = r.result.current.submit([{ index: 0, selected: ['A'] }]); });
    rt.poll = () => ({ id: 's1', pending: null });
    await dom.tick();
    release(json({ ok: true }));
    await act(async () => { await out; });
    assert.deepStrictEqual([r.result.current.phase, r.result.current.sentLabels], ['submitted', ['A']]);
    await r.unmount();
  }));

  tally(await test('a 409 with a server text is gone with no note, on a send and on a dismiss', async () => {
    for (const press of ['send', 'dismiss'] as const) {
      routes(() => ({ id: 's1', pending: question('q1') }), () => json({ error: 'a newer question is waiting' }, 409));
      const panel = await PANELS[0]![1]();
      await act(async () => { await panel[press](); });
      assert.deepStrictEqual(panel.seen(), ['gone', null, true], press);
      await panel.unmount();
    }
  }));

  tally(await test('a token refusal, then an accepted dismiss: the next question starts with neither flag', async () => {
    const rt = routes(() => ({ id: 's1', pending: question('q1') }), () => json({ error: 'bad token' }, 403));
    const r = await renderHook((id: string) => usePendingQuestion(id), 's1');
    await act(async () => { await r.result.current.dismiss(); });
    assert.strictEqual(r.result.current.needsToken, true);
    rt.answer = () => json({ ok: true });
    await act(async () => { await r.result.current.dismiss(); });
    rt.poll = () => ({ id: 's1', pending: question('q2') });
    await dom.tick();
    assert.deepStrictEqual([r.result.current.pending?.questionId, r.result.current.needsToken, r.result.current.readOnly], ['q2', false, false]);
    await r.unmount();
  }));

  // ── usePendingPlan ──────────────────────────────────────────────────────

  tally(await test('usePendingPlan: polls /plan; a reject posts the feedback and lands sent; blank feedback sends nothing; a dismiss posts verdict dismiss', async () => {
    const rt = routes(() => ({ id: 's1', pending: plan('p1') }));
    const r = await renderHook((id: string) => usePendingPlan(id), 's1');
    assert.strictEqual(dom.calls.at(-1)!.url, '/api/sessions/s1/plan');
    assert.strictEqual(r.result.current.pending?.plan, '# plan');

    const before = posts().length;
    await act(async () => { await r.result.current.reject('   '); });
    assert.strictEqual(posts().length, before, 'blank feedback is refused before the fetch');

    await act(async () => { await r.result.current.reject('split step 2'); });
    assert.strictEqual(dom.calls.at(-1)!.url, '/api/sessions/s1/plan-answer');
    assert.deepStrictEqual(bodyOf(), { planId: 'p1', verdict: 'reject', feedback: 'split step 2' });
    assert.strictEqual(r.result.current.phase, 'sent');

    rt.poll = () => ({ id: 's1', pending: plan('p2') });
    await dom.tick();
    assert.strictEqual(r.result.current.phase, 'idle');
    rt.answer = () => json({ error: 'bad token' }, 403);
    await act(async () => { await r.result.current.dismiss(); });
    assert.deepStrictEqual(bodyOf(), { planId: 'p2', verdict: 'dismiss' });
    assert.strictEqual(r.result.current.needsToken, true);
    await r.unmount();
  }));

  // ── usePendingMessage ───────────────────────────────────────────────────

  tally(await test('usePendingMessage: polls /message; a send posts the text and lands sent; blank text sends nothing; a dismiss posts dismiss', async () => {
    const rt = routes(() => ({ id: 's1', pending: message('m1') }));
    const r = await renderHook((id: string) => usePendingMessage(id), 's1');
    assert.strictEqual(dom.calls.at(-1)!.url, '/api/sessions/s1/message');
    assert.strictEqual(r.result.current.pending?.expiresAt, '2026-12-04T00:05:00Z');

    const before = posts().length;
    await act(async () => { await r.result.current.send(''); });
    assert.strictEqual(posts().length, before);

    await act(async () => { await r.result.current.send('carry on'); });
    assert.strictEqual(dom.calls.at(-1)!.url, '/api/sessions/s1/message-answer');
    assert.deepStrictEqual(bodyOf(), { messageId: 'm1', text: 'carry on' });
    assert.strictEqual(r.result.current.phase, 'sent');

    rt.poll = () => ({ id: 's1', pending: message('m2') });
    await dom.tick();
    rt.answer = () => json({ ok: true });
    rt.poll = () => ({ id: 's1', pending: null });
    await act(async () => { await r.result.current.dismiss(); });
    assert.deepStrictEqual(JSON.parse(String(posts().at(-1)!.init!.body)), { messageId: 'm2', dismiss: true });
    assert.deepStrictEqual([r.result.current.phase, r.result.current.pending], ['idle', null]);
    await r.unmount();
  }));

  tally(await test('usePendingMessage: answered only once a poll got a good answer for this session', async () => {
    const rt = routes(() => json({ id: 's1', pending: null, error: true }, 500));
    const r = await renderHook((id: string) => usePendingMessage(id), 's1');
    assert.strictEqual(r.result.current.answered, false, 'an error is no answer');
    rt.poll = () => { throw new Error('offline'); };
    await dom.tick();
    assert.strictEqual(r.result.current.answered, false);
    rt.poll = () => ({ id: 's1', pending: null });
    await dom.tick();
    assert.strictEqual(r.result.current.answered, true);
    rt.poll = () => { throw new Error('offline'); };
    await dom.tick();
    assert.strictEqual(r.result.current.answered, true, 'a later failure takes nothing back');
    await r.rerender('s2');
    assert.strictEqual(r.result.current.answered, false, 'another session has not been answered');
    await r.unmount();
  }));

  tally(await test('usePendingMessage: repliedTo names the window a follow-up goes to, from the send on, and only if it was taken', async () => {
    const rt = routes(() => ({ id: 's1', pending: message('m1') }), () => json({}, 500));
    const r = await renderHook((id: string) => usePendingMessage(id), 's1');
    const go = (text: string) => act(async () => { await r.result.current.send(text); });
    await go('');
    await go('carry on');
    assert.strictEqual(r.result.current.repliedTo, null, 'a refused send answered nothing');
    let answer: (v: unknown) => void = () => {};
    rt.answer = () => new Promise(res => { answer = res; });
    let sent: Promise<void> = Promise.resolve();
    await act(async () => { sent = r.result.current.send('carry on'); });
    // The store empties as soon as the server took the reply, which a poll can see before the POST is answered.
    rt.poll = () => ({ id: 's1', pending: null });
    await dom.tick();
    assert.deepStrictEqual([r.result.current.pending, r.result.current.repliedTo], [null, '2026-12-04T00:00:00Z'], 'while the send is out');
    await act(async () => { answer(json({ ok: true })); await sent; });
    assert.strictEqual(r.result.current.repliedTo, '2026-12-04T00:00:00Z');
    await r.rerender('s2');
    assert.strictEqual(r.result.current.repliedTo, null);
    await r.unmount();
  }));

  // ── a dismiss against the poll, all three hooks (#865) ──────────────────

  const DISMISSABLE = [
    { hook: 'usePendingQuestion', use: usePendingQuestion, entry: question, idOf: (e: unknown) => (e as { questionId: string }).questionId },
    { hook: 'usePendingPlan', use: usePendingPlan, entry: plan, idOf: (e: unknown) => (e as { planId: string }).planId },
    { hook: 'usePendingMessage', use: usePendingMessage, entry: message, idOf: (e: unknown) => (e as { messageId: string }).messageId }
  ];
  const gets = () => dom.calls.filter(c => c.init?.method !== 'POST').length;

  for (const { hook, use, entry, idOf } of DISMISSABLE) {
    const mount = () => renderHook((id: string) => use(id) as { pending: unknown; phase: string; dismiss: () => Promise<void> }, 's1');

    tally(await test(`${hook}: an old poll that answers after an accepted dismiss does not bring the dismissed panel back`, async () => {
      const rt = routes(() => ({ id: 's1', pending: entry('x1') }));
      const r = await mount();
      let release: (res: Response) => void = () => {};
      rt.poll = () => new Promise<Response>(res => { release = res; });
      await dom.tick();
      const late = release;
      rt.poll = () => ({ id: 's1', pending: null });
      await act(async () => { await r.result.current.dismiss(); });
      assert.strictEqual(r.result.current.pending, null);
      late(json({ id: 's1', pending: entry('x1') }));
      await flush();
      assert.strictEqual(r.result.current.pending, null, 'the answer sent before the dismiss is dropped');
      await r.unmount();
    }));

    tally(await test(`${hook}: the read after a dismiss fails: the panel stays away, and the next tick asks again`, async () => {
      const rt = routes(() => ({ id: 's1', pending: entry('x1') }));
      const r = await mount();
      rt.poll = () => { throw new Error('offline'); };
      const before = gets();
      await act(async () => { await r.result.current.dismiss(); });
      await flush();
      assert.strictEqual(gets(), before + 1, 'an accepted dismiss reads at once');
      assert.strictEqual(r.result.current.pending, null);
      await dom.tick();
      assert.strictEqual(gets(), before + 2, 'the failed read does not block the next tick');
      await r.unmount();
    }));

    tally(await test(`${hook}: the read after a dismiss brings a new id: it shows, idle`, async () => {
      const rt = routes(() => ({ id: 's1', pending: entry('x1') }));
      const r = await mount();
      rt.poll = () => ({ id: 's1', pending: entry('x2') });
      await act(async () => { await r.result.current.dismiss(); });
      await flush();
      assert.deepStrictEqual([idOf(r.result.current.pending), r.result.current.phase], ['x2', 'idle']);
      await r.unmount();
    }));

    tally(await test(`${hook}: a dismiss that ends 404 is gone and reads nothing extra, so the note stays`, async () => {
      const rt = routes(() => ({ id: 's1', pending: entry('x1') }), () => json({}, 404));
      const r = await mount();
      rt.poll = () => ({ id: 's1', pending: null });
      const before = gets();
      await act(async () => { await r.result.current.dismiss(); });
      await flush();
      assert.deepStrictEqual([r.result.current.phase, gets()], ['gone', before]);
      await r.unmount();
    }));

    tally(await test(`${hook}: a dismiss that ends after the unmount reads nothing`, async () => {
      let accept: (res: Response) => void = () => {};
      routes(() => ({ id: 's1', pending: entry('x1') }), () => new Promise<Response>(res => { accept = res; }));
      const r = await mount();
      let done: Promise<void> = Promise.resolve();
      await act(async () => { done = r.result.current.dismiss(); });
      await r.unmount();
      const before = gets();
      accept(json({ ok: true }));
      await done;
      await flush();
      assert.strictEqual(gets(), before);
    }));
  }

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

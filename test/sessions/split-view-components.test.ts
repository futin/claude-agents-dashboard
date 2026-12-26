/**
 * `SplitView` mounted in a browser: its inspector is keyed by the selected session's id, so a new selection drops an armed "Really stop?" and the last stop
 * error instead of carrying them to the next session, where one tap would stop it (#627) — driven through props and through a stateful parent that owns
 * `selectedId` the way `SessionsView` does.
 */
import assert from 'node:assert';

import { createElement as h, useState } from 'react';

import { $, click, installDom, json, render, test, type Dom } from '../client-dom.js';
import { sessions } from '../visual/fixtures/sessions.js';
import type { Session } from '../../shared/types.js';

const A: Session = { ...sessions.sessions[0]!, id: 'split-a', sessionName: 'Alpha session', stopState: 'ready' };
const B: Session = { ...sessions.sessions[0]!, id: 'split-b', sessionName: 'Bravo session', stopState: 'ready' };

export async function run(): Promise<number> {
  console.log('\n=== split view component ===\n');
  const dom: Dom = installDom();
  const { SplitView } = await import('../../client/src/components/sessions/SplitView.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  let stopStatus = 200;
  dom.onFetch((url, init) => {
    if (url.endsWith('/stop') && init?.method === 'POST') return stopStatus === 200 ? json({ ok: true }) : json({ error: 'stop refused' }, stopStatus);
    return new Response('{}', { status: 404 });
  });
  const stops = () => dom.calls.filter(c => c.init?.method === 'POST' && c.url.endsWith('/stop'));

  const noop = () => {};
  const split = (selectedId: string) => h(SplitView, { sessions: [A, B], launching: [], selectedId, onSelect: noop, onOpenChat: noop });
  /** The parent `SessionsView` plays: it owns `selectedId` and hands `onSelect` down. */
  const Parent = () => {
    const [id, setId] = useState(A.id);
    return h(SplitView, { sessions: [A, B], launching: [], selectedId: id, onSelect: setId, onOpenChat: noop });
  };
  const goBtn = (root: ParentNode) => $<HTMLButtonElement>(root, '.inspect .stop-go');
  const title = (root: ParentNode) => $(root, '.inspect .ct').textContent;

  try {
    tally(await test('an armed Really stop? survives a poll of the same selection and is gone once another session is selected', async () => {
      const m = await render(split(A.id));
      assert.strictEqual(title(m.container), 'Alpha session');
      await click(goBtn(m.container));
      assert.strictEqual(goBtn(m.container).textContent, 'Really stop?');
      await m.rerender(split(A.id));
      assert.strictEqual(goBtn(m.container).textContent, 'Really stop?', 'a poll with A still selected keeps the armed state');
      await m.rerender(split(B.id));
      assert.strictEqual(title(m.container), 'Bravo session');
      assert.strictEqual(goBtn(m.container).textContent, 'Stop session');
      await m.unmount();
    }));

    tally(await test('after the switch one press on the new session only arms it and sends no stop', async () => {
      dom.calls.length = 0;
      const m = await render(split(A.id));
      await click(goBtn(m.container));
      await m.rerender(split(B.id));
      await click(goBtn(m.container));
      assert.strictEqual(stops().length, 0, 'no POST after one press');
      assert.strictEqual(goBtn(m.container).textContent, 'Really stop?');
      await m.unmount();
    }));

    tally(await test('a stop error on one session is not shown on the next one selected', async () => {
      dom.calls.length = 0;
      stopStatus = 500;
      try {
        const m = await render(split(B.id));
        await click(goBtn(m.container));
        await click(goBtn(m.container));
        assert.strictEqual(stops().length, 1);
        assert.ok(m.container.querySelector('.inspect .stop-msg') !== null, 'the failed stop shows its line');
        await m.rerender(split(A.id));
        assert.ok(m.container.querySelector('.inspect .stop-msg') === null, 'A shows no stop error');
        await m.unmount();
      } finally { stopStatus = 200; }
    }));

    tally(await test('clicking the second row through a stateful parent drops the armed stop as a prop change does', async () => {
      dom.calls.length = 0;
      const m = await render(h(Parent));
      await click(goBtn(m.container));
      assert.strictEqual(goBtn(m.container).textContent, 'Really stop?');
      await click(m.container.querySelectorAll('.lrow')[1]!);
      assert.strictEqual(title(m.container), 'Bravo session');
      assert.strictEqual(goBtn(m.container).textContent, 'Stop session');
      await click(goBtn(m.container));
      assert.strictEqual(stops().length, 0);
      await m.unmount();
    }));

    tally(await test('a named worktree session shows its repo in the row pill and the inspector pill; its title stays its name', async () => {
      const wt: Session = { ...A, sessionName: 'Rate limits', project: 'zen-joliot-19719c', repo: 'backlog-manager' };
      const m = await render(h(SplitView, { sessions: [wt], launching: [], selectedId: wt.id, onSelect: noop, onOpenChat: noop }));
      assert.strictEqual($(m.container, '.lrow .proj-pill').textContent, 'backlog-manager');
      assert.strictEqual($(m.container, '.inspect .proj-pill').textContent, 'backlog-manager');
      assert.strictEqual($(m.container, '.lrow .t').textContent, 'Rate limits');
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

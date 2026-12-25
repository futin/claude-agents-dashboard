/** `AsideBoard` / `BoardBody` mounted: no card until a poll answers, the clock and counts off the sessions poll, the health-fed badge, switch and launch. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { $, click, installDom, render, test, type Dom } from '../client-dom.js';

import type { HealthResponse, Session, SessionsResponse } from '../../shared/types.js';
import type { RemoteAnswerControl } from '../../client/src/hooks/useRemoteAnswer.js';

// Asserting on the node itself would hang a failing case: assert inspects DOM nodes forever.
const none = (root: ParentNode, sel: string): void => assert.ok(root.querySelector(sel) === null, `unexpected ${sel}`);

const GENERATED = '2026-12-14T10:20:30.000Z';

// Only the fields the board reads; the rest of a Session never reaches it.
const session = (over: Partial<Session>): Session => ({ status: 'idle', ...over }) as Session;
const sessions = (over: Partial<SessionsResponse> = {}): SessionsResponse =>
  ({ generatedAt: GENERATED, activeWindowMin: 30, maxSessions: 12, runningClaudeProcs: null, totals: { shown: 3, active: 2 }, sessions: [], ...over }) as SessionsResponse;
const health = (over: Partial<HealthResponse> = {}): HealthResponse =>
  ({ ok: true, available: true, enabled: false, remoteAnswer: false, persisted: true, origin: 'tailnet', ...over });
const control = (state: HealthResponse | null): RemoteAnswerControl => ({ state, busy: false, needsToken: false, readOnly: false, error: null, toggle: async () => {} });

export async function run(): Promise<number> {
  console.log('\n=== aside board component ===\n');
  const dom: Dom = installDom();
  const { AsideBoard, BoardBody } = await import('../../client/src/components/AsideBoard.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const facts = (root: HTMLElement) => [...root.querySelectorAll('.fact')].map(el => el.textContent);

  try {
    tally(await test('with neither poll answered there is no card at all', async () => {
      const m = await render(h(AsideBoard, { data: null, remoteAnswer: control(null), onOpenSpawn: () => {} }));
      assert.strictEqual(m.container.innerHTML, '');
      await m.unmount();
    }));

    tally(await test('the sessions poll alone draws the clock and the counts, but no badge, switch or New session', async () => {
      const m = await render(h(AsideBoard, { data: sessions(), remoteAnswer: control(null), onOpenSpawn: () => {} }));
      const card = $(m.container, '.s-card');
      assert.strictEqual($(card, '.board-h .ct').textContent, 'Board');
      assert.strictEqual($(card, '.board-h .clock').textContent, new Date(GENERATED).toLocaleTimeString());
      assert.deepStrictEqual(facts(card), ['Active sessions:2', 'Need you:0', 'Rows shown:Top 12']);
      assert.strictEqual($(card, '.fact b:not(.hot)').textContent, '2');
      none(card, '.hot');
      none(card, '.origin'); none(card, '.ra-switch'); none(card, '.newbtn');
      assert.ok(card.querySelector('.board-rule'));
      await m.unmount();
    }));

    tally(await test('the line under the title says what the counts cover, and nothing on the card claims the whole board', async () => {
      const m = await render(h(AsideBoard, { data: sessions(), remoteAnswer: control(health()), onOpenSpawn: () => {} }));
      assert.strictEqual($(m.container, '.cs').textContent,
        'Counts for the picked projects and account, within the row limit, and how this browser reached the server');
      assert.ok(!/board-wide/i.test(m.container.textContent ?? ''));
      await m.unmount();
    }));

    tally(await test('Need you counts every hold plus a terminal question, tinted hot, and the process count shows when known', async () => {
      const data = sessions({
        runningClaudeProcs: 4,
        sessions: [session({ status: 'question' }), session({ status: 'working', permissionWait: {} as Session['permissionWait'] }), session({ status: 'working' })]
      });
      const m = await render(h(AsideBoard, { data, remoteAnswer: control(null), onOpenSpawn: () => {} }));
      assert.deepStrictEqual(facts(m.container), ['Active sessions:2', 'Need you:2', 'Rows shown:Top 12', 'Claude processes:4']);
      assert.strictEqual($(m.container, 'b.hot').textContent, '2');
      await m.unmount();
    }));

    tally(await test('the health poll alone draws the origin badge, the switch and New session, which opens the launch panel; no clock or counts', async () => {
      let opens = 0;
      const m = await render(h(AsideBoard, { data: null, remoteAnswer: control(health({ spawnAvailable: true })), onOpenSpawn: () => { opens++; } }));
      const card = $(m.container, '.s-card');
      none(card, '.clock'); none(card, '.facts');
      assert.strictEqual($(card, '.board-sub .origin').textContent, 'tailnet');
      assert.ok(card.querySelector('.ra-switch'));
      const btn = $(card, 'button.newbtn');
      assert.strictEqual(btn.textContent, '+ New session');
      await click(btn);
      assert.strictEqual(opens, 1);
      await m.unmount();
    }));

    tally(await test('New session stays hidden when the host cannot launch', async () => {
      const m = await render(h(AsideBoard, { data: null, remoteAnswer: control(health({ spawnAvailable: false, desktopAvailable: true })), onOpenSpawn: () => {} }));
      none(m.container, '.newbtn');
      assert.ok(m.container.querySelector('.board-rule'));
      await m.unmount();
    }));

    tally(await test('the strip\'s body (launch off) drops the rule and New session even on a host that can launch', async () => {
      const m = await render(h(BoardBody, { data: sessions(), remoteAnswer: control(health({ spawnAvailable: true })), onOpenSpawn: () => {}, launch: false }));
      none(m.container, '.board-rule'); none(m.container, '.newbtn');
      assert.deepStrictEqual(facts(m.container), ['Active sessions:2', 'Need you:0', 'Rows shown:Top 12']);
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

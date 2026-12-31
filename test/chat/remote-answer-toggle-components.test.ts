/** `RemoteAnswerToggle` mounted in a browser: nothing before the first health read, the kill-switch pill, the switch's on/off state and title, the
 * warnings (unsaved, and one of failed, read-only, token in that order, its text in the title), busy disabling it, and a click handing off to `toggle`. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { $, click, installDom, render, test, type Dom } from '../client-dom.js';
import type { HealthResponse } from '../../shared/types.js';
import type { RemoteAnswerControl } from '../../client/src/hooks/useRemoteAnswer.js';

const health = (over: Partial<HealthResponse> = {}): HealthResponse =>
  ({ ok: true, available: true, enabled: true, remoteAnswer: true, persisted: true, ...over });
const control = (over: Partial<RemoteAnswerControl> = {}): RemoteAnswerControl =>
  ({ state: health(), busy: false, needsToken: false, readOnly: false, error: null, toggle: async () => {}, ...over });

// Elements are compared as booleans, never handed to `strictEqual`: inspecting a happy-dom node on a failing assert hangs the case.
export async function run(): Promise<number> {
  console.log('\n=== remote answer toggle component ===\n');
  const dom: Dom = installDom();
  const { RemoteAnswerToggle } = await import('../../client/src/components/RemoteAnswerToggle.js');
  const { DASHBOARD_SESSION, REMOTE_OFF_TEXT } = await import('../../client/src/lib/remoteAnswerText.js');
  const { READ_ONLY_TEXT } = await import('../../client/src/lib/writeRefusal.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const mount = (c: RemoteAnswerControl) => render(h(RemoteAnswerToggle, { control: c }));
  const warns = (root: ParentNode) => [...root.querySelectorAll('.ra-warn')].map(w => w.textContent);

  try {
    tally(await test('draws nothing before the first health read', async () => {
      const m = await mount(control({ state: null }));
      assert.strictEqual(m.container.innerHTML, '');
      await m.unmount();
    }));

    tally(await test('the server\'s kill switch: a plain disabled pill, not a switch', async () => {
      const m = await mount(control({ state: health({ available: false }) }));
      const pill = $(m.container, '.ra-pill');
      assert.deepStrictEqual([pill.className, pill.textContent, pill.getAttribute('title')],
        ['ra-pill off', 'Remote answers: disabled', 'REMOTE_ANSWER=false in the server config']);
      assert.ok(pill.querySelector('.ra-dot') !== null && m.container.querySelector('button') === null);
      await m.unmount();
    }));

    tally(await test('on and saved: the checked switch, the at-your-desk title, no warning', async () => {
      const m = await mount(control());
      const sw = $<HTMLButtonElement>(m.container, 'button.ra-switch');
      assert.deepStrictEqual([sw.className, sw.getAttribute('role'), sw.getAttribute('aria-checked'), sw.disabled], ['ra-switch on', 'switch', 'true', false]);
      assert.ok(sw.getAttribute('title')!.startsWith('On: a question asked while you are away'));
      assert.ok(sw.getAttribute('title')!.includes(DASHBOARD_SESSION), 'names the session that has no terminal (#1046)');
      assert.ok(sw.querySelector('.ra-track i') !== null);
      assert.deepStrictEqual(warns(m.container), []);
      await m.unmount();
    }));

    tally(await test('off: unchecked, the terminal-dialog title, and an unsaved flag is not shown while off', async () => {
      const m = await mount(control({ state: health({ enabled: false, persisted: false }) }));
      const sw = $(m.container, 'button.ra-switch');
      assert.deepStrictEqual([sw.className, sw.getAttribute('aria-checked'), sw.getAttribute('title')],
        ['ra-switch', 'false', REMOTE_OFF_TEXT]);
      assert.ok(REMOTE_OFF_TEXT.includes(DASHBOARD_SESSION), 'names the session that has no terminal (#1046)');
      assert.deepStrictEqual(warns(m.container), []);
      await m.unmount();
    }));

    tally(await test('on but not saved: the * warning saying it resets on restart', async () => {
      const m = await mount(control({ state: health({ persisted: false }) }));
      assert.deepStrictEqual(warns(m.container), ['*']);
      assert.ok($(m.container, '.ra-warn').getAttribute('title')!.includes('resets when the server restarts'));
      await m.unmount();
    }));

    tally(await test('a refused token: the token title and a token? flag', async () => {
      const m = await mount(control({ needsToken: true }));
      assert.ok($(m.container, 'button.ra-switch').getAttribute('title')!.startsWith('The server wants its ANSWER_TOKEN'));
      assert.deepStrictEqual(warns(m.container), ['token?']);
      await m.unmount();
    }));

    tally(await test('a read-only network: its title and mark win over the token ones', async () => {
      const m = await mount(control({ readOnly: true, needsToken: true }));
      assert.strictEqual($(m.container, 'button.ra-switch').getAttribute('title'), READ_ONLY_TEXT);
      assert.deepStrictEqual(warns(m.container), ['read-only']);
      await m.unmount();
    }));

    tally(await test('a failed flip: the failed mark alone, with the error as the title, ahead of both flags', async () => {
      const m = await mount(control({ error: 'Failed (500).', readOnly: true, needsToken: true }));
      assert.strictEqual($(m.container, 'button.ra-switch').getAttribute('title'), 'Failed (500).');
      assert.deepStrictEqual(warns(m.container), ['failed']);
      await m.unmount();
    }));

    tally(await test('a click hands off to toggle; busy disables the switch', async () => {
      let n = 0;
      const m = await mount(control({ toggle: async () => { n++; } }));
      await click($(m.container, 'button.ra-switch'));
      assert.strictEqual(n, 1);
      await m.rerender(h(RemoteAnswerToggle, { control: control({ busy: true, toggle: async () => { n++; } }) }));
      const sw = $<HTMLButtonElement>(m.container, 'button.ra-switch');
      assert.strictEqual(sw.disabled, true);
      await click(sw);
      assert.strictEqual(n, 1, 'a disabled switch does not toggle');
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

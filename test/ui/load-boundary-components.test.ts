/** `LoadBoundary` mounted under react-dom: a child that throws is caught into the reload notice, and the default Reload reloads the window. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { $, click, installDom, render, test, type Dom } from '../client-dom.js';

// Asserting on the node itself would hang a failing case: assert inspects DOM nodes forever.
const none = (root: ParentNode, sel: string): void => assert.ok(root.querySelector(sel) === null, `unexpected ${sel}`);

export async function run(): Promise<number> {
  console.log('\n=== load boundary component ===\n');
  const dom: Dom = installDom();
  const { LoadBoundary, LOAD_FAILED_TEXT } = await import('../../client/src/components/LoadBoundary.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  function Broken(): null { throw new Error('chunk gone'); }
  // React reports a caught render error on console.error; keep the run's output readable.
  const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
    const orig = console.error;
    console.error = () => {};
    try { return await fn(); } finally { console.error = orig; }
  };

  try {
    tally(await test('a healthy child draws as itself, with no notice', async () => {
      const m = await render(h(LoadBoundary, null, h('p', { className: 'kid' }, 'section')));
      assert.strictEqual($(m.container, '.kid').textContent, 'section');
      none(m.container, '.load-failed');
      await m.unmount();
    }));

    tally(await test('a child that throws is replaced by the inline alert, not an unmounted root', async () => {
      const m = await quiet(() => render(h(LoadBoundary, null, h(Broken))));
      const box = $(m.container, '.load-failed');
      assert.deepStrictEqual([box.className, box.getAttribute('role'), $(box, 'span').textContent], ['load-failed', 'alert', LOAD_FAILED_TEXT]);
      await m.unmount();
    }));

    tally(await test('with no reload given, Reload reloads the window', async () => {
      let reloads = 0;
      Object.defineProperty(window.location, 'reload', { value: () => { reloads++; }, configurable: true, writable: true });
      const m = await quiet(() => render(h(LoadBoundary, { variant: 'float', children: h(Broken) })));
      assert.strictEqual($(m.container, '.load-failed').className, 'load-failed float');
      await click($(m.container, '.load-failed button'));
      assert.strictEqual(reloads, 1);
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

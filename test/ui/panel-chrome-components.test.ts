/** `PanelHead` and `MinimisedPanel` mounted: the shared head row with its minimise caret, and the one-line stub whose whole row expands. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { $, click, installDom, render, test, type Dom } from '../client-dom.js';

export async function run(): Promise<number> {
  console.log('\n=== panel chrome components ===\n');
  const dom: Dom = installDom();
  const { PanelHead, MinimisedPanel } = await import('../../client/src/components/PanelChrome.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  try {
    tally(await test('the head draws badge and hint, and its expanded caret calls onMinimise', async () => {
      let mins = 0;
      const m = await render(h(PanelHead, { badge: 'Question', hint: h('i', null, 'pick one'), onMinimise: () => { mins++; } }));
      assert.strictEqual($(m.container, '.qp-head .qp-badge').textContent, 'Question');
      assert.strictEqual($(m.container, '.qp-head .qp-hint i').textContent, 'pick one');
      const btn = $(m.container, 'button.qp-min');
      assert.deepStrictEqual([btn.getAttribute('aria-expanded'), btn.getAttribute('aria-label')], ['true', 'Minimise this panel']);
      await click(btn);
      assert.strictEqual(mins, 1);
      await m.unmount();
    }));

    tally(await test('the stub keeps its tone class, names the summary in its label, and the whole row expands', async () => {
      let expands = 0;
      const m = await render(h(MinimisedPanel, { badge: 'Plan', summary: 'Ship it?', tone: 'plan', onExpand: () => { expands++; } }));
      assert.strictEqual($(m.container, '.qpanel').className, 'qpanel min plan');
      const row = $(m.container, 'button.qp-minrow');
      assert.deepStrictEqual([row.getAttribute('aria-expanded'), row.getAttribute('aria-label')], ['false', 'Expand this panel — Ship it?']);
      assert.strictEqual($(row, '.qp-hint').textContent, 'Ship it?');
      await click($(row, '.qp-hint'));
      assert.strictEqual(expands, 1);
      await m.unmount();
    }));

    tally(await test('a stub with no tone carries only the base classes', async () => {
      const m = await render(h(MinimisedPanel, { badge: 'Question', summary: 's', onExpand: () => {} }));
      assert.strictEqual($(m.container, '.qpanel').className, 'qpanel min');
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

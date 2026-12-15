/** `UsageProfile` mounted in a browser off a stubbed `/api/usage/profile`: a click on an ⓘ pins its definition open, and the pin survives the component's
 * own re-render — the button's `aria-expanded` is written by hand and never rendered over. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { $, click, installDom, render, test, type Dom } from '../client-dom.js';
import { usageProfile } from '../visual/fixtures/usage-profile.js';

// Elements are compared as booleans, never handed to `strictEqual`: inspecting a happy-dom node on failure hangs the case.
export async function run(): Promise<number> {
  console.log('\n=== usage profile component ===\n');
  const dom: Dom = installDom();
  dom.onFetch(url => (url.includes('/api/usage/profile') ? usageProfile : {}));
  const { UsageProfile } = await import('../../client/src/components/usage/UsageProfile.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  try {
    tally(await test('a pinned ⓘ stays pinned across the Grid → Numbers re-render', async () => {
      const m = await render(h(UsageProfile));
      const dot = $(m.container, 'button.idot[aria-label="What is the weight?"]');
      const tip = $(m.container, '.up-tip');
      await click(dot);
      assert.strictEqual(tip.style.opacity, '1');
      assert.ok(tip.textContent?.startsWith('The share of that hour you are typically active'), `panel text: ${tip.textContent}`);
      assert.strictEqual(dot.getAttribute('aria-expanded'), 'true');

      const numbers = [...m.container.querySelectorAll('.seg button')].find(b => b.textContent === 'Numbers');
      assert.ok(numbers, 'no Numbers button');
      assert.ok(!m.container.querySelector('.up-table'), 'the table is not drawn before the switch');
      await click(numbers);
      assert.ok(m.container.querySelector('.up-table'), 'the switch re-rendered into the table');
      const after = $(m.container, 'button.idot[aria-label="What is the weight?"]');
      assert.ok(after === dot, 'the same ⓘ node');
      assert.deepStrictEqual([after.getAttribute('aria-expanded'), tip.style.opacity], ['true', '1']);
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

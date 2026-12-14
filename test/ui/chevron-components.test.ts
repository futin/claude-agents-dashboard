/** `Chevron` mounted in a browser: one decorative path whose direction and extra class ride on the `chev chev-<dir>` class list. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { $, installDom, render, test, type Dom } from '../client-dom.js';

export async function run(): Promise<number> {
  console.log('\n=== chevron component ===\n');
  const dom: Dom = installDom();
  const { default: Chevron } = await import('../../client/src/components/Chevron.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  try {
    tally(await test('defaults to down, hidden from assistive tech, with the one path', async () => {
      const m = await render(h(Chevron, {}));
      const svg = $(m.container, 'svg');
      const attrs = ['class', 'aria-hidden', 'viewBox'].map(a => svg.getAttribute(a));
      assert.deepStrictEqual(attrs, ['chev chev-down', 'true', '0 0 10 10']);
      assert.strictEqual($(svg, 'path').getAttribute('d'), 'M2 4l3 3 3-3');
      await m.unmount();
    }));

    tally(await test('dir turns the same mark and className is appended after it', async () => {
      const m = await render(h('span', null, h(Chevron, { dir: 'up' }), h(Chevron, { dir: 'right', className: 'cr-chev' })));
      assert.deepStrictEqual([...m.container.querySelectorAll('svg')].map(s => s.getAttribute('class')), ['chev chev-up', 'chev chev-right cr-chev']);
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

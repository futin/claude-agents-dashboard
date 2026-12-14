/** `Popover` and `useDismiss` mounted in a browser: the dialog surface, and the anchor's dismiss — a pointer-down outside or Escape closes, a press inside
 * or another key does not, a closed popover listens to nothing, and unmounting removes the listeners. */
import assert from 'node:assert';

import { act, createElement as h, useRef } from 'react';

import { $, installDom, keyDown, render, test, type Dom } from '../client-dom.js';

export async function run(): Promise<number> {
  console.log('\n=== popover component ===\n');
  const dom: Dom = installDom();
  const { Popover, useDismiss } = await import('../../client/src/components/Popover.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  /** A toolbar anchor as the views draw one: `.ctlwrap` holding the button and, while open, the popover. */
  function Anchor({ open, onClose }: { open: boolean; onClose: () => void }) {
    const ref = useRef<HTMLDivElement>(null);
    useDismiss(ref, open, onClose);
    return h('div', { className: 'ctlwrap', ref },
      h('button', { type: 'button', className: 'ctl' }, 'Filter'),
      open && h(Popover, { label: 'Filter sessions', children: h('span', { className: 'inside' }, 'body') }));
  }
  const pointerDown = (el: Element) => act(async () => { el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); });

  try {
    tally(await test('Popover draws a labelled dialog around its children', async () => {
      const m = await render(h(Popover, { label: 'Columns', children: h('i', { className: 'kid' }, 'k') }));
      const pop = $(m.container, '.pop');
      assert.deepStrictEqual([pop.getAttribute('role'), pop.getAttribute('aria-label')], ['dialog', 'Columns']);
      assert.strictEqual($(pop, '.kid').textContent, 'k');
      await m.unmount();
    }));

    tally(await test('open: a pointer-down outside the anchor closes, one inside it (button or popover) does not', async () => {
      const closes: number[] = [];
      const onClose = () => closes.push(1);
      const outside = document.createElement('div');
      document.body.appendChild(outside);
      const m = await render(h(Anchor, { open: true, onClose }));
      await pointerDown($(m.container, '.ctl'));
      await pointerDown($(m.container, '.inside'));
      assert.deepStrictEqual(closes, [], 'inside the anchor');
      await pointerDown(outside);
      assert.deepStrictEqual(closes, [1]);
      await m.unmount();
      outside.remove();
    }));

    tally(await test('open: Escape closes, another key does not', async () => {
      const closes: number[] = [];
      const m = await render(h(Anchor, { open: true, onClose: () => closes.push(1) }));
      await keyDown(document.body, 'Enter');
      assert.deepStrictEqual(closes, []);
      await keyDown(document.body, 'Escape');
      assert.deepStrictEqual(closes, [1]);
      await m.unmount();
    }));

    tally(await test('closed, or after unmount, nothing listens', async () => {
      const closes: number[] = [];
      const onClose = () => closes.push(1);
      const m = await render(h(Anchor, { open: false, onClose }));
      await pointerDown(document.body);
      await keyDown(document.body, 'Escape');
      assert.deepStrictEqual(closes, [], 'closed');
      await m.rerender(h(Anchor, { open: true, onClose }));
      await keyDown(document.body, 'Escape');
      assert.deepStrictEqual(closes, [1], 'opening attached them');
      await m.rerender(h(Anchor, { open: false, onClose }));
      await keyDown(document.body, 'Escape');
      await pointerDown(document.body);
      assert.deepStrictEqual(closes, [1], 'closing removed them');
      await m.rerender(h(Anchor, { open: true, onClose }));
      await m.unmount();
      await keyDown(document.body, 'Escape');
      await pointerDown(document.body);
      assert.deepStrictEqual(closes, [1], 'unmount removed them');
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

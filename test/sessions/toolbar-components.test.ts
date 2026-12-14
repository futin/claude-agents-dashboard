/** The Sessions `Toolbar` mounted in a browser: the shape switcher (five shapes wide, three narrow), the filter and sort popovers — one open at a time,
 * closed by a second press, an outside pointer-down or Escape — and the view each pick hands back. */
import assert from 'node:assert';

import { createElement as h, useState } from 'react';

import { $, click, installDom, keyDown, render, test, type Dom } from '../client-dom.js';
import type { Layout, View } from '../../client/src/lib/filterSort.js';

// Elements are compared as booleans (`assert.ok(a === b)`), never handed to `strictEqual`: inspecting a happy-dom node on failure hangs the case.
export async function run(): Promise<number> {
  console.log('\n=== toolbar component ===\n');
  const dom: Dom = installDom();
  const { act } = await import('react');
  const { Toolbar } = await import('../../client/src/components/Toolbar.js');
  const { DEFAULT_VIEW } = await import('../../client/src/lib/filterSort.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  /** Owns `view` and `layout` as SessionsView does, and records every view and layout the toolbar hands back. */
  const seen: { views: View[]; layouts: Layout[] } = { views: [], layouts: [] };
  function Harness({ narrow = false, start = DEFAULT_VIEW }: { narrow?: boolean; start?: View }) {
    const [view, setView] = useState<View>(start);
    const [layout, setLayout] = useState<Layout>('board');
    return h(Toolbar, {
      projects: ['alpha', 'beta'], view, layout, narrow,
      onChange: v => { seen.views.push(v); setView(v); },
      onLayout: l => { seen.layouts.push(l); setLayout(l); }
    });
  }
  const reset = () => { seen.views = []; seen.layouts = []; };
  const btn = (root: ParentNode, sel: string, text: string): HTMLElement => {
    const el = [...root.querySelectorAll<HTMLElement>(sel)].find(b => (b.textContent ?? '').startsWith(text));
    if (!el) throw new Error(`no ${sel} reading ${text}`);
    return el;
  };
  const [filterBtn, sortBtn] = [(r: ParentNode) => $(r, '.ctl button[title="Filters"]'), (r: ParentNode) => $(r, '.ctl button[title="Change sort"]')];

  try {
    tally(await test('switcher: five shapes wide with the active one on; a press hands the shape back; narrow drops list and split', async () => {
      reset();
      const m = await render(h(Harness, {}));
      const tabs = () => [...m.container.querySelectorAll('.seg.view button')];
      assert.deepStrictEqual(tabs().map(b => b.textContent), ['Board', 'List', 'Split', 'Tiles', 'Triage']);
      assert.deepStrictEqual(tabs().map(b => b.className), ['on', '', '', '', '']);
      assert.deepStrictEqual(tabs().map(b => b.getAttribute('aria-selected')), ['true', 'false', 'false', 'false', 'false']);
      await click(btn(m.container, '.seg.view button', 'Split'));
      assert.deepStrictEqual(seen.layouts, ['split']);
      assert.deepStrictEqual(tabs().map(b => b.className), ['', '', 'on', '', '']);
      await m.unmount();
      const n = await render(h(Harness, { narrow: true }));
      assert.deepStrictEqual([...n.container.querySelectorAll('.seg.view button')].map(b => b.textContent), ['Board', 'Tiles', 'Triage']);
      await n.unmount();
    }));

    tally(await test('sort label and the closed buttons: no count, not raised, nothing expanded, no popover', async () => {
      const m = await render(h(Harness, {}));
      assert.strictEqual($(m.container, '.sortlab').textContent, 'Sort: Recency (desc)');
      const fb = filterBtn(m.container);
      assert.deepStrictEqual([fb.className, fb.getAttribute('aria-label'), fb.getAttribute('aria-expanded')], ['ictl', 'Filters', 'false']);
      assert.ok(fb.querySelector('.n') === null, 'no count');
      assert.strictEqual(sortBtn(m.container).className, 'ictl');
      assert.ok(m.container.querySelector('.pop') === null);
      await m.unmount();
    }));

    tally(await test('filter popover: opens, toggles closed on a second press, and the sort button swaps it for the sort popover', async () => {
      const m = await render(h(Harness, {}));
      await click(filterBtn(m.container));
      assert.strictEqual(filterBtn(m.container).className, 'ictl open');
      assert.strictEqual(filterBtn(m.container).getAttribute('aria-expanded'), 'true');
      assert.strictEqual($(m.container, '.pop').getAttribute('aria-label'), 'Filters');
      await click(filterBtn(m.container));
      assert.ok(m.container.querySelector('.pop') === null, 'second press closes');
      await click(filterBtn(m.container));
      await click(sortBtn(m.container));
      assert.strictEqual(m.container.querySelectorAll('.pop').length, 1, 'only one open');
      assert.strictEqual($(m.container, '.pop').getAttribute('aria-label'), 'Sort by');
      assert.strictEqual(sortBtn(m.container).className, 'ictl open');
      assert.strictEqual(filterBtn(m.container).className, 'ictl');
      await click(sortBtn(m.container));
      assert.ok(m.container.querySelector('.pop') === null);
      await m.unmount();
    }));

    tally(await test('filter popover: a pointer-down outside or Escape closes it; a pointer-down inside does not', async () => {
      const m = await render(h(Harness, {}));
      const down = async (el: Element) => { await act(async () => { el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); }); };
      await click(filterBtn(m.container));
      await down($(m.container, '.pop .pick'));
      assert.ok(m.container.querySelector('.pop'), 'inside keeps it open');
      await down(document.body);
      assert.ok(m.container.querySelector('.pop') === null, 'outside closes');
      await click(sortBtn(m.container));
      await keyDown(document.body, 'Enter');
      assert.ok(m.container.querySelector('.pop'), 'another key keeps it open');
      await keyDown(document.body, 'Escape');
      assert.ok(m.container.querySelector('.pop') === null, 'Escape closes');
      await m.unmount();
    }));

    tally(await test('filter picks: projects toggle in and out, All projects clears them, statuses toggle, the window picks; the count follows', async () => {
      reset();
      const m = await render(h(Harness, {}));
      await click(filterBtn(m.container));
      const pop = () => $(m.container, '.pop');
      assert.deepStrictEqual([...pop().querySelectorAll('.picks')[0].querySelectorAll('.pick')].map(b => b.textContent), ['All projects', 'alpha', 'beta']);
      assert.strictEqual(btn(pop(), '.pick', 'All projects').className, 'pick on');
      assert.ok(($(pop(), '.clear') as HTMLButtonElement).disabled, 'Clear all disabled with nothing set');

      await click(btn(pop(), '.pick', 'alpha'));
      await click(btn(pop(), '.pick', 'beta'));
      assert.deepStrictEqual(seen.views.at(-1)?.projects, ['alpha', 'beta']);
      assert.strictEqual(btn(pop(), '.pick', 'alpha').className, 'pick on');
      assert.strictEqual(btn(pop(), '.pick', 'All projects').className, 'pick');
      await click(btn(pop(), '.pick', 'alpha'));
      assert.deepStrictEqual(seen.views.at(-1)?.projects, ['beta']);
      await click(btn(pop(), '.pick', 'All projects'));
      assert.deepStrictEqual(seen.views.at(-1)?.projects, []);

      const statuses = [...pop().querySelectorAll('.picks')[1].querySelectorAll('.pick')];
      assert.deepStrictEqual(statuses.map(b => b.textContent), ['working', 'waiting', 'pending', 'idle']);
      assert.ok(statuses[1].querySelector('i.sdot.question'), 'status dot');
      await click(btn(pop(), '.pick', 'waiting'));
      assert.deepStrictEqual(seen.views.at(-1)?.statuses, ['question']);
      assert.strictEqual(btn(pop(), '.pick', 'waiting').className, 'pick on');

      const windows = [...pop().querySelectorAll('.sw button')];
      assert.deepStrictEqual(windows.map(b => b.textContent), ['All', '15min', '1h', '6h', '24h']);
      assert.strictEqual(windows[0].className, 'on');
      await click(btn(pop(), '.sw button', '1h'));
      assert.strictEqual(seen.views.at(-1)?.window, '1h');
      assert.strictEqual(btn(pop(), '.sw button', '1h').className, 'on');

      const fb = filterBtn(m.container);
      assert.strictEqual(fb.className, 'ictl on open');
      assert.strictEqual(fb.getAttribute('aria-label'), 'Filters, 2 set');
      assert.strictEqual($(fb, '.n').textContent, '2');
      await m.unmount();
    }));

    tally(await test('Clear all resets the three facets and keeps the sort', async () => {
      reset();
      const start: View = { projects: ['alpha'], statuses: ['idle'], window: '6h', sortKey: 'tokens', sortDir: 'asc' };
      const m = await render(h(Harness, { start }));
      await click(filterBtn(m.container));
      const clear = $<HTMLButtonElement>(m.container, '.pop .clear');
      assert.strictEqual(clear.disabled, false);
      await click(clear);
      assert.deepStrictEqual(seen.views, [{ projects: [], statuses: [], window: 'all', sortKey: 'tokens', sortDir: 'asc' }]);
      assert.ok(filterBtn(m.container).querySelector('.n') === null);
      await m.unmount();
    }));

    tally(await test('sort popover: four keys with hints, the current one ticked; a key and a direction hand the sort back', async () => {
      reset();
      const m = await render(h(Harness, {}));
      await click(sortBtn(m.container));
      const opts = () => [...m.container.querySelectorAll('.pop .opt')];
      assert.strictEqual(opts().length, 4);
      assert.deepStrictEqual(opts().map(o => o.className), ['opt on', 'opt', 'opt', 'opt']);
      assert.ok(opts().every(o => o.querySelector('.hint') && o.querySelector('svg.tick')));
      await click(btn(m.container, '.pop .opt', 'Name'));
      assert.strictEqual(seen.views.at(-1)?.sortKey, 'name');
      assert.deepStrictEqual(opts().map(o => o.className), ['opt', 'opt', 'opt on', 'opt']);
      const dirs = () => [...m.container.querySelectorAll('.pop .sw button')];
      assert.deepStrictEqual(dirs().map(b => [b.textContent, b.className]), [['Ascending', ''], ['Descending', 'on']]);
      await click(btn(m.container, '.pop .sw button', 'Ascending'));
      assert.strictEqual(seen.views.at(-1)?.sortDir, 'asc');
      assert.deepStrictEqual(dirs().map(b => b.className), ['on', '']);
      await click(btn(m.container, '.pop .sw button', 'Descending'));
      assert.strictEqual(seen.views.at(-1)?.sortDir, 'desc');
      assert.strictEqual($(m.container, '.sortlab').textContent, 'Sort: Name (desc)');
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

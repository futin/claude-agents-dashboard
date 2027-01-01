/** `Markdown` mounted: every block and inline kind lands on its `md-*` element, lists nest and keep their numbers, tables align, and raw HTML stays text. */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, installDom, render, test, type Dom } from '../client-dom.js';

// Asserting on the node itself would hang a failing case: assert inspects DOM nodes forever.
const none = (root: ParentNode, sel: string): void => assert.ok(root.querySelector(sel) === null, `unexpected ${sel}`);

export async function run(): Promise<number> {
  console.log('\n=== markdown component ===\n');
  const dom: Dom = installDom();
  const { Markdown, SessionLinks } = await import('../../client/src/components/Markdown.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const kids = (el: Element): string[] => [...el.children].map(c => c.tagName.toLowerCase() + (c.className ? '.' + c.className.replace(/ /g, '.') : ''));

  try {
    tally(await test('blocks draw in order as heading, paragraph, code box, rule and quote', async () => {
      const m = await render(h(Markdown, { text: ['# Title', '##### Deep', 'para', '', '```', 'wide  code', '```', '---', '> quoted'].join('\n') }));
      const root = $(m.container, '.md');
      assert.deepStrictEqual(kids(root), ['div.md-h.md-h1', 'div.md-h.md-h4', 'p.md-p', 'pre.md-pre', 'div.md-hr', 'blockquote.md-quote']);
      assert.strictEqual($(root, '.md-h1').textContent, 'Title');
      assert.strictEqual($(root, '.md-pre code').textContent, 'wide  code');
      assert.strictEqual($(root, '.md-quote').textContent, 'quoted');
      await m.unmount();
    }));

    tally(await test('inline spans: strong, em, code, an external link opening safely, a path that is a title not a link', async () => {
      const m = await render(h(Markdown, { text: 'a **b** *c* `x` [site](https://e.com) [file](src/a.ts)' }));
      const para = $(m.container, '.md-p');
      assert.strictEqual($(para, 'strong').textContent, 'b');
      assert.strictEqual($(para, 'em').textContent, 'c');
      assert.strictEqual($(para, 'code.md-code').textContent, 'x');
      const a = $<HTMLAnchorElement>(para, 'a.md-link');
      assert.deepStrictEqual([a.getAttribute('href'), a.target, a.rel, a.textContent], ['https://e.com', '_blank', 'noreferrer noopener', 'site']);
      const path = $(para, '.md-path');
      assert.deepStrictEqual([path.tagName, path.getAttribute('title'), path.textContent], ['SPAN', 'src/a.ts', 'file']);
      assert.strictEqual(para.querySelectorAll('a').length, 1);
      await m.unmount();
    }));

    tally(await test('an ordered list keeps its written start and nests a bullet list inside its parent item', async () => {
      const m = await render(h(Markdown, { text: ['3. three', '4. four', '   - sub', '', '- dot'].join('\n') }));
      const lists = m.container.querySelectorAll('.md > .md-list');
      assert.deepStrictEqual([...lists].map(l => l.tagName), ['OL', 'UL']);
      assert.strictEqual(lists[0].getAttribute('start'), '3');
      const items = lists[0].querySelectorAll(':scope > li');
      assert.strictEqual(items.length, 2);
      assert.strictEqual($(items[1], 'ul.md-list > li').textContent, 'sub');
      assert.strictEqual(lists[1].getAttribute('start'), null);
      await m.unmount();
    }));

    tally(await test('a table sits in its scroll wrap, each column aligned as its rule says, left by default', async () => {
      const m = await render(h(Markdown, { text: ['| L | C | R | N |', '|:--|:-:|--:|---|', '| 1 | 2 | 3 | 4 |'].join('\n') }));
      const table = $(m.container, '.md-table-wrap > table.md-table');
      const align = (sel: string) => [...table.querySelectorAll<HTMLElement>(sel)].map(c => c.style.textAlign);
      assert.deepStrictEqual(align('thead th'), ['left', 'center', 'right', 'left']);
      assert.deepStrictEqual(align('tbody td'), ['left', 'center', 'right', 'left']);
      assert.deepStrictEqual([...table.querySelectorAll('th')].map(c => c.textContent), ['L', 'C', 'R', 'N']);
      assert.deepStrictEqual([...table.querySelectorAll('td')].map(c => c.textContent), ['1', '2', '3', '4']);
      await m.unmount();
    }));

    tally(await test('raw HTML in the source is shown as text, never parsed into elements', async () => {
      const m = await render(h(Markdown, { text: '<img src=x onerror=alert(1)> <b>hi</b>' }));
      none(m.container, 'img, b');
      assert.strictEqual($(m.container, '.md-p').textContent, '<img src=x onerror=alert(1)> <b>hi</b>');
      await m.unmount();
    }));

    tally(await test('new text redraws; empty text draws an empty wrapper', async () => {
      const m = await render(h(Markdown, { text: 'one' }));
      await m.rerender(h(Markdown, { text: 'two' }));
      assert.strictEqual($(m.container, '.md-p').textContent, 'two');
      await m.rerender(h(Markdown, { text: '' }));
      assert.strictEqual($(m.container, '.md').children.length, 0);
      await m.unmount();
    }));

    const LOCAL = 'local_22222222-2222-4222-8222-222222222222';
    const GONE = 'local_33333333-3333-4333-8333-333333333333';
    const TARGET = '44444444-4444-4444-8444-444444444444';
    /** `Markdown` under a link map that knows only {@link LOCAL}; `opens` is what `open` answers. */
    const linked = async (text: string, opens = true) => {
      const opened: string[] = [];
      const value = { idOf: (id: string) => (id === LOCAL ? TARGET : null), open: (id: string) => { opened.push(id); return opens; }, opening: null };
      const m = await render(h(SessionLinks.Provider, { value }, h(Markdown, { text })));
      return { m, opened };
    };
    /** A click as the browser sends it; true when the page kept the browser from following the address. */
    const press = async (a: Element, init: MouseEventInit = {}): Promise<boolean> => {
      let prevented = false;
      // Read at the window, after React's handler, then prevented for the DOM's sake: it cannot navigate.
      const after = (e: Event) => { prevented = e.defaultPrevented; e.preventDefault(); };
      window.addEventListener('click', after);
      await act(async () => { a.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, ...init })); });
      window.removeEventListener('click', after);
      return prevented;
    };

    tally(await test('a known session link is an anchor to the dashboard’s own address, and a plain click opens it', async () => {
      const { m, opened } = await linked(`[the **other** one](#${LOCAL})`);
      const a = $<HTMLAnchorElement>(m.container, 'a.md-link');
      assert.deepStrictEqual([a.getAttribute('href'), a.target, a.rel, a.textContent], [`?session=${TARGET}`, '_blank', 'noreferrer noopener', 'the other one']);
      assert.strictEqual(await press(a), true);
      assert.deepStrictEqual(opened, [TARGET]);
      await m.unmount();
    }));

    tally(await test('a refused open leaves the click to the browser; a modified click never asks', async () => {
      const { m, opened } = await linked(`[one](#${LOCAL})`, false);
      const a = $(m.container, 'a.md-link');
      assert.strictEqual(await press(a), false);
      assert.deepStrictEqual(opened, [TARGET]);
      for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
        assert.strictEqual(await press(a, init), false, JSON.stringify(init));
      }
      assert.deepStrictEqual(opened, [TARGET], 'only the plain click asked');
      await m.unmount();
    }));

    tally(await test('an unknown session link is its label with no anchor; other # links stay as they were', async () => {
      const { m } = await linked(`[**gone** one](#${GONE}) [top](#heading) [near](#local_1234)`);
      const anchors = [...m.container.querySelectorAll('a')];
      assert.deepStrictEqual(anchors.map(a => [a.getAttribute('href'), a.textContent]), [['#heading', 'top'], ['#local_1234', 'near']]);
      assert.strictEqual($(m.container, '.md-p strong').textContent, 'gone');
      assert.ok($(m.container, '.md-p').textContent!.startsWith('gone one '));
      await m.unmount();
    }));

    tally(await test('with no link map around it, a session link renders as any # link', async () => {
      const m = await render(h(Markdown, { text: `[one](#${LOCAL})` }));
      assert.strictEqual($(m.container, 'a.md-link').getAttribute('href'), `#${LOCAL}`);
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

/** `useFloatingTip` mounted in a browser: where a hover and a focus place the panel, which shown tips a scroll moves and which it hides, what drops a pin
 * (resize, Escape, a press outside) and what does not (another key, a press on the pin or the panel), and that a pin moves between ⓘ without a render. */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, click, installDom, keyDown, render, test, type Dom, type Mounted } from '../client-dom.js';

interface Rect { right: number; top: number }

// Elements are compared as booleans, never handed to `strictEqual`: inspecting a happy-dom node on failure hangs the case.
export async function run(): Promise<number> {
  console.log('\n=== floating tip component ===\n');
  const dom: Dom = installDom();
  const { useFloatingTip } = await import('../../client/src/hooks/useFloatingTip.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  let renders = 0;
  /** One hover mark, two ⓘ-style pin buttons and an unrelated element around the panel, all inside `.scroller`, the element a scroll is sent from. */
  function Host() {
    renders++;
    const { tipRef, tipHandlers, pinHandlers } = useFloatingTip();
    return h('div', { className: 'scroller' },
      h('div', { className: 'up-tip', ref: tipRef, role: 'tooltip', 'aria-hidden': 'true' }),
      h('span', { className: 'mark', tabIndex: 0, ...tipHandlers('cell tip') }),
      h('button', { type: 'button', className: 'a', 'aria-expanded': 'false', ...pinHandlers('A tip') }, 'a'),
      h('button', { type: 'button', className: 'b', 'aria-expanded': 'false', ...pinHandlers('B tip') }, 'b'),
      h('p', { className: 'elsewhere' }, 'elsewhere'));
  }

  /** The mounted host with each element's rect stubbed — happy-dom has no layout, and the hook reads only `right` and `top`. */
  const mount = async () => {
    renders = 0;
    const m: Mounted = await render(h(Host));
    const rects = new Map<string, Rect>();
    const el = (cls: string) => {
      const e = $(m.container, '.' + cls);
      e.getBoundingClientRect = () => ({ ...(rects.get(cls) ?? { right: 0, top: 0 }) }) as DOMRect;
      return e;
    };
    const tip = el('up-tip');
    return { m, tip, mark: el('mark'), a: el('a'), b: el('b'), elsewhere: el('elsewhere'), scroller: el('scroller'), rects };
  };
  type Host = Awaited<ReturnType<typeof mount>>;

  // React builds onPointerEnter from a bubbling `pointerover`; a `pointerenter` sent by hand reaches no handler.
  const hover = (el: Element, x = 0, y = 0) => act(async () => { el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: x, clientY: y })); });
  // Sent from inside the tree, not on `window`: the hook's listener is a capture one because the real scroller is an ancestor.
  const scroll = (s: Host) => act(async () => { s.scroller.dispatchEvent(new Event('scroll')); });
  const pointerDown = (el: Element) => act(async () => { el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); });
  const focus = (el: HTMLElement) => act(async () => { el.focus(); });
  const unfocus = (el: HTMLElement) => act(async () => { el.blur(); });
  const shown = (s: Host) => s.tip.style.opacity;
  const expanded = (el: Element) => el.getAttribute('aria-expanded');

  try {
    tally(await test('a hover places the panel off the pointer, and a scroll hides it', async () => {
      const s = await mount();
      await hover(s.mark, 100, 200);
      assert.deepStrictEqual([shown(s), s.tip.style.left, s.tip.style.top, s.tip.textContent], ['1', '114px', '186px', 'cell tip']);
      await scroll(s);
      assert.strictEqual(shown(s), '0', 'a pointer-shown tip is stranded by a scroll, so it hides');
      await s.m.unmount();
    }));

    tally(await test('a focus anchors the panel to the mark, a scroll moves it with the mark, a blur hides it', async () => {
      const s = await mount();
      s.rects.set('mark', { right: 50, top: 60 });
      await focus(s.mark);
      assert.deepStrictEqual([shown(s), s.tip.style.left, s.tip.style.top], ['1', '64px', '46px']);
      s.rects.set('mark', { right: 50, top: 160 });
      await scroll(s);
      assert.deepStrictEqual([shown(s), s.tip.style.top], ['1', '146px'], 'the focused mark keeps its tip through a scroll');
      await unfocus(s.mark);
      assert.strictEqual(shown(s), '0');
      await s.m.unmount();
    }));

    tally(await test('a hover after a focus takes the panel over: the scroll then hides it although the mark keeps focus', async () => {
      const s = await mount();
      s.rects.set('mark', { right: 50, top: 60 });
      await focus(s.mark);
      await hover(s.b, 10, 10);
      assert.ok(document.activeElement === s.mark, 'the mark still holds focus');
      await scroll(s);
      assert.strictEqual(shown(s), '0');
      await unfocus(s.mark);
      await s.m.unmount();
    }));

    tally(await test('a pin on an unfocused button follows it through a scroll; a resize drops the pin', async () => {
      const s = await mount();
      s.rects.set('a', { right: 50, top: 60 });
      await click(s.a);
      assert.ok(document.activeElement !== s.a, 'the click left focus where it was, so only the pin can keep the tip');
      s.rects.set('a', { right: 50, top: 160 });
      await scroll(s);
      assert.deepStrictEqual([shown(s), s.tip.style.top, expanded(s.a)], ['1', '146px', 'true']);
      await act(async () => { window.dispatchEvent(new Event('resize')); });
      assert.deepStrictEqual([shown(s), expanded(s.a)], ['0', 'false']);
      await s.m.unmount();
    }));

    tally(await test('a pin survives another key and a press on the pin or the panel; Escape drops it', async () => {
      const s = await mount();
      await click(s.a);
      await keyDown(document.body, 'Enter');
      await pointerDown(s.a);
      await pointerDown(s.tip);
      assert.deepStrictEqual([shown(s), expanded(s.a)], ['1', 'true']);
      await keyDown(document.body, 'Escape');
      assert.deepStrictEqual([shown(s), expanded(s.a)], ['0', 'false']);
      await s.m.unmount();
    }));

    tally(await test('a press outside the pin and the panel drops the pin', async () => {
      const s = await mount();
      await click(s.a);
      await pointerDown(s.elsewhere);
      assert.deepStrictEqual([shown(s), expanded(s.a)], ['0', 'false']);
      await s.m.unmount();
    }));

    tally(await test('Escape with nothing pinned leaves a hovered tip open: it closes pins only', async () => {
      const s = await mount();
      await hover(s.mark, 100, 200);
      await keyDown(document.body, 'Escape');
      assert.strictEqual(shown(s), '1');
      await s.m.unmount();
    }));

    tally(await test('a click on another ⓘ moves the pin, a hover cannot overwrite it, a second click closes it — all without a render', async () => {
      const s = await mount();
      const atMount = renders;
      await click(s.a);
      await click(s.b);
      assert.deepStrictEqual([expanded(s.a), expanded(s.b), s.tip.textContent], ['false', 'true', 'B tip']);
      await hover(s.mark, 100, 200);
      assert.strictEqual(s.tip.textContent, 'B tip');
      await click(s.b);
      assert.deepStrictEqual([expanded(s.b), shown(s)], ['false', '0']);
      assert.strictEqual(renders, atMount, 'the host rendered again');
      await s.m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

/** `usePinReorder` mounted in a browser over three pinned rows laid out as a column: a drag refused while a Pin/Unpin is busy, while one is already
 * running, or while the list is filtered; a release over the start writing nothing (and its mirror, a release over another slot writing once); and an
 * arrow key on a grip dropped while busy (and its mirror, the same key writing when idle). */
import assert from 'node:assert';

import { act } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';

import type { PinRow } from '../../shared/types.js';
import { installDom, renderHook, test, type Dom } from '../client-dom.js';

const ROW_H = 40;
const pinRow = (dirName: string): PinRow => ({ dirName, name: dirName.slice(1), path: `/p/${dirName.slice(1)}`, lastActiveMs: null, listed: true });
const PINNED = ['-a', '-b', '-c'].map(pinRow);

type Props = { busy: string | null; filterBlank: boolean };

export async function run(): Promise<number> {
  console.log('\n=== pin reorder hook ===\n');
  const dom: Dom = installDom();
  const { usePinReorder } = await import('../../client/src/hooks/usePinReorder.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  /** Mount the hook with a `reorder` that records each order, and give every pin a row element boxed one under the other. */
  async function mount(props: Props) {
    const writes: string[][] = [];
    const reorder = async (order: string[]) => { writes.push(order); return null; };
    const h = await renderHook((pr: Props) => usePinReorder(PINNED, pr.busy, reorder, pr.filterBlank, 8), props);
    PINNED.forEach((r, i) => {
      const el = document.createElement('div');
      el.getBoundingClientRect = () => ({ left: 0, right: 200, top: i * ROW_H, bottom: (i + 1) * ROW_H, width: 200, height: ROW_H, x: 0, y: i * ROW_H }) as DOMRect;
      document.body.appendChild(el);
      h.result.current.rowRef(r.dirName)(el);
    });
    return { h, writes };
  }
  const down = (h: { result: { current: ReturnType<typeof usePinReorder> } }, name: string, y = 20) => act(async () => {
    h.result.current.grip(name).onPointerDown({
      pointerType: 'mouse', button: 0, pointerId: 1, clientX: 10, clientY: y, preventDefault() {}
    } as unknown as ReactPointerEvent<HTMLButtonElement>);
  });
  const pointer = (type: string, y: number) => act(async () => {
    document.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX: 10, clientY: y, bubbles: true }));
  });
  /** Press `k` on `name`'s grip; resolves whether the press was kept from scrolling the page. */
  const key = async (h: { result: { current: ReturnType<typeof usePinReorder> } }, name: string, k: string): Promise<boolean> => {
    let prevented = false;
    await act(async () => {
      h.result.current.grip(name).onKeyDown({ key: k, preventDefault() { prevented = true; } } as unknown as ReactKeyboardEvent<HTMLButtonElement>);
      await new Promise(r => setImmediate(r));
    });
    return prevented;
  };

  tally(await test('usePinReorder: a drag does not start while a Pin/Unpin is busy, while the list is filtered, or over one already running', async () => {
    const { h } = await mount({ busy: '-x', filterBlank: true });
    await down(h, '-a');
    assert.strictEqual(h.result.current.dragging, null, 'busy refuses the drag');

    await h.rerender({ busy: null, filterBlank: false });
    await down(h, '-a');
    assert.strictEqual(h.result.current.dragging, null, 'a filtered list refuses the drag');

    await h.rerender({ busy: null, filterBlank: true });
    await down(h, '-a');
    assert.strictEqual(h.result.current.dragging, '-a');
    await down(h, '-b');
    assert.strictEqual(h.result.current.dragging, '-a', 'a second pointer does not take over the running drag');
    await act(async () => { h.result.current.cancel(); });
    await h.unmount();
  }));

  tally(await test('usePinReorder: a release back over the start writes nothing; a release over another slot writes the moved order once', async () => {
    const { h, writes } = await mount({ busy: null, filterBlank: true });
    await down(h, '-a', 20);
    await pointer('pointermove', 110);
    assert.strictEqual(h.result.current.dropAt, 2, 'the pointer over the last row would move -a to the end');
    await pointer('pointermove', 20);
    assert.strictEqual(h.result.current.dropAt, null);
    await pointer('pointerup', 20);
    assert.strictEqual(h.result.current.dragging, null);
    assert.deepStrictEqual(writes, [], 'a release over the start writes nothing');

    await down(h, '-a', 20);
    await pointer('pointermove', 110);
    await pointer('pointerup', 110);
    assert.deepStrictEqual(writes, [['-b', '-c', '-a']]);
    await h.unmount();
  }));

  tally(await test('usePinReorder: an arrow key on a grip while busy is dropped (and still kept from scrolling); idle it writes the moved order', async () => {
    const { h, writes } = await mount({ busy: '-x', filterBlank: true });
    assert.strictEqual(await key(h, '-a', 'ArrowDown'), true, 'the page must not scroll even when the press is dropped');
    assert.deepStrictEqual(writes, []);

    await h.rerender({ busy: null, filterBlank: true });
    await key(h, '-a', 'ArrowDown');
    assert.deepStrictEqual(writes, [['-b', '-a', '-c']]);
    await h.unmount();
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

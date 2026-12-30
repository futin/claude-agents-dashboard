/** Management › Projects mounted in a browser with `/api/pins` stubbed: "Loading…" while the read is out, and a failed read saying so with a Retry that
 * brings the rows (#859). A pin or unpin that stands but is not on disk moves the row and says so (#1012). */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, click, installDom, json, keyDown, render, settle, test, typeInto, type Dom } from '../client-dom.js';
import { pins, pinsWithGone } from '../visual/fixtures/pins.js';

export async function run(): Promise<number> {
  console.log('\n=== projects view component ===\n');
  const dom: Dom = installDom();
  const { default: ProjectsView } = await import('../../client/src/components/management/ProjectsView.js');
  const { NOT_ON_DISK_TEXT } = await import('../../client/src/lib/pinWrite.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  tally(await test('a failed read shows the text and Retry, not "Loading…"; Retry shows "Loading…" while it is out, then the rows', async () => {
    let read: () => unknown = () => json({ error: 'pins read failed' }, 500);
    dom.onFetch(url => { assert.strictEqual(url, '/api/pins'); return read(); });
    const m = await render(h(ProjectsView));
    const empty = () => $(m.container, '.git-empty').textContent;
    assert.strictEqual(empty(), 'Couldn’t load the projects. Retry');

    let release: (v: unknown) => void = () => {};
    read = () => new Promise(res => { release = res; });
    await click($(m.container, '.git-empty button.git-link'));
    assert.strictEqual(empty(), 'Loading…');
    await act(async () => { release(pins); await settle(); });
    assert.ok(m.container.querySelector('.git-empty') === null, 'the note is gone');
    assert.ok(m.container.textContent?.includes(pins.pinned[0]!.name), 'the rows are drawn');
    await m.unmount();
  }));

  tally(await test('the chip follows the pin\'s own reason: a worktree pin says Not listed, a gone one Folder gone', async () => {
    const pin = pins.pinned[0]!;
    for (const [unlisted, chip] of [['worktree', 'Not listed'], ['gone', 'Folder gone']] as const) {
      dom.onFetch(() => json({ ...pins, pinned: [{ ...pin, listed: false, unlisted }] }));
      const m = await render(h(ProjectsView));
      await settle();
      assert.ok($(m.container, '.pj-gone').textContent?.startsWith(chip), unlisted);
      await m.unmount();
    }
  }));

  tally(await test('a pin answered persisted: false moves the row, clears the filter as a clean pin does and shows the note under it (#1012)', async () => {
    const offer = pins.older[0]!;
    const row = { dirName: offer.dirName, name: offer.name, path: offer.path, lastActiveMs: offer.lastActiveMs, listed: true };
    dom.onFetch((_url, init) => (init?.method === 'POST' ? json({ ...pins, pinned: [...pins.pinned, row], older: [], persisted: false }) : json(pins)));
    const m = await render(h(ProjectsView));
    const filter = $<HTMLInputElement>(m.container, '.pj-toolbar input');
    await typeInto(filter, offer.name);
    await click([...m.container.querySelectorAll('button')].find(b => b.textContent === 'Pin')!);
    assert.strictEqual(filter.value, '');
    assert.strictEqual([...m.container.querySelectorAll('button')].filter(b => b.textContent === 'Unpin').length, pins.pinned.length + 1);
    assert.strictEqual($(m.container, '.pin-sub.err').textContent, NOT_ON_DISK_TEXT);
    await m.unmount();
  }));

  tally(await test('unpinning a gone project answered persisted: false leaves no row to hold the note, so it shows beside the Pinned heading (#1012)', async () => {
    dom.onFetch((_url, init) => json(init?.method === 'POST' ? { ...pins, persisted: false } : pinsWithGone));
    const m = await render(h(ProjectsView));
    const unpins = [...m.container.querySelectorAll('button')].filter(b => b.textContent === 'Unpin');
    await click(unpins.at(-1)!);
    assert.ok(!m.container.textContent?.includes('old-scripts'), 'the row is gone');
    assert.strictEqual($(m.container, '.pin-saved.err').textContent, NOT_ON_DISK_TEXT);
    await m.unmount();
  }));

  tally(await test('a not-on-disk note goes once a reorder reaches the disk, and stays when the reorder does not (#1012)', async () => {
    const offer = pins.older[0]!;
    const row = { dirName: offer.dirName, name: offer.name, path: offer.path, lastActiveMs: offer.lastActiveMs, listed: true };
    const after = { ...pins, pinned: [...pins.pinned, row], older: [] };
    let order: () => Response = () => json({ error: 'Nope.' }, 500);
    dom.onFetch((url, init) => (init?.method !== 'POST' ? json(pins) : url === '/api/pins/order' ? order() : json({ ...after, persisted: false })));
    const m = await render(h(ProjectsView));
    const notes = () => [...m.container.querySelectorAll('.pin-sub.err')].map(e => e.textContent);
    await typeInto($<HTMLInputElement>(m.container, '.pj-toolbar input'), offer.name);
    await click([...m.container.querySelectorAll('button')].find(b => b.textContent === 'Pin')!);
    assert.deepStrictEqual(notes(), [NOT_ON_DISK_TEXT]);

    await keyDown($(m.container, '.pin-grip'), 'ArrowDown');
    await settle();
    assert.ok(notes().includes(NOT_ON_DISK_TEXT), 'a refused reorder wrote nothing, so the note is still true');

    order = () => json({ ...after, persisted: true });
    await keyDown($(m.container, '.pin-grip'), 'ArrowDown');
    await settle();
    assert.deepStrictEqual(notes(), []);
    assert.strictEqual($(m.container, '.pin-saved').className, 'pin-saved');
    await m.unmount();
  }));

  tally(await test('a gone project\'s unpin note beside the heading gives way to Saved once a reorder reaches the disk (#1012)', async () => {
    dom.onFetch((url, init) => json(init?.method !== 'POST' ? pinsWithGone : { ...pins, persisted: url === '/api/pins/order' }));
    const m = await render(h(ProjectsView));
    await click([...m.container.querySelectorAll('button')].filter(b => b.textContent === 'Unpin').at(-1)!);
    assert.strictEqual($(m.container, '.pin-saved.err').textContent, NOT_ON_DISK_TEXT);
    await keyDown($(m.container, '.pin-grip'), 'ArrowDown');
    await settle();
    assert.strictEqual($(m.container, '.pin-saved').className, 'pin-saved');
    assert.strictEqual($(m.container, '.pin-saved').textContent, 'Saved');
    await m.unmount();
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

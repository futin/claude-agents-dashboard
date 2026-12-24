/** Management › Projects mounted in a browser with `/api/pins` stubbed: "Loading…" while the read is out, and a failed read saying so with a Retry that
 * brings the rows (#859). */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, click, installDom, json, render, settle, test, type Dom } from '../client-dom.js';
import { pins } from '../visual/fixtures/pins.js';

export async function run(): Promise<number> {
  console.log('\n=== projects view component ===\n');
  const dom: Dom = installDom();
  const { default: ProjectsView } = await import('../../client/src/components/management/ProjectsView.js');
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

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

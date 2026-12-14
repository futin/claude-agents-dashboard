/** `ReleasesDrawer` mounted in a browser: ui-kit's drawer showing the notes, its ✕ and Escape exits, the phone's back gesture this app adds, and the
 * full-screen shape below `md`. */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, click, installDom, render, test, type Dom } from '../client-dom.js';
import type { ReleasesResponse } from '../../shared/types.js';

const DATA: ReleasesResponse = {
  current: { version: '1.4.0', ahead: 0 },
  releases: [{ version: '1.4.0', date: '2026-12-10T10:00:00Z', title: 'feat(rail): a chip', type: 'feat', pr: 7, breaking: false, notes: 'The chip opens notes.' }]
};

/** Let a macrotask-deferred step (the back-close push, or the popstate a `history.back()` fires) land, inside `act`. */
async function macrotask(): Promise<void> {
  await act(async () => { await new Promise(r => setTimeout(r, 15)); });
}

// Elements are compared as booleans, never handed to `strictEqual`: inspecting a happy-dom node on a failing assert hangs the case.
export async function run(): Promise<number> {
  console.log('\n=== releases drawer component ===\n');
  const dom: Dom = installDom();
  const { ReleasesDrawer } = await import('../../client/src/components/ReleasesDrawer.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  try {
    tally(await test('draws ui-kit\'s What\'s new dialog with the release notes; ✕ closes it', async () => {
      const closed: number[] = [];
      const m = await render(h(ReleasesDrawer, { data: DATA, onClose: () => closed.push(1) }));
      const panel = $(m.container, '.uk-drawer-scrim > aside.uk-drawer');
      assert.deepStrictEqual([panel.className, panel.getAttribute('role'), panel.getAttribute('aria-label')], ['uk-drawer', 'dialog', "What's new"]);
      assert.ok(panel.textContent!.includes('The chip opens notes.'));
      await click($(panel, '.uk-drawer-close'));
      assert.deepStrictEqual(closed, [1]);
      await m.unmount();
      await macrotask(); // the teardown's back() popstate lands before the next case arms
    }));

    tally(await test('Escape closes it (ui-kit\'s exit, still wired through)', async () => {
      const closed: number[] = [];
      const m = await render(h(ReleasesDrawer, { data: DATA, onClose: () => closed.push(1) }));
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
      assert.deepStrictEqual(closed, [1]);
      await m.unmount();
      await macrotask();
    }));

    tally(await test('the phone\'s back gesture closes it, once', async () => {
      const closed: number[] = [];
      const m = await render(h(ReleasesDrawer, { data: DATA, onClose: () => closed.push(1) }));
      await macrotask(); // the history entry is pushed a macrotask after mount
      await act(async () => { window.history.back(); });
      await macrotask();
      assert.deepStrictEqual(closed, [1]);
      await m.unmount();
      await macrotask();
      assert.deepStrictEqual(closed, [1], 'unmounting after the back spent the entry closes nothing more');
    }));

    tally(await test('below md the drawer takes its full-screen shape', async () => {
      dom.window.happyDOM.setViewport({ width: 375, height: 800 });
      try {
        const m = await render(h(ReleasesDrawer, { data: DATA, onClose: () => {} }));
        assert.strictEqual($(m.container, 'aside').className, 'uk-drawer uk-drawer--narrow');
        await m.unmount();
        await macrotask();
      } finally {
        dom.window.happyDOM.setViewport({ width: 1024, height: 768 });
      }
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

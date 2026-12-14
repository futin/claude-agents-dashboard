/** `PermissionBanner` mounted in a browser: the badge and terminal note always, the waiting tool call (with or without its detail) or a generic line. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { $, installDom, render, test, type Dom } from '../client-dom.js';
import type { Session } from '../../shared/types.js';

export async function run(): Promise<number> {
  console.log('\n=== permission banner component ===\n');
  const dom: Dom = installDom();
  const { PermissionBanner } = await import('../../client/src/components/PermissionBanner.js');
  // The banner reads only `activity`; the rest of a Session is irrelevant to it.
  const session = (activity: Session['activity']) => ({ activity }) as Session;
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  try {
    tally(await test('names the tool call it is waiting on, with its detail', async () => {
      const m = await render(h(PermissionBanner, { session: session({ tool: 'Bash', detail: 'rm -rf build' }) }));
      assert.strictEqual($(m.container, '.pbanner .pb-badge').textContent, 'permission');
      assert.strictEqual($(m.container, '.pb-text .tool').textContent, 'Bash');
      assert.strictEqual($(m.container, '.pb-text').textContent, 'waiting to run Bash rm -rf build');
      assert.strictEqual($(m.container, '.pb-note').textContent, 'answer in that terminal');
      await m.unmount();
    }));

    tally(await test('an empty detail adds nothing after the tool name', async () => {
      const m = await render(h(PermissionBanner, { session: session({ tool: 'Edit', detail: '' }) }));
      assert.strictEqual($(m.container, '.pb-text').textContent, 'waiting to run Edit');
      await m.unmount();
    }));

    tally(await test('no activity: a generic line and no tool chip', async () => {
      const m = await render(h(PermissionBanner, { session: session(null) }));
      assert.strictEqual($(m.container, '.pb-text').textContent, 'waiting on a permission prompt');
      assert.ok(m.container.querySelector('.pb-text .tool') === null);
      assert.ok(m.container.querySelector('button') === null, 'controls-free');
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

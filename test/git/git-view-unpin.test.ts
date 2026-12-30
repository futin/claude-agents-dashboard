/**
 * `GitView`'s Unpin over a stubbed server: an unpin that stands polls the stats again, whether or not it reached the disk, and one that did not reach it says
 * so under the toolbar (#1012). A refused one shows its reason and polls nothing.
 */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { click, installDom, json, render, test, type Dom } from '../client-dom.js';
import { gitStats } from '../visual/fixtures/git-stats.js';
import { health } from '../visual/fixtures/health.js';
import { pins, pinsWithGone } from '../visual/fixtures/pins.js';

export async function run(): Promise<number> {
  console.log('\n=== git view: unpin ===\n');
  const dom: Dom = installDom();
  const { SettingsProvider } = await import('../../client/src/hooks/useSettings.js');
  const { default: GitView } = await import('../../client/src/components/management/GitView.js');
  const { NOT_ON_DISK_TEXT } = await import('../../client/src/lib/pinWrite.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  const CASES: [what: string, reply: () => Response, note: string | null, polls: boolean][] = [
    ['stored', () => json(pins), null, true],
    ['answered persisted: false', () => json({ ...pins, persisted: false }), NOT_ON_DISK_TEXT, true],
    ['refused', () => json({ error: 'pins write failed' }, 500), 'pins write failed', false],
  ];
  for (const [what, reply, note, polls] of CASES) {
    tally(await test(`an unpin ${what}: ${note === null ? 'no note' : 'the note is shown'}, the stats are ${polls ? '' : 'not '}read again`, async () => {
      dom.onFetch((url, init) => {
        if (init?.method === 'POST') return reply();
        if (url === '/api/pins') return json(pinsWithGone);
        if (url.startsWith('/api/git-stats')) return json(gitStats);
        if (url === '/api/health') return json(health);
        return json({}, 404);
      });
      const m = await render(h(SettingsProvider, null, h(GitView)));
      const unpin = [...m.container.querySelectorAll('button')].find(b => b.textContent === 'Unpin');
      assert.ok(unpin, 'a gone repo offers Unpin');
      dom.calls.length = 0;
      await click(unpin);
      assert.ok(dom.calls.some(c => c.url === '/api/pins' && c.init?.method === 'POST'), 'the unpin was sent');
      assert.deepStrictEqual([...m.container.querySelectorAll('.git-sync-note')].map(n => n.textContent), note === null ? [] : [note]);
      assert.strictEqual(dom.calls.some(c => c.url.startsWith('/api/git-stats')), polls);
      await m.unmount();
    }));
  }

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

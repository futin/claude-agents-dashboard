/** `AnalyticsTiles` mounted in a browser: the whole card toggles its report, except a click inside the open report, which ends every text selection there. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { $, click, installDom, keyDown, render, test, type Dom } from '../client-dom.js';
import type { AnalyticsReport } from '../../shared/types.js';

const report: AnalyticsReport = {
  sessionId: '3f2a9c4e-7b1d-4e8a-9c2f-5d6e7a8b9c01', project: 'aurora-api', cwd: null, models: ['claude-opus-5-6'], loggedAt: '2026-12-20', analysis: null,
  lesson: 'Read narrowly.'
};

export async function run(): Promise<number> {
  console.log('\n=== analytics tiles component ===\n');
  const dom: Dom = installDom();
  const { AnalyticsTiles } = await import('../../client/src/components/analytics/AnalyticsTiles.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  const mount = async (open: boolean) => {
    const toggled: string[] = [];
    const m = await render(h(AnalyticsTiles, { reports: [report], expanded: new Set(open ? [report.sessionId] : []), onToggle: (id: string) => { toggled.push(id); } }));
    return { m, toggled };
  };

  try {
    tally(await test('tile open: a click on the lesson text, or on the transcript note above it, does not close the report', async () => {
      const { m, toggled } = await mount(true);
      assert.strictEqual($(m.container, '.an-lesson-body').textContent, 'Read narrowly.');
      await click($(m.container, '.an-lesson-body'));
      await click($(m.container, '.an-gone'));
      assert.deepStrictEqual(toggled, []);
      await m.unmount();
    }));

    tally(await test('tile open: a click on the head, the sub line or the card itself, and Enter on the card, each toggle it once', async () => {
      const { m, toggled } = await mount(true);
      for (const sel of ['.tile-h', '.tile-sub', '.tile']) {
        await click($(m.container, sel));
        assert.deepStrictEqual(toggled.splice(0), [report.sessionId], sel);
      }
      await keyDown($(m.container, '.tile'), 'Enter');
      assert.deepStrictEqual(toggled, [report.sessionId], 'Enter');
      await m.unmount();
    }));

    tally(await test('tile closed: a click on the lesson line opens it', async () => {
      const { m, toggled } = await mount(false);
      await click($(m.container, '.an-tile-lesson'));
      assert.deepStrictEqual(toggled, [report.sessionId]);
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

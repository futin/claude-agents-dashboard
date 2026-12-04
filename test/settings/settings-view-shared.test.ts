/**
 * Settings › Shared rendered in a browser with `/api/settings` stubbed: when the server's settings could not be read, every server-backed row draws no
 * control (so nothing shows a default the server may not hold, and no save can be sent), and one warning says why (#750).
 */
import assert from 'node:assert';

import { createElement } from 'react';

import { installDom, json, render, test, type Dom } from '../client-dom.js';
import { settings as snapshot } from '../visual/fixtures/settings.js';

const GATED_ROWS = ['Record usage history', 'Auto-fetch', 'New sessions open in', 'Reply suggestion', 'Send push notifications',
  'Only while accepting remote answers', "Only when I'm away", 'Only in auto permission modes'];
const LOAD_WARNING = 'Couldn’t read the server’s settings';

function row(root: ParentNode, name: string): HTMLElement {
  const hit = [...root.querySelectorAll<HTMLElement>('.set-row')].find(r => r.querySelector('.set-name')?.textContent === name);
  if (!hit) throw new Error(`no row named ${name}`);
  return hit;
}

export async function run(): Promise<number> {
  console.log('\n=== settings view: shared page ===\n');
  const dom: Dom = installDom();
  const { SettingsProvider } = await import('../../client/src/hooks/useSettings.js');
  const { default: SettingsView } = await import('../../client/src/components/settings/SettingsView.js');
  const { NOTIFY_EVENT_ROWS } = await import('../../client/src/lib/notifyRows.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const mount = () => {
    localStorage.setItem('dashboard.settings', JSON.stringify({ settingsTab: 'shared' }));
    return render(createElement(SettingsProvider, null, createElement(SettingsView)));
  };

  tally(await test('settings unread: the warning shows and no server-backed row draws a control, so no POST /api/settings can be sent', async () => {
    dom.onFetch(url => { if (url.startsWith('/api/settings')) throw new Error('offline'); return json({}, 404); });
    dom.calls.length = 0;
    const m = await mount();
    assert.ok([...m.container.querySelectorAll('.set-warn')].some(w => w.textContent?.includes(LOAD_WARNING)), 'load-failure warning drawn');
    for (const name of [...GATED_ROWS, ...NOTIFY_EVENT_ROWS.map(r => r.name)]) {
      const r = row(m.container, name);
      assert.strictEqual(r.querySelector('.set-seg, select'), null, `${name} draws no control`);
    }
    assert.ok(row(m.container, 'Test push').querySelector('button'), 'Test push stays');
    assert.ok(!dom.calls.some(c => c.url.startsWith('/api/settings') && c.init?.method === 'POST'), 'no save sent');
    await m.unmount();
  }));

  tally(await test('settings read: Record usage history reads On from the snapshot and no load-failure warning is drawn', async () => {
    dom.onFetch(url => (url.startsWith('/api/settings') ? json({ ...snapshot, recordUsageHistory: true }) : json({}, 404)));
    const m = await mount();
    const on = row(m.container, 'Record usage history').querySelector('.set-seg button.on');
    assert.strictEqual(on?.textContent, 'On');
    for (const name of GATED_ROWS) assert.ok(row(m.container, name).querySelector('.set-seg, select'), `${name} draws its control`);
    assert.ok(![...m.container.querySelectorAll('.set-warn')].some(w => w.textContent?.includes(LOAD_WARNING)), 'no load-failure warning');
    await m.unmount();
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

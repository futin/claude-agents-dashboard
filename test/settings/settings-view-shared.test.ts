/**
 * Settings › Shared rendered in a browser with `/api/settings` stubbed: when the server's settings could not be read, every server-backed row draws no
 * control (so nothing shows a default the server may not hold, and no save can be sent), and one warning says why (#750). And the Remote answers switch: a
 * refused or failed flip says why under its row, whether or not the settings were read, and a refusal both writes hold is drawn once (#859).
 */
import assert from 'node:assert';

import { createElement } from 'react';

import { click, installDom, json, render, test, type Dom } from '../client-dom.js';
import { health } from '../visual/fixtures/health.js';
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
  const { READ_ONLY_TEXT } = await import('../../client/src/lib/writeRefusal.js');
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

  tally(await test('Record usage history with SHOW_USAGE=false: the saved value is shown, the switch is disabled and the note says why (#951)', async () => {
    for (const [usageAvailable, recordUsageHistory] of [[false, true], [false, false], [true, true]]) {
      dom.onFetch(url => (url.startsWith('/api/settings') ? json({ ...snapshot, usageAvailable, recordUsageHistory }) : json({}, 404)));
      dom.calls.length = 0;
      const m = await mount();
      const r = row(m.container, 'Record usage history');
      const buttons = [...r.querySelectorAll<HTMLButtonElement>('.set-seg button')];
      assert.strictEqual(r.querySelector('.set-seg button.on')?.textContent, recordUsageHistory ? 'On' : 'Off');
      assert.deepStrictEqual(buttons.map(b => b.disabled), [!usageAvailable, !usageAvailable]);
      const hidden = 'Usage is hidden (SHOW_USAGE=false) on this server.';
      assert.strictEqual(r.textContent?.includes(hidden), !usageAvailable);
      assert.strictEqual(r.textContent?.includes('about once a minute'), usageAvailable);
      for (const b of buttons) await click(b);
      assert.strictEqual(dom.calls.some(c => c.url.startsWith('/api/settings') && c.init?.method === 'POST'), usageAvailable);
      await m.unmount();
    }
  }));

  tally(await test('an override warning names the settings file it was found in, and says shell when it came from there (#890)', async () => {
    dom.onFetch(url => (url.startsWith('/api/settings') ? json({
      ...snapshot,
      idleOverride: { value: '90', source: 'settings.json', path: '~/.claude-work/settings.json' },
      answerOverride: { value: '300', source: 'environment' }
    }) : json({}, 404)));
    const m = await mount();
    const text = (part: string) => [...m.container.querySelectorAll('.set-warn')].find(w => w.textContent?.includes(part))?.textContent ?? '';
    assert.ok(text('CLAUDE_DASHBOARD_IDLE_SECS=90').includes('block of ~/.claude-work/settings.json'), text('CLAUDE_DASHBOARD_IDLE_SECS=90'));
    assert.ok(text('CLAUDE_DASHBOARD_ANSWER_TIMEOUT=300').includes('is exported in the shell'), text('CLAUDE_DASHBOARD_ANSWER_TIMEOUT=300'));
    await m.unmount();
  }));

  const segOn = (root: ParentNode, name: string) => {
    const on = [...row(root, name).querySelectorAll<HTMLButtonElement>('.set-seg button')].find(b => b.textContent === 'On');
    if (!on) throw new Error(`no On button in ${name}`);
    return on;
  };
  const warnings = (root: ParentNode, text: string) => [...root.querySelectorAll('.set-warn')].filter(w => w.textContent?.includes(text));
  const TOKEN_LINE = 'Set the Answer token under';
  const REFUSALS: Array<[string, () => Response, string]> = [
    ['a token 403', () => json({ error: 'bad token' }, 403), TOKEN_LINE],
    ['a read-only 403', () => json({ error: 'read-only from this network' }, 403), READ_ONLY_TEXT],
    ['a 500', () => new Response(null, { status: 500 }), 'Failed (500).'],
    ['a network failure', () => { throw new Error('offline'); }, 'Could not reach the server.'],
  ];
  /** Health with the switch off, `/api/settings` read or not, and both writes answered by `write`. */
  const routes = (write: () => Response, settingsRead: boolean) => dom.onFetch((url, init) => {
    if (init?.method === 'POST') return write();
    if (url === '/api/health') return json({ ...health, enabled: false, remoteAnswer: false });
    if (url.startsWith('/api/settings')) return settingsRead ? json({ ...snapshot, trustTailnet: false }) : json({ error: 'nope' }, 500);
    return json({}, 404);
  });

  for (const settingsRead of [true, false]) {
    for (const [what, write, text] of REFUSALS) {
      tally(await test(`Remote answers, On refused by ${what}${settingsRead ? '' : ', with the settings unread'}: one warning right under the row says why, the switch stays Off`, async () => {
        routes(write, settingsRead);
        const m = await mount();
        assert.strictEqual(warnings(m.container, text).length, 0, 'nothing before the click');
        await click(segOn(m.container, 'Remote answers'));
        assert.ok(dom.calls.some(c => c.url === '/api/remote-answer' && c.init?.method === 'POST'), 'the flip was sent');
        assert.strictEqual(warnings(m.container, text).length, 1);
        const next = row(m.container, 'Remote answers').nextElementSibling;
        assert.ok(next?.className === 'set-warn' && next.textContent?.includes(text), 'directly under its row');
        assert.strictEqual(row(m.container, 'Remote answers').querySelector('.set-seg button.on')?.textContent, 'Off');
        await m.unmount();
      }));
    }
  }

  tally(await test('Remote answers: a flip refused by a 403, then one that fails: only the newer reason is drawn', async () => {
    for (const [what, refusal, text] of REFUSALS.slice(0, 2)) {
      let write = refusal;
      routes(() => write(), true);
      const m = await mount();
      await click(segOn(m.container, 'Remote answers'));
      assert.strictEqual(warnings(m.container, text).length, 1, what);
      write = REFUSALS[2]![1];
      await click(segOn(m.container, 'Remote answers'));
      assert.deepStrictEqual([warnings(m.container, text).length, warnings(m.container, 'Failed (500).').length], [0, 1], what);
      await m.unmount();
    }
  }));

  tally(await test('the same refusal from the switch and from a settings save shows once, under Remote answers; a different one shows as well', async () => {
    // A 500 or no answer is worded by each write for itself, so only these three can be the same line twice.
    const same: typeof REFUSALS = [...REFUSALS.slice(0, 2), ['a guard 403', () => json({ error: 'cross-site request refused' }, 403), 'cross-site request refused']];
    for (const [what, write, text] of same) {
      routes(write, true);
      const m = await mount();
      await click(segOn(m.container, 'Trust tailnet devices'));
      assert.strictEqual(warnings(m.container, text).length, 1, `${what}: the save alone`);
      await click(segOn(m.container, 'Remote answers'));
      assert.strictEqual(warnings(m.container, text).length, 1, `${what}: both`);
      assert.ok(row(m.container, 'Remote answers').nextElementSibling?.textContent?.includes(text), what);
      await m.unmount();
    }
    let write = REFUSALS[1]![1];
    routes(() => write(), true);
    const m = await mount();
    await click(segOn(m.container, 'Trust tailnet devices'));
    write = REFUSALS[2]![1];
    await click(segOn(m.container, 'Remote answers'));
    assert.deepStrictEqual([warnings(m.container, READ_ONLY_TEXT).length, warnings(m.container, 'Failed (500).').length], [1, 1]);
    await m.unmount();
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

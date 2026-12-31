/**
 * Settings › Shared rendered in a browser with `/api/settings` stubbed: when the server's settings could not be read, every server-backed row draws no
 * control (so nothing shows a default the server may not hold, and no save can be sent), and one warning says why (#750). And the Remote answers switch: a
 * refused or failed flip says why under its row, whether or not the settings were read, and a refusal both writes of that card hold is drawn once (#859).
 * Every other card draws the refusal of its own saves, and coming back to the page reads settings again that could not be read (#952). A settings file that
 * could not be written is said once at the top of the page, and in the card whose save did not reach the disk (#1012). Each text that says where a question
 * goes names the session that has no terminal dialog (#1046).
 */
import assert from 'node:assert';

import { act, createElement } from 'react';

import { blur, click, installDom, json, render, settle, test, typeInto, type Dom } from '../client-dom.js';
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
  const { SettingsProvider, useSettings } = await import('../../client/src/hooks/useSettings.js');
  const { default: SettingsView } = await import('../../client/src/components/settings/SettingsView.js');
  const { NOTIFY_EVENT_ROWS } = await import('../../client/src/lib/notifyRows.js');
  const { THEMES } = await import('../../client/src/lib/settings.js');
  const { DASHBOARD_SESSION } = await import('../../client/src/lib/remoteAnswerText.js');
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
      assert.ok(!r.querySelector('.set-seg, select'), `${name} draws no control`);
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

  const withNotify = (over: Partial<typeof snapshot.notify>) => dom.onFetch(url => (url.startsWith('/api/settings')
    ? json({ ...snapshot, idleSecs: 120, notifyAvailable: true, notify: { ...snapshot.notify, enabled: true, ...over } }) : json({}, 404)));
  const events = { ...snapshot.notify.events, question: true, plan: true };
  const pushWarnings = (root: ParentNode) => [...root.querySelectorAll('.set-warn')].map(w => w.textContent ?? '').filter(t => t.includes('Question waiting'));

  tally(await test('pushes allowed at the desk: the warning on question and plan names the session whose question pushes there too (#1046)', async () => {
    withNotify({ requireAfk: false, events });
    const m = await mount();
    const drawn = pushWarnings(m.container);
    assert.strictEqual(drawn.length, 1);
    for (const part of [DASHBOARD_SESSION, 'Plan waiting for review', '120s', 'Away after']) assert.ok(drawn[0]!.includes(part), `${part} in: ${drawn[0]}`);
    await m.unmount();
  }));

  tally(await test('mirror: with "Only when I\'m away" on there is no such warning', async () => {
    withNotify({ requireAfk: true, events });
    const m = await mount();
    assert.deepStrictEqual(pushWarnings(m.container), []);
    await m.unmount();
  }));

  tally(await test('the hints of Remote answers, Away after and Answer window each name the session that has no terminal (#1046)', async () => {
    dom.onFetch(url => (url.startsWith('/api/settings') ? json(snapshot) : json(url === '/api/health' ? health : {}, url === '/api/health' ? 200 : 404)));
    const m = await mount();
    for (const name of ['Remote answers', 'Away after', 'Answer window']) {
      const hint = row(m.container, name).querySelector('.set-hint')?.textContent ?? '';
      assert.ok(hint.includes(DASHBOARD_SESSION), `${name}: ${hint}`);
    }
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

  const card = (root: ParentNode, title: string): HTMLElement => {
    const hit = [...root.querySelectorAll<HTMLElement>('.set-group')].find(g => g.querySelector('.set-group-title')?.textContent === title);
    if (!hit) throw new Error(`no card titled ${title}`);
    return hit;
  };
  /** The titles of the cards that draw `text`, one entry per warning. */
  const drawnIn = (root: ParentNode, text: string) => warnings(root, text).map(w => w.closest('.set-group')?.querySelector('.set-group-title')?.textContent);
  /** Another value in a row's `<select>`, as the user picks it. */
  const pick = async (root: ParentNode, name: string, value: string) => {
    const el = row(root, name).querySelector('select');
    if (!el) throw new Error(`no select in ${name}`);
    await act(async () => { el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); });
    await settle();
  };
  /** A number typed into a row and committed. */
  const commit = async (root: ParentNode, name: string, value: string) => {
    const el = row(root, name).querySelector('input');
    if (!el) throw new Error(`no field in ${name}`);
    await typeInto(el, value);
    await blur(el);
  };
  const flip = (name: string) => async (root: ParentNode) => {
    const off = row(root, name).querySelector<HTMLButtonElement>('.set-seg button:not(.on)');
    if (!off) throw new Error(`nothing to flip in ${name}`);
    await click(off);
  };
  /** Each server-backed card, and one save sent from it. */
  const CARDS: Array<[string, (root: ParentNode) => Promise<void>]> = [
    ['Push notifications', flip('Send push notifications')],
    ['Remote answers', root => commit(root, 'Away after', '321')],
    ['Write access', flip('Trust tailnet devices')],
    ['Usage forecast', flip('Record usage history')],
    ['Git fetch', flip('Auto-fetch')],
    ['New sessions', root => pick(root, 'New sessions open in', snapshot.launchSurfaceDefault === 'desktop' ? 'dashboard' : 'desktop')],
  ];
  const SAVE_REFUSALS: Array<[string, () => Response, string]> = [
    ['a read-only 403', REFUSALS[1]![1], READ_ONLY_TEXT],
    ['a bad-token 403', REFUSALS[0]![1], TOKEN_LINE],
    ['a 500', REFUSALS[2]![1], "Couldn't save the setting (HTTP 500)."],
  ];

  for (const [title, send] of CARDS) {
    tally(await test(`a save refused in ${title} says why once, at the end of that card and in no other`, async () => {
      for (const [what, write, text] of SAVE_REFUSALS) {
        routes(write, true);
        const m = await mount();
        dom.calls.length = 0;
        await send(m.container);
        assert.strictEqual(dom.calls.filter(c => c.url === '/api/settings' && c.init?.method === 'POST').length, 1, `${what}: one save sent`);
        assert.deepStrictEqual(drawnIn(m.container, text), [title], what);
        assert.ok(card(m.container, title).querySelector('.set-rows')?.lastElementChild?.textContent?.includes(text), `${what}: last in the card`);
        await m.unmount();
      }
    }));
  }

  tally(await test('two settings of one card refused alike show the reason once', async () => {
    routes(REFUSALS[1]![1], true);
    const m = await mount();
    await commit(m.container, 'Away after', '321');
    await commit(m.container, 'Answer window', '123');
    assert.deepStrictEqual(drawnIn(m.container, READ_ONLY_TEXT), ['Remote answers']);
    await m.unmount();
  }));

  tally(await test('a save accepted in Write access clears a 403 held by Git fetch, and leaves a 500 held there', async () => {
    for (const [what, refusal, text] of SAVE_REFUSALS) {
      let write = refusal;
      routes(() => write(), true);
      const m = await mount();
      await flip('Auto-fetch')(m.container);
      assert.deepStrictEqual(drawnIn(m.container, text), ['Git fetch'], what);
      write = () => json({ ...snapshot, trustTailnet: true });
      await flip('Trust tailnet devices')(m.container);
      assert.deepStrictEqual(drawnIn(m.container, text), what === 'a 500' ? ['Git fetch'] : [], what);
      await m.unmount();
    }
  }));

  // A 500 or no answer is worded by each write for itself, so only these three can be the same line twice.
  const SAME: typeof REFUSALS = [...REFUSALS.slice(0, 2), ['a guard 403', () => json({ error: 'cross-site request refused' }, 403), 'cross-site request refused']];

  tally(await test('the same refusal from the switch and from a save in its card shows once, under the switch; a different one shows as well', async () => {
    for (const [what, write, text] of SAME) {
      routes(write, true);
      const m = await mount();
      await commit(m.container, 'Away after', '321');
      assert.deepStrictEqual(drawnIn(m.container, text), ['Remote answers'], `${what}: the save alone`);
      await click(segOn(m.container, 'Remote answers'));
      assert.deepStrictEqual(drawnIn(m.container, text), ['Remote answers'], `${what}: both`);
      assert.ok(row(m.container, 'Remote answers').nextElementSibling?.textContent?.includes(text), what);
      await m.unmount();
    }
    let write = REFUSALS[1]![1];
    routes(() => write(), true);
    const m = await mount();
    await commit(m.container, 'Away after', '321');
    write = REFUSALS[2]![1];
    await click(segOn(m.container, 'Remote answers'));
    assert.deepStrictEqual([warnings(m.container, READ_ONLY_TEXT).length, warnings(m.container, 'Failed (500).').length], [1, 1]);
    await m.unmount();
  }));

  tally(await test('mirror: the same refusal from the switch and from a save in another card shows in each of the two cards', async () => {
    for (const [what, write, text] of SAME) {
      routes(write, true);
      const m = await mount();
      await click(segOn(m.container, 'Trust tailnet devices'));
      await click(segOn(m.container, 'Remote answers'));
      assert.deepStrictEqual(drawnIn(m.container, text), ['Remote answers', 'Write access'], what);
      await m.unmount();
    }
  }));

  const TOP_DISK = "The last change couldn't be written to disk";
  const CARD_DISK = "Couldn't be written to disk — this holds until the server restarts.";

  tally(await test('a first read with persisted: false: one line at the top of the page and none in a card; persisted: true draws neither (#1012)', async () => {
    for (const persisted of [false, true]) {
      dom.onFetch(url => (url.startsWith('/api/settings') ? json({ ...snapshot, persisted }) : json({}, 404)));
      const m = await mount();
      assert.deepStrictEqual(drawnIn(m.container, TOP_DISK), persisted ? [] : [undefined], 'outside every card');
      assert.strictEqual(warnings(m.container, 'written to disk').length, persisted ? 0 : 1);
      await m.unmount();
    }
  }));

  for (const [title, send] of CARDS) {
    tally(await test(`a save in ${title} answered persisted: false says so in that card and at the top; one that lands clears both (#1012)`, async () => {
      let persisted = false;
      routes(() => json({ ...snapshot, persisted }), true);
      const m = await mount();
      await send(m.container);
      assert.deepStrictEqual(drawnIn(m.container, CARD_DISK), [title]);
      assert.strictEqual(warnings(m.container, TOP_DISK).length, 1);
      persisted = true;
      await flip('Only when I\'m away')(m.container);
      assert.strictEqual(warnings(m.container, 'written to disk').length, 0);
      await m.unmount();
    }));
  }

  /** The page with a handle on the setting the rail's tree writes, so a case can switch between Shared and Local without remounting. */
  const mountWithTabs = async () => {
    let update: ReturnType<typeof useSettings>['update'] = () => {};
    const Tabs = () => { ({ update } = useSettings()); return null; };
    localStorage.setItem('dashboard.settings', JSON.stringify({ settingsTab: 'shared' }));
    const m = await render(createElement(SettingsProvider, null, createElement(Tabs), createElement(SettingsView)));
    return { m, show: async (settingsTab: 'local' | 'shared') => { await act(async () => { update({ settingsTab }); }); await settle(); } };
  };
  const settingsGets = () => dom.calls.filter(c => c.url.startsWith('/api/settings') && c.init?.method !== 'POST').length;

  tally(await test('settings that could not be read are read again on Shared → Local → Shared: two GETs, no warning, the controls drawn', async () => {
    let up = false;
    dom.onFetch(url => (url.startsWith('/api/settings') ? (up ? json(snapshot) : json({ error: 'nope' }, 500)) : json({}, 404)));
    dom.calls.length = 0;
    const { m, show } = await mountWithTabs();
    assert.deepStrictEqual([settingsGets(), warnings(m.container, LOAD_WARNING).length], [1, 1]);
    up = true;
    await show('local');
    assert.strictEqual(settingsGets(), 1, 'Local reads nothing');
    await show('shared');
    assert.deepStrictEqual([settingsGets(), warnings(m.container, LOAD_WARNING).length], [2, 0]);
    for (const name of GATED_ROWS) assert.ok(row(m.container, name).querySelector('.set-seg, select'), `${name} draws its control`);
    await m.unmount();
  }));

  tally(await test('mirror: with the settings read, Shared → Local → Shared sends no second GET', async () => {
    dom.onFetch(url => (url.startsWith('/api/settings') ? json(snapshot) : json({}, 404)));
    dom.calls.length = 0;
    const { m, show } = await mountWithTabs();
    await show('local');
    await show('shared');
    assert.strictEqual(settingsGets(), 1);
    await m.unmount();
  }));

  tally(await test('Local › Theme: each swatch carries its own theme and no colour of its own (#952)', async () => {
    dom.onFetch(() => json({}, 404));
    const { m, show } = await mountWithTabs();
    await show('local');
    const swatches = [...m.container.querySelectorAll<HTMLElement>('.set-swatch')];
    assert.deepStrictEqual(swatches.map(s => s.dataset.theme), THEMES.map(t => t.id));
    for (const s of swatches) assert.deepStrictEqual([...s.children].map(c => c.getAttribute('style')), [null, null, null]);
    await m.unmount();
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

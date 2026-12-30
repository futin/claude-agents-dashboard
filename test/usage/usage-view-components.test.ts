/** `UsageView` mounted over a stubbed `/api/accounts` and the usage routes: whose numbers it asks for, what it calls them, and that a switch leaves nothing of
 * the account before it on screen. */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { account, accountsOf } from '../accounts-fixture.js';
import { $, installDom, json, render, settle, test, type Dom, type Mounted } from '../client-dom.js';
import { usageHistory } from '../visual/fixtures/usage-history.js';
import { usageProfile } from '../visual/fixtures/usage-profile.js';
import { usageRates } from '../visual/fixtures/usage-rates.js';
import type { AccountsResponse, UsageProfileResponse } from '../../shared/types.js';

/** A profile nothing was learned for yet: limits are read, no hour has a weight, and there is no walk. */
const fresh = (over: Partial<UsageProfileResponse> = {}): UsageProfileResponse => ({
  ...usageProfile, cells: usageProfile.cells.map(c => ({ ...c, weight: null, observedMin: 0 })), confidence: 'none', walk: [], exhaustAt: null,
  walkAbsent: 'no-rate', utilizationPct: 1, ...over
});

export async function run(): Promise<number> {
  console.log('\n=== usage view ===\n');
  const dom: Dom = installDom();
  const { AccountsProvider, useAccounts } = await import('../../client/src/hooks/useAccounts.js');
  const { SettingsProvider } = await import('../../client/src/hooks/useSettings.js');
  const { default: UsageView } = await import('../../client/src/components/usage/UsageView.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  const TWO = accountsOf([account(1), account(2, { name: 'Personal', plan: 'Max 5×' })]);
  let pick: (uuid: string | null) => void = () => {};
  /** Answers by path; a route left out is a 404. A function is called for each request. */
  type Routes = Record<string, unknown | ((url: string) => unknown)>;
  const good: Routes = { '/api/usage/profile': usageProfile, '/api/usage/rates': usageRates, '/api/usage/history': usageHistory };
  const serve = (accounts: unknown, routes: Routes): void => dom.onFetch(url => {
    const path = url.split('?')[0]!;
    const answer = path === '/api/accounts' ? accounts : routes[path];
    if (answer === undefined) return json({ error: 'not found' }, 404);
    return typeof answer === 'function' ? answer(url) : answer;
  });
  const mount = async (accounts: AccountsResponse | (() => unknown), o: { picked?: string; tab?: string; routes?: Routes } = {}): Promise<Mounted> => {
    localStorage.clear();
    if (o.picked) localStorage.setItem('dashboard.account', JSON.stringify(o.picked));
    if (o.tab) localStorage.setItem('dashboard.settings', JSON.stringify({ usageTab: o.tab }));
    dom.calls.length = 0;
    serve(accounts, o.routes ?? good);
    const Host = () => { pick = useAccounts().pick; return h(UsageView); };
    const m = await render(h(SettingsProvider, null, h(AccountsProvider, null, h(Host))));
    await settle();
    return m;
  };
  const usageCalls = (): string[] => dom.calls.map(c => c.url).filter(u => u.startsWith('/api/usage/'));
  const title = (m: Mounted): string | null => $(m.container, '.usg-title').textContent;
  const sub = (m: Mounted): string | null => $(m.container, '.usg-sub').textContent;
  const go = async (uuid: string | null): Promise<void> => { await act(async () => { pick(uuid); }); await settle(); };

  try {
    tally(await test('one account: today\'s page, today\'s title, and requests that name no account', async () => {
      for (const [tab, label, url] of [
        ['forecast', 'Forecast', '/api/usage/profile'], ['rates', 'Token value', '/api/usage/rates'], ['history', 'History', '/api/usage/history?days=7']
      ]) {
        const m = await mount(accountsOf([account(1)]), { tab, picked: 'acct-1' });
        assert.strictEqual(title(m), `Usage · ${label}`);
        assert.deepStrictEqual(usageCalls(), [url]);
        assert.ok(m.container.querySelector('.statstrip'), `${tab}: the figures are drawn`);
        await m.unmount();
      }
    }));

    tally(await test('a picked account: its name in the title, and its id in the request', async () => {
      for (const [tab, label, url] of [
        ['forecast', 'Forecast', '/api/usage/profile?account=acct-2'], ['rates', 'Token value', '/api/usage/rates?account=acct-2'],
        ['history', 'History', '/api/usage/history?days=7&account=acct-2']
      ]) {
        const m = await mount(TWO, { tab, picked: 'acct-2' });
        assert.strictEqual(title(m), `Usage · ${label} · Personal`);
        assert.deepStrictEqual(usageCalls(), [url]);
        assert.strictEqual(sub(m) === 'Only this account\'s sessions and limits', tab === 'forecast');
        assert.ok(m.container.querySelector('.statstrip'), `${tab}: the figures are drawn`);
        await m.unmount();
      }
    }));

    tally(await test('another pick whose numbers cannot be read: it says so, and nothing of the first account stays', async () => {
      const broken: [string, () => unknown][] = [['the server is gone', () => { throw new Error('offline'); }], ['404', () => json({ error: 'unknown account' }, 404)]];
      for (const [tab, path] of [['forecast', 'profile'], ['rates', 'rates'], ['history', 'history']]) {
        for (const [what, fail] of broken) {
          const route = `/api/usage/${path}`;
          const m = await mount(TWO, { tab, picked: 'acct-1', routes: { [route]: (url: string) => (url.includes('acct-1') ? good[route] : fail()) } });
          assert.ok(m.container.querySelector('.statstrip'));
          await go('acct-2');
          assert.match(m.container.textContent ?? '', /could not be read/, `${tab}, ${what}`);
          assert.ok(!m.container.querySelector('.statstrip'), `${tab}, ${what}: no figures`);
          await m.unmount();
        }
      }
    }));

    tally(await test('until the accounts are known nothing is asked for, so a stored pick never flashes the default account\'s page', async () => {
      let answer: (v: unknown) => void = () => {};
      const m = await mount(() => new Promise(r => { answer = r; }), { picked: 'acct-2' });
      assert.deepStrictEqual([title(m), usageCalls()], ['Usage · Forecast', []]);
      await act(async () => { answer(json(TWO)); });
      await settle();
      assert.deepStrictEqual([title(m), usageCalls()], ['Usage · Forecast · Personal', ['/api/usage/profile?account=acct-2']]);
      await m.unmount();
    }));

    tally(await test('accounts that cannot be read, by a server without them or none at all: today\'s page', async () => {
      for (const fail of [() => json({ error: 'not found' }, 404), () => { throw new Error('offline'); }]) {
        const m = await mount(fail, { picked: 'acct-2' });
        assert.deepStrictEqual([title(m), usageCalls()], ['Usage · Forecast', ['/api/usage/profile']]);
        await m.unmount();
      }
    }));

    tally(await test('a container, where no account has a login: today\'s page, whatever was picked', async () => {
      const m = await mount(accountsOf([account(1, { signedIn: false }), account(2, { signedIn: false })]), { picked: 'acct-2' });
      assert.deepStrictEqual([title(m), usageCalls()], ['Usage · Forecast', ['/api/usage/profile']]);
      await m.unmount();
    }));

    tally(await test('an account that needs a sign-in says so above what was recorded for it', async () => {
      const m = await mount(accountsOf([account(1), account(2, { name: 'Personal', usageStatus: 'signed-out' })]), { picked: 'acct-2' });
      assert.strictEqual($(m.container, '.usg-warn').textContent, 'Personal is signed out. Sign in again under Settings › Shared › Accounts.');
      assert.ok(m.container.querySelector('.statstrip'));
      await go('acct-1');
      assert.ok(!m.container.querySelector('.usg-warn'));
      await m.unmount();
    }));

    tally(await test('a new account: its limits, and that the forecast needs history first', async () => {
      for (const walkAbsent of ['no-rate', 'measuring'] as const) {
        const m = await mount(TWO, { picked: 'acct-2', routes: { '/api/usage/profile': fresh({ walkAbsent }) } });
        assert.strictEqual($(m.container, '.usg-none').textContent,
          'Not enough history yetThe forecast starts once this account has been recorded for a while. Its limits above are live.');
        assert.ok(m.container.querySelector('.statstrip')?.textContent?.includes('1%'));
        await m.unmount();
      }
    }));

    tally(await test('every other reason for no walk keeps its own words, and so does the one-account page', async () => {
      const learned = { ...fresh(), cells: usageProfile.cells };
      const cases: [AccountsResponse, UsageProfileResponse, RegExp][] = [
        [TWO, fresh({ walkAbsent: 'recording-off', recording: false }), /usage recording is off/],
        [TWO, fresh({ walkAbsent: 'no-window', utilizationPct: null }), /have not been read yet/],
        [TWO, fresh({ utilizationPct: null }), /No current burn rate/],
        [TWO, learned, /No current burn rate/],
        [TWO, { ...learned, walkAbsent: 'measuring' }, /The burn rate is not measured yet/],
        [accountsOf([account(1)]), fresh({ walkAbsent: 'measuring' }), /The burn rate is not measured yet/],
        [accountsOf([account(1)]), fresh(), /No current burn rate/]
      ];
      for (const [accounts, body, text] of cases) {
        const m = await mount(accounts, { picked: 'acct-2', routes: { '/api/usage/profile': body } });
        assert.match(m.container.textContent ?? '', text);
        assert.ok(!m.container.querySelector('.usg-none'), String(text));
        await m.unmount();
      }
    }));

    tally(await test('not recording: each page advises the setting, but with SHOW_USAGE=false all three say that instead (#951)', async () => {
      const off = { recording: false };
      const pages: [string, string, object][] = [
        ['forecast', '/api/usage/profile', fresh({ ...off, walkAbsent: 'recording-off' })],
        ['rates', '/api/usage/rates', { ...usageRates, ...off, models: [] }],
        ['history', '/api/usage/history', { ...usageHistory, ...off, fiveHour: [], weekly: [] }]
      ];
      for (const [tab, route, body] of pages) {
        const bySetting = await mount(TWO, { tab, picked: 'acct-1', routes: { [route]: body } });
        assert.match($(bySetting.container, '.up-off').textContent ?? '', /Turn on Record usage history in Settings/, tab);
        await bySetting.unmount();
        const m = await mount(TWO, { tab, picked: 'acct-1', routes: { [route]: { ...body, usageOff: true } } });
        assert.strictEqual($(m.container, '.up-off').textContent, 'Usage is turned off on this server (SHOW_USAGE=false), so nothing is being recorded.', tab);
        assert.ok(!/Turn on/.test(m.container.textContent ?? ''), tab);
        await m.unmount();
      }
    }));

    tally(await test('History with recording off and an empty range says where the older history ends, and offers a longer range only when one reaches it', async () => {
      const lastT = (ago: number): object => ({ ...usageHistory, recording: false, fiveHour: [], weekly: [], days: 7, lastT: usageHistory.nowT - ago * 86_400_000 });
      for (const [ago, hint] of [[10, true], [100, false]] as const) {
        const m = await mount(TWO, { tab: 'history', picked: 'acct-1', routes: { '/api/usage/history': lastT(ago) } });
        const text = m.container.textContent ?? '';
        assert.match(text, /Recording is off — the history ends at /);
        assert.strictEqual(text.includes('Choose a longer range to see it.'), hint, `${ago} days`);
        assert.ok(!text.includes('nothing has been recorded'), `${ago} days`);
        await m.unmount();
      }
    }));

    tally(await test('History with usage turned off still says where the recorded readings end', async () => {
      const m = await mount(TWO, { tab: 'history', picked: 'acct-1', routes: { '/api/usage/history': { ...usageHistory, recording: false, usageOff: true } } });
      assert.match($(m.container, '.up-off').textContent ?? '', /SHOW_USAGE=false\), so nothing is being recorded\. The history ends at .+\.$/);
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

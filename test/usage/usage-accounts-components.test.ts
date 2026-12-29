/** `UsageAccounts` through `UsageView` with *All accounts* shown: a row per account, the token split, and the two pages that ask for an account first. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { account, accountsOf, limits } from '../accounts-fixture.js';
import { $, click, installDom, json, render, settle, test, type Dom, type Mounted } from '../client-dom.js';
import { usageProfile } from '../visual/fixtures/usage-profile.js';
import { formatResetTime } from '../../client/src/lib/format.js';
import type { AccountsResponse, AccountTokensResponse } from '../../shared/types.js';

export async function run(): Promise<number> {
  console.log('\n=== usage, all accounts ===\n');
  const dom: Dom = installDom();
  const { AccountsProvider } = await import('../../client/src/hooks/useAccounts.js');
  const { SettingsProvider } = await import('../../client/src/hooks/useSettings.js');
  const { default: UsageView } = await import('../../client/src/components/usage/UsageView.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  const LIST = accountsOf([
    account(1, { usage: limits(42, 71) }),
    account(2, { name: 'Personal', plan: 'Max 5×', usage: null, readAtMs: null }),
    account(3, { usage: limits(95, 10), usageStatus: 'token-expired' })
  ]);
  const TOKENS: AccountTokensResponse = {
    recording: true, sinceT: 0, nowT: 1, fromT: null, unknown: 3_000_000,
    accounts: [{ accountUuid: 'acct-1', tokens: 312_000_000 }, { accountUuid: 'acct-2', tokens: 41_000_000 }, { accountUuid: 'acct-3', tokens: 0 }]
  };
  const mount = async (o: { tokens?: () => unknown; tab?: string; picked?: string; accounts?: AccountsResponse } = {}): Promise<Mounted> => {
    localStorage.clear();
    if (o.picked) localStorage.setItem('dashboard.account', JSON.stringify(o.picked));
    if (o.tab) localStorage.setItem('dashboard.settings', JSON.stringify({ usageTab: o.tab }));
    dom.calls.length = 0;
    dom.onFetch(url => {
      if (url === '/api/accounts') return json(o.accounts ?? LIST);
      if (url === '/api/usage/accounts') return o.tokens ? o.tokens() : json(TOKENS);
      return url.startsWith('/api/usage/profile') ? json(usageProfile) : json({ error: 'not found' }, 404);
    });
    const m = await render(h(SettingsProvider, null, h(AccountsProvider, null, h(UsageView))));
    await settle();
    return m;
  };
  const usageCalls = (): string[] => dom.calls.map(c => c.url).filter(u => u.startsWith('/api/usage/'));
  const rows = (m: Mounted): Element[] => [...m.container.querySelectorAll('button.urow')];
  const texts = (root: Element, sel: string): (string | null)[] => [...root.querySelectorAll(sel)].map(e => e.textContent);
  const tokenSheet = (m: Mounted): Element => [...m.container.querySelectorAll('.sheet')].at(-1)!;

  try {
    tally(await test('a row per account in the list\'s order, with its own limits, and only the token totals asked for', async () => {
      const m = await mount();
      assert.strictEqual($(m.container, '.usg-title').textContent, 'Usage · Forecast');
      assert.strictEqual($(m.container, '.usg-sub').textContent, 'Each account has its own limits and its own reset times');
      assert.deepStrictEqual(texts(m.container, '.sheet .ct'), ['Limits by account', 'Tokens on this machine, last 7 days']);
      assert.deepStrictEqual(texts(m.container, '.sheet .cs'),
        ['Pick one for its full forecast', 'Counted from session transcripts, so claude.ai use is not included']);
      assert.deepStrictEqual(rows(m).map(r => texts(r, '.id b, .id small')),
        [['Timify 1', 'Team · read 4m ago'], ['Personal', 'Max 5× · limits not read yet'], ['Timify 3', 'Token expired']]);
      assert.deepStrictEqual(rows(m).map(r => texts(r, '.g')), [['5-hour42%', 'Week71%'], [], ['5-hour95%', 'Week10%']]);
      assert.deepStrictEqual(rows(m).map(r => [...r.querySelectorAll('.u-fill')].map(e => e.className)),
        [['u-fill', 'u-fill mid'], [], ['u-fill high', 'u-fill']]);
      assert.deepStrictEqual(rows(m).map(r => $(r, '.fc').textContent),
        ['No forecast yetstill learning this account', 'No forecastlimits not read', 'No forecast yetstill learning this account']);
      assert.deepStrictEqual(usageCalls(), ['/api/usage/accounts']);
      await m.unmount();
    }));

    tally(await test('no percentage stands for all accounts together', async () => {
      const m = await mount();
      for (const r of rows(m)) r.remove();
      assert.ok(!/%/.test(m.container.textContent ?? ''));
      await m.unmount();
    }));

    tally(await test('a click picks the account, and its full forecast replaces the list', async () => {
      const m = await mount();
      await click(rows(m)[1]!);
      await settle();
      assert.strictEqual($(m.container, '.usg-title').textContent, 'Usage · Forecast · Personal');
      assert.strictEqual(rows(m).length, 0);
      assert.strictEqual(localStorage.getItem('dashboard.account'), '"acct-2"');
      assert.strictEqual(usageCalls().at(-1), '/api/usage/profile?account=acct-2');
      await m.unmount();
    }));

    tally(await test('the token split: a segment per account that spent any, and a key with every amount', async () => {
      const m = await mount();
      const bar = $(m.container, '.share');
      assert.strictEqual(bar.getAttribute('aria-hidden'), 'true');
      assert.deepStrictEqual([...bar.children].map(e => (e as HTMLElement).style.background), ['var(--a1)', 'var(--a2)', 'var(--ink3)']);
      assert.deepStrictEqual(texts(m.container, '.skey > span'), ['T1Timify 1 312.00M', 'T2Personal 41.00M', 'T3Timify 3 0', 'Unknown 3.00M']);
      assert.strictEqual(tokenSheet(m).querySelectorAll('.note').length, 0);
      await m.unmount();
    }));

    tally(await test('a removed account\'s tokens have a segment and a key of their own, and no row', async () => {
      const accounts = { ...LIST, removed: [{ accountUuid: 'acct-7', name: 'Old work', badge: 'OW', color: 'a4' as const }] };
      const m = await mount({ accounts, tokens: () => json({ ...TOKENS, accounts: [...TOKENS.accounts, { accountUuid: 'acct-7', tokens: 5_000_000 }] }) });
      assert.strictEqual(rows(m).length, 3);
      assert.deepStrictEqual([...$(m.container, '.share').children].map(e => (e as HTMLElement).style.background),
        ['var(--a1)', 'var(--a2)', 'var(--a4)', 'var(--ink3)']);
      assert.deepStrictEqual(texts(m.container, '.skey > span'),
        ['T1Timify 1 312.00M', 'T2Personal 41.00M', 'T3Timify 3 0', 'OWOld work (removed) 5.00M', 'Unknown 3.00M']);
      await m.unmount();
    }));

    tally(await test('a token answer drawn from a server that sends no removed accounts has the listed ones', async () => {
      const { removed: _, ...older } = LIST;
      const m = await mount({ accounts: older as AccountsResponse });
      assert.deepStrictEqual(texts(m.container, '.skey > span'), ['T1Timify 1 312.00M', 'T2Personal 41.00M', 'T3Timify 3 0', 'Unknown 3.00M']);
      await m.unmount();
    }));

    tally(await test('what the token sheet says when the count is short, off, empty, failed or on its way', async () => {
      const fromT = Date.now() - 30 * 3_600_000;
      const none = { ...TOKENS, accounts: [], unknown: 0 };
      const since = `Recorded since ${formatResetTime(new Date(fromT).toISOString())}, so this is less than 7 days.`;
      const off = 'Usage recording is off, so nothing new is counted.';
      const usageOff = 'Usage is turned off on this server (SHOW_USAGE=false), so nothing is being recorded.';
      const failed = 'The token counts could not be read.';
      const cases: [() => unknown, boolean, string[]][] = [
        [() => json({ ...TOKENS, fromT }), true, [since]],
        [() => json({ ...TOKENS, recording: false }), true, [off]],
        [() => json({ ...TOKENS, recording: false, usageOff: true }), true, [usageOff]],
        [() => json(none), false, ['No tokens recorded in the last 7 days.']],
        [() => json({ ...none, recording: false }), false, ['No tokens recorded in the last 7 days.', off]],
        [() => json({ ...none, error: true }), false, [failed]],
        [() => json({ error: 'not found' }, 404), false, [failed]],
        [() => { throw new Error('offline'); }, false, [failed]],
        [() => new Promise(() => {}), false, ['adding up the tokens…']]
      ];
      for (const [tokens, drawn, notes] of cases) {
        const m = await mount({ tokens });
        assert.deepStrictEqual(texts(tokenSheet(m), '.note'), notes);
        assert.strictEqual(m.container.querySelector('.share') !== null, drawn, notes[0]);
        assert.strictEqual(m.container.querySelector('.skey') !== null, drawn, notes[0]);
        assert.strictEqual(rows(m).length, 3, 'the limits stand whatever became of the tokens');
        await m.unmount();
      }
    }));

    tally(await test('Token value and History ask for an account, and request nothing until there is one', async () => {
      for (const [tab, label, sub] of [
        ['rates', 'Token value', 'Each account has its own limit, so what one percent costs is worked out per account'],
        ['history', 'History', 'Each account has its own recorded limits']
      ]) {
        const m = await mount({ tab });
        assert.strictEqual($(m.container, '.usg-title').textContent, `Usage · ${label}`);
        assert.deepStrictEqual([texts(m.container, '.sheet .ct'), texts(m.container, '.sheet .cs')], [['Pick an account'], [sub]]);
        assert.strictEqual(rows(m).length, 3);
        assert.deepStrictEqual(usageCalls(), []);
        await click(rows(m)[0]!);
        await settle();
        assert.strictEqual($(m.container, '.usg-title').textContent, `Usage · ${label} · Timify 1`);
        await m.unmount();
      }
    }));

    tally(await test('a pick this machine does not list shows the comparison, and one account never does', async () => {
      const m = await mount({ picked: 'acct-9' });
      assert.strictEqual(rows(m).length, 3);
      await m.unmount();
      const one = await mount({ accounts: accountsOf([account(1)]) });
      assert.strictEqual(rows(one).length, 0);
      assert.deepStrictEqual(usageCalls(), ['/api/usage/profile']);
      await one.unmount();
    }));

    tally(await test('with limits turned off a row has its name and no gauge', async () => {
      const m = await mount({ accounts: accountsOf([account(1, { usage: null }), account(2, { usage: null })], { usageShown: false }) });
      assert.deepStrictEqual(rows(m).map(r => r.textContent), ['T1Timify 1TeamNo forecastlimits turned off', 'T2Timify 2TeamNo forecastlimits turned off']);
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

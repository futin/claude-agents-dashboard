/** `AccountSwitcher` mounted in a browser: the chip for all accounts and for a picked one, the list, what a pick changes, the accounts that cannot be read, and
 * the footer jumps. The pick lives in `AccountsProvider`, so every case mounts one over a stubbed `/api/accounts`. */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { account, accountsOf, limits } from '../accounts-fixture.js';
import { $, click, installDom, render, settle, test, type Dom, type Mounted } from '../client-dom.js';
import type { Section } from '../../client/src/lib/sections.js';
import type { AccountsResponse } from '../../shared/types.js';

export async function run(): Promise<number> {
  console.log('\n=== header account switcher ===\n');
  const dom: Dom = installDom();
  const { AccountsProvider, useAccounts } = await import('../../client/src/hooks/useAccounts.js');
  const { AccountSwitcher } = await import('../../client/src/components/AccountSwitcher.js');
  // Built here, not at import: `run-all.ts` imports every suite minutes before this one runs, and the readings are dated from now.
  // The fullest 5-hour window and the fullest week are on different accounts, so a chip that mixes two accounts' windows into one pair is caught.
  const ONE = account(1, { usage: limits(42, 3) });
  const TWO = account(2, { name: 'Personal', badge: 'P', color: 'a3', plan: 'Max 5×', usage: limits(1, 95) });
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const texts = (root: ParentNode, sel: string) => [...root.querySelectorAll(sel)].map(e => e.textContent);
  const stored = () => localStorage.getItem('dashboard.account');

  const mount = async (data: AccountsResponse, o: { narrow?: boolean; picked?: string; went?: Section[] } = {}): Promise<Mounted> => {
    localStorage.clear();
    if (o.picked) localStorage.setItem('dashboard.account', JSON.stringify(o.picked));
    dom.onFetch(() => data);
    const Host = () => {
      const { data: d } = useAccounts();
      return d && h(AccountSwitcher, { data: d, narrow: o.narrow ?? false, onGo: s => void o.went?.push(s) });
    };
    const m = await render(h(AccountsProvider, null, h(Host)));
    await settle();
    return m;
  };
  const open = async (m: Mounted): Promise<HTMLElement> => { await click($(m.container, 'button.acct')); return $<HTMLElement>(m.container, '.acct-pop'); };
  const row = (m: Mounted, i: number): HTMLElement => [...m.container.querySelectorAll<HTMLElement>('.arow')][i];

  try {
    tally(await test('the chip for all accounts: each avatar in its colour beside that account\'s own fuller limit', async () => {
      const m = await mount(accountsOf([ONE, TWO]));
      const chip = $(m.container, 'button.acct');
      assert.strictEqual($(chip, '.nm').textContent, 'All accounts');
      assert.strictEqual(chip.getAttribute('aria-label'), 'Account, All accounts');
      const groups = [...chip.querySelectorAll<HTMLElement>('.meters.each .am')];
      assert.deepStrictEqual(groups.map(g => [$(g, '.av').textContent, $(g, '.av').style.background, $(g, '.mtop').textContent]),
        [['T1', 'var(--a1)', '5H42%'], ['P', 'var(--a3)', 'WK95%']]);
      assert.deepStrictEqual([...chip.querySelectorAll('.mini i')].map(i => i.className), ['', 'high']);
      assert.ok(chip.querySelector('.avs') === null, 'the avatars are not drawn twice');
      assert.ok(chip.querySelector('.more') === null && chip.querySelector('.dotwarn') === null);
      await m.unmount();
    }));

    tally(await test('an account with no reading keeps its place with a dash and an empty bar', async () => {
      const m = await mount(accountsOf([ONE, account(2, { usage: null })]));
      const second = [...m.container.querySelectorAll<HTMLElement>('.acct .am')][1];
      assert.strictEqual($(second, '.av').textContent, 'T2');
      assert.strictEqual($(second, '.mtop').textContent, '–');
      assert.ok(second.querySelector('.mini') !== null && second.querySelector('.mini i') === null);
      await m.unmount();
    }));

    tally(await test('on a phone: both accounts of two; of three the fullest, the one with most room, and a count of the rest', async () => {
      const shownOn = async (accounts: Parameters<typeof accountsOf>[0]) => {
        const m = await mount(accountsOf(accounts), { narrow: true });
        const shown = [texts(m.container, '.acct .av'), texts(m.container, '.acct .mtop'), texts(m.container, '.acct .more')];
        await m.unmount();
        return shown;
      };
      assert.deepStrictEqual(await shownOn([ONE, TWO]), [['T1', 'P'], ['5H42%', 'WK95%'], []]);
      assert.deepStrictEqual(await shownOn([ONE, TWO, account(3, { usage: limits(10, 20) })]), [['P', 'T3'], ['WK95%', 'WK20%'], ['+1']]);
    }));

    tally(await test('on a phone with nothing read, all accounts are one avatar with their number', async () => {
      const m = await mount(accountsOf([1, 2].map(n => account(n, { usage: null }))), { narrow: true });
      assert.ok(m.container.querySelector('.avs') === null && m.container.querySelector('.meters') === null);
      assert.deepStrictEqual(texts(m.container, '.acct .av'), ['2']);
      await m.unmount();
    }));

    tally(await test('the list: all accounts first, then each with its plan, reading age and own limits; nothing for unknown sessions', async () => {
      const m = await mount(accountsOf([ONE, TWO]));
      const pop = await open(m);
      assert.deepStrictEqual([pop.getAttribute('role'), pop.getAttribute('aria-label')], ['dialog', 'Accounts']);
      assert.deepStrictEqual(texts(pop, '.arow b.n'), ['All accounts', 'Timify 1', 'Personal']);
      assert.deepStrictEqual(texts(pop, '.arow small'), ['Chip shows each account\'s fuller limit', 'Team · read 4m ago', 'Max 5× · read 4m ago']);
      assert.deepStrictEqual([1, 2].map(i => texts(row(m, i), '.mm > span')), [['5h42%', 'wk3%'], ['5h1%', 'wk95%']]);
      assert.deepStrictEqual([0, 1, 2].map(i => row(m, i).getAttribute('aria-pressed')), ['true', 'false', 'false']);
      assert.strictEqual($(pop, '.scope').textContent, 'Applies to Sessions and Usage.');
      assert.ok(pop.querySelector('.usage') === null, 'no gauges until one is picked');
      await m.unmount();
    }));

    tally(await test('a pick shows that account on the chip, draws its gauges, is stored, and leaves the list open; All accounts undoes it', async () => {
      const m = await mount(accountsOf([ONE, TWO]));
      const pop = await open(m);
      await click(row(m, 2));
      const chip = $(m.container, 'button.acct');
      assert.strictEqual($(chip, '.nm').textContent, 'Personal');
      assert.strictEqual(chip.getAttribute('aria-label'), 'Account, Personal');
      assert.deepStrictEqual(texts(chip, '.av'), ['P']);
      assert.strictEqual($(chip, '.av').style.background, 'var(--a3)');
      assert.deepStrictEqual(texts(chip, '.meters .mtop'), ['5H1%', 'WK95%']);
      assert.deepStrictEqual(texts(pop, '.usage .u-name'), ['5h:1%', 'Week:95%']);
      assert.deepStrictEqual([0, 1, 2].map(i => row(m, i).getAttribute('aria-pressed')), ['false', 'false', 'true']);
      assert.strictEqual(stored(), '"acct-2"');
      await click(row(m, 2));
      assert.strictEqual(stored(), '"acct-2"', 'a second click keeps it');
      await click(row(m, 0));
      assert.strictEqual($(chip, '.nm').textContent, 'All accounts');
      assert.ok(pop.querySelector('.usage') === null);
      assert.strictEqual(stored(), 'null');
      await m.unmount();
    }));

    tally(await test('a stored pick this machine does not list reads as all accounts', async () => {
      const m = await mount(accountsOf([ONE, TWO]), { picked: 'acct-9' });
      assert.strictEqual($(m.container, '.acct .nm').textContent, 'All accounts');
      await m.unmount();
    }));

    tally(await test('a window past its reset is 0% on the chip, in the list and in the gauges', async () => {
      const m = await mount(accountsOf([account(1, { usage: limits(100, 30, { fiveHourResetMs: Date.now() - 60_000 }) }), account(2, { usage: null })]), { picked: 'acct-1' });
      const pop = await open(m);
      assert.deepStrictEqual(texts(m.container, '.acct .meters .mtop'), ['5H0%', 'WK30%']);
      assert.deepStrictEqual(texts(row(m, 1), '.mm > span'), ['5h0%', 'wk30%']);
      assert.deepStrictEqual(texts(pop, '.usage .u-name'), ['5h:0%', 'Week:30%']);
      assert.ok(row(m, 2).querySelector('.mm') === null, 'an account never read has no meters');
      await m.unmount();
    }));

    tally(await test('with limits turned off there are no meters, and a pick still works', async () => {
      const off = [ONE, TWO].map(a => ({ ...a, usage: null, usageStatus: 'unavailable' as const, readAtMs: null }));
      const m = await mount(accountsOf(off, { usageShown: false }));
      const pop = await open(m);
      assert.ok(m.container.querySelector('.meters') === null && pop.querySelector('.mm') === null);
      assert.deepStrictEqual(texts(m.container, '.acct .avs .av'), ['T1', 'P']);
      assert.deepStrictEqual(texts(pop, '.arow small'), ['Shows every session', 'Team', 'Max 5×']);
      assert.strictEqual($(pop, '.scope').textContent, 'Applies to Sessions and Usage.');
      await click(row(m, 1));
      assert.strictEqual($(m.container, '.acct .nm').textContent, 'Timify 1');
      assert.ok(pop.querySelector('.usage') === null);
      await m.unmount();
    }));

    const TROUBLE: [string, Parameters<typeof account>[1], string, string][] = [
      ['no login here', { signedIn: false }, 'Not signed in here', 'Timify 1 has no login here. Sign in under Settings › Shared › Accounts.'],
      ['signed out', { usageStatus: 'signed-out' }, 'Signed out', 'Timify 1 is signed out. Sign in again under Settings › Shared › Accounts.'],
      ['an expired token', { usageStatus: 'token-expired' }, 'Token expired', 'Timify 1\'s token expired. The dashboard renews it on one of the next polls.']
    ];
    for (const [name, over, line, note] of TROUBLE) {
      tally(await test(`${name}: said for the account new sessions run on, and for that account when picked, not for another one`, async () => {
        const m = await mount(accountsOf([account(1, { usage: null, readAtMs: null, ...over }), TWO]));
        const chip = $(m.container, 'button.acct');
        assert.ok(chip.querySelector('.dotwarn') !== null);
        assert.strictEqual(chip.getAttribute('aria-label'), `Account, All accounts, Timify 1: ${line}`);
        const pop = await open(m);
        assert.strictEqual($(pop, '.acct-warn').textContent, note);
        await click(row(m, 2));
        assert.ok(chip.querySelector('.dotwarn') === null && pop.querySelector('.acct-warn') === null);
        await click(row(m, 1));
        assert.ok(chip.querySelector('.dotwarn') !== null);
        assert.strictEqual(chip.getAttribute('aria-label'), `Account, Timify 1, ${line}`);
        assert.strictEqual($(pop, '.acct-warn').textContent, note);
        await m.unmount();
      }));
    }

    tally(await test('the footer goes to Usage and to Settings and closes; Escape and a press outside close too', async () => {
      const went: Section[] = [];
      const m = await mount(accountsOf([ONE, TWO]), { went });
      const shut = () => m.container.querySelector('.acct-pop') === null;
      await click([...(await open(m)).querySelectorAll('.acct-foot button')][0]);
      assert.ok(shut());
      await click([...(await open(m)).querySelectorAll('.acct-foot button')][1]);
      assert.ok(shut());
      assert.deepStrictEqual(went, ['usage', 'settings']);
      await open(m);
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
      assert.ok(shut());
      await open(m);
      await act(async () => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); });
      assert.ok(shut());
      await m.unmount();
    }));
  } finally { await dom.restore(); }

  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}

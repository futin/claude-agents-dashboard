/** The account tag in front of a session's name, in each of the five views and the split inspector. */
import assert from 'node:assert';

import { createElement as h, type ReactElement } from 'react';

import { account, accountsOf } from '../accounts-fixture.js';
import { $, installDom, render, test, type Dom } from '../client-dom.js';
import { sessions as FIXTURE } from '../visual/fixtures/sessions.js';
import type { AccountsResponse, Session } from '../../shared/types.js';

export async function run(): Promise<number> {
  console.log('\n=== account tag in the session views ===\n');
  const dom: Dom = installDom();
  const { AccountsProvider } = await import('../../client/src/hooks/useAccounts.js');
  const { BoardView } = await import('../../client/src/components/sessions/BoardView.js');
  const { ListView } = await import('../../client/src/components/sessions/ListView.js');
  const { SplitView } = await import('../../client/src/components/sessions/SplitView.js');
  const { TilesView } = await import('../../client/src/components/sessions/TilesView.js');
  const { TriageView } = await import('../../client/src/components/sessions/TriageView.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const two = accountsOf([account(1), account(2)]);
  const row = (over: Partial<Session>): Session => ({ ...structuredClone(FIXTURE.sessions[0]), sessionName: 'Named one', status: 'working', ...over });
  const mount = (view: ReactElement, answer: AccountsResponse = two) => {
    dom.onFetch(url => url === '/api/accounts' ? answer : new Response('{}', { status: 404 }));
    return render(h(AccountsProvider, null, view));
  };
  const common = { launching: [], expanded: new Set<string>(), onToggle: () => {}, onOpenChat: () => {} };
  const split = { launching: [], selectedId: null, onSelect: () => {}, onOpenChat: () => {} };
  /** Every place a view writes the session's name. */
  const places: [string, (s: Session) => ReactElement, string][] = [
    ['board', s => h(BoardView, { ...common, sessions: [s] }), '.bcard .sname'],
    ['list', s => h(ListView, { ...common, sessions: [s] }), '.ledger .name .t'],
    ['tiles', s => h(TilesView, { ...common, sessions: [s] }), '.tile .nm'],
    ['split list', s => h(SplitView, { ...split, sessions: [s] }), '.lrow .t'],
    ['split inspector', s => h(SplitView, { ...split, sessions: [s] }), '.inspect .ct'],
    ['triage, working', s => h(TriageView, { sessions: [s], launching: [], onOpenChat: () => {} }), '.qrow .nm'],
    ['triage, needs you', s => h(TriageView, { sessions: [{ ...s, status: 'question' }], launching: [], onOpenChat: () => {} }), '.need-who b']
  ];

  // Nothing about it matches a listed account, so a lookup in the wrong list fails.
  const gone = { accountUuid: 'acct-7', name: 'Old work', badge: 'OW', color: 'a4' as const };
  /** The tag's text, name and fill on a board card of that account, null for none. */
  const tagOn = async (answer: AccountsResponse, over: Partial<Session>) => {
    const m = await mount(places[0][1](row(over)), answer);
    const tag = m.container.querySelector('.sname .atag');
    const said = tag && [tag.textContent, tag.getAttribute('aria-label'), $(tag, 'i').style.background];
    await m.unmount();
    return said;
  };
  const GONE_TAG = ['OW', 'Account Old work', 'var(--a4)'];

  try {
    for (const [name, view, sel] of places) {
      tally(await test(`${name}: the tag stands before the name and says which account it is`, async () => {
        const m = await mount(view(row({ accountUuid: 'acct-2' })));
        const el = $(m.container, sel);
        const tag = $(el, '.atag');
        assert.ok(el.firstElementChild === tag && el.textContent!.startsWith('T2Named one'), `not first: ${el.textContent}`);
        assert.deepStrictEqual([tag.getAttribute('role'), tag.getAttribute('aria-label')], ['img', 'Account Timify 2']);
        assert.strictEqual($(tag, 'i').style.background, 'var(--a2)');
        await m.unmount();
      }));
    }
    tally(await test('an unknown account is a question mark in the secondary ink', async () => {
      const m = await mount(places[0][1](row({ accountUuid: null })));
      const tag = $(m.container, '.sname .atag');
      assert.deepStrictEqual([tag.textContent, tag.getAttribute('aria-label')], ['?', 'Unknown account']);
      assert.strictEqual($(tag, 'i').style.background, 'var(--ink2)');
      await m.unmount();
    }));
    tally(await test('one account, or a row without one: every view is as it was', async () => {
      for (const [, view] of places) {
        for (const [answer, over] of [[accountsOf([account(1)]), { accountUuid: 'acct-1' }], [two, {}]] as const) {
          const m = await mount(view(row(over)), answer);
          assert.strictEqual(m.container.querySelectorAll('.atag').length, 0);
          await m.unmount();
        }
      }
    }));
    tally(await test('a removed account keeps its own badge beside two listed ones', async () => {
      const answer = accountsOf([account(1), account(2)], { removed: [gone] });
      assert.deepStrictEqual(await tagOn(answer, { accountUuid: 'acct-7' }), GONE_TAG);
      assert.deepStrictEqual(await tagOn(answer, { accountUuid: 'acct-2' }), ['T2', 'Account Timify 2', 'var(--a2)']);
    }));
    tally(await test('with one listed account only the removed one\'s sessions carry a badge', async () => {
      const answer = accountsOf([account(1)], { removed: [gone] });
      assert.deepStrictEqual(await tagOn(answer, { accountUuid: 'acct-7' }), GONE_TAG);
      assert.strictEqual(await tagOn(answer, { accountUuid: 'acct-1' }), null);
      assert.strictEqual(await tagOn(answer, { accountUuid: null }), null);
    }));
    tally(await test('with none listed, each of two removed accounts keeps its badge', async () => {
      const other = { accountUuid: 'acct-8', name: 'Older', badge: 'OL', color: 'a3' as const };
      const answer = accountsOf([], { removed: [gone, other] });
      assert.deepStrictEqual(await tagOn(answer, { accountUuid: 'acct-7' }), GONE_TAG);
      assert.deepStrictEqual(await tagOn(answer, { accountUuid: 'acct-8' }), ['OL', 'Account Older', 'var(--a3)']);
    }));
    tally(await test('one removed account and nothing else: its rows name no account, so none carries a badge', async () => {
      assert.strictEqual(await tagOn(accountsOf([], { removed: [gone] }), {}), null);
    }));
    tally(await test('an answer from a server that sends no removed accounts draws as before', async () => {
      const { removed: _, ...older } = two;
      assert.deepStrictEqual(await tagOn(older as AccountsResponse, { accountUuid: 'acct-2' }), ['T2', 'Account Timify 2', 'var(--a2)']);
      assert.strictEqual(await tagOn({ ...older, accounts: [account(1)] } as AccountsResponse, { accountUuid: 'acct-7' }), null);
    }));
  } finally { await dom.restore(); }

  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}

/** Settings › Shared › Accounts mounted in a browser over a stubbed API: the default account, names, badges and colours, and signing one in. */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { account, accountsOf } from '../accounts-fixture.js';
import { $, blur, click, installDom, json, keyDown, render, settle, test, typeInto, type Dom, type Mounted } from '../client-dom.js';
import type { AccountInfo, AccountSignIn, AccountsResponse } from '../../shared/types.js';

const A = account(1);
const B = account(2, { name: 'Personal', nameSet: true, plan: 'Max 20x' });
const OUT = account(3, { signedIn: false, usage: null, readAtMs: null, plan: null });
const waiting = (accountUuid: string | null = null): AccountSignIn => ({ accountUuid, state: 'waiting', name: null });

export async function run(): Promise<number> {
  console.log('\n=== settings: accounts card ===\n');
  const dom: Dom = installDom();
  const { AccountsProvider } = await import('../../client/src/hooks/useAccounts.js');
  const { AccountsCard } = await import('../../client/src/components/settings/AccountsCard.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  let now: AccountsResponse = accountsOf([A, B]);
  /** What a POST does: answers, and may move `now` on. */
  let post: (url: string, body: any) => unknown = () => now;
  const mount = async (data: AccountsResponse): Promise<Mounted> => {
    now = data;
    dom.onFetch((url, init) => {
      if (url === '/api/accounts') return now;
      if (url.startsWith('/api/accounts/')) return post(url, init?.body ? JSON.parse(String(init.body)) : undefined);
      return json({}, 404);
    });
    dom.calls.length = 0;
    return render(h(AccountsProvider, null, h(AccountsCard)));
  };
  const done = async (m: Mounted) => { await m.unmount(); post = () => now; };
  const posts = () => dom.calls.filter(c => c.init?.method === 'POST').map(c => [c.url, c.init?.body ? JSON.parse(String(c.init.body)) : undefined]);
  const rows = (m: Mounted) => [...m.container.querySelectorAll('.sacc')];
  const field = (row: Element, label: string) =>
    $<HTMLInputElement>([...row.querySelectorAll('label')].find(l => l.textContent?.startsWith(label))!, 'input');
  const button = (root: ParentNode, text: string) => [...root.querySelectorAll('button')].find(b => b.textContent === text) ?? null;
  const press = (root: ParentNode, text: string) => click(button(root, text)!);
  const has = (m: Mounted, text: string) => m.container.textContent!.includes(text);
  const patch = (uuid: string, over: Partial<AccountInfo>) => { now = { ...now, accounts: now.accounts.map(a => (a.accountUuid === uuid ? { ...a, ...over } : a)) }; };

  try {
    tally(await test('the title names the machine it is about, and nothing is drawn before the accounts are read', async () => {
      const m = await mount(accountsOf([A, B]));
      assert.strictEqual($(m.container, '.set-group-title').textContent, 'Accounts');
      assert.strictEqual($(m.container, '.set-group-sub').textContent, 'Claude logins on this Mac');
      await done(m);
      const linux = await mount(accountsOf([A, B], { mac: false }));
      assert.strictEqual($(linux.container, '.set-group-sub').textContent, 'Claude logins on this machine');
      await done(linux);
      const none = await render(h(AccountsCard));
      assert.strictEqual(none.container.textContent, '');
      await none.unmount();
    }));

    tally(await test('New sessions run on: the signed-in accounts, the default chosen; a pick is saved, a refusal shown', async () => {
      const m = await mount(accountsOf([A, B, OUT]));
      const sel = $<HTMLSelectElement>(m.container, 'select');
      assert.ok(has(m, 'New sessions run on') && has(m, 'Also used by routines, backlog-manager and audit-manager'));
      assert.deepStrictEqual([...sel.options].map(o => o.textContent), ['Timify 1', 'Personal']);
      assert.strictEqual(sel.value, 'acct-1');
      post = (_u, b) => (now = { ...now, defaultAccountUuid: b.accountUuid });
      const pick = async (v: string) => {
        await act(async () => { sel.value = v; sel.dispatchEvent(new Event('change', { bubbles: true })); });
        await settle();
      };
      await pick('acct-2');
      assert.deepStrictEqual(posts(), [['/api/accounts/default', { accountUuid: 'acct-2' }]]);
      assert.strictEqual(sel.value, 'acct-2');
      post = () => json({ error: 'account does not share its sessions' }, 409);
      await pick('acct-1');
      assert.strictEqual($(m.container, '[role="alert"]').textContent, 'account does not share its sessions');
      assert.strictEqual(sel.value, 'acct-2', 'still the one in use');
      await done(m);
    }));

    tally(await test('a default that has no login here is named, and no other account is shown as chosen', async () => {
      const m = await mount(accountsOf([A, B, OUT], { defaultAccountUuid: OUT.accountUuid }));
      const sel = $<HTMLSelectElement>(m.container, 'select');
      assert.strictEqual(sel.selectedOptions[0].textContent, 'Timify 3 is not signed in');
      await done(m);
    }));

    tally(await test('an account: badge, name, plan and the age of its limits', async () => {
      const m = await mount(accountsOf([A, B]));
      const [a, b] = rows(m);
      assert.strictEqual(field(a, 'Name').value, 'Timify 1');
      assert.strictEqual(field(a, 'Badge').value, 'T1');
      assert.strictEqual($(a, '.inf').textContent, 'TeamLimits read 4m ago');
      assert.strictEqual($(b, '.inf b').textContent, 'Max 20x');
      const colour = $(a, '.sacc-av');
      assert.deepStrictEqual([colour.textContent, colour.getAttribute('aria-label')], ['T1', 'Change colour of Timify 1']);
      await done(m);
    }));

    tally(await test('the colour button opens six swatches; a pick is saved and closes them', async () => {
      const m = await mount(accountsOf([A, B]));
      const row = rows(m)[0];
      assert.strictEqual(row.querySelectorAll('.swatch').length, 0);
      await click($(row, '.sacc-av'));
      const sw = [...row.querySelectorAll('.swatch')];
      assert.deepStrictEqual(sw.map(s => s.getAttribute('aria-pressed')), ['true', 'false', 'false', 'false', 'false', 'false']);
      post = (_u, b) => { patch('acct-1', b); return now; };
      await click(sw[4]);
      assert.deepStrictEqual(posts(), [['/api/accounts/acct-1', { color: 'a5' }]]);
      assert.strictEqual(row.querySelectorAll('.swatch').length, 0);
      assert.ok($(row, '.sacc-av').getAttribute('style')!.includes('--a5'));
      await done(m);
    }));

    tally(await test('a field saves on blur and on Enter, once, and not when nothing changed', async () => {
      const m = await mount(accountsOf([A, B]));
      const name = field(rows(m)[0], 'Name'), badge = field(rows(m)[0], 'Badge');
      post = (_u, b) => { patch('acct-1', b); return now; };
      await blur(name);
      assert.deepStrictEqual(posts(), []);
      await typeInto(name, '  Work ');
      await keyDown(name, 'Enter');
      await blur(name);
      await typeInto(badge, 'W');
      await blur(badge);
      assert.deepStrictEqual(posts(), [['/api/accounts/acct-1', { name: 'Work' }], ['/api/accounts/acct-1', { badge: 'W' }]]);
      assert.deepStrictEqual([name.value, badge.value], ['Work', 'W']);
      await done(m);
    }));

    tally(await test('an emptied field goes back to the default text', async () => {
      const m = await mount(accountsOf([A, B]));
      const name = field(rows(m)[1], 'Name');
      post = (_u, b) => { patch('acct-2', b.name === null ? { name: 'Timify 2', nameSet: false } : {}); return now; };
      await typeInto(name, '');
      await blur(name);
      assert.deepStrictEqual(posts(), [['/api/accounts/acct-2', { name: null }]]);
      assert.strictEqual(name.value, 'Timify 2');
      await typeInto(name, ' ');
      await blur(name);
      assert.strictEqual(posts().length, 1, 'already the default');
      assert.strictEqual(name.value, 'Timify 2');
      await done(m);
    }));

    tally(await test('a refused name keeps what was typed and says why, until it is changed', async () => {
      const m = await mount(accountsOf([A, B]));
      const row = rows(m)[0], name = field(row, 'Name');
      post = () => json({ error: 'name is taken' }, 400);
      await typeInto(name, 'personal');
      await blur(name);
      assert.strictEqual(name.value, 'personal');
      assert.strictEqual($(row, '[role="alert"]').textContent, 'name is taken');
      assert.strictEqual(name.getAttribute('aria-invalid'), 'true');
      await blur(name);
      assert.strictEqual(posts().length, 1, 'leaving the field again does not repeat it');
      await keyDown(name, 'Enter');
      assert.strictEqual(posts().length, 2, 'Enter does');
      post = (_u, b) => { patch('acct-1', b); return now; };
      await typeInto(name, 'Private');
      await blur(name);
      assert.strictEqual(name.value, 'Private');
      assert.ok(row.querySelector('[role="alert"]') === null);
      await done(m);
    }));

    tally(await test('a refused token says where to set it', async () => {
      const m = await mount(accountsOf([A, B]));
      post = () => json({ error: 'bad token' }, 403);
      const name = field(rows(m)[0], 'Name');
      await typeInto(name, 'Work');
      await blur(name);
      assert.strictEqual($(rows(m)[0], '[role="alert"]').textContent, 'Accounts need the Answer token — set it under Settings › Local › Connection.');
      await done(m);
    }));

    tally(await test('no login here: Sign in; an expired or emptied login: Sign in again; each for that account', async () => {
      const m = await mount(accountsOf([A, account(2, { usageStatus: 'token-expired' }), account(3, { usageStatus: 'signed-out' }), account(4, { signedIn: false, usage: null, readAtMs: null })]));
      const [ok, expired, emptied, out] = rows(m);
      assert.ok(button(ok, 'Sign in') === null && button(ok, 'Sign in again') === null);
      assert.ok(button(expired, 'Sign in again') !== null && button(emptied, 'Sign in again') !== null);
      assert.ok(out.textContent!.includes('Not signed in here'));
      await press(expired, 'Sign in again');
      await press(out, 'Sign in');
      assert.deepStrictEqual(posts(), [['/api/accounts/sign-in', { accountUuid: 'acct-2' }], ['/api/accounts/sign-in', { accountUuid: 'acct-4' }]]);
      await done(m);
    }));

    tally(await test('Add account: the two steps, the sign-in, Cancel, and the card asks every 2 s only while it is open', async () => {
      const m = await mount(accountsOf([A, B]));
      const every2s = () => dom.intervals() - 1; // the accounts' own poll is the other one
      await press(m.container, 'Add account');
      const steps = $(m.container, '.steps');
      assert.deepStrictEqual([...steps.querySelectorAll('li span')].map(s => s.textContent), [
        'Sign inA Claude sign-in page opens in the browser on Studio. Check that it shows the right account.',
        'Name itThe account appears in this list, with its limits.'
      ]);
      assert.ok(button(m.container, 'Add account') === null);
      assert.strictEqual(every2s(), 0);
      await press(steps, 'Close');
      assert.ok(m.container.querySelector('.steps') === null);
      await press(m.container, 'Add account');
      post = url => { now = { ...now, signIn: url.endsWith('cancel') ? { accountUuid: null, state: 'unfinished', name: null } : waiting() }; return now; };
      await press($(m.container, '.steps'), 'Sign in');
      assert.deepStrictEqual(posts(), [['/api/accounts/sign-in', {}]]);
      assert.strictEqual($(m.container, '.steps .steps-wait span').textContent, 'Not signed in yet');
      assert.ok(button($(m.container, '.steps'), 'Sign in') === null, 'one at a time');
      assert.strictEqual(every2s(), 1);
      await press($(m.container, '.steps'), 'Cancel');
      assert.strictEqual(posts()[1][0], '/api/accounts/sign-in/cancel');
      assert.ok(m.container.querySelector('.steps') === null);
      assert.strictEqual($(m.container, '.sacc-said').textContent, 'Sign-in was not finished.');
      assert.strictEqual(every2s(), 0);
      await done(m);
    }));

    tally(await test('a new account that signed in is in the list with the cursor in its name', async () => {
      const m = await mount(accountsOf([A, B], { signIn: waiting() }));
      const C = account(3);
      now = accountsOf([A, B, C], { signIn: { accountUuid: C.accountUuid, state: 'done', name: C.name } });
      await dom.tick();
      await settle();
      assert.strictEqual(rows(m).length, 3);
      assert.strictEqual(document.activeElement, field(rows(m)[2], 'Name'));
      assert.ok(m.container.querySelector('.steps') === null);
      await done(m);
    }));

    tally(await test('signing in again leaves the cursor alone', async () => {
      const m = await mount(accountsOf([A, B], { signIn: waiting('acct-2') }));
      assert.strictEqual(m.container.querySelectorAll('.steps li').length, 1, 'there is nothing to name');
      now = accountsOf([A, B], { signIn: { accountUuid: 'acct-2', state: 'done', name: 'Personal' } });
      await dom.tick();
      await settle();
      assert.ok(document.activeElement === document.body);
      await done(m);
    }));

    tally(await test('how a sign-in ended is said to who watched it, not to a page opened later', async () => {
      const ends: [AccountSignIn, string][] = [
        [{ accountUuid: 'acct-2', state: 'already', name: 'Personal' }, 'Personal is already signed in here.'],
        [{ accountUuid: 'acct-2', state: 'changed', name: 'Personal' }, 'This login now belongs to Personal.'],
        [{ accountUuid: null, state: 'unfinished', name: null }, 'Sign-in was not finished.']
      ];
      for (const [end, text] of ends) {
        const m = await mount(accountsOf([A, B], { signIn: waiting() }));
        now = { ...now, signIn: end };
        await dom.tick();
        await settle();
        assert.strictEqual($(m.container, '.sacc-said').textContent, text);
        await done(m);
        const later = await mount(accountsOf([A, B], { signIn: end }));
        assert.ok(later.container.querySelector('.sacc-said') === null);
        await done(later);
      }
    }));

    tally(await test('a sign-in that could not start says why', async () => {
      const m = await mount(accountsOf([A, B]));
      post = () => json({ error: 'claude could not be started' }, 409);
      await press(m.container, 'Add account');
      await press($(m.container, '.steps'), 'Sign in');
      assert.strictEqual($(m.container, '.steps [role="alert"]').textContent, 'claude could not be started');
      await done(m);
    }));

    tally(await test('a file of its own is named; the two notes stand below two accounts', async () => {
      const m = await mount(accountsOf([A, account(2, { ownItems: ['CLAUDE.md'] })]));
      assert.ok(rows(m)[1].textContent!.includes('CLAUDE.md is this account\'s own copy. Changes to your main setup do not reach it.'));
      assert.deepStrictEqual([...m.container.querySelectorAll('.sacc-note')].map(n => n.textContent), [
        'Connectors from claude.ai belong to one account. Connect them once on each.',
        'Sessions you move between accounts in a terminal are counted for the first account.'
      ]);
      await done(m);
    }));

    tally(await test('names that cannot be kept: said, and every field and Add account are off', async () => {
      const m = await mount(accountsOf([A, B], { editable: false }));
      assert.ok(has(m, 'Accounts cannot be edited here.'));
      const all = [...m.container.querySelectorAll<HTMLInputElement>('input, select, .sacc-av')];
      assert.ok(all.length === 7 && all.every(e => e.disabled));
      assert.strictEqual((button(m.container, 'Add account') as HTMLButtonElement).disabled, true);
      await done(m);
    }));

    tally(await test('one account: that account and Add account, no default to choose and no notes', async () => {
      const m = await mount(accountsOf([A]));
      assert.strictEqual(rows(m).length, 1);
      assert.ok(button(m.container, 'Add account') !== null);
      assert.ok(m.container.querySelector('select') === null && m.container.querySelector('.sacc-note') === null);
      await done(m);
    }));
  } finally { await dom.restore(); }

  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}

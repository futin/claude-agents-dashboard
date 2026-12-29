/** Settings › Shared › Accounts mounted in a browser over a stubbed API: the default account, names, badges and colours, signing in, removing. */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { account, accountsOf } from '../accounts-fixture.js';
import { $, blur, click, installDom, json, keyDown, render, settle, test, typeInto, type Dom, type Mounted } from '../client-dom.js';
import { LONG_WRITE_TIMEOUT_MS, WRITE_TIMEOUT_MS } from '../../client/src/lib/postWrite.js';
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
  /** How often two seconds passing make the card read the accounts: 1 while it follows a sign-in, else 0. */
  const readsPerTick = async () => {
    const before = dom.calls.filter(c => c.url === '/api/accounts').length;
    await dom.tick(2_000);
    await settle();
    return dom.calls.filter(c => c.url === '/api/accounts').length - before;
  };
  const remove = (row: Element) => button(row, 'Remove');
  /** Remove the account of row `i`, which the server grants. */
  const removeIt = async (m: Mounted, i: number) => {
    post = url => { now = { ...now, accounts: now.accounts.filter(a => !url.endsWith(`/${a.accountUuid}/remove`)) }; return now; };
    await click(remove(rows(m)[i])!);
    await press(rows(m)[i], 'Remove account');
  };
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
      const emptied = account(4, { usageStatus: 'signed-out', usage: null });
      const m = await mount(accountsOf([A, B, OUT, emptied]));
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
      const m = await mount(accountsOf([account(1), B])); // read four minutes before this case, not before the suite was loaded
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

    tally(await test('the badge goes back to its default on its own, whatever the name is set to', async () => {
      const m = await mount(accountsOf([A, account(2, { badge: 'PX', badgeSet: true })]));
      const badge = field(rows(m)[1], 'Badge');
      post = () => { patch('acct-2', { badge: 'T2', badgeSet: false }); return now; };
      await typeInto(badge, '');
      await blur(badge);
      assert.deepStrictEqual(posts(), [['/api/accounts/acct-2', { badge: null }]]);
      assert.strictEqual(badge.value, 'T2');
      await done(m);
    }));

    tally(await test('what is typed while a save is out stays in the box', async () => {
      const m = await mount(accountsOf([A, B]));
      const name = field(rows(m)[0], 'Name');
      let land: () => void = () => {};
      post = (_u, b) => new Promise(r => { land = () => { patch('acct-1', b); r(now); }; });
      await typeInto(name, 'Work');
      await blur(name);
      await typeInto(name, 'Work laptop');
      await act(async () => { land(); });
      await settle();
      assert.strictEqual(name.value, 'Work laptop');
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
      const m = await mount(accountsOf([A, account(2, { usageStatus: 'token-expired' }), account(3, { usageStatus: 'signed-out' }), account(4, { signedIn: false, usageStatus: 'signed-out', usage: null, readAtMs: null })]));
      const [ok, expired, emptied, out] = rows(m);
      assert.ok(button(ok, 'Sign in') === null && button(ok, 'Sign in again') === null);
      assert.ok(button(expired, 'Sign in again') !== null && button(emptied, 'Sign in again') !== null);
      assert.ok(out.textContent!.includes('Not signed in here'));
      await press(expired, 'Sign in again');
      await press(out, 'Sign in');
      assert.deepStrictEqual(posts(), [['/api/accounts/sign-in', { accountUuid: 'acct-2' }], ['/api/accounts/sign-in', { accountUuid: 'acct-4' }]]);
      await done(m);
    }));

    tally(await test('with usage turned off nothing is known about a login: every row can be signed in again, and none promises limits', async () => {
      const off = (n: number, over: Partial<AccountInfo> = {}) => account(n, { usage: null, usageStatus: 'unavailable', readAtMs: null, ...over });
      const m = await mount(accountsOf([off(1), off(2, { signedIn: false })], { usageShown: false }));
      const [here, out] = rows(m);
      assert.strictEqual($(here, '.inf').textContent, 'TeamLimits are turned off');
      assert.ok(button(here, 'Sign in again') !== null && button(out, 'Sign in') !== null);
      await done(m);
      const cold = await mount(accountsOf([off(1), B]));
      assert.strictEqual($(rows(cold)[0], '.inf').textContent, 'TeamLimits not read yet');
      assert.ok(button(rows(cold)[0], 'Sign in again') === null, 'only not read yet');
      await done(cold);
    }));

    tally(await test('one sign-in at a time: a second click sends nothing, and the rows wait while one is open', async () => {
      const m = await mount(accountsOf([A, OUT]));
      let land: () => void = () => {};
      post = () => new Promise(r => { land = () => { now = { ...now, signIn: waiting(OUT.accountUuid) }; r(now); }; });
      const b = button(rows(m)[1], 'Sign in')!;
      await act(async () => { b.click(); b.click(); });
      await settle();
      assert.strictEqual(posts().length, 1);
      await act(async () => { land(); });
      await settle();
      assert.strictEqual(button(rows(m)[1], 'Sign in')!.disabled, true);
      assert.ok(m.container.querySelector('[role="alert"]') === null);
      await done(m);
    }));

    tally(await test('a sign-in that was refused can be tried again', async () => {
      const m = await mount(accountsOf([A, OUT]));
      post = () => json({ error: 'claude could not be started' }, 409);
      await press(rows(m)[1], 'Sign in');
      await press(rows(m)[1], 'Sign in');
      assert.strictEqual(posts().length, 2);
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
      assert.strictEqual(await readsPerTick(), 1);
      now = accountsOf([A, B, C], { signIn: { accountUuid: C.accountUuid, state: 'done', name: C.name } });
      assert.strictEqual(await readsPerTick(), 1);
      assert.strictEqual(await readsPerTick(), 0, 'the sign-in is over');
      assert.strictEqual(rows(m).length, 3);
      assert.ok(document.activeElement === field(rows(m)[2], 'Name'), 'the cursor is in the new name');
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

    tally(await test('signed in again: that row waits for the login to be read, for half a minute at most', async () => {
      const dead = account(2, { usageStatus: 'token-expired' });
      const read = { accountUuid: 'acct-2', state: 'done', name: dead.name } as const;
      const reading = { ...read, reading: true } as const;
      const m = await mount(accountsOf([A, dead, OUT], { signIn: waiting('acct-2') }));
      now = accountsOf([A, dead, OUT], { signIn: reading });
      await readsPerTick();
      assert.strictEqual(button(rows(m)[1], 'Sign in again')!.disabled, true, 'nothing to do yet');
      assert.strictEqual(button(rows(m)[2], 'Sign in')!.disabled, false, 'another account can');
      assert.strictEqual(await readsPerTick(), 1, 'still asking');
      now = { ...now, accounts: [A, account(2)] };
      await readsPerTick();
      assert.ok(button(rows(m)[1], 'Sign in again') === null);
      assert.strictEqual(await readsPerTick(), 0);
      await done(m);

      const still = await mount(accountsOf([A, dead], { signIn: waiting('acct-2') }));
      now = accountsOf([A, dead], { signIn: reading });
      for (let i = 0; i < 20; i++) await readsPerTick();
      assert.strictEqual(await readsPerTick(), 0, 'given up');
      assert.strictEqual(button(rows(still)[1], 'Sign in again')!.disabled, false);
      post = () => { now = { ...now, signIn: waiting('acct-2') }; return now; };
      await press(rows(still)[1], 'Sign in again');
      now = { ...now, signIn: reading };
      await readsPerTick();
      assert.strictEqual(button(rows(still)[1], 'Sign in again')!.disabled, true, 'the next sign-in is waited for as well');
      now = { ...now, signIn: read };
      await readsPerTick();
      assert.strictEqual(button(rows(still)[1], 'Sign in again')!.disabled, false, 'read, and it still does not work');
      assert.strictEqual(await readsPerTick(), 0);
      await done(still);

      const later = await mount(accountsOf([A, dead], { signIn: reading }));
      assert.strictEqual(button(rows(later)[1], 'Sign in again')!.disabled, true, 'also on a card opened meanwhile');
      now = accountsOf([A, account(2)], { signIn: read });
      assert.strictEqual(await readsPerTick(), 1);
      assert.ok(button(rows(later)[1], 'Sign in again') === null);
      await done(later);
    }));

    tally(await test('what went wrong with a click is not said any more once that sign-in is over', async () => {
      const m = await mount(accountsOf([A, OUT]));
      post = () => { now = { ...now, signIn: waiting(OUT.accountUuid) }; return json({ error: 'a sign-in is already open' }, 409); };
      await press(rows(m)[1], 'Sign in');
      assert.ok(m.container.querySelector('[role="alert"]') !== null);
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      await settle();
      assert.ok(m.container.querySelector('.steps') !== null, 'the open sign-in is seen');
      now = accountsOf([A, account(3)], { signIn: { accountUuid: OUT.accountUuid, state: 'done', name: OUT.name } });
      await dom.tick();
      await settle();
      assert.ok(m.container.querySelector('.steps') === null);
      assert.ok(m.container.querySelector('[role="alert"]') === null);
      await done(m);
    }));

    tally(await test('a tick leaves a slow answer alone, so it still lands', async () => {
      const m = await mount(accountsOf([A, B], { signIn: waiting('acct-2') }));
      const ended = accountsOf([A, B], { signIn: { accountUuid: null, state: 'unfinished', name: null } });
      const lands: (() => void)[] = [];
      dom.onFetch(url => (url === '/api/accounts' ? new Promise(r => { lands.push(() => r(ended)); }) : json({}, 404)));
      await dom.tick();
      await dom.tick();
      await act(async () => { lands[0](); });
      await settle();
      assert.strictEqual($(m.container, '.sacc-said').textContent, 'Sign-in was not finished.');
      await done(m);
    }));

    tally(await test('another account than the one asked for came back: both are named', async () => {
      const m = await mount(accountsOf([A, OUT], { signIn: waiting(OUT.accountUuid) }));
      now = accountsOf([A, OUT, account(4)], { signIn: { accountUuid: 'acct-4', state: 'other', name: 'Timify 4' } });
      await dom.tick();
      await settle();
      assert.strictEqual($(m.container, '.sacc-said').textContent, 'Timify 4 was signed in, not Timify 3. The browser may be signed in to that account.');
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

    tally(await test('Remove stands in the status of every account but the main one, and is off when nothing can be edited or a sign-in is open', async () => {
      const m = await mount(accountsOf([A, B, OUT]));
      const [a, b, out] = rows(m);
      assert.ok(button(a, 'Remove') === null);
      for (const [row, name] of [[b, 'Remove Personal'], [out, 'Remove Timify 3']] as const) {
        const rm = button($(row, '.inf'), 'Remove')!;
        assert.deepStrictEqual([rm.getAttribute('aria-label'), rm.disabled], [name, false]);
      }
      await done(m);
      for (const over of [{ editable: false }, { signIn: waiting() }]) {
        const off = await mount(accountsOf([A, B], over));
        assert.strictEqual(remove(rows(off)[1])!.disabled, true, JSON.stringify(over));
        await done(off);
      }
    }));

    tally(await test('the question says where new sessions go, only for the account they run on now', async () => {
      const tail = ` New sessions then run on ${A.name}.`;
      const text = async (i: number, over: Partial<AccountsResponse>) => {
        const m = await mount(accountsOf([A, B, OUT], over));
        await click(remove(rows(m)[i])!);
        const said = $(rows(m)[i], '.sacc-ask p').textContent!;
        await done(m);
        return said;
      };
      assert.ok((await text(1, { defaultAccountUuid: B.accountUuid })).endsWith(`To use it again, sign in again.${tail}`));
      assert.ok((await text(2, { defaultAccountUuid: OUT.accountUuid })).endsWith(`Its past sessions stay.${tail}`));
      assert.ok(!(await text(2, { defaultAccountUuid: B.accountUuid })).includes('New sessions'), 'another account is the default');
      assert.ok(!(await text(1, { defaultAccountUuid: B.accountUuid, mainAccountUuid: null })).includes('New sessions'), 'no main login to name');
      assert.ok(!(await text(1, { defaultAccountUuid: B.accountUuid, mainAccountUuid: undefined })).includes('New sessions'), 'a server from before the field');
    }));

    tally(await test('Remove asks in its row, with the cursor on Cancel; what it says depends on the machine and on the login', async () => {
      for (const [mac, place] of [[true, 'Mac'], [false, 'machine']] as const) {
        const m = await mount(accountsOf([A, B, OUT], { mac }));
        await click(remove(rows(m)[1])!);
        const ask = $(rows(m)[1], '.sacc-ask');
        assert.deepStrictEqual([ask.getAttribute('role'), ask.getAttribute('aria-label')], ['group', 'Remove Personal']);
        assert.strictEqual($(ask, 'p b').textContent, 'Remove Personal?');
        assert.strictEqual($(ask, 'p').textContent,
          `Remove Personal?Its login on this ${place} is signed out. Past sessions and usage stay. To use it again, sign in again.`);
        assert.deepStrictEqual([...ask.querySelectorAll('button')].map(b => [b.textContent, b.className]),
          [['Remove account', 'stop-go'], ['Cancel', 'stop-cancel']]);
        assert.ok(remove(rows(m)[1]) === null, 'the question stands in for the button');
        assert.ok(document.activeElement === button(ask, 'Cancel'));
        await click(remove(rows(m)[2])!);
        assert.strictEqual(m.container.querySelectorAll('.sacc-ask').length, 1, 'one question at a time');
        assert.strictEqual($(rows(m)[2], '.sacc-ask p').textContent, 'Remove Timify 3?It leaves this list. Its past sessions stay.');
        assert.ok(document.activeElement === button(rows(m)[2], 'Cancel'), 'the question that closed does not take the cursor back');
        await press(rows(m)[2], 'Cancel');
        await click(remove(rows(m)[2])!);
        await click(remove(rows(m)[1])!);
        assert.ok(document.activeElement === button(rows(m)[1], 'Cancel'), 'nor when it was cancelled once before');
        assert.deepStrictEqual(posts(), []);
        await done(m);
      }
    }));

    tally(await test('the question and the Add account steps are never open together, and a sign-in opened elsewhere closes the question', async () => {
      const m = await mount(accountsOf([A, B]));
      await press(m.container, 'Add account');
      await click(remove(rows(m)[1])!);
      assert.ok(m.container.querySelector('.steps') === null);
      await press(m.container, 'Add account');
      assert.ok(m.container.querySelector('.sacc-ask') === null && m.container.querySelector('.steps') !== null);
      await click(remove(rows(m)[1])!);
      now = { ...now, signIn: waiting() };
      await dom.tick();
      assert.ok(m.container.querySelector('.sacc-ask') === null);
      assert.strictEqual(remove(rows(m)[1])!.disabled, true);
      await done(m);
    }));

    tally(await test('Cancel and Escape close the question, send nothing and go back to Remove; Escape closes nothing else', async () => {
      const m = await mount(accountsOf([A, B]));
      const row = rows(m)[1];
      let heard = 0;
      const listen = () => { heard++; };
      window.addEventListener('keydown', listen);
      try {
        const closes = [
          () => press(row, 'Cancel'),
          () => keyDown(document.activeElement!, 'Escape'),
          () => keyDown($(row, '.sacc-ask'), 'Escape')
        ];
        for (const close of closes) {
          await click(remove(row)!);
          await close();
          assert.ok(row.querySelector('.sacc-ask') === null);
          assert.ok(document.activeElement === remove(row));
        }
        assert.strictEqual(heard, 0, 'an overlay listening on the window would close as well');
        await click(remove(row)!);
        await keyDown(field(rows(m)[0], 'Name'), 'Escape');
        assert.ok(row.querySelector('.sacc-ask') !== null, 'a key pressed elsewhere is not about the question');
        assert.strictEqual(heard, 1);
      } finally { window.removeEventListener('keydown', listen); }
      assert.deepStrictEqual(posts(), []);
      await done(m);
    }));

    tally(await test('Remove account sends once and waits for the answer; then the row is gone, it says so, and Add account has the cursor', async () => {
      const m = await mount(accountsOf([A, B, OUT]));
      let land: () => void = () => {};
      post = () => new Promise(r => { land = () => { now = { ...now, accounts: [A, OUT] }; r(now); }; });
      await click(remove(rows(m)[1])!);
      const ask = $(rows(m)[1], '.sacc-ask'), go = button(ask, 'Remove account')!;
      await act(async () => { go.click(); go.click(); });
      await settle();
      assert.deepStrictEqual(posts(), [['/api/accounts/acct-2/remove', {}]]);
      assert.deepStrictEqual([...ask.querySelectorAll('button')].map(b => [b.textContent, b.disabled]), [['Removing…', true], ['Cancel', true]]);
      assert.strictEqual(remove(rows(m)[2])!.disabled, true);
      await keyDown(ask, 'Escape');
      assert.ok(rows(m)[1].querySelector('.sacc-ask') !== null);
      assert.ok(m.container.querySelector('.sacc-said') === null);
      await act(async () => { land(); });
      await settle();
      assert.deepStrictEqual(rows(m).map(r => field(r, 'Name').value), ['Timify 1', 'Timify 3']);
      const said = $(m.container, '.sacc-said');
      assert.deepStrictEqual([said.getAttribute('role'), said.textContent], ['status', 'Personal was removed. Its past sessions keep their badge.']);
      assert.ok(document.activeElement === button(m.container, 'Add account'));
      assert.strictEqual(remove(rows(m)[1])!.disabled, false, 'the next one can be removed');
      await done(m);
    }));

    tally(await test('a removal may take minutes, as one sign-out per login folder does; any other write has the usual limit', async () => {
      const m = await mount(accountsOf([A, B]));
      const original = AbortSignal.timeout;
      const asked: number[] = [];
      try {
        await click(remove(rows(m)[1])!);
        AbortSignal.timeout = (ms: number) => { asked.push(ms); return original.call(AbortSignal, ms); };
        await press(rows(m)[1], 'Remove account');
        assert.deepStrictEqual(asked, [LONG_WRITE_TIMEOUT_MS]);
        const badge = field(rows(m)[0], 'Badge');
        await typeInto(badge, 'W');
        await blur(badge);
        assert.deepStrictEqual(asked, [LONG_WRITE_TIMEOUT_MS, WRITE_TIMEOUT_MS]);
      } finally { AbortSignal.timeout = original; }
      await done(m);
    }));

    tally(await test('the line about a removal replaces the one about a sign-in, and goes with the next thing done on the card', async () => {
      const next: [string, (m: Mounted) => Promise<void>][] = [
        ['Add account', m => press(m.container, 'Add account')],
        ['another question', m => click(remove(rows(m)[1])!)],
        ['another write', async m => { const badge = field(rows(m)[0], 'Badge'); await typeInto(badge, 'W'); await blur(badge); }]
      ];
      for (const [what, step] of next) {
        const m = await mount(accountsOf([A, B, OUT], { signIn: waiting() }));
        now = { ...now, signIn: { accountUuid: null, state: 'unfinished', name: null } };
        await dom.tick();
        assert.strictEqual($(m.container, '.sacc-said').textContent, 'Sign-in was not finished.');
        await removeIt(m, 1);
        assert.deepStrictEqual([...m.container.querySelectorAll('.sacc-said')].map(s => s.textContent),
          ['Personal was removed. Its past sessions keep their badge.']);
        post = () => now;
        await step(m);
        assert.ok(m.container.querySelector('.sacc-said') === null, what);
        await done(m);
      }
      const m = await mount(accountsOf([A, B]));
      await removeIt(m, 1);
      now = { ...now, signIn: waiting() };
      await dom.tick();
      now = { ...now, signIn: { accountUuid: null, state: 'unfinished', name: null } };
      await dom.tick();
      assert.deepStrictEqual([...m.container.querySelectorAll('.sacc-said')].map(s => s.textContent), ['Sign-in was not finished.'],
        'a later sign-in is the newer');
      await done(m);
    }));

    tally(await test('a refused removal closes the question, says why in the row and goes back to Remove; asking again takes the text away', async () => {
      const m = await mount(accountsOf([A, B]));
      const row = rows(m)[1];
      const refusals: [() => unknown, string][] = [
        [() => json({ error: '2 sessions are running on Personal. Stop them first, then remove it.' }, 409),
          '2 sessions are running on Personal. Stop them first, then remove it.'],
        [() => json({ error: 'bad token' }, 403), 'Accounts need the Answer token — set it under Settings › Local › Connection.'],
        [() => { throw new Error('offline'); }, 'Could not reach the server.']
      ];
      for (const [answer, text] of refusals) {
        post = answer;
        await click(remove(row)!);
        assert.ok(row.querySelector('.sacc-err') === null);
        await press(row, 'Remove account');
        assert.ok(row.querySelector('.sacc-ask') === null);
        assert.strictEqual($(row, '.sacc-err').textContent, text);
        assert.ok(document.activeElement === remove(row));
      }
      assert.ok(m.container.querySelector('.sacc-said') === null);
      await done(m);
    }));

    tally(await test('an answer leaves the cursor where the user has put it meanwhile, and one that comes after the card is gone does nothing', async () => {
      for (const ok of [true, false]) {
        const m = await mount(accountsOf([A, B]));
        let land: () => void = () => {};
        post = () => new Promise(r => { land = () => { if (ok) now = accountsOf([A]); r(ok ? now : json({ error: 'no' }, 409)); }; });
        await click(remove(rows(m)[1])!);
        await press(rows(m)[1], 'Remove account');
        const name = field(rows(m)[0], 'Name');
        await act(async () => { name.focus(); });
        await act(async () => { land(); });
        await settle();
        assert.ok(m.container.querySelector('.sacc-ask') === null);
        assert.ok(document.activeElement === name, `ok: ${ok}`);
        await done(m);

        const left = await mount(accountsOf([A, B]));
        post = () => new Promise(r => { land = () => r(ok ? accountsOf([A]) : json({ error: 'no' }, 409)); });
        await click(remove(rows(left)[1])!);
        await press(rows(left)[1], 'Remove account');
        await left.unmount();
        const other = document.createElement('input');
        document.body.appendChild(other);
        other.focus();
        await act(async () => { land(); });
        await settle();
        assert.ok(document.activeElement === other);
        other.remove();
        post = () => now;
      }
    }));

    tally(await test('an account that leaves the list with its question open takes it along: no error, and no question when it comes back', async () => {
      const m = await mount(accountsOf([A, B]));
      await click(remove(rows(m)[1])!);
      now = accountsOf([A]);
      await dom.tick();
      assert.strictEqual(rows(m).length, 1);
      assert.ok(m.container.querySelector('[role="alert"], .sacc-said') === null);
      now = accountsOf([A, B]);
      await dom.tick();
      assert.strictEqual(rows(m).length, 2);
      assert.ok(m.container.querySelector('.sacc-ask') === null);
      assert.strictEqual(remove(rows(m)[1])!.disabled, false);
      await done(m);
    }));

    tally(await test('a name with markup in it reads as typed, in the question and after', async () => {
      const m = await mount(accountsOf([A, account(2, { name: '<b>&"', nameSet: true })]));
      await click(remove(rows(m)[1])!);
      assert.strictEqual($(m.container, '.sacc-ask p b').textContent, 'Remove <b>&"?');
      await press(m.container, 'Cancel');
      await removeIt(m, 1);
      assert.strictEqual($(m.container, '.sacc-said').textContent, '<b>&" was removed. Its past sessions keep their badge.');
      await done(m);
    }));
  } finally { await dom.restore(); }

  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}

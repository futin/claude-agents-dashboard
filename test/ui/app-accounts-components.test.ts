/** `App` holds the one poll of `/api/accounts`. Each suite of a part mounts a provider of its own, and without one every part quietly draws nothing, so only
 * the whole app shows that the badges, the start panel, *Continue* and the Settings card have their accounts. */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { account, accountsOf, limits } from '../accounts-fixture.js';
import { installDom, json, render, settle, test, type Dom, type Mounted } from '../client-dom.js';
import { sessions as FIXTURE } from '../visual/fixtures/sessions.js';
import { settings as snapshot } from '../visual/fixtures/settings.js';

const A = account(1, { usage: limits(100, 40) });
const B = account(2, { name: 'Personal' });
const LIMITED = {
  ...structuredClone(FIXTURE.sessions[3]), surface: 'dashboard', accountUuid: A.accountUuid, apiError: { kind: 'rate_limit', resetsAtMs: null, text: '' }
};
const COPY = { ...structuredClone(FIXTURE.sessions[3]), id: 'copy-1', sessionName: 'The copy', surface: 'dashboard', accountUuid: B.accountUuid };

export async function run(): Promise<number> {
  console.log('\n=== the app and its accounts ===\n');
  const dom: Dom = installDom();
  dom.window.happyDOM.setViewport({ width: 1600, height: 1000 });
  const { App } = await import('../../client/src/App.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  let session: object = LIMITED;
  let listed = [A, B];
  const mount = (section: string, layout = 'board'): Promise<Mounted> => {
    localStorage.clear();
    localStorage.setItem('dashboard.layout', JSON.stringify(layout));
    localStorage.setItem('dashboard.section', JSON.stringify(section));
    localStorage.setItem('dashboard.settings', JSON.stringify({ settingsTab: 'shared' }));
    dom.onFetch(url => {
      const path = url.split('?')[0];
      if (path === '/api/accounts') return accountsOf(listed);
      if (path === '/api/account') return { profile: { name: 'ann', email: '', organization: '', plan: '', seat: '', extraUsage: false }, usageStatus: 'ok' };
      if (path === '/api/sessions') return { ...structuredClone(FIXTURE), sessions: [session, COPY] };
      if (path === '/api/spawn') return { surface: 'dashboard', sessionId: 'copy-1' };
      if (path === '/api/health') return { ok: true, available: true, enabled: false, remoteAnswer: false, persisted: true, origin: 'local', spawnAvailable: true };
      if (path === '/api/settings') return snapshot;
      if (path === '/api/configs') return { generatedAt: '', global: {}, projects: [] };
      return json({}, 404);
    });
    return render(h(App));
  };
  /** Lazy sections load from disk on first use, far slower than one `settle`. */
  const until = async (cond: () => boolean, what: string): Promise<void> => {
    for (let i = 0; i < 500 && !cond(); i++) await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    if (!cond()) throw new Error(`timed out waiting for ${what}`);
  };

  try {
    tally(await test('Sessions: a row carries its account and offers the other one', async () => {
      const m = await mount('sessions');
      await until(() => m.container.querySelector('.cont-go') !== null, 'the Continue button');
      assert.strictEqual(m.container.querySelector('.cont-go')!.textContent, 'Continue on Personal');
      assert.ok(m.container.querySelector('.s-body [aria-label="Account Timify 1"]') !== null, 'the badge');
      await m.unmount();
    }));

    tally(await test('the header: the switcher from two accounts on, the plain chip for one and where none has a login', async () => {
      const names = async (accounts: typeof listed): Promise<string | null> => {
        listed = accounts;
        const m = await mount('sessions');
        await until(() => m.container.querySelector('.acct') !== null, 'the chip');
        await settle();
        assert.strictEqual(m.container.querySelectorAll('.acct').length, 1);
        const name = m.container.querySelector('.acct .nm')!.textContent;
        await m.unmount();
        return name;
      };
      try {
        assert.strictEqual(await names([A, B]), 'All accounts');
        assert.strictEqual(await names([A]), 'ann');
        assert.strictEqual(await names([{ ...A, signedIn: false }, { ...B, signedIn: false }]), 'ann');
      } finally { listed = [A, B]; }
    }));

    for (const layout of ['list', 'tiles', 'split', 'triage']) {
      tally(await test(`Sessions, ${layout}: the offer is there as well`, async () => {
        const m = await mount('sessions', layout);
        await until(() => m.container.querySelector('.cont-go') !== null, 'the Continue button');
        await m.unmount();
      }));
    }

    tally(await test('the drawer of a session that can only be copied opens the chat of the copy', async () => {
      session = { ...LIMITED, surface: 'local', sessionName: 'The original' };
      const m = await mount('sessions');
      const button = (sel: string): HTMLButtonElement | null => document.querySelector<HTMLButtonElement>(sel);
      await until(() => button('.cont ~ .cbtn') !== null, 'the row');
      await act(async () => { button('.cont ~ .cbtn')!.click(); });
      await until(() => button('.chat .cont-go') !== null, 'the drawer and its button');
      assert.strictEqual(document.querySelector('.chat-title')!.textContent, 'The original');
      await act(async () => { button('.chat .cont-go')!.click(); });
      await until(() => document.querySelector('.chat-title')?.textContent === 'The copy', 'the chat of the copy');
      await m.unmount();
      session = LIMITED;
    }));

    tally(await test('Settings › Shared has the Accounts card', async () => {
      const m = await mount('settings');
      await until(() => m.container.querySelector('.sacc') !== null, 'the account rows');
      assert.strictEqual(m.container.querySelectorAll('.sacc').length, 2);
      await settle();
      await m.unmount();
    }));
  } finally { await dom.restore(); }

  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}

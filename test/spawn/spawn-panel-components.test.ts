/** `SpawnPanel` mounted in a browser: the project select fed by `/api/configs`, the request Launch sends from every control, the surface picker and the
 * toggles a desktop launch locks, the permission ceiling, the name check, the four exits and what holds them shut, the older-projects pin flow, and the
 * token prompt and error line a refused launch draws, the account field a machine with two accounts gets, and the saved model and effort it starts on. */
import assert from 'node:assert';

import { act, createElement as h, type ReactNode } from 'react';

import { $, click, installDom, json, keyDown, render, settle, test, typeInto, type Dom, type Mounted } from '../client-dom.js';
import { account, accountsOf, limits } from '../accounts-fixture.js';
import type { AccountsResponse, PermissionMode, ProjectRef, SpawnResponse } from '../../shared/types.js';

/** The fake recorder the mic drives: `stop()` flushes one chunk and fires `onstop`, as a real one does. */
class FakeRecorder {
  static isTypeSupported(): boolean { return false; }
  mimeType = '';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start(): void {}
  stop(): void { this.ondataavailable?.({ data: new Blob(['audio']) }); this.onstop?.(); }
}

const ref = (dirName: string, name: string): ProjectRef => ({ dirName, name, path: `/home/me/${name}`, lastActiveMs: 1 });
const PROJECTS = [ref('-a', 'alpha'), ref('-b', 'beta')];

interface Serve {
  projects?: ProjectRef[];
  older?: ProjectRef[];
  spawn?: (body: unknown) => unknown;
  pin?: (body: unknown) => unknown;
  accounts?: () => AccountsResponse;
}

export async function run(): Promise<number> {
  console.log('\n=== spawn panel component ===\n');
  const dom: Dom = installDom();
  Object.defineProperty(dom.window, 'isSecureContext', { configurable: true, value: true });
  const g = globalThis as Record<string, unknown>;
  const savedRecorder = Object.getOwnPropertyDescriptor(g, 'MediaRecorder');
  g.MediaRecorder = FakeRecorder;
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } });
  const { default: SpawnPanel } = await import('../../client/src/components/SpawnPanel.js');
  const { AccountsProvider } = await import('../../client/src/hooks/useAccounts.js');
  const { SettingsProvider } = await import('../../client/src/hooks/useSettings.js');
  const { resetTranscribeCache } = await import('../../client/src/hooks/useTranscribeAvailable.js');
  const { DESKTOP_HANDOVER_NOTE } = await import('../../client/src/lib/launchSurface.js');
  resetTranscribeCache();
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  let configReads = 0;
  function serve(o: Serve = {}): void {
    configReads = 0;
    dom.onFetch((url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      if (url === '/api/configs') { configReads++; return { generatedAt: '', global: {}, projects: o.projects ?? PROJECTS }; }
      if (url === '/api/pins' && init?.method === 'POST') return o.pin ? o.pin(body) : json({}, 500);
      if (url === '/api/pins') return { pinned: [], recent: [], older: o.older ?? [], home: '/home/me' };
      if (url === '/api/accounts' && o.accounts) return o.accounts();
      if (url === '/api/health') return { transcribe: true };
      if (url === '/api/spawn') return o.spawn ? o.spawn(body) : { surface: 'dashboard', sessionId: 'n1' };
      return json({}, 404);
    });
    dom.calls.length = 0;
  }

  type Props = Partial<Parameters<typeof SpawnPanel>[0]>;
  interface Panel { m: Mounted; closes: number[]; launched: SpawnResponse[] }
  async function mount(props: Props = {}, wrap: (panel: ReactNode) => ReactNode = panel => panel): Promise<Panel> {
    const closes: number[] = [];
    const launched: SpawnResponse[] = [];
    const m = await render(h(AccountsProvider, null, wrap(h(SpawnPanel, {
      onClose: () => closes.push(1), onLaunched: r => launched.push(r), spawnAvailable: true, ...props
    }))));
    return { m, closes, launched };
  }
  const prompt = (m: Mounted) => $<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback');
  const send = (m: Mounted) => $<HTMLButtonElement>(m.container, '.spawn-foot .qp-send');
  const selects = (m: Mounted) => [...m.container.querySelectorAll<HTMLSelectElement>('select')];
  const spawnBodies = () => dom.calls.filter(c => c.url === '/api/spawn').map(c => JSON.parse(String(c.init?.body)));
  async function pick(el: HTMLSelectElement, value: string): Promise<void> {
    await act(async () => { el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); });
    await settle();
  }
  // The back-button arm pushes on a macrotask (`browserHost().defer`), and a `history.back()` lands its popstate on one too.
  const macrotask = () => act(async () => { await new Promise(r => setTimeout(r, 20)); });
  const popstate = () => act(async () => { window.dispatchEvent(new Event('popstate')); });
  const toggle = (m: Mounted, group: string, label: 'Off' | 'On') =>
    [...$(m.container, `[aria-label="${group}"]`).querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;

  try {
    tally(await test('opens on the newest project with Launch off until a prompt is typed; dashboard-only hosts draw no surface picker', async () => {
      serve();
      const { m } = await mount();
      const [project, model, effort, perm] = selects(m);
      assert.deepStrictEqual([...project.options].map(o => o.textContent), ['alpha', 'beta']);
      assert.strictEqual(project.value, '-a');
      assert.deepStrictEqual([model.value, effort.value, perm.value], ['', '', 'auto']);
      assert.deepStrictEqual([...perm.options].map(o => o.value), ['plan', 'acceptEdits', 'auto']);
      assert.strictEqual($(m.container, '.spawn-head .qp-hint').textContent, 'spawns a headless session in the picked project');
      assert.ok(m.container.querySelector('.sp-surface') === null, 'no picker');
      assert.ok(m.container.querySelector('.sp-older') === null, 'no older projects offered');
      assert.strictEqual(perm.getAttribute('title'), "This host limits launches to 'auto' or below (SPAWN_MAX_PERMISSION).", 'none reads as auto');
      assert.strictEqual($(m.container, '.sp-note').textContent, 'host ceiling · auto or below (SPAWN_MAX_PERMISSION)');
      assert.strictEqual(send(m).disabled, true);
      await typeInto(prompt(m), '   ');
      assert.strictEqual(send(m).disabled, true, 'whitespace is no prompt');
      await typeInto(prompt(m), 'go');
      assert.strictEqual(send(m).disabled, false);
      assert.strictEqual($(m.container, '.sp-count').textContent, '2 / 4000');
      assert.strictEqual(toggle(m, 'Remote control', 'On').getAttribute('aria-pressed'), 'true', 'remote control defaults on');
      assert.strictEqual(toggle(m, 'Close when done', 'Off').getAttribute('aria-pressed'), 'true', 'close when done defaults off');
      await click(toggle(m, 'Remote control', 'Off'));
      await click(toggle(m, 'Close when done', 'On'));
      assert.strictEqual(toggle(m, 'Remote control', 'On').getAttribute('aria-pressed'), 'false');
      assert.strictEqual(toggle(m, 'Close when done', 'Off').getAttribute('aria-pressed'), 'false');
      await click(toggle(m, 'Remote control', 'On'));
      await click(toggle(m, 'Close when done', 'Off'));
      assert.strictEqual(toggle(m, 'Remote control', 'On').getAttribute('aria-pressed'), 'true', 'On turns it back on');
      assert.strictEqual(toggle(m, 'Close when done', 'Off').getAttribute('aria-pressed'), 'true', 'Off turns it back off');
      await m.unmount();
    }));

    tally(await test('the saved New sessions model and effort are preselected, and Launch sends them untouched', async () => {
      localStorage.setItem('dashboard.settings', JSON.stringify({ spawnDefaultModel: 'opus', spawnDefaultEffort: 'high' }));
      try {
        serve();
        const { m } = await mount({}, panel => h(SettingsProvider, null, panel));
        const [, model, effort] = selects(m);
        const shown = [model.value, effort.value];
        await typeInto(prompt(m), 'go');
        await click(send(m));
        const sent = spawnBodies().map(b => [b.model, b.effort]);
        await m.unmount();
        assert.deepStrictEqual(shown, ['opus', 'high'], 'the selects');
        assert.deepStrictEqual(sent, [['opus', 'high']], 'the one launch');
      } finally { localStorage.clear(); }
    }));

    tally(await test('the empty select says loading while /api/configs is out, then no recent projects; Launch stays off without a project', async () => {
      let answer: (v: unknown) => void = () => {};
      dom.onFetch(url => (url === '/api/configs' ? new Promise(r => { answer = r; }) : json({}, 404)));
      const { m } = await mount();
      assert.strictEqual(selects(m)[0].options[0].textContent, 'loading projects…');
      await act(async () => { answer({ generatedAt: '', global: {}, projects: [] }); });
      await settle();
      assert.strictEqual(selects(m)[0].options[0].textContent, 'no recent projects');
      await typeInto(prompt(m), 'go');
      assert.strictEqual(send(m).disabled, true);
      await m.unmount();
    }));

    tally(await test('Launch sends every control, trimmed, and hands the answer to onLaunched; everything locks while it is out', async () => {
      let answer: (v: unknown) => void = () => {};
      serve({ spawn: () => new Promise(r => { answer = r; }) });
      const { m, closes, launched } = await mount({ spawnMaxPermission: 'bypassPermissions' });
      const [project, model, effort, perm] = selects(m);
      assert.deepStrictEqual([...perm.options].map(o => o.value), ['plan', 'acceptEdits', 'auto', 'bypassPermissions']);
      assert.ok(m.container.querySelector('.sp-note') === null, 'no ceiling note at the top of the ladder');
      assert.strictEqual(perm.getAttribute('title'), null);
      await pick(project, '-b');
      await pick(model, 'opus');
      await pick(effort, 'high');
      await pick(perm, 'plan');
      await typeInto(prompt(m), '  do it ');
      await typeInto($<HTMLInputElement>(m.container, 'input.qp-other'), ' job-1 ');
      await click(toggle(m, 'Remote control', 'Off'));
      await click(toggle(m, 'Close when done', 'On'));
      assert.strictEqual(toggle(m, 'Remote control', 'Off').className, 'on');
      assert.strictEqual(toggle(m, 'Close when done', 'On').className, 'on');
      await click(send(m));

      assert.strictEqual(send(m).textContent, 'Launching…');
      assert.strictEqual(send(m).disabled, true);
      assert.ok(selects(m).every(s => s.disabled), 'selects locked');
      assert.strictEqual($<HTMLButtonElement>(m.container, '.chat-x').disabled, true);
      assert.strictEqual($<HTMLButtonElement>(m.container, '.qp-term').disabled, true);
      assert.strictEqual(toggle(m, 'Remote control', 'On').disabled, true);
      await keyDown(document.body, 'Escape');
      await click($(m.container, '.spawn-back'));
      assert.deepStrictEqual(closes, [], 'no exit while the launch is out');

      await act(async () => { answer({ surface: 'dashboard', sessionId: 'n9' }); });
      await settle();
      assert.deepStrictEqual(spawnBodies(), [{
        project: '-b', prompt: 'do it', name: 'job-1', model: 'opus', effort: 'high', permissionMode: 'plan', remoteControl: false, oneShot: true
      }]);
      assert.deepStrictEqual(launched, [{ surface: 'dashboard', sessionId: 'n9' }]);
      assert.strictEqual(send(m).textContent, 'Launch');
      await m.unmount();
    }));

    tally(await test('a refused launch shows the server text and calls nothing; a 403 draws the token prompt, the retry sends the saved token', async () => {
      let reply: unknown = json({ error: 'unknown project' }, 400);
      serve({ spawn: () => reply });
      const { m, launched } = await mount();
      await typeInto(prompt(m), 'go');
      await click(send(m));
      assert.strictEqual($(m.container, '.qp-note.sp-error').textContent, 'unknown project');
      assert.deepStrictEqual(launched, []);
      assert.ok(m.container.querySelector('.qp-token') === null);

      reply = json({ error: 'bad token' }, 403);
      await click(send(m));
      assert.ok(m.container.querySelector('.qp-note.sp-error') === null, 'a token refusal has no error line');
      await typeInto($<HTMLInputElement>(m.container, '.qp-token input.qp-other'), 'tok-9');
      await click($(m.container, '.qp-token button.qp-send'));
      reply = { surface: 'dashboard', sessionId: 'n2' };
      await click(send(m));
      const headers = dom.calls.filter(c => c.url === '/api/spawn').at(-1)?.init?.headers as Record<string, string>;
      assert.strictEqual(headers.Authorization, 'Bearer tok-9');
      assert.ok(m.container.querySelector('.qp-token') === null, 'a success drops the prompt');
      assert.deepStrictEqual(launched, [{ surface: 'dashboard', sessionId: 'n2' }]);
      await m.unmount();
      localStorage.clear();
    }));

    tally(await test('with Desktop offered and preferred: the picker opens on Desktop, locks both toggles and launches with surface desktop', async () => {
      serve({ spawn: () => ({ surface: 'desktop' }) });
      const { m, launched } = await mount({ desktopAvailable: true, launchSurfaceDefault: 'desktop' });
      const [dash, desk] = [...$(m.container, '.sp-surface').querySelectorAll<HTMLButtonElement>('button')];
      assert.deepStrictEqual([dash.className, desk.className, desk.getAttribute('aria-pressed')], ['', 'on', 'true']);
      assert.strictEqual($(m.container, '.spawn-head .qp-hint').textContent, 'runs here, then moves to the desktop app on this Mac');
      assert.ok([...m.container.querySelectorAll('.sp-note')].some(n => n.textContent === DESKTOP_HANDOVER_NOTE));
      assert.strictEqual(toggle(m, 'Remote control', 'Off').getAttribute('aria-pressed'), 'true', 'remote control reads off');
      assert.strictEqual(toggle(m, 'Close when done', 'On').getAttribute('aria-pressed'), 'true', 'close when done reads on');
      assert.ok([...m.container.querySelectorAll<HTMLButtonElement>('.sp-toggle button')].every(b => b.disabled), 'toggles locked');
      await typeInto(prompt(m), 'plan it');
      await click(send(m));
      assert.deepStrictEqual(spawnBodies(), [
        { project: '-a', prompt: 'plan it', permissionMode: 'auto', remoteControl: false, surface: 'desktop', oneShot: true }
      ]);
      assert.deepStrictEqual(launched, [{ surface: 'desktop' }]);
      await m.unmount();
    }));

    tally(await test('flipping the surface clears a shown error and gives the toggles back', async () => {
      serve({ spawn: () => json({ error: 'spawn unavailable' }, 503) });
      const { m } = await mount({ desktopAvailable: true });
      const [dash, desk] = [...$(m.container, '.sp-surface').querySelectorAll<HTMLButtonElement>('button')];
      assert.strictEqual(dash.className, 'on', 'dashboard first without a preference');
      await typeInto(prompt(m), 'go');
      await click(send(m));
      assert.strictEqual($(m.container, '.qp-note.sp-error').textContent, 'spawn unavailable');
      await click(desk);
      assert.ok(m.container.querySelector('.qp-note.sp-error') === null, 'Desktop cleared it');
      assert.strictEqual(toggle(m, 'Remote control', 'On').disabled, true);
      await click(send(m));
      assert.ok(m.container.querySelector('.qp-note.sp-error'));
      await click(dash);
      assert.ok(m.container.querySelector('.qp-note.sp-error') === null, 'Dashboard cleared it');
      assert.strictEqual(toggle(m, 'Remote control', 'On').disabled, false);
      assert.strictEqual(toggle(m, 'Remote control', 'On').className, 'on', 'the untouched toggle reads its own state again');
      await m.unmount();
    }));

    tally(await test('a plan ceiling offers only plan, titles the select and notes the ceiling; a picked mode above a lowered ceiling falls back', async () => {
      serve();
      const { m } = await mount({ spawnMaxPermission: 'acceptEdits' as PermissionMode });
      const perm = selects(m)[3];
      assert.deepStrictEqual([...perm.options].map(o => o.value), ['plan', 'acceptEdits']);
      assert.strictEqual(perm.value, 'acceptEdits', 'the ceiling itself when auto is not allowed');
      assert.strictEqual(perm.getAttribute('title'), "This host limits launches to 'accept edits' or below (SPAWN_MAX_PERMISSION).");
      assert.strictEqual($(m.container, '.sp-note').textContent, 'host ceiling · accept edits or below (SPAWN_MAX_PERMISSION)');
      await pick(perm, 'acceptEdits');
      await m.rerender(h(SpawnPanel, { onClose: () => {}, onLaunched: () => {}, spawnAvailable: true, spawnMaxPermission: 'plan' }));
      assert.deepStrictEqual([...selects(m)[3].options].map(o => o.value), ['plan']);
      assert.strictEqual(selects(m)[3].value, 'plan');
      await typeInto(prompt(m), 'go');
      await click(send(m));
      assert.strictEqual(spawnBodies().at(-1)?.permissionMode, 'plan', 'the launch carries the fallback, not the mode picked above the ceiling');
      await m.unmount();
    }));

    tally(await test('a name the server would drop is flagged and blocks Launch; clearing it lets Launch back', async () => {
      serve();
      const { m } = await mount();
      await typeInto(prompt(m), 'go');
      const name = $<HTMLInputElement>(m.container, 'input.qp-other');
      assert.strictEqual(name.getAttribute('aria-invalid'), 'false');
      await typeInto(name, '-bad');
      assert.strictEqual(name.getAttribute('aria-invalid'), 'true');
      assert.strictEqual($(m.container, '.sp-note.sp-error').textContent, 'Letters, digits, spaces and . _ - only, starting with a letter or digit.');
      assert.strictEqual(send(m).disabled, true);
      await typeInto(name, '');
      assert.ok(m.container.querySelector('.sp-note.sp-error') === null);
      assert.strictEqual(send(m).disabled, false);
      await m.unmount();
    }));

    tally(await test('✕ and Cancel close even over a typed prompt; the scrim and Escape close only an empty form; a click inside never closes', async () => {
      serve();
      const { m, closes } = await mount();
      await click($(m.container, '.spawn'));
      await keyDown(document.body, 'Enter');
      assert.deepStrictEqual(closes, [], 'inside click and other keys do nothing');
      await click($(m.container, '.spawn-back'));
      assert.deepStrictEqual(closes, [1], 'scrim');
      await keyDown(document.body, 'Escape');
      assert.deepStrictEqual(closes, [1, 1], 'Escape');
      await typeInto(prompt(m), 'keep me');
      await click($(m.container, '.spawn-back'));
      await keyDown(document.body, 'Escape');
      assert.strictEqual(closes.length, 2, 'a typed prompt holds the stray exits');
      await typeInto($<HTMLInputElement>(m.container, 'input.qp-other'), 'n');
      await typeInto(prompt(m), '');
      await click($(m.container, '.spawn-back'));
      assert.strictEqual(closes.length, 3, 'the name field alone does not hold them');
      await typeInto(prompt(m), 'keep me');
      await click($(m.container, '.chat-x'));
      await click($(m.container, '.spawn-foot .qp-term'));
      assert.strictEqual(closes.length, 5, '✕ and Cancel');
      await m.unmount();
    }));

    tally(await test('Back closes an empty form; over a typed prompt it is refused and re-armed, so the next Back still closes', async () => {
      serve();
      const { m, closes } = await mount();
      await macrotask();
      await typeInto(prompt(m), 'keep me');
      await popstate();
      assert.deepStrictEqual(closes, [], 'refused');
      await typeInto(prompt(m), '');
      await macrotask();
      await popstate();
      assert.deepStrictEqual(closes, [1], 'the re-armed entry closed it');
      await m.unmount();
      await macrotask();
    }));

    tally(await test('older projects: the disclosure counts them, opens the picker, and a pin re-reads the index and selects the pinned project', async () => {
      const old = ref('-o', 'oldie');
      serve({ older: [old], pin: () => json({ error: 'nope' }, 400) });
      const { m } = await mount();
      await pick(selects(m)[0], '-b');
      const more = $<HTMLButtonElement>(m.container, '.sp-more');
      assert.strictEqual(more.textContent, 'Not listed? Show older projects · 1');
      assert.strictEqual(more.getAttribute('aria-expanded'), 'false');
      await click(more);
      assert.strictEqual(more.textContent, 'Hide older projects');
      assert.ok(m.container.querySelector('.pin-pick'));
      assert.ok(m.container.querySelector('.sp-older .sp-note'));
      await click(more);
      assert.ok(m.container.querySelector('.pin-pick') === null, 'hides again');
      await click(more);

      const reads = configReads;
      await click($(m.container, '.pin-pick .qp-term'));
      assert.ok(m.container.querySelector('.pin-pick'), 'a refused pin keeps the picker open');
      assert.strictEqual(configReads, reads, 'and re-reads nothing');

      // The pinned project lands last, so only the pin's own select can put it in the box over the earlier pick.
      const pinned = [{ dirName: '-o', name: 'oldie', path: '/home/me/oldie', lastActiveMs: 1, listed: true }];
      serve({ projects: [...PROJECTS, old], older: [], pin: () => ({ pinned, recent: [], older: [], home: '/home/me' }) });
      await click($(m.container, '.pin-pick .qp-term'));
      assert.strictEqual(configReads, 1, 'the index was read again');
      assert.strictEqual(selects(m)[0].value, '-o');
      assert.ok(m.container.querySelector('.sp-older') === null, 'nothing older left to offer');
      await m.unmount();
    }));

    tally(await test('a pin that stands but is not on disk selects the project, closes the picker and shows the note until another project is picked (#1012)', async () => {
      const old = ref('-o', 'oldie');
      const NOTE = "Couldn't be written to disk";
      const pinned = [{ dirName: '-o', name: 'oldie', path: '/home/me/oldie', lastActiveMs: 1, listed: true }];
      serve({ projects: [...PROJECTS, old], older: [old], pin: () => ({ pinned, recent: [], older: [], home: '/home/me', persisted: false }) });
      const { m } = await mount();
      await click($(m.container, '.sp-more'));
      assert.ok(!m.container.textContent?.includes(NOTE));
      await click($(m.container, '.pin-pick .qp-term'));
      assert.strictEqual(selects(m)[0].value, '-o');
      assert.strictEqual(configReads, 2, 'the index was read again');
      assert.ok(m.container.querySelector('.pin-pick') === null, 'the picker is closed');
      assert.ok(m.container.textContent?.includes(NOTE), 'the note is shown');
      await pick(selects(m)[0], '-a');
      assert.ok(!m.container.textContent?.includes(NOTE), 'gone with the pick');
      await m.unmount();
    }));

    const labels = (m: Mounted) => [...m.container.querySelectorAll('.spawn-body .sp-label')].map(l => l.textContent);
    const accountField = (m: Mounted) => [...m.container.querySelectorAll<HTMLElement>('.sp-field')].find(x => x.querySelector('.sp-label')?.textContent === 'account');
    const accountSelect = (m: Mounted) => $<HTMLSelectElement>(accountField(m)!, '.sp-select select');
    const A = account(1, { usage: limits(42, 41) });
    const B = account(2, { usage: null, readAtMs: null });

    tally(await test('fewer than two known accounts: no account field, and the request names none', async () => {
      for (const list of [[], [A]]) {
        serve({ accounts: () => accountsOf(list) });
        const { m } = await mount();
        assert.deepStrictEqual(labels(m), ['project', 'prompt', 'name', 'model', 'effort', 'permission']);
        await typeInto(prompt(m), 'go');
        await click(send(m));
        assert.ok(!('account' in spawnBodies()[0]), 'no account in the request');
        await m.unmount();
      }
    }));

    tally(await test('two accounts: a dropdown between open in and project, the default selected, each with its limits; the pick is sent', async () => {
      serve({ accounts: () => accountsOf([A, B]) });
      const { m } = await mount({ desktopAvailable: true });
      assert.deepStrictEqual(labels(m), ['open in', 'account', 'project', 'prompt', 'name', 'model', 'effort', 'permission']);
      const sel = accountSelect(m);
      assert.deepStrictEqual([...sel.options].map(o => o.textContent), ['Timify 1 · 5h 42% · week 41%', 'Timify 2 · limits unknown']);
      assert.strictEqual(sel.value, 'acct-1');
      assert.ok(accountField(m)!.querySelector('.sp-note') === null, 'no note on a dashboard launch');
      await typeInto(prompt(m), 'go');
      await click(send(m));
      await pick(sel, 'acct-2');
      await click(send(m));
      assert.deepStrictEqual(spawnBodies().map(b => b.account), ['acct-1', 'acct-2']);
      await m.unmount();
    }));

    tally(await test('a default that is not the first account is the one selected; a reading past its reset time counts as 0%', async () => {
      const past = Date.now() - 60_000;
      serve({ accounts: () => accountsOf([A, account(2, { usage: limits(100, 80, { fiveHourResetMs: past }) })], { defaultAccountUuid: 'acct-2' }) });
      const { m } = await mount();
      assert.strictEqual(accountSelect(m).value, 'acct-2');
      assert.strictEqual(accountSelect(m).selectedOptions[0].textContent, 'Timify 2 · 5h 0% · week 80%');
      await m.unmount();
    }));

    tally(await test('accounts listed but none signed in on this machine: no field, and Launch names no account', async () => {
      serve({ accounts: () => accountsOf([account(1, { signedIn: false, usage: null }), account(2, { signedIn: false, usage: null })]) });
      const { m } = await mount();
      assert.ok(!m.container.textContent!.includes('is not signed in'));
      await typeInto(prompt(m), 'go');
      await click(send(m));
      assert.deepStrictEqual(spawnBodies().map(b => 'account' in b), [false]);
      await m.unmount();
    }));

    tally(await test('accounts without a login are not listed: only the default signed in leaves one option', async () => {
      for (const gone of [account(2, { signedIn: false, usage: null }), account(2, { usageStatus: 'signed-out', usage: null })]) {
        serve({ accounts: () => accountsOf([A, gone]) });
        const { m } = await mount();
        assert.deepStrictEqual([...accountSelect(m).options].map(o => o.value), ['acct-1']);
        await m.unmount();
      }
    }));

    tally(await test('the default signed out: nothing is preselected and Launch waits for a pick', async () => {
      serve({ accounts: () => accountsOf([account(1, { signedIn: false, usage: null }), B]) });
      const { m } = await mount();
      const sel = accountSelect(m);
      assert.deepStrictEqual([...sel.options].map(o => [o.value, o.textContent]), [['', 'Timify 1 is not signed in'], ['acct-2', 'Timify 2 · limits unknown']]);
      assert.strictEqual(sel.value, '');
      await typeInto(prompt(m), 'go');
      assert.strictEqual(send(m).disabled, true);
      await pick(sel, 'acct-2');
      assert.strictEqual(send(m).disabled, false);
      assert.deepStrictEqual([...accountSelect(m).options].map(o => o.value), ['acct-2']);
      await m.unmount();
    }));

    tally(await test('a picked account that signs out while the panel is open is not swapped for the default', async () => {
      let list = [A, B];
      serve({ accounts: () => accountsOf(list) });
      const { m } = await mount();
      await typeInto(prompt(m), 'go');
      await pick(accountSelect(m), 'acct-2');
      list = [A, account(2, { signedIn: false, usage: null })];
      await dom.tick();
      assert.strictEqual(accountSelect(m).value, '');
      assert.strictEqual(accountSelect(m).options[0].textContent, 'Timify 2 is not signed in');
      assert.strictEqual(send(m).disabled, true);
      await m.unmount();
    }));

    tally(await test('Desktop: a note under the account says later turns follow the Claude window', async () => {
      serve({ accounts: () => accountsOf([A, B]) });
      const { m } = await mount({ desktopAvailable: true });
      await click([...m.container.querySelectorAll('.sp-surface button')].find(b => b.textContent === 'Desktop')!);
      assert.strictEqual($(accountField(m)!, '.sp-note').textContent, 'Later turns use the account of the Claude window that opens it.');
      await typeInto(prompt(m), 'go');
      await click(send(m));
      assert.deepStrictEqual([spawnBodies()[0].surface, spawnBodies()[0].account], ['desktop', 'acct-1']);
      await m.unmount();
    }));

    tally(await test('the dropdown locks while a launch is out; a refusal shows the server text, and another pick clears it', async () => {
      let answer: (v: unknown) => void = () => {};
      serve({ accounts: () => accountsOf([A, B]), spawn: () => new Promise(r => { answer = r; }) });
      const { m } = await mount();
      await typeInto(prompt(m), 'go');
      await click(send(m));
      assert.strictEqual(accountSelect(m).disabled, true);
      await act(async () => { answer(json({ error: 'account folder holds another account' }, 409)); });
      await settle();
      assert.strictEqual(accountSelect(m).disabled, false);
      assert.strictEqual($(m.container, '.qp-note.sp-error').textContent, 'account folder holds another account');
      await pick(accountSelect(m), 'acct-2');
      assert.ok(m.container.querySelector('.qp-note.sp-error') === null, 'a stale refusal is gone');
      await m.unmount();
    }));

    tally(await test('a dictated take is appended to the prompt', async () => {
      serve();
      const { m } = await mount();
      await typeInto(prompt(m), 'first');
      dom.onFetch(url => (url === '/api/transcribe' ? { text: 'second' } : json({}, 404)));
      const mic = $<HTMLButtonElement>(m.container, '.spawn-foot .qp-mic');
      await click(mic);
      await click(mic);
      assert.strictEqual(prompt(m).value, 'first second');
      await m.unmount();
    }));

    tally(await test('a live take holds the scrim, Escape and Back over a blank prompt; one that ends with no text lets go; ✕ and Cancel close', async () => {
      resetTranscribeCache();
      serve();
      const { m, closes } = await mount();
      await macrotask();
      let answer!: (v: unknown) => void;
      dom.onFetch(url => (url === '/api/transcribe' ? new Promise(r => { answer = r; }) : json({}, 404)));
      const mic = () => $<HTMLButtonElement>(m.container, '.spawn-foot .qp-mic');
      const stray = async () => {
        await click($(m.container, '.spawn-back'));
        await keyDown(document.body, 'Escape');
        await popstate();
        await macrotask();
      };
      const take = async (reply: unknown) => {
        const before = closes.length;
        await click(mic());
        assert.strictEqual(mic().className, 'qp-mic rec');
        await stray();
        assert.strictEqual(closes.length, before, 'recording');
        await click(mic());
        assert.strictEqual(mic().textContent, '…');
        await stray();
        assert.strictEqual(closes.length, before, 'transcribing');
        answer(reply);
        await settle();
      };
      for (const reply of [{ text: '' }, json({ error: 'busy' }, 500)]) {
        await take(reply);
        const before = closes.length;
        await keyDown(document.body, 'Escape');
        assert.strictEqual(closes.length, before + 1, 'ended with no text');
      }
      await take({ text: 'spoken' });
      assert.strictEqual(prompt(m).value, 'spoken');
      await typeInto(prompt(m), '');
      await click(mic());
      const before = closes.length;
      await click($(m.container, '.chat-x'));
      await click($(m.container, '.spawn-foot .qp-term'));
      assert.strictEqual(closes.length, before + 2, '✕ and Cancel');
      await m.unmount();
      await macrotask();
    }));

    tally(await test('Cancel during a take, which closes the form, stops the microphone and uploads nothing', async () => {
      resetTranscribeCache();
      serve();
      const devices = navigator.mediaDevices;
      let stopped = 0;
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [{ stop() { stopped++; } }] }) } });
      try {
        const { m, closes } = await mount();
        await macrotask();
        await click($(m.container, '.spawn-foot .qp-mic'));
        assert.strictEqual($(m.container, '.spawn-foot .qp-mic').className, 'qp-mic rec');
        await click($(m.container, '.spawn-foot .qp-term'));
        assert.strictEqual(closes.length, 1);
        await m.unmount(); // what the owner does on `onClose`
        assert.strictEqual(stopped, 1);
        assert.ok(!dom.calls.some(c => c.url === '/api/transcribe'));
        await macrotask();
      } finally {
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: devices });
      }
    }));
  } finally {
    if (savedRecorder) Object.defineProperty(g, 'MediaRecorder', savedRecorder);
    else delete g.MediaRecorder;
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

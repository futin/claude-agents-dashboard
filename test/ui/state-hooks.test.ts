/** The client's own state hooks (`useDraft`, `useAnswerToken`, `usePersistedState`, `SettingsProvider` + `useSettings`, `useOpenFolder`) mounted in a
 * browser: what they read from and write to localStorage, what another tab's write does, a reset, and the Open folder key's request and notes. */
import assert from 'node:assert';

import { act, createElement, type ChangeEvent, type ReactNode } from 'react';

import { installDom, json, renderHook, test, type Dom } from '../client-dom.js';

const change = (value: string) => ({ target: { value } }) as unknown as ChangeEvent<HTMLInputElement>;

export async function run(): Promise<number> {
  console.log('\n=== client state hooks ===\n');
  const dom: Dom = installDom();
  const { useDraft } = await import('../../client/src/hooks/useDraft.js');
  const { useAnswerToken } = await import('../../client/src/hooks/useAnswerToken.js');
  const { usePersistedState } = await import('../../client/src/hooks/usePersistedState.js');
  const { SettingsProvider, useSettings, OWNED_KEYS } = await import('../../client/src/hooks/useSettings.js');
  const { useOpenFolder } = await import('../../client/src/hooks/useOpenFolder.js');
  const { DEFAULT_SETTINGS } = await import('../../client/src/lib/settings.js');
  const { answerTokenStore } = await import('../../client/src/lib/answerToken.js');
  const { resetPersisted } = await import('../../client/src/lib/persistedReset.js');
  const { READ_ONLY_TEXT, needsTokenText } = await import('../../client/src/lib/writeRefusal.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const storageEvent = (key: string, newValue: string) =>
    dom.window.dispatchEvent(new dom.window.StorageEvent('storage', { key, newValue }));

  tally(await test('useDraft: shows the value until typed into; an accepted draft commits, a rejected one stays a draft; blur drops the draft', async () => {
    const commits: string[] = [];
    const r = await renderHook((v: string) => useDraft<HTMLInputElement>(v, s => commits.push(s), s => /^\d+$/.test(s)), '5');
    assert.strictEqual(r.result.current.value, '5');
    await act(async () => { r.result.current.onChange(change('12')); });
    assert.strictEqual(r.result.current.value, '12');
    assert.deepStrictEqual(commits, ['12']);
    await act(async () => { r.result.current.onChange(change('1x')); });
    assert.strictEqual(r.result.current.value, '1x');
    assert.deepStrictEqual(commits, ['12'], 'a draft the accept test refuses is not committed');
    await act(async () => { r.result.current.onBlur(); });
    assert.strictEqual(r.result.current.value, '5', 'blur shows the committed value again');
    await r.unmount();
  }));

  tally(await test('useDraft: with no accept test every keystroke commits', async () => {
    const commits: string[] = [];
    const r = await renderHook(() => useDraft<HTMLInputElement>('', s => commits.push(s)), undefined);
    await act(async () => { r.result.current.onChange(change('a')); });
    assert.deepStrictEqual(commits, ['a']);
    await r.unmount();
  }));

  tally(await test('useAnswerToken: reads the store, set() updates every holder and localStorage', async () => {
    answerTokenStore.set('');
    const a = await renderHook(() => useAnswerToken(), undefined);
    const b = await renderHook(() => useAnswerToken(), undefined);
    assert.strictEqual(a.result.current[0], '');
    await act(async () => { a.result.current[1]('secret'); });
    assert.strictEqual(b.result.current[0], 'secret');
    assert.strictEqual(localStorage.getItem('dashboard.answerToken'), '"secret"');
    await act(async () => { a.result.current[1](''); });
    await a.unmount();
    await b.unmount();
  }));

  tally(await test('usePersistedState: starts from storage merged over the fallback, writes every change, and drops to the fallback on reset', async () => {
    localStorage.setItem('t.obj', JSON.stringify({ a: 2 }));
    const r = await renderHook(() => usePersistedState('t.obj', { a: 1, b: 1 }), undefined);
    assert.deepStrictEqual(r.result.current[0], { a: 2, b: 1 });
    await act(async () => { r.result.current[1]({ a: 3, b: 4 }); });
    assert.strictEqual(localStorage.getItem('t.obj'), JSON.stringify({ a: 3, b: 4 }));
    await act(async () => { resetPersisted(['t.obj']); });
    assert.deepStrictEqual(r.result.current[0], { a: 1, b: 1 });
    await r.unmount();
  }));

  tally(await test('usePersistedState: another tab’s write is adopted; this tab’s own echo and other keys are not', async () => {
    localStorage.removeItem('t.n');
    const r = await renderHook(() => usePersistedState('t.n', 0), undefined);
    const renders = r.renders();
    await act(async () => { storageEvent('other.key', '9'); });
    assert.strictEqual(r.renders(), renders);
    await act(async () => { r.result.current[1](4); });
    await act(async () => { storageEvent('t.n', '4'); });
    assert.strictEqual(r.result.current[0], 4);
    localStorage.setItem('t.n', '7');
    await act(async () => { storageEvent('t.n', '7'); });
    assert.strictEqual(r.result.current[0], 7);
    assert.strictEqual(localStorage.getItem('t.n'), '7', 'an adopted value is not written back');
    await r.unmount();
  }));

  tally(await test('useSettings: outside the provider it is the defaults and its setters do nothing', async () => {
    const r = await renderHook(() => useSettings(), undefined);
    assert.deepStrictEqual(r.result.current.settings, DEFAULT_SETTINGS);
    r.result.current.update({ maxSessions: 9 });
    r.result.current.reset();
    await r.unmount();
  }));

  tally(await test('SettingsProvider: clamps what it reads, update() clamps and stores, the html element carries theme/density/width/font scale', async () => {
    localStorage.setItem('dashboard.settings', JSON.stringify({ maxSessions: 999, fontScale: 125 }));
    const wrap = (children: ReactNode) => createElement(SettingsProvider, null, children);
    const r = await renderHook(() => useSettings(), undefined, wrap);
    assert.strictEqual(r.result.current.settings.maxSessions, 50);
    const root = document.documentElement;
    assert.strictEqual(root.dataset.theme, DEFAULT_SETTINGS.theme);
    assert.strictEqual(root.dataset.density, DEFAULT_SETTINGS.density);
    assert.strictEqual(root.dataset.width, DEFAULT_SETTINGS.contentWidth);
    assert.strictEqual(root.style.getPropertyValue('--font-scale'), '1.25');

    await act(async () => { r.result.current.update({ maxSessions: 0, density: 'compact' }); });
    assert.strictEqual(r.result.current.settings.maxSessions, 1);
    assert.strictEqual(root.dataset.density, 'compact');
    assert.strictEqual(JSON.parse(localStorage.getItem('dashboard.settings')!).maxSessions, 1);
    await r.unmount();
  }));

  tally(await test('SettingsProvider: reset() restores the defaults and clears every key it owns', async () => {
    for (const k of OWNED_KEYS) localStorage.setItem(k, '"x"');
    const wrap = (children: ReactNode) => createElement(SettingsProvider, null, children);
    const r = await renderHook(() => useSettings(), undefined, wrap);
    await act(async () => { r.result.current.update({ maxSessions: 20 }); });
    await act(async () => { r.result.current.reset(); });
    assert.deepStrictEqual(r.result.current.settings, DEFAULT_SETTINGS);
    for (const k of OWNED_KEYS) assert.strictEqual(localStorage.getItem(k), null, k);
    await r.unmount();
  }));

  tally(await test('useOpenFolder: posts the path with the token; 200 leaves no note; 403/501/500 each leave their note', async () => {
    answerTokenStore.set('tok');
    let reply: () => Response = () => json({ ok: true });
    dom.onFetch(() => reply());
    const r = await renderHook(() => useOpenFolder(), undefined);
    const press = async () => { await act(async () => { r.result.current.open('/a b'); }); await act(async () => { await new Promise(res => setImmediate(res)); }); };

    await press();
    const call = dom.calls.at(-1)!;
    assert.strictEqual(call.url, '/api/open-folder');
    assert.strictEqual(call.init?.body, JSON.stringify({ path: '/a b' }));
    assert.strictEqual((call.init?.headers as Record<string, string>).Authorization, 'Bearer tok');
    assert.deepStrictEqual({ pending: r.result.current.pending, note: r.result.current.note }, { pending: false, note: null });

    reply = () => json({ error: 'bad token' }, 403);
    await press();
    assert.strictEqual(r.result.current.note, needsTokenText('Open folder'));
    reply = () => json({ error: 'read-only from this network' }, 403);
    await press();
    assert.strictEqual(r.result.current.note, READ_ONLY_TEXT);
    reply = () => json({}, 501);
    await press();
    assert.match(r.result.current.note ?? '', /macOS/);
    reply = () => json({}, 500);
    await press();
    assert.strictEqual(r.result.current.note, "Couldn't open the folder.");
    await r.unmount();
    answerTokenStore.set('');
  }));

  tally(await test('useOpenFolder: a second press while one is out sends nothing', async () => {
    let release: (v: unknown) => void = () => {};
    dom.onFetch(() => new Promise(res => { release = res; }));
    const r = await renderHook(() => useOpenFolder(), undefined);
    await act(async () => { r.result.current.open('/x'); });
    assert.strictEqual(r.result.current.pending, true);
    const before = dom.calls.length;
    await act(async () => { r.result.current.open('/x'); });
    assert.strictEqual(dom.calls.length, before);
    release(json({ ok: true }));
    await act(async () => { await new Promise(res => setImmediate(res)); });
    await act(async () => { await new Promise(res => setImmediate(res)); });
    assert.strictEqual(r.result.current.pending, false);
    await r.unmount();
  }));

  localStorage.clear();
  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

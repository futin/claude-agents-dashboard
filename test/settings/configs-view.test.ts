/**
 * `ConfigsView` rendered in a browser with `/api/configs` stubbed: the open item is persisted under `configs.item`, so a reload reopens its file column,
 * and a stored key the scope no longer holds opens nothing (#750). On a narrow window only a pick scrolls the page to that column: not a return to the
 * section, and not a pick another tab made (#1045).
 */
import assert from 'node:assert';

import { act, createElement } from 'react';

import { $, click, installDom, json, render, settle, test, type Dom } from '../client-dom.js';

const SKILL = { name: 'demo', description: 'a demo skill', path: '/home/u/.claude/skills/demo/SKILL.md', source: 'user' };
const scope = { scope: 'global', root: '/home/u/.claude', skills: [SKILL], agents: [], commands: [], rules: [], hooks: [], memory: [], settings: [],
  plugins: [], mcpServers: [] };
const index = { generatedAt: 'now', global: scope, projects: [] };

export async function run(): Promise<number> {
  console.log('\n=== configs view ===\n');
  const dom: Dom = installDom();
  const { ConfigsScopeProvider } = await import('../../client/src/hooks/useConfigsScope.js');
  const { default: ConfigsView } = await import('../../client/src/components/configs/ConfigsView.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  dom.onFetch(url => (url === '/api/configs' ? json(index) : url.startsWith('/api/configs/file') ? json({ content: '# demo' }) : json({}, 404)));
  const mount = (item: string | null) => {
    localStorage.clear();
    localStorage.setItem('configs.type', JSON.stringify('Skills'));
    if (item !== null) localStorage.setItem('configs.item', JSON.stringify(item));
    return render(createElement(ConfigsScopeProvider, null, createElement(ConfigsView)));
  };

  tally(await test('a stored key that resolves reopens its file column after a reload', async () => {
    const m = await mount(SKILL.path);
    assert.ok(m.container.querySelector('.mdetail'), 'file column drawn');
    assert.ok(!m.container.querySelector('.mgmt.pair'), 'three columns, not the pair');
    await m.unmount();
  }));

  tally(await test('a stored key not in the index opens nothing: no .mdetail, the grid is the pair', async () => {
    const m = await mount('/gone/SKILL.md');
    assert.ok(!m.container.querySelector('.mdetail'), 'no file column');
    assert.ok(m.container.querySelector('.mgmt.pair'));
    await m.unmount();
  }));

  tally(await test('clicking the item stores its key; clicking it again stores null', async () => {
    const m = await mount(null);
    await click($(m.container, '.mitem'));
    assert.strictEqual(localStorage.getItem('configs.item'), JSON.stringify(SKILL.path));
    await click($(m.container, '.mitem'));
    assert.strictEqual(localStorage.getItem('configs.item'), 'null');
    await m.unmount();
  }));

  // Every page scroll from here on, and a window whose width the case picks: `max-width` queries answer `narrow`, `prefers-reduced-motion` stays off.
  const scrolls: string[] = [];
  let narrow = false;
  dom.window.Element.prototype.scrollIntoView = function (this: { className: string }) { scrolls.push(this.className); };
  const matchMedia = (query: string) => ({ matches: narrow && query.includes('max-width'), addEventListener() {}, removeEventListener() {} });
  for (const holder of [globalThis, dom.window]) (holder as unknown as { matchMedia: unknown }).matchMedia = matchMedia;

  tally(await test('narrow: coming back to the section draws the open item and scrolls nothing; the next pick scrolls once (#1045)', async () => {
    narrow = true;
    const m = await mount(SKILL.path);
    // The section switch: the view goes, the provider keeps the loaded index, so the file column is there at the view's first mount.
    await m.rerender(createElement(ConfigsScopeProvider, null, null));
    assert.ok(!m.container.querySelector('.mdetail'), 'the view is gone');
    scrolls.length = 0;
    await m.rerender(createElement(ConfigsScopeProvider, null, createElement(ConfigsView)));
    assert.ok(m.container.querySelector('.mdetail'), 'file column drawn');
    assert.deepStrictEqual(scrolls, [], 'nothing was picked');
    await click($(m.container, '.mitem'));
    assert.ok(!m.container.querySelector('.mdetail'), 'the click closed the open item');
    assert.deepStrictEqual(scrolls, [], 'closing scrolls nothing');
    await click($(m.container, '.mitem'));
    assert.strictEqual(scrolls.length, 1, 'the pick scrolls once');
    assert.match(scrolls[0], /mdetail/);
    await m.unmount();
  }));

  tally(await test('narrow: a pick made in another tab opens the item here and scrolls nothing (#1045)', async () => {
    narrow = true;
    const m = await mount(null);
    scrolls.length = 0;
    const newValue = JSON.stringify(SKILL.path);
    localStorage.setItem('configs.item', newValue);
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'configs.item', newValue })); });
    await settle();
    assert.ok(m.container.querySelector('.mdetail'), 'file column drawn');
    assert.deepStrictEqual(scrolls, []);
    await m.unmount();
  }));

  tally(await test('wide: a pick opens the item beside the list and scrolls nothing', async () => {
    narrow = false;
    const m = await mount(null);
    scrolls.length = 0;
    await click($(m.container, '.mitem'));
    assert.ok(m.container.querySelector('.mdetail'), 'file column drawn');
    assert.deepStrictEqual(scrolls, []);
    await m.unmount();
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

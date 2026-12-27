/**
 * `ConfigsView` rendered in a browser with `/api/configs` stubbed: the open item is persisted under `configs.item`, so a reload reopens its file column,
 * and a stored key the scope no longer holds opens nothing (#750).
 */
import assert from 'node:assert';

import { createElement } from 'react';

import { $, click, installDom, json, render, test, type Dom } from '../client-dom.js';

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
    return render(createElement(ConfigsScopeProvider, { active: true, children: createElement(ConfigsView) }));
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

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

/** The Claude Configs detail pane mounted in a browser: what a hook of each type shows, and where a plugin installed for one project says so. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { installDom, json, render, test, type Dom } from '../client-dom.js';
import type { HookInfo } from '../../shared/types.js';

export async function run(): Promise<number> {
  console.log('\n=== configs detail components ===\n');
  const dom: Dom = installDom();
  const { HookDetail } = await import('../../client/src/components/configs/HookDetail.js');
  // FileBlock reads the scope context.
  const { ConfigsScopeProvider } = await import('../../client/src/hooks/useConfigsScope.js');
  const { DetailPane } = await import('../../client/src/components/configs/DetailPane.js');
  const empty = { skills: [], agents: [], commands: [], rules: [], hooks: [], memory: [], settings: [], plugins: [], mcpServers: [] };
  dom.onFetch(url => (url.startsWith('/api/configs/file') ? json({ path: '/s.json', content: '{}', size: 2, truncated: false }) : json({ generatedAt: 'x', global: { scope: 'global', root: '/', ...empty }, projects: [] })));
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const texts = (root: ParentNode, sel: string): (string | null)[] => [...root.querySelectorAll(sel)].map(e => e.textContent);

  try {
    const cases: [type: string, command: string, label: string | null, chips: string[]][] = [
      ['command', 'echo hi', 'command', ['all tools', 'user']],
      ['http', 'https://x.dev/h', 'url', ['all tools', 'user', 'http']],
      ['prompt', 'Is it done?', 'prompt', ['all tools', 'user', 'prompt']],
      ['agent', 'Check the tests', 'prompt', ['all tools', 'user', 'agent']],
      ['mcp_tool', 'gh/notify', 'tool', ['all tools', 'user', 'mcp_tool']],
      ['later', '', null, ['all tools', 'user', 'later']],
      ['http', '', null, ['all tools', 'user', 'http']],
      ['command', '', null, ['all tools', 'user', 'command']]
    ];
    for (const [type, command, label, chips] of cases) {
      tally(await test(`hook detail: ${type} ${command === '' ? 'with nothing to run shows its type and no block' : `heads its block "${label}"`}`, async () => {
        const hook: HookInfo = { event: 'Stop', matcher: null, type, command, source: 'user', declaredIn: '/s.json', scriptPath: null };
        const m = await render(h(ConfigsScopeProvider, null, h(HookDetail, { hook })));
        assert.deepStrictEqual(texts(m.container, '.mdetail-head .msrc'), chips);
        assert.deepStrictEqual(texts(m.container, '.mdetail-label'), label === null ? ['declared in'] : [label, 'declared in']);
        assert.deepStrictEqual(texts(m.container, '.mgmt-cmd'), label === null ? [] : [command]);
        await m.unmount();
      }));
    }

    for (const projectPath of ['/work/app', undefined]) {
      tally(await test(`plugin detail: ${projectPath ? 'the project path is shown' : 'no project line without a path'}`, async () => {
        const entry = {
          kind: 'file' as const, fileKind: 'text' as const, key: 'plugin:a@m', label: 'a', sublabel: null, badge: 'v1.0 · project', filePath: null, subgroup: null,
          ...(projectPath ? { projectPath } : {})
        };
        const m = await render(h(DetailPane, { entry, groupTitle: 'Plugins' }));
        assert.deepStrictEqual(texts(m.container, '.mdetail-head .msrc'), ['v1.0 · project']);
        assert.deepStrictEqual(texts(m.container, '.mdetail-label'), projectPath ? ['project'] : []);
        assert.strictEqual((m.container.textContent ?? '').includes('/work/app'), projectPath !== undefined);
        await m.unmount();
      }));
    }
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

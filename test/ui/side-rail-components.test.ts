/** `SideRail` mounted in a browser: every row a destination (main row lands on the first sub-view, sub row on its own), trees marked only in their open
 * section, Claude Configs' tree from `/api/configs`, the phone menu's four exits, hide-on-scroll, the wordmark cursor, the live line and the version chip. */
import assert from 'node:assert';

import { act, createElement as h, useState, type ReactNode } from 'react';

import { $, click, installDom, render, test, type Dom } from '../client-dom.js';
import type { ManagementIndex, ProjectRef } from '../../shared/types.js';
import type { Section } from '../../client/src/lib/sections.js';

const project = (dirName: string, name: string, pinned: boolean): ProjectRef =>
  ({ dirName, name, path: `/p/${name}`, lastActiveMs: 0, pinned }) as ProjectRef;

const INDEX = {
  generatedAt: '2026-12-14T00:00:00Z',
  global: {},
  projects: [project('-p-alpha', 'alpha', true), project('-p-beta', 'beta', false)]
} as unknown as ManagementIndex;

/** Let a macrotask-deferred step (the back-close push, or the popstate a `history.back()` fires) land, inside `act`. */
async function macrotask(): Promise<void> {
  await act(async () => { await new Promise(r => setTimeout(r, 15)); });
}

// Elements are compared as booleans, never handed to `strictEqual`: inspecting a happy-dom node on a failing assert hangs the case.
export async function run(): Promise<number> {
  console.log('\n=== side rail component ===\n');
  const dom: Dom = installDom();
  const { SideRail } = await import('../../client/src/components/SideRail.js');
  const { SettingsProvider } = await import('../../client/src/hooks/useSettings.js');
  const { ConfigsScopeProvider } = await import('../../client/src/hooks/useConfigsScope.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  dom.onFetch(url => (url.includes('/api/configs') ? INDEX : {}));

  type Extra = Omit<Parameters<typeof SideRail>[0], 'section' | 'onChange'>;
  /** The rail as `App` hosts it: both providers, and a section that follows `onChange`. */
  const mount = async (start: Section, extra: Extra = {}, changes: Section[] = []) => {
    function Host({ children }: { children?: ReactNode }) {
      const [section, setSection] = useState<Section>(start);
      return h('div', null, h(SideRail, { section, onChange: s => { changes.push(s); setSection(s); }, ...extra }), children);
    }
    localStorage.clear();
    return render(h(SettingsProvider, null, h(ConfigsScopeProvider, { active: true, children: h(Host) })));
  };
  const subs = (root: ParentNode, group: number) => [...root.querySelectorAll(`.rail-group:nth-of-type(${group}) .rail-sublink`)];
  const onLabels = (root: ParentNode) => [...root.querySelectorAll('.rail-sublink.on')].map(b => b.textContent);
  const rowByText = (root: ParentNode, sel: string, text: string) => {
    const el = [...root.querySelectorAll<HTMLElement>(sel)].find(b => b.textContent === text);
    if (!el) throw new Error(`no ${sel} reads ${text}`);
    return el;
  };

  try {
    tally(await test('draws every section in rail order, the open one marked; Settings under a rule; two wordmarks, no live line or chip by default', async () => {
      const m = await mount('usage');
      const links = [...m.container.querySelectorAll('.rail-link')];
      assert.deepStrictEqual(links.map(l => l.textContent), ['Sessions', 'Routines', 'Management', 'Usage', 'Claude Configs', 'Analytics', 'Settings']);
      assert.deepStrictEqual([...m.container.querySelectorAll('.rail-link.on')].map(l => l.textContent), ['Usage']);
      assert.strictEqual($(m.container, '.rail-link.on').getAttribute('aria-current'), 'page');
      assert.strictEqual(links[0].getAttribute('aria-current'), null);
      assert.strictEqual($(m.container, '.rail-group.here .rail-link').textContent, 'Usage');
      assert.strictEqual(m.container.querySelectorAll('.rail-div').length, 1);
      assert.ok($(m.container, '.rail-div').parentElement === links[6].parentElement, 'the rule sits in the Settings group');
      assert.strictEqual(m.container.querySelectorAll('.rail-link svg.rail-ic').length, 7);
      assert.deepStrictEqual([...m.container.querySelectorAll('h1')].map(e => e.className), ['mnav-brand', 'rail-brand']);
      assert.ok(m.container.querySelector('.foot') === null && m.container.querySelector('.rel-chip') === null);
      assert.strictEqual($(m.container, '.nav').className, 'nav');
      await m.unmount();
    }));

    tally(await test('the open section\'s tree marks its saved sub-view; a tree of a section you are not in marks none', async () => {
      const m = await mount('usage');
      assert.deepStrictEqual(onLabels(m.container), ['Forecast']);
      assert.strictEqual($(m.container, '.rail-sublink.on').getAttribute('aria-current'), 'true');
      assert.deepStrictEqual(subs(m.container, 3).map(b => b.textContent), ['Git', 'Projects']);
      assert.ok(subs(m.container, 3).every(b => b.className === 'rail-sublink' && b.getAttribute('aria-current') === null));
      await m.unmount();
    }));

    tally(await test('a sub row from another section enters that section on the sub-view it names', async () => {
      const changes: Section[] = [];
      const m = await mount('sessions', {}, changes);
      assert.deepStrictEqual(onLabels(m.container), []);
      await click(rowByText(m.container, '.rail-sublink', 'History'));
      assert.deepStrictEqual(changes, ['usage']);
      assert.deepStrictEqual(onLabels(m.container), ['History']);
      await click(rowByText(m.container, '.rail-sublink', 'Shared'));
      assert.deepStrictEqual(changes, ['usage', 'settings']);
      assert.deepStrictEqual(onLabels(m.container), ['Shared']);
      await m.unmount();
    }));

    tally(await test('a main row enters on the first sub-view, whatever was chosen last time', async () => {
      const changes: Section[] = [];
      const m = await mount('sessions', {}, changes);
      await click(rowByText(m.container, '.rail-sublink', 'Runs'));
      assert.deepStrictEqual(onLabels(m.container), ['Runs']);
      await click(rowByText(m.container, '.rail-link', 'Sessions'));
      await click(rowByText(m.container, '.rail-link', 'Routines'));
      assert.deepStrictEqual(changes, ['routines', 'sessions', 'routines']);
      assert.deepStrictEqual(onLabels(m.container), ['Jobs']);
      await click(rowByText(m.container, '.rail-link', 'Analytics'));
      assert.strictEqual($(m.container, '.rail-link.on').textContent, 'Analytics');
      assert.deepStrictEqual(onLabels(m.container), []);
      await m.unmount();
    }));

    tally(await test('Claude Configs\' tree: Global plus the pinned projects only, path as the hint; a project row enters on it, the main row resets to Global', async () => {
      const changes: Section[] = [];
      const m = await mount('sessions', {}, changes);
      const rows = subs(m.container, 5);
      assert.deepStrictEqual(rows.map(b => b.textContent), ['Global', 'alpha']);
      assert.deepStrictEqual(rows.map(b => b.getAttribute('title')), ['~/.claude', '/p/alpha']);
      assert.deepStrictEqual(onLabels(m.container), [], 'no selection outside Claude Configs');
      await click(rowByText(m.container, '.rail-sublink', 'alpha'));
      assert.deepStrictEqual(changes, ['configs']);
      assert.deepStrictEqual(onLabels(m.container), ['alpha']);
      assert.strictEqual($(m.container, '.rail-sublink.on').getAttribute('aria-current'), 'true');
      await click(rowByText(m.container, '.rail-link', 'Claude Configs'));
      assert.deepStrictEqual(changes, ['configs', 'configs']);
      assert.deepStrictEqual(onLabels(m.container), ['Global']);
      await m.unmount();
    }));

    tally(await test('the burger opens the menu (scrim, × icon, Close label) and a tap on the scrim shuts it', async () => {
      const m = await mount('sessions');
      const burger = $(m.container, '.mnav-burger');
      assert.deepStrictEqual([burger.getAttribute('aria-expanded'), burger.getAttribute('aria-label'), burger.getAttribute('aria-controls')],
        ['false', 'Open menu', 'rail-nav']);
      assert.strictEqual($(burger, 'path').getAttribute('d'), 'M3 5.5h14M3 10h14M3 14.5h14');
      assert.ok(m.container.querySelector('.mnav-scrim') === null);
      await click(burger);
      assert.deepStrictEqual([burger.getAttribute('aria-expanded'), burger.getAttribute('aria-label')], ['true', 'Close menu']);
      assert.strictEqual($(burger, 'path').getAttribute('d'), 'M5 5l10 10M15 5L5 15');
      assert.strictEqual($(m.container, '#rail-nav').className, 'rail open');
      await click($(m.container, '.mnav-scrim'));
      assert.strictEqual($(m.container, '#rail-nav').className, 'rail');
      assert.ok(m.container.querySelector('.mnav-scrim') === null);
      await macrotask();
      await click(burger);
      await click(burger);
      assert.strictEqual(burger.getAttribute('aria-expanded'), 'false', 'the burger toggles it shut too');
      await macrotask();
      await m.unmount();
    }));

    tally(await test('Escape closes the open menu; another key does not', async () => {
      const m = await mount('sessions');
      await click($(m.container, '.mnav-burger'));
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); });
      assert.strictEqual($(m.container, '#rail-nav').className, 'rail open');
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
      assert.strictEqual($(m.container, '#rail-nav').className, 'rail');
      await macrotask();
      await m.unmount();
    }));

    tally(await test('the phone\'s back gesture closes the open menu', async () => {
      const m = await mount('sessions');
      await click($(m.container, '.mnav-burger'));
      await macrotask(); // the history entry is pushed a macrotask after opening
      await act(async () => { window.history.back(); });
      await macrotask();
      assert.strictEqual($(m.container, '#rail-nav').className, 'rail');
      await m.unmount();
    }));

    tally(await test('picking a row from the open menu closes it behind the destination', async () => {
      const changes: Section[] = [];
      const m = await mount('sessions', {}, changes);
      await click($(m.container, '.mnav-burger'));
      await click(rowByText(m.container, '.rail-sublink', 'Projects'));
      assert.deepStrictEqual(changes, ['management']);
      assert.strictEqual($(m.container, '#rail-nav').className, 'rail');
      await macrotask();
      await m.unmount();
    }));

    tally(await test('the bar hides scrolling down, comes back scrolling up, and stays while the menu is open', async () => {
      const m = await mount('sessions');
      const scrollTo = async (y: number) => {
        await act(async () => {
          Object.defineProperty(window, 'scrollY', { value: y, configurable: true });
          window.dispatchEvent(new Event('scroll'));
        });
      };
      await scrollTo(200);
      assert.strictEqual($(m.container, '.nav').className, 'nav hid');
      await scrollTo(100);
      assert.strictEqual($(m.container, '.nav').className, 'nav');
      await scrollTo(400);
      await click($(m.container, '.mnav-burger'));
      assert.strictEqual($(m.container, '.nav').className, 'nav', 'pinned open under the menu');
      await click($(m.container, '.mnav-burger'));
      await macrotask();
      await scrollTo(0);
      await m.unmount();
    }));

    tally(await test('the wordmark cursor: solid off Sessions, blinking while working, grey once the poll lost the server', async () => {
      const cursors = (root: ParentNode) => [...root.querySelectorAll('.rail-prompt > span:last-child')].map(s => s.className);
      const off = await mount('usage');
      assert.deepStrictEqual(cursors(off.container), ['rail-cursor', 'rail-cursor']);
      assert.strictEqual($(off.container, '.rail-brand').getAttribute('aria-label'), 'Claude Dashboard');
      await off.unmount();
      const working = await mount('sessions', { live: { connected: true, working: true, refreshMs: 3000 } });
      assert.deepStrictEqual(cursors(working.container), ['rail-cursor blink', 'rail-cursor blink']);
      await working.unmount();
      const idle = await mount('sessions', { live: { connected: true, working: false, refreshMs: 3000 } });
      assert.deepStrictEqual(cursors(idle.container), ['rail-cursor', 'rail-cursor']);
      await idle.unmount();
      const lost = await mount('sessions', { live: { connected: false, working: true, refreshMs: 3000 } });
      assert.deepStrictEqual(cursors(lost.container), ['rail-cursor off', 'rail-cursor off']);
      await lost.unmount();
    }));

    tally(await test('the live line: refreshing every <interval>; scan failed; disconnected wins over a failed scan', async () => {
      const live = await mount('sessions', { live: { connected: true, working: false, refreshMs: 3000 } });
      const foot = $(live.container, '.foot');
      assert.deepStrictEqual([foot.className, foot.getAttribute('role'), foot.textContent], ['foot', 'status', 'live · refreshing every 3s']);
      await live.unmount();
      const ms = await mount('sessions', { live: { connected: true, working: false, refreshMs: 1500 } });
      assert.strictEqual($(ms.container, '.foot').textContent, 'live · refreshing every 1500ms');
      await ms.unmount();
      const failed = await mount('sessions', { live: { connected: true, working: false, scanFailed: true, refreshMs: 3000 } });
      assert.deepStrictEqual([$(failed.container, '.foot').className, $(failed.container, '.foot').textContent],
        ['foot off', 'scan failed — showing the last good snapshot']);
      await failed.unmount();
      const down = await mount('sessions', { live: { connected: false, working: false, scanFailed: true, refreshMs: 3000 } });
      assert.deepStrictEqual([$(down.container, '.foot').className, $(down.container, '.foot').textContent], ['foot off', 'disconnected — server stopped?']);
      await down.unmount();
    }));

    tally(await test('the account slot rides in the phone bar between the wordmark and the burger', async () => {
      const m = await mount('sessions', { accountSlot: h('span', { className: 'slot-probe' }, 'A') });
      assert.deepStrictEqual([...$(m.container, '.mnav').children].map(c => c.className), ['mnav-brand', 'slot-probe', 'mnav-burger']);
      await m.unmount();
    }));

    tally(await test('the version chip: label and dot, opens What\'s new and closes the menu; the phone shape below md', async () => {
      const opened: number[] = [];
      const m = await mount('sessions', { version: { label: 'v1.4.0', dot: true, onOpen: () => opened.push(1) } });
      const chip = $(m.container, '.rel-chip .uk-chip');
      assert.strictEqual(chip.className, 'uk-chip');
      assert.strictEqual($(chip, '.uk-chip-label').textContent, 'v1.4.0');
      assert.ok(chip.querySelector('.uk-chip-dot') !== null);
      await click($(m.container, '.mnav-burger'));
      await click(chip);
      assert.deepStrictEqual(opened, [1]);
      assert.strictEqual($(m.container, '#rail-nav').className, 'rail');
      await macrotask();
      await m.unmount();

      dom.window.happyDOM.setViewport({ width: 375, height: 800 });
      try {
        const narrow = await mount('sessions', { version: { label: 'v1.4.0', dot: false, onOpen: () => {} } });
        const c = $(narrow.container, '.rel-chip .uk-chip');
        assert.strictEqual(c.className, 'uk-chip uk-chip--narrow');
        assert.ok(c.querySelector('.uk-chip-dot') === null);
        await narrow.unmount();
      } finally {
        dom.window.happyDOM.setViewport({ width: 1024, height: 768 });
      }
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

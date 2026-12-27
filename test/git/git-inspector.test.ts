/**
 * `GitInspector` rendered in a browser: the picked repo is persisted under `management.gitInspectorRepo`, so a reload or a layout switch (both a remount)
 * keeps it, and a stored `dirName` no longer listed falls back to the top-ranked repo without being overwritten (#767). Its "Clean up via Sync" key is off
 * while a quick pull or push runs on the repo.
 */
import assert from 'node:assert';

import { createElement } from 'react';

import type { GitBranch, RepoGitStats } from '../../shared/types.js';
import type { GitLayoutProps } from '../../client/src/components/management/gitLayoutProps.js';
import { $, click, installDom, render, test, type Dom } from '../client-dom.js';

type Ok = Extract<RepoGitStats, { state: 'ok' }>;

const KEY = 'management.gitInspectorRepo';
const NOW = Date.now();

/** A clean, level repo on main with an origin — the same baseline `git-levels.test.ts` ranks. */
function okRepo(name: string): Ok {
  return {
    dirName: name, name, path: `/p/${name}`, state: 'ok', toplevel: `/p/${name}`,
    branch: 'main', detachedSha: null, onTrunk: true, uncommitted: 0,
    trunk: 'main', hasOrigin: true, originUrl: null,
    trunkVsOrigin: { ahead: 0, behind: 0 }, trunkRefs: { local: true, origin: true }, trunkCheckedOutElsewhere: false, mainWorktree: null, syncBlocked: null, currentVsUpstream: null,
    fetchedAtMs: null, lastFetch: null, branches: [], unmergedTotal: 0, mergedCount: 0,
  };
}

const REPOS: RepoGitStats[] = [okRepo('alpha'), okRepo('beta'), okRepo('gamma')];

function props(over: Partial<GitLayoutProps> = {}): GitLayoutProps {
  return {
    repos: REPOS, sessions: [], nowMs: NOW, clock: undefined, narrow: false, setLayout: () => {},
    sync: {
      available: false, desktopAvailable: false, suggestionSource: undefined, tokenRequired: undefined, writeAccess: undefined,
      phaseFor: () => null, start: () => {}, pending: false, starting: null, note: null, chat: null, openChat: () => {}, closeChat: () => {},
    },
    fetchCtl: { start: () => {}, pending: false, failure: null, tokenStored: false },
    quick: { run: () => {}, runningFor: () => null, note: null, clearNote: () => {}, tokenStored: false },
    unpin: { busy: null, run: () => {} },
    openFolder: () => {}, canOpenFolder: undefined, ...over,
  };
}

export async function run(): Promise<number> {
  console.log('\n=== git inspector ===\n');
  const dom: Dom = installDom();
  const { default: GitInspector } = await import('../../client/src/components/management/GitInspector.js');
  const { rankGitRepos } = await import('../../client/src/lib/gitLevels.js');
  const order = rankGitRepos(REPOS, [], NOW).map(a => a.repo.dirName);
  const [top, second] = order;
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  const mount = (stored?: string) => {
    if (stored !== undefined) localStorage.setItem(KEY, stored);
    return render(createElement(GitInspector, props()));
  };
  const rows = (c: HTMLElement) => [...c.querySelectorAll<HTMLElement>('.lrow')];
  const rowOf = (c: HTMLElement, dirName: string) => {
    const row = rows(c).find(r => r.querySelector('.nm .t')?.textContent === dirName);
    if (!row) throw new Error(`no row for ${dirName}`);
    return row;
  };
  const selectedNames = (c: HTMLElement) => rows(c).filter(r => r.classList.contains('selected')).map(r => r.querySelector('.nm .t')?.textContent);
  const paneName = (c: HTMLElement) => $(c, '.git-in-pane .ins-head .ct').textContent;

  tally(await test('no stored key: the top-ranked repo is selected', async () => {
    localStorage.clear();
    const m = await mount();
    assert.deepStrictEqual(selectedNames(m.container), [top]);
    assert.strictEqual(rowOf(m.container, top).getAttribute('aria-pressed'), 'true');
    assert.strictEqual(paneName(m.container), top);
    await m.unmount();
  }));

  tally(await test('a stored dirName selects its row and the pane shows it', async () => {
    localStorage.clear();
    const m = await mount(JSON.stringify(second));
    assert.deepStrictEqual(selectedNames(m.container), [second]);
    assert.strictEqual(rowOf(m.container, second).getAttribute('aria-pressed'), 'true');
    assert.strictEqual(paneName(m.container), second);
    await m.unmount();
  }));

  tally(await test('clicking a row stores its dirName', async () => {
    localStorage.clear();
    const m = await mount();
    await click(rowOf(m.container, second));
    assert.strictEqual(localStorage.getItem(KEY), JSON.stringify(second));
    assert.deepStrictEqual(selectedNames(m.container), [second]);
    await m.unmount();
  }));

  tally(await test('a remount (reload or layout switch) keeps the clicked repo selected', async () => {
    localStorage.clear();
    const first = await mount();
    await click(rowOf(first.container, second));
    await first.unmount();
    const again = await mount();
    assert.deepStrictEqual(selectedNames(again.container), [second]);
    assert.strictEqual(paneName(again.container), second);
    await again.unmount();
  }));

  tally(await test('a stored dirName no longer listed falls back to the top repo and is left as it was', async () => {
    localStorage.clear();
    const stale = JSON.stringify('removed-repo');
    const m = await mount(stale);
    assert.deepStrictEqual(selectedNames(m.container), [top]);
    assert.strictEqual(paneName(m.container), top);
    assert.strictEqual(localStorage.getItem(KEY), stale);
    await m.unmount();
  }));

  tally(await test('"Clean up via Sync" is disabled while a quick op runs on that repo, enabled otherwise, and stays a plain key', async () => {
    localStorage.clear();
    const base = props();
    const cleanupWhile = async (running: 'pull' | 'push' | null, on = 'delta') => {
      const m = await render(createElement(GitInspector, {
        ...base,
        repos: [{ ...okRepo('delta'), mergedCount: 2 }],
        sync: { ...base.sync, available: true },
        quick: { ...base.quick, runningFor: repo => (repo.name === on ? running : null) },
      }));
      const foot = $(m.container, '.git-in-foot');
      const key = $<HTMLButtonElement>(foot, '.git-sync');
      const seen = { label: key.textContent, disabled: key.disabled, caret: foot.querySelector('.git-split-caret') !== null };
      await m.unmount();
      return seen;
    };
    const off = { label: 'Clean up via Sync', disabled: true, caret: false };
    assert.deepStrictEqual(await cleanupWhile('pull'), off);
    assert.deepStrictEqual(await cleanupWhile('push'), off);
    assert.deepStrictEqual(await cleanupWhile(null), { ...off, disabled: false });
    assert.deepStrictEqual(await cleanupWhile('pull', 'another-repo'), { ...off, disabled: false });
  }));

  tally(await test('a blocked repo with merged branches: the split key\'s main half is disabled and not primary, its caret opens the reason, and there is no "Clean up via Sync"', async () => {
    localStorage.clear();
    const base = props();
    const look = async (syncBlocked: Ok['syncBlocked']) => {
      const m = await render(createElement(GitInspector, {
        ...base,
        repos: [{ ...okRepo('delta'), trunkVsOrigin: { ahead: 1, behind: 0 }, mergedCount: 2, syncBlocked }],
        sync: { ...base.sync, available: true },
      }));
      const split = $(m.container, '.ins-head .git-split');
      const main = $<HTMLButtonElement>(split, '.git-sync');
      const caret = $<HTMLButtonElement>(split, '.git-split-caret');
      const foot = $(m.container, '.git-in-foot');
      const seen = {
        disabled: main.disabled, primary: [main, caret].map(k => k.classList.contains('primary')), title: split.querySelector('[title]') !== null,
        caretOn: !caret.disabled && caret.getAttribute('aria-disabled') === 'false', cleanUp: foot.querySelector('.git-sync') !== null, foot: $(foot, 'span').textContent,
      };
      await click(caret);
      const menu = document.querySelector('[role="menu"]')?.textContent ?? '';
      await m.unmount();
      return { ...seen, reason: menu.includes('This pin is a git worktree.') };
    };
    const same = { title: false, caretOn: true, foot: '2 merged branches can be deleted.' };
    assert.deepStrictEqual(await look(null), { ...same, disabled: false, primary: [true, true], cleanUp: true, reason: false });
    assert.deepStrictEqual(await look('worktree'), { ...same, disabled: true, primary: [false, false], cleanUp: false, reason: true });
  }));

  tally(await test('Open folder: no key when the server says it cannot, a key when it can and when an older server does not say', async () => {
    const seen: Record<string, boolean> = {};
    for (const can of [false, true, undefined]) {
      localStorage.clear();
      const m = await render(createElement(GitInspector, props({ canOpenFolder: can })));
      seen[String(can)] = [...m.container.querySelectorAll('.ins-head .git-key')].some(k => k.textContent === 'Open folder');
      await m.unmount();
    }
    assert.deepStrictEqual(seen, { false: false, true: true, undefined: true });
  }));

  tally(await test('70 unmerged branches, 50 listed, 10 fresh: the Stale header and foot say 60, and the lists end with the 20 not shown', async () => {
    localStorage.clear();
    const branches: GitBranch[] = Array.from({ length: 50 }, (_, i) =>
      ({ name: `b${i}`, ahead: 1, behind: 0, lastCommitMs: i < 10 ? NOW : NOW - 8 * 86_400_000, worktreePath: null }));
    const look = async (repo: Ok) => {
      const m = await render(createElement(GitInspector, props({ repos: [repo] })));
      const seen = {
        heads: [...m.container.querySelectorAll('.git-in-hd span')].map(s => s.textContent), foot: m.container.querySelector('.git-in-foot span')?.textContent,
        more: m.container.querySelector('.git-in-pane')?.textContent?.match(/\d+ more not shown \(over 50\)/)?.[0],
      };
      await m.unmount();
      return seen;
    };
    assert.deepStrictEqual(await look({ ...okRepo('delta'), branches, unmergedTotal: 70 }), {
      heads: ['10 · ↓ behind main · ↑ ahead', '60 · ≥ 20 behind or idle a week'], foot: '60 stale branches to review.', more: '20 more not shown (over 50)',
    });
    assert.deepStrictEqual(await look({ ...okRepo('delta'), branches, unmergedTotal: 50 }), {
      heads: ['10 · ↓ behind main · ↑ ahead', '40 · ≥ 20 behind or idle a week'], foot: '40 stale branches to review.', more: undefined,
    });
  }));

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);

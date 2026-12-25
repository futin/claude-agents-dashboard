/** `readReadyPinRows` (server/lib/pin-rows.ts): the stored pins as rows, the one call the Git view, the git fetch, the routine pins snapshot and the POST handlers share. */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { appSessionsRoot, resetArchivedCache } from '../../server/lib/archived.js';
import { encodeProjectDir, listPinRows, readyPinListOptions } from '../../server/lib/management.js';
import { overrideClaudeRoots } from '../../server/lib/paths.js';
import { readReadyPinRows, readSpawnPinRows, readyStoredPinOptions } from '../../server/lib/pin-rows.js';
import { resetSettings, setPinned } from '../../server/lib/settings.js';
import { resetListingCache } from '../../server/lib/transcript-listing.js';

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const CONFIG = { lookbackHours: 24 };

/** A throwaway HOME, state dir and two projects with one fresh transcript each; `fn` gets their dir names. */
async function withProjects(fn: (a: string, b: string) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-pinrows-'));
  const prevHome = process.env.HOME, prevState = process.env.DASHBOARD_STATE_DIR;
  process.env.HOME = home;
  process.env.DASHBOARD_STATE_DIR = home;
  overrideClaudeRoots([]);
  resetSettings();
  resetListingCache();
  const plant = (name: string): string => {
    const cwd = path.join(home, name);
    const dirName = encodeProjectDir(cwd);
    const dir = path.join(home, '.claude', 'projects', dirName);
    fs.mkdirSync(cwd);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.jsonl`), JSON.stringify({ cwd, type: 'user', timestamp: new Date().toISOString() }) + '\n');
    return dirName;
  };
  try { await fn(plant('alpha'), plant('beta')); } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevState === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevState;
    overrideClaudeRoots(null);
    resetSettings();
    resetListingCache();
  }
}

export async function run(): Promise<number> {
  console.log('\n=== ready pin rows (lib/pin-rows.ts) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  check(await testAsync('a given pins list answers the rows listPinRows builds over the ready options, in pin order', async () => {
    await withProjects(async (a, b) => {
      const rows = await readReadyPinRows(CONFIG, [b, a]);
      assert.deepStrictEqual(rows.map(r => r.name), ['beta', 'alpha']);
      assert.deepStrictEqual(rows, listPinRows(CONFIG, [b, a], await readyPinListOptions([b, a])));
    });
  }));

  check(await testAsync('with no pins argument it reads the stored pins', async () => {
    await withProjects(async (a, b) => {
      assert.deepStrictEqual(await readReadyPinRows(CONFIG), [], 'nothing is pinned yet');
      setPinned(b, true);
      assert.deepStrictEqual((await readReadyPinRows(CONFIG)).map(r => r.dirName), [b]);
      assert.deepStrictEqual((await readReadyPinRows(CONFIG, [a])).map(r => r.dirName), [a], 'a given list wins over the stored one');
    });
  }));

  check(await testAsync('readyStoredPinOptions carries the stored pins', async () => {
    await withProjects(async a => {
      setPinned(a, true);
      assert.deepStrictEqual([...((await readyStoredPinOptions()).pinnedDirs ?? [])], [a]);
    });
  }));

  check(await testAsync('a pin whose newest transcript has no cwd is named by an older transcript of its folder (#854)', async () => {
    await withProjects(async a => {
      const dir = path.join(process.env.HOME!, '.claude', 'projects', a);
      const old = path.join(dir, 'alpha.jsonl');
      const past = Date.now() / 1000 - 40 * 86_400;
      fs.utimesSync(old, past, past);
      const fresh = path.join(dir, 'fresh.jsonl');
      fs.writeFileSync(fresh, JSON.stringify({ type: 'queue-operation' }) + '\n');
      const [row] = await readReadyPinRows(CONFIG, [a]);
      assert.deepStrictEqual(row, { dirName: a, name: 'alpha', path: path.join(process.env.HOME!, 'alpha'), lastActiveMs: fs.statSync(fresh).mtimeMs, listed: true });
    });
  }));

  check(await testAsync('spawnable is the spawn route\'s lookup by the pin\'s own dirName, not `listed` (#896)', async () => {
    await withProjects(async (a, b) => {
      const facts = async () => (await readSpawnPinRows(CONFIG, [a, b])).map(r => [r.dirName, r.listed, r.spawnable]);
      assert.deepStrictEqual(await facts(), [[a, true, true], [b, true, true]]);

      // A newer dir named for neither of its cwds resolves to alpha's folder and wins the dedupe.
      const cwd = path.join(process.env.HOME!, 'alpha');
      const dir = path.join(process.env.HOME!, '.claude', 'projects', encodeProjectDir(path.join(cwd, '.worktrees', 'x')));
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'drifted.jsonl');
      fs.writeFileSync(file, [cwd, path.join(cwd, '.worktrees', 'x', 'pkg')].map(c => JSON.stringify({ cwd: c, type: 'user' })).join('\n') + '\n');
      const newer = Date.now() / 1000 + 5;
      fs.utimesSync(file, newer, newer);
      resetListingCache();
      assert.deepStrictEqual(await facts(), [[a, true, false], [b, true, true]]);

      // Archived, that session leaves the pin rows' list, so alpha is listed under its own name again. The spawn route has no archive filter and still refuses it.
      const record = path.join(appSessionsRoot(), 'install-1', 'account-1', 'local_x.json');
      fs.mkdirSync(path.dirname(record), { recursive: true });
      fs.writeFileSync(record, JSON.stringify({ sessionId: 'local_x', cliSessionId: 'drifted', isArchived: true }));
      resetArchivedCache();
      try {
        const options = await readyPinListOptions([a]);
        assert.ok(options.archivedIds?.has('drifted'), 'the fixture archives the session');
        assert.deepStrictEqual(await facts(), [[a, true, false], [b, true, true]]);
      } finally { resetArchivedCache(); }
    });
  }));

  console.log(`\npin rows: ${ok}/${total} passed`);
  return total - ok;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);

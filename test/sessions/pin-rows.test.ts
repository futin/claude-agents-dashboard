/** `readReadyPinRows` (server/lib/pin-rows.ts): the stored pins as rows, the one call the Git view, the git fetch, the routine pins snapshot and the POST handlers share. */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { encodeProjectDir, listPinRows, readyPinListOptions } from '../../server/lib/management.js';
import { overrideClaudeRoots } from '../../server/lib/paths.js';
import { readReadyPinRows, readyStoredPinOptions } from '../../server/lib/pin-rows.js';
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

  console.log(`\npin rows: ${ok}/${total} passed`);
  return total - ok;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);

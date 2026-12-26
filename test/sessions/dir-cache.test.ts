import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cachedEntries, dirCacheStats, resetDirCache, RACY_MS } from '../../server/lib/dir-cache.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Move a dir's mtime 10 s into the past, so a listing taken now is outside {@link RACY_MS} and may be served from the cache. */
function age(dir: string): void {
  const t = (Date.now() - 10_000) / 1000;
  fs.utimesSync(dir, t, t);
}

/** A fresh dir holding `a.jsonl` and the sub-dir `s/`. */
function fixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-dc-'));
  fs.writeFileSync(path.join(dir, 'a.jsonl'), '{}\n');
  fs.mkdirSync(path.join(dir, 's'));
  return dir;
}

const sorted = (entries: readonly { name: string; isDir: boolean }[]) => [...entries].sort((x, y) => x.name.localeCompare(y.name));

export function run(): number {
  console.log('\n=== dir-cache.ts ===\n');
  let p = 0, f = 0;

  if (test('RACY_MS is 2 s', () => {
    assert.strictEqual(RACY_MS, 2000);
  })) p++; else f++;

  if (test('a cold call returns every entry with its kind and reads the dir once', () => {
    resetDirCache();
    const dir = fixture();
    const out = cachedEntries(dir);
    assert.deepStrictEqual(sorted(out), [{ name: 'a.jsonl', isDir: false }, { name: 's', isDir: true }]);
    assert.strictEqual(dirCacheStats().readdirs, 1);
  })) p++; else f++;

  if (test('a dir whose mtime is past the racy window is read once across two calls', () => {
    resetDirCache();
    const dir = fixture();
    age(dir);
    const first = cachedEntries(dir);
    const second = cachedEntries(dir);
    assert.strictEqual(dirCacheStats().readdirs, 1);
    assert.deepStrictEqual(second, first);
  })) p++; else f++;

  if (test('mirror: a dir whose mtime is now (inside the racy window) is read on every call', () => {
    resetDirCache();
    const dir = fixture();
    cachedEntries(dir);
    cachedEntries(dir);
    assert.strictEqual(dirCacheStats().readdirs, 2);
  })) p++; else f++;

  /** {@link fixture} with its mtime on a whole second, returned as `M`: a call's own clock then sits an exact distance from it. */
  const stamped = (): { dir: string; M: number } => {
    const dir = fixture();
    const secs = Math.floor(Date.now() / 1000) - 60;
    fs.utimesSync(dir, secs, secs);
    return { dir, M: secs * 1000 };
  };
  /** The directory reads so far, after one call at each of `times`. */
  const readsAfter = (dir: string, ...times: number[]): number => {
    for (const t of times) cachedEntries(dir, t);
    return dirCacheStats().readdirs;
  };

  if (test('a listing taken inside the racy window is not trusted later: what counts is when it was taken, not when it is asked for', () => {
    resetDirCache();
    const { dir, M } = stamped();
    assert.strictEqual(readsAfter(dir, M + 1999, M + 10_000), 2);
    assert.strictEqual(readsAfter(dir, M + 10_001), 2, 'the second listing was taken outside the window, so it is served');
  })) p++; else f++;

  if (test('the racy window ends at exactly 2000 ms: a listing taken then is served, one taken 1 ms earlier is not', () => {
    resetDirCache();
    const { dir, M } = stamped();
    assert.strictEqual(readsAfter(dir, M + 2000, M + 2000), 1);
    resetDirCache();
    assert.strictEqual(readsAfter(dir, M + 1999, M + 1999), 2);
  })) p++; else f++;

  if (test('an entry added to or removed from a warm dir shows on the next call', () => {
    resetDirCache();
    const dir = fixture();
    age(dir);
    cachedEntries(dir);
    cachedEntries(dir);
    assert.strictEqual(dirCacheStats().readdirs, 1, 'warm');
    fs.writeFileSync(path.join(dir, 'b.jsonl'), '{}\n');
    assert.ok(cachedEntries(dir).some(e => e.name === 'b.jsonl'), 'new file listed');
    fs.unlinkSync(path.join(dir, 'a.jsonl'));
    assert.ok(!cachedEntries(dir).some(e => e.name === 'a.jsonl'), 'deleted file gone');
  })) p++; else f++;

  if (test('a missing dir answers [] and holds nothing; a held dir that is removed answers [] and is dropped', () => {
    resetDirCache();
    const dir = fixture();
    assert.deepStrictEqual(cachedEntries(path.join(dir, 'no-such-dir')), []);
    assert.strictEqual(dirCacheStats().entries, 0);
    const gone = path.join(dir, 's');
    cachedEntries(gone);
    assert.strictEqual(dirCacheStats().entries, 1);
    fs.rmdirSync(gone);
    assert.deepStrictEqual(cachedEntries(gone), []);
    assert.strictEqual(dirCacheStats().entries, 0);
  })) p++; else f++;

  if (test('a file path answers [] and holds nothing', () => {
    resetDirCache();
    const dir = fixture();
    assert.deepStrictEqual(cachedEntries(path.join(dir, 'a.jsonl')), []);
    assert.strictEqual(dirCacheStats().entries, 0);
  })) p++; else f++;

  if (test('re-reading a parent drops the held listing of a child dir it no longer names', () => {
    resetDirCache();
    const parent = fixture();
    const child = path.join(parent, 's');
    age(child);
    age(parent);
    cachedEntries(parent);
    cachedEntries(child);
    assert.strictEqual(dirCacheStats().entries, 2);
    fs.rmdirSync(child);   // moves the parent's mtime
    cachedEntries(parent);
    assert.strictEqual(dirCacheStats().entries, 1);
  })) p++; else f++;

  /** A fresh dir with an aged `<session>/subagents/` for each name in `sessions`. */
  const project = (dir: string, sessions: string[]): string => {
    for (const s of sessions) {
      fs.mkdirSync(path.join(dir, s, 'subagents'), { recursive: true });
      age(path.join(dir, s, 'subagents'));
      age(path.join(dir, s));
    }
    age(dir);
    return dir;
  };
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cad-dc-'));
  const agents = (dir: string, s: string) => path.join(dir, s, 'subagents');

  if (test('a deleted session drops its subagents listing when the project is re-read, though the session dir itself was never held', () => {
    resetDirCache();
    const P = project(tmp(), ['s']);
    cachedEntries(P);
    cachedEntries(agents(P, 's'));
    assert.strictEqual(dirCacheStats().entries, 2);
    fs.rmSync(path.join(P, 's'), { recursive: true });
    cachedEntries(P);
    assert.strictEqual(dirCacheStats().entries, 1);
  })) p++; else f++;

  if (test('a deleted project drops the listings of all its sessions when the root is re-read', () => {
    resetDirCache();
    const root = tmp();
    const P = project(path.join(root, 'P'), ['s1', 's2']);
    age(root);
    for (const d of [root, P, agents(P, 's1'), agents(P, 's2')]) cachedEntries(d);
    assert.strictEqual(dirCacheStats().entries, 4);
    fs.rmSync(P, { recursive: true });
    cachedEntries(root);
    assert.strictEqual(dirCacheStats().entries, 1);
  })) p++; else f++;

  if (test('mirror: deleting s1 keeps the held listing of s10, which is served without a readdir', () => {
    resetDirCache();
    const P = project(tmp(), ['s1', 's10']);
    for (const d of [P, agents(P, 's1'), agents(P, 's10')]) cachedEntries(d);
    fs.rmSync(path.join(P, 's1'), { recursive: true });
    cachedEntries(P);
    assert.strictEqual(dirCacheStats().entries, 2);
    const { readdirs } = dirCacheStats();
    cachedEntries(agents(P, 's10'));
    assert.strictEqual(dirCacheStats().readdirs, readdirs);
  })) p++; else f++;

  if (test('a held dir read after it was deleted answers [] and drops the listings below it too', () => {
    resetDirCache();
    const P = project(tmp(), ['s']);
    cachedEntries(path.join(P, 's'));
    cachedEntries(agents(P, 's'));
    assert.strictEqual(dirCacheStats().entries, 2);
    fs.rmSync(path.join(P, 's'), { recursive: true });
    assert.deepStrictEqual(cachedEntries(path.join(P, 's')), []);
    assert.strictEqual(dirCacheStats().entries, 0);
  })) p++; else f++;

  if (test('a missing dir that was never held does not go through the map: what is held below it waits for the parent to be re-read', () => {
    resetDirCache();
    const P = project(tmp(), ['s']);
    cachedEntries(P);
    cachedEntries(agents(P, 's'));
    fs.rmSync(path.join(P, 's'), { recursive: true });
    assert.deepStrictEqual(cachedEntries(path.join(P, 's')), []);
    assert.strictEqual(dirCacheStats().entries, 2);
    cachedEntries(P);
    assert.strictEqual(dirCacheStats().entries, 1);
  })) p++; else f++;

  console.log('\n  ' + p + ' passed, ' + f + ' failed');
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

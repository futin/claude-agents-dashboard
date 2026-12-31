/** `server/lib/account-launches.ts` — the append-only record of which account the dashboard started a session on. */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { canRecordLaunches, cancelLaunch, launchLogReads, launchesOf, recordLaunch } from '../../server/lib/account-launches.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const newHome = (): string => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-launches-'));
  fs.mkdirSync(path.join(home, '.claude'));
  return home;
};
const fileOf = (home: string): string => path.join(home, '.claude', 'dashboard', 'account-launches.jsonl');
const brief = (id: string, home: string): unknown[] => launchesOf(id, home).map(r => [r.accountUuid, r.atMs]);

export function run(): number {
  console.log('\n=== account launches ===\n');
  let p = 0, f = 0;

  if (test('each session gets its own records back, oldest first', () => {
    const home = newHome();
    assert.deepEqual(launchesOf('s1', home), []);
    assert.equal(recordLaunch({ sessionId: 's1', accountUuid: 'B', atMs: 2000 }, home), true);
    recordLaunch({ sessionId: 's2', accountUuid: 'A', atMs: 1500, copyOf: 's1' }, home);
    recordLaunch({ sessionId: 's1', accountUuid: 'A', atMs: 1000 }, home);
    assert.deepEqual(brief('s1', home), [['A', 1000], ['B', 2000]]);
    assert.deepEqual(launchesOf('s2', home), [{ sessionId: 's2', accountUuid: 'A', atMs: 1500, copyOf: 's1' }]);
    assert.deepEqual(launchesOf('s3', home), []);
  })) p++; else f++;

  if (test('a damaged line is skipped, and one cut off mid-write does not swallow the next', () => {
    const home = newHome();
    recordLaunch({ sessionId: 's1', accountUuid: 'A', atMs: 1000 }, home);
    fs.appendFileSync(fileOf(home), 'not json\n{"sessionId":"s1","accountUuid":5,"atMs":1}\nnull\n{"sessionId":"s1","acc');
    recordLaunch({ sessionId: 's1', accountUuid: 'B', atMs: 2000 }, home);
    assert.deepEqual(brief('s1', home), [['A', 1000], ['B', 2000]]);
  })) p++; else f++;

  if (test('cancelling takes back that one launch and no earlier one', () => {
    const home = newHome();
    recordLaunch({ sessionId: 's1', accountUuid: 'A', atMs: 1000 }, home);
    recordLaunch({ sessionId: 's1', accountUuid: 'B', atMs: 2000 }, home);
    recordLaunch({ sessionId: 's2', accountUuid: 'B', atMs: 2000 }, home);
    cancelLaunch('s1', 2000, home);
    const lines = fs.readFileSync(fileOf(home), 'utf8').trimEnd().split('\n');
    assert.deepEqual(JSON.parse(lines[3]), { sessionId: 's1', atMs: 2000, failed: true });
    assert.deepEqual(brief('s1', home), [['A', 1000]]);
    assert.deepEqual(brief('s2', home), [['B', 2000]]);
  })) p++; else f++;

  if (test('the file is read again only when its size or mtime moved', () => {
    const home = newHome();
    recordLaunch({ sessionId: 's1', accountUuid: 'A', atMs: 1000 }, home);
    launchesOf('s1', home);
    const before = launchLogReads();
    launchesOf('s1', home);
    launchesOf('s2', home);
    assert.equal(launchLogReads(), before);
    fs.appendFileSync(fileOf(home), `${JSON.stringify({ sessionId: 's1', accountUuid: 'B', atMs: 3000 })}\n`);
    assert.deepEqual(brief('s1', home), [['A', 1000], ['B', 3000]]);
    assert.equal(launchLogReads(), before + 1);
    fs.writeFileSync(fileOf(home), fs.readFileSync(fileOf(home), 'utf8').replace('"B"', '"C"'));
    fs.utimesSync(fileOf(home), new Date(), new Date(Date.now() + 5000));
    assert.deepEqual(brief('s1', home), [['A', 1000], ['C', 3000]], 'the same length, a later mtime');
    fs.rmSync(fileOf(home));
    assert.deepEqual(brief('s1', home), []);
  })) p++; else f++;

  if (test('a folder that cannot be written says so instead of throwing', () => {
    const home = newHome();
    assert.equal(canRecordLaunches(home), true, 'the folder is made on first use');
    if (process.getuid?.() === 0) { console.log('    (skipped: root ignores file modes)'); return; }
    const dir = path.dirname(fileOf(home));
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o555);
    try {
      assert.equal(canRecordLaunches(home), false);
      assert.equal(recordLaunch({ sessionId: 's1', accountUuid: 'A', atMs: 1 }, home), false);
      cancelLaunch('s1', 1, home);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
    assert.equal(canRecordLaunches(home), true);
    recordLaunch({ sessionId: 's1', accountUuid: 'A', atMs: 1 }, home);
    fs.chmodSync(fileOf(home), 0o444);
    assert.equal(canRecordLaunches(home), false, 'a read-only file in a writable folder');
    assert.equal(recordLaunch({ sessionId: 's1', accountUuid: 'A', atMs: 2 }, home), false);
  })) p++; else f++;

  console.log(`\n  Passed: ${p}   Failed: ${f}`);
  return f;
}

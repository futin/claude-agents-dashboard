/** The CodeGraph clock chip's rules (`client/src/lib/codegraphClock.ts`): the WATCHERS meter and the Sync all key's ranking. */
import assert from 'node:assert';

import type { CodegraphRepo } from '../../shared/types.js';
import { syncAllKeyState, watchersReading } from '../../client/src/lib/codegraphClock.js';
import type { CodegraphAssessed, CodegraphLevel } from '../../client/src/lib/codegraphLevels.js';
import { ROW_SYNC_ALL_NEEDS_TOKEN_SUB, ROW_SYNC_ALL_NONE_SUB, rowSyncAllSub, watchersValue } from '../../client/src/lib/codegraphText.js';
import { READ_ONLY_TEXT } from '../../client/src/lib/writeRefusal.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Only `level` and `repo.watching` feed the meter, so the rest of the repo is left out. */
const repo = (level: CodegraphLevel, watching: boolean, order = 0): CodegraphAssessed =>
  ({ repo: { watching } as CodegraphRepo, problems: [], level, order });

export function run(): number {
  console.log('\n=== codegraphClock.ts ===\n');
  let p = 0, f = 0;

  if (test('watchersReading: two indexed repos, one watching, both quiet → half full, green', () => {
    assert.deepStrictEqual(watchersReading([repo('quiet', true), repo('quiet', false, 1)]), { value: watchersValue(1, 2), fraction: 0.5, tone: 'green' });
  })) p++; else f++;

  if (test('watchersReading: a Worth a look repo with no watcher turns it amber, even when every other repo watches', () => {
    assert.strictEqual(watchersReading([repo('quiet', true), repo('quiet', true, 1), repo('look', false, 2)]).tone, 'amber');
  })) p++; else f++;

  if (test('watchersReading: a Needs attention repo with no watcher and no look repo stays green', () => {
    assert.strictEqual(watchersReading([repo('needs', false), repo('quiet', true, 1)]).tone, 'green');
  })) p++; else f++;

  if (test('watchersReading: every repo unindexed → fraction 0, no divide by zero', () => {
    assert.deepStrictEqual(watchersReading([repo('none', false), repo('none', true, 1)]), { value: watchersValue(0, 0), fraction: 0, tone: 'green' });
  })) p++; else f++;

  if (test('syncAllKeyState: nothing behind outranks read-only and a missing token', () => {
    assert.deepStrictEqual(syncAllKeyState({ behindCount: 0, writeAccess: 'none', tokenMissing: true, pending: false }),
      { sub: ROW_SYNC_ALL_NONE_SUB, warn: false, disabled: true });
  })) p++; else f++;

  if (test('syncAllKeyState: 3 behind, read-only → read-only note, amber, off', () => {
    assert.deepStrictEqual(syncAllKeyState({ behindCount: 3, writeAccess: 'none', tokenMissing: false, pending: false }),
      { sub: READ_ONLY_TEXT, warn: true, disabled: true });
  })) p++; else f++;

  if (test('syncAllKeyState: 3 behind, token missing → needs-token note, amber, off', () => {
    assert.deepStrictEqual(syncAllKeyState({ behindCount: 3, writeAccess: 'open', tokenMissing: true, pending: false }),
      { sub: ROW_SYNC_ALL_NEEDS_TOKEN_SUB, warn: true, disabled: true });
  })) p++; else f++;

  if (test('syncAllKeyState: 3 behind, read-only and token missing → read-only wins', () => {
    assert.strictEqual(syncAllKeyState({ behindCount: 3, writeAccess: 'none', tokenMissing: true, pending: false }).sub, READ_ONLY_TEXT);
  })) p++; else f++;

  if (test('syncAllKeyState: 3 behind, writable, token stored, a run pending → count, not amber, off', () => {
    assert.deepStrictEqual(syncAllKeyState({ behindCount: 3, writeAccess: 'open', tokenMissing: false, pending: true }),
      { sub: rowSyncAllSub(3), warn: false, disabled: true });
  })) p++; else f++;

  if (test('syncAllKeyState: 3 behind, writable, token stored, nothing pending → count, usable', () => {
    assert.deepStrictEqual(syncAllKeyState({ behindCount: 3, writeAccess: 'open', tokenMissing: false, pending: false }),
      { sub: rowSyncAllSub(3), warn: false, disabled: false });
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

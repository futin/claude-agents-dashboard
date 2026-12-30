/** `pickInstallRecord`: which of a plugin's `installed_plugins.json` entries is the one to read. */
import assert from 'node:assert';

import { pickInstallRecord } from '../../server/lib/install-record.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== install record ===\n');
  let p = 0, f = 0;
  const project = { scope: 'project', installPath: '/p' };
  const local = { scope: 'local', installPath: '/l' };
  const user = { scope: 'user', installPath: '/u' };
  const cases: [name: string, entries: unknown, want: unknown][] = [
    ['the user record wins wherever it stands', [project, local, user], user],
    ['without a user record, the first', [project, local], project],
    ['entries that are not objects are skipped', [null, 'x', [], project], project],
    ['an empty list has none', [], null],
    ['an object is no list', {}, null],
    ['undefined is no list', undefined, null],
    ['a list with no object has none', [null, 'x'], null],
  ];
  for (const [name, entries, want] of cases) {
    if (test(name, () => { assert.deepStrictEqual(pickInstallRecord(entries), want); })) p++; else f++;
  }
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

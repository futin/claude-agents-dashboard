/** `isSafeSessionId` (server/lib/session-id.ts): the one shape a session id must have before it becomes a file name, a lookup key or a path segment. */
import assert from 'node:assert';

import { SAFE_SESSION_ID_RE, isSafeSessionId } from '../../server/lib/session-id.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== safe session id (lib/session-id.ts) ===\n');
  let p = 0, f = 0;

  for (const id of ['abc-123_X.y', '11111111-1111-4111-8111-111111111111']) {
    if (test(`${JSON.stringify(id)} is safe`, () => {
      assert.strictEqual(isSafeSessionId(id), true);
      assert.ok(SAFE_SESSION_ID_RE.test(id));
    })) p++; else f++;
  }
  for (const id of ['', '../x', 'a/b', 'a b', 'a\nb', 'a\n', '%2e%2e', undefined, null, 42, ['abc']]) {
    if (test(`${JSON.stringify(id) ?? 'undefined'} is not`, () => { assert.strictEqual(isSafeSessionId(id), false); })) p++; else f++;
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

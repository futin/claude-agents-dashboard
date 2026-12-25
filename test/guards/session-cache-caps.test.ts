/**
 * One cap for every per-session cache a poll reads (#635, #855): a cache that holds fewer sessions than all devices poll together misses on every read, and
 * each transcript is folded again from byte 0 on every tick. The cap was raised in `tasks.ts` alone once, and the next poller met two caches that had kept
 * their own 32. So `SESSION_CACHE_MAX` (`server/lib/jsonl-tail.ts`) is held above the polled set here, and a transcript follower with a number of its own
 * fails unless it is listed with the reason that number is right.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SCAN_CAPS, SPEND_BATCH_MAX } from '../../server/api.js';
import { SESSION_CACHE_MAX } from '../../server/lib/jsonl-tail.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', 'lib');

/** File in `server/lib` → why its own cap is right. */
const EXCEPTIONS: Record<string, string> = {
  'pr-detect.ts': 'only the open chat drawer reads it, one session per device'
};

/** The caps a source declares with a number of its own although it follows transcripts through `jsonl-tail.js`. Comments are stripped first. */
export function ownCaps(src: string): string[] {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  if (!/\bfrom\s+['"][^'"]*\/jsonl-tail\.js['"]/.test(code)) return [];
  return [...code.matchAll(/\b(?:const|let)\s+(MAX_ENTRIES|MEMO_MAX|CACHE_MAX)\b[^=;\n]*=\s*\d/g)].map(m => m[1]!);
}

export function run(): number {
  console.log('\n=== per-session caches share SESSION_CACHE_MAX ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(test('SESSION_CACHE_MAX holds four devices at the row limit, and more than one spend batch', () => {
    assert.ok(SESSION_CACHE_MAX >= 4 * SCAN_CAPS.limit, `${SESSION_CACHE_MAX} < 4 × ${SCAN_CAPS.limit}`);
    assert.ok(SESSION_CACHE_MAX > SPEND_BATCH_MAX, `${SESSION_CACHE_MAX} <= ${SPEND_BATCH_MAX}`);
  }));

  r(test('the scanner finds a numeric cap in a follower, and passes the shared constant, comments and other files', () => {
    const follower = "import {\n  createTail\n} from './jsonl-tail.js';\n";
    assert.deepStrictEqual(ownCaps(`${follower}const MAX_ENTRIES = 32;`), ['MAX_ENTRIES']);
    assert.deepStrictEqual(ownCaps(`${follower}export const MEMO_MAX: number = 1_024;\nlet CACHE_MAX = 8;`), ['MEMO_MAX', 'CACHE_MAX']);
    assert.deepStrictEqual(ownCaps(`${follower}const MAX_ENTRIES = SESSION_CACHE_MAX;\n// const MAX_ENTRIES = 32;\n/* const MEMO_MAX = 1; */`), []);
    assert.deepStrictEqual(ownCaps('const MAX_ENTRIES = 32;'), []);
  }));

  const found = fs.readdirSync(LIB).filter(name => name.endsWith('.ts') && ownCaps(fs.readFileSync(path.join(LIB, name), 'utf8')).length > 0);

  r(test('no file in server/lib that follows transcripts declares a cap of its own', () => {
    const bad = found.filter(name => !(name in EXCEPTIONS)).map(name => `server/lib/${name}`);
    assert.deepStrictEqual(bad, [], `use SESSION_CACHE_MAX from jsonl-tail.ts in ${bad.join(', ')}`);
  }));

  r(test('every exception still declares a cap', () => {
    assert.deepStrictEqual(Object.keys(EXCEPTIONS).filter(name => !found.includes(name)), [], 'remove the exception');
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

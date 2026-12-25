/**
 * A time the server sent is compared with `serverNow()` (`client/src/lib/serverClock.ts`), never with the browser's own clock, which on a phone can be a
 * minute off. Every `Date.now()` and argument-less `new Date()` under `client/src/` is therefore in `serverClock.ts` itself or in a file listed below with
 * the reason that its reads are right and how many it has, so a new read fails here by file name wherever it is added. Derived from the source.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = path.join(ROOT, 'client', 'src');
const CLOCK = 'lib/serverClock.ts';

/** Files (relative to `client/src/`) that read the browser's clock on purpose: how many reads, and why each is right. A new entry needs a reason as concrete. */
const BROWSER_CLOCK: Record<string, { reads: number; why: string }> = {
  'components/MessagePanel.tsx': { reads: 2, why: 'the reply deadline is anchored to the moment the answer arrived, on this clock (replyDeadlineMs)' },
  'components/management/GitClockChip.tsx': { reads: 2, why: 'the server times it reads are moved onto this clock by skewMs, to the millisecond' },
  'components/usage/UsageHistory.tsx': { reads: 1, why: 'reads the browser\'s timezone offset, not the time' },
  'hooks/useDictation.ts': { reads: 2, why: 'times its own recording' },
  'hooks/useGitQuick.ts': { reads: 1, why: 'stamps its own note, which expires against the arrival of a stats answer on this clock' },
  'hooks/useGitStats.ts': { reads: 1, why: 'the arrival time skewMs is measured from' },
  'hooks/useGitSync.ts': { reads: 2, why: 'times the launches gitSyncRuns.ts stamped' },
  'hooks/useWebNotify.ts': { reads: 3, why: 'times its own announcements, and how long a beep waited for the audio to open' },
  'lib/gitSyncRuns.ts': { reads: 2, why: 'stamps the launches, which only this clock times' },
};

/** How many times the source reads the browser's clock: `Date.now()` and `new Date()` with no argument. Comments are stripped first. */
export function clockReads(src: string): number {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return [...code.matchAll(/\bDate\s*\.\s*now\s*\(|\bnew\s+Date\s*\(\s*\)/g)].length;
}

/** Every `.ts`/`.tsx` file under `client/src/`, recursively, sorted, as paths relative to it. */
function clientFiles(): string[] {
  return (fs.readdirSync(SRC, { recursive: true }) as string[]).map(n => n.split(path.sep).join('/')).filter(n => /\.tsx?$/.test(n)).sort();
}

export function run(): number {
  console.log('\n=== server times are compared with serverNow ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(test('the scanner counts Date.now() and new Date(), and passes a dated new Date, serverNow and comments', () => {
    assert.strictEqual(clockReads('const a = Date.now(); const b = new Date();'), 2);
    assert.strictEqual(clockReads('const f = (now = Date.now()) => now;'), 1);
    assert.strictEqual(clockReads('new Date(ms); new Date(serverNow()); serverNow(); Date.parse(iso);'), 0);
    assert.strictEqual(clockReads('// Date.now()\n/* new Date() */\n/** `Date.now()` */'), 0);
  }));

  const reads = new Map(clientFiles().map(n => [n, clockReads(fs.readFileSync(path.join(SRC, n), 'utf8'))]));

  r(test('the scan reaches serverClock.ts, whose two reads are the arrival time and the clock itself', () => {
    assert.strictEqual(reads.get(CLOCK), 2);
  }));

  r(test('no other client file reads the browser clock, unless it is listed with its reason and its number of reads', () => {
    const bad = [...reads].filter(([n, count]) => n !== CLOCK && count > (BROWSER_CLOCK[n]?.reads ?? 0)).map(([n, count]) => `${n} (${count})`);
    assert.deepStrictEqual(bad, [],
      `${bad.join(', ')}: compare a server time with serverNow() (client/src/lib/serverClock.ts), not the browser's clock — or, when both sides are the ` +
      'browser\'s own clock, list the read in BROWSER_CLOCK in test/guards/server-clock.test.ts with the reason');
  }));

  r(test('every listed file still has exactly the reads its entry says (no dead entries)', () => {
    for (const [n, { reads: want }] of Object.entries(BROWSER_CLOCK)) {
      assert.ok(reads.has(n), `${n} is listed but no longer exists`);
      assert.strictEqual(reads.get(n), want, `${n} is listed with ${want} reads and has ${reads.get(n)} — correct the entry, or drop it at 0`);
    }
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

/**
 * `warmListing` (#721): the first walk of a root — every readdir and every stat, ~100 ms over 3700 transcripts on this machine (2026-12-03) — run in
 * slices, so the sessions poll and the startup warms never hold the event loop for the whole walk. Once the stat tiers are seeded a walk is cheap, and
 * the warm leaves it to `sharedListing`.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { listTranscripts, resetStatRefCount, statRefCount } from '../../server/lib/scan.js';
import { listingWalkStats, resetListingCache, sharedListing, warmListing } from '../../server/lib/transcript-listing.js';
import { setWarmSliceMs } from '../../server/lib/transcript.js';

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A projects root with `perDir` transcripts in each of `dirs` project dirs. */
function root(dirs: number, perDir: number): string {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-lw-'));
  for (let d = 0; d < dirs; d++) {
    fs.mkdirSync(path.join(r, `-p${d}`));
    for (let f = 0; f < perDir; f++) fs.writeFileSync(path.join(r, `-p${d}`, `s${d}-${f}.jsonl`), '{}\n');
  }
  return r;
}
const files = (refs: readonly { file: string }[]): string[] => refs.map(r => r.file).sort();

export async function run(): Promise<number> {
  console.log('\n=== warmListing (lib/transcript-listing.ts) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  check(await testAsync('a cold warm publishes the same refs a synchronous walk lists, and a sharedListing inside the max age walks nothing more', async () => {
    const r = root(3, 2);
    resetListingCache();
    const now = Date.now();
    await warmListing(r, now, 1000);
    assert.deepStrictEqual(listingWalkStats(), { walks: 0, slicedWalks: 1 });
    resetStatRefCount();
    const held = sharedListing(r, now, 1000);
    assert.strictEqual(statRefCount(), 0, 'the held listing was walked again');
    assert.deepStrictEqual(files(held), files(listTranscripts(r)));
    assert.strictEqual(held.length, 6);
    resetListingCache();
  }));

  check(await testAsync('a cold warm yields between files: a setImmediate queued first runs before it settles', async () => {
    const r = root(2, 2);
    resetListingCache();
    setWarmSliceMs(0);
    try {
      const order: string[] = [];
      setImmediate(() => order.push('immediate'));
      await warmListing(r, Date.now(), 1000).then(() => order.push('warm'));
      assert.deepStrictEqual(order, ['immediate', 'warm']);
    } finally { setWarmSliceMs(null); resetListingCache(); }
  }));

  check(await testAsync('two concurrent cold warms share one walk, statting each file once', async () => {
    const r = root(2, 3);
    resetListingCache();
    resetStatRefCount();
    const now = Date.now();
    await Promise.all([warmListing(r, now, 1000), warmListing(r, now, 1000)]);
    assert.strictEqual(statRefCount(), 6);
    assert.deepStrictEqual(listingWalkStats(), { walks: 0, slicedWalks: 1 });
    resetListingCache();
  }));

  check(await testAsync('a warm with a held listing inside the max age stats nothing', async () => {
    const r = root(1, 2);
    resetListingCache();
    const now = Date.now();
    sharedListing(r, now, 1000);
    resetStatRefCount();
    await warmListing(r, now + 500, 1000);
    assert.strictEqual(statRefCount(), 0);
    assert.deepStrictEqual(listingWalkStats(), { walks: 1, slicedWalks: 0 });
    resetListingCache();
  }));

  check(await testAsync('once the tiers are seeded, a warm past the max age leaves the walk to sharedListing, which sees a file added since', async () => {
    const r = root(1, 1);
    resetListingCache();
    const now = Date.now();
    await warmListing(r, now, 1000);
    fs.writeFileSync(path.join(r, '-p0', 'late.jsonl'), '{}\n');
    await warmListing(r, now + 2000, 1000);
    assert.deepStrictEqual(listingWalkStats(), { walks: 0, slicedWalks: 1 }, 'a seeded warm walked');
    assert.strictEqual(sharedListing(r, now + 2000, 1000).length, 2);
    assert.deepStrictEqual(listingWalkStats(), { walks: 1, slicedWalks: 1 });
    resetListingCache();
  }));

  check(await testAsync('a cold warm over a missing root resolves with an empty listing', async () => {
    resetListingCache();
    const now = Date.now();
    await warmListing(path.join(os.tmpdir(), 'cad-lw-absent-' + process.pid), now, 1000);
    assert.deepStrictEqual(sharedListing(path.join(os.tmpdir(), 'cad-lw-absent-' + process.pid), now, 1000), []);
    resetListingCache();
  }));

  console.log(`\nwarmListing: ${ok}/${total} passed`);
  return total - ok;
}

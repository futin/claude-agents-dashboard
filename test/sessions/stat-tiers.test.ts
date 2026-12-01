/**
 * Tiered stats in the transcript walk (#662, `StatTiers` in `server/lib/scan.ts`): a file seen recently is stat-ed on every walk, a long-idle one is
 * re-stat-ed round-robin over the cold cycle. Fixture root, injected clock, `statRefCount()` as the counter.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { testAsync } from '../api-harness.js';
import { createStatTiers, listTranscripts, resetStatRefCount, statRefCount } from '../../server/lib/scan.js';
import type { TranscriptRef } from '../../server/lib/scan.js';
import { resetListingCache, sharedListing } from '../../server/lib/transcript-listing.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const HOT = 7 * DAY;
const CYCLE = 30_000;

interface Fixture { root: string; dir: string; file: (name: string) => string; plant: (name: string, ageMs: number, t0: number) => string }

function fixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-tiers-'));
  const dir = path.join(root, '-proj');
  fs.mkdirSync(dir);
  const file = (name: string): string => path.join(dir, `${name}.jsonl`);
  return {
    root, dir, file,
    plant(name, ageMs, t0) {
      const f = file(name);
      fs.writeFileSync(f, '{"type":"user"}\n');
      const at = (t0 - ageMs) / 1000;
      fs.utimesSync(f, at, at);
      return f;
    }
  };
}

/** Stats one walk took, and its refs by id. */
function walk(fx: Fixture, tiers: ReturnType<typeof createStatTiers> | undefined, nowMs: number): { stats: number; refs: Map<string, TranscriptRef> } {
  resetStatRefCount();
  const refs = listTranscripts(fx.root, tiers, nowMs);
  return { stats: statRefCount(), refs: new Map(refs.map(r => [r.id, r])) };
}

export async function run(): Promise<number> {
  console.log('\n=== tiered transcript walk (#662) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };
  const made: string[] = [];
  const tiered = (): ReturnType<typeof createStatTiers> => createStatTiers({ hotAfterMs: HOT, coldCycleMs: CYCLE });
  /** H an hour old, C1 and C2 thirty days old, against a real-time t0. */
  const three = (): { fx: Fixture; t0: number } => {
    const fx = fixture();
    made.push(fx.root);
    const t0 = Date.now();
    fx.plant('H', HOUR, t0);
    fx.plant('C1', 30 * DAY, t0);
    fx.plant('C2', 30 * DAY, t0);
    return { fx, t0 };
  };

  check(await testAsync('no tiers argument: every walk stats every file', async () => {
    const { fx, t0 } = three();
    assert.equal(walk(fx, undefined, t0).stats, 3);
    assert.equal(walk(fx, undefined, t0 + 1000).stats, 3);
  }));

  check(await testAsync('first walk stats all; 1 s later the hot file plus ceil(2 × 1000 / 30000) = 1 cold; a full cycle later all three', async () => {
    const { fx, t0 } = three();
    const tiers = tiered();
    assert.equal(walk(fx, tiers, t0).stats, 3);
    assert.equal(walk(fx, tiers, t0 + 1000).stats, 2);
    assert.equal(walk(fx, tiers, t0 + 31_000).stats, 3);
  }));

  check(await testAsync('an append to a cold file shows within one cycle of 1 s walks, and every walk after stats it (it is hot now)', async () => {
    const { fx, t0 } = three();
    const tiers = tiered();
    const first = walk(fx, tiers, t0).refs.get('C1')!;
    fs.appendFileSync(fx.file('C1'), '{"type":"assistant"}\n');
    let seenAt: number | null = null;
    for (let t = t0 + 1000; t <= t0 + CYCLE; t += 1000) {
      const ref = walk(fx, tiers, t).refs.get('C1')!;
      if (ref.size !== first.size) { seenAt = t; break; }
    }
    assert.ok(seenAt !== null, 'the append never reached the listing within one cycle');
    for (let t = seenAt! + 1000; t <= seenAt! + 5000; t += 1000) {
      const w = walk(fx, tiers, t);
      assert.ok(w.stats >= 2, `walk at +${t - t0} stat-ed only ${w.stats} — C1 should be hot with H`);
    }
    // A second append is seen on the very next 1 s walk, not a cycle later.
    fs.appendFileSync(fx.file('C1'), '{"type":"assistant"}\n');
    const size = fs.statSync(fx.file('C1')).size;
    assert.equal(walk(fx, tiers, seenAt! + 6000).refs.get('C1')!.size, size, 'a hot file is stat-ed on every walk');
  }));

  check(await testAsync('a file created between walks is listed on the very next walk with its real mtime', async () => {
    const { fx, t0 } = three();
    const tiers = tiered();
    walk(fx, tiers, t0);
    const n = fx.plant('N', 40 * DAY, t0);
    const ref = walk(fx, tiers, t0 + 10).refs.get('N');
    assert.ok(ref, 'N missing from the next walk');
    assert.equal(ref.mtimeMs, fs.statSync(n).mtimeMs);
  }));

  check(await testAsync('a deleted hot file leaves on the next walk; a deleted cold file no later than one cycle later', async () => {
    const { fx, t0 } = three();
    const tiers = tiered();
    walk(fx, tiers, t0);
    fs.rmSync(fx.file('H'));
    assert.equal(walk(fx, tiers, t0 + 1000).refs.has('H'), false);
    fs.rmSync(fx.file('C2'));
    let gone = false;
    for (let t = t0 + 2000; t <= t0 + 2000 + CYCLE; t += 1000) {
      if (!walk(fx, tiers, t).refs.has('C2')) { gone = true; break; }
    }
    assert.ok(gone, 'C2 still listed a full cycle after its deletion');
  }));

  check(await testAsync('a hot file whose mtime ages past hotAfterMs moves to the cold tier', async () => {
    const { fx, t0 } = three();
    const tiers = tiered();
    walk(fx, tiers, t0);
    assert.equal(walk(fx, tiers, t0 + 1000).stats, 2, 'H hot + 1 cold');
    const later = t0 + 8 * DAY;
    assert.equal(walk(fx, tiers, later).stats, 3, 'a full cycle has passed: the whole cold set');
    assert.equal(walk(fx, tiers, later + 1000).stats, 1, 'H is cold now: ceil(3 × 1000 / 30000) = 1 cold, no hot');
  }));

  check(await testAsync('the held listing walks with tiers, and resetListingCache clears them (the next walk stats every file)', async () => {
    const { fx, t0 } = three();
    resetListingCache();
    try {
      resetStatRefCount();
      sharedListing(fx.root, t0, 0);
      assert.equal(statRefCount(), 3);
      resetStatRefCount();
      sharedListing(fx.root, t0 + 1000, 0);
      assert.equal(statRefCount(), 2, 'the held listing stat-ed every file: no tiers');
      resetListingCache();
      resetStatRefCount();
      sharedListing(fx.root, t0 + 2000, 0);
      assert.equal(statRefCount(), 3, 'resetListingCache left the tier state behind');
    } finally { resetListingCache(); }
  }));

  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
  console.log(`\ntiered walk: ${ok}/${total} passed`);
  return total - ok;
}

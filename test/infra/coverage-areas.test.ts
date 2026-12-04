/**
 * `scripts/coverage-areas.ts` — the per-area floors `pnpm test:coverage` checks after c8 (#687): the view layer and everything else are summed apart from
 * c8's json-summary, and each must clear its own floors. Fed hand-made summaries; the last case runs the script on a file to pin its exit codes.
 */
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AREAS, areaTotals, breaches, isView, type Summary, type SummaryEntry } from '../../scripts/coverage-areas.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TSX = path.join(REPO, 'node_modules', '.bin', 'tsx');
const ROOT = '/repo';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A summary entry with the same covered/total on every metric. */
function entry(covered: number, total: number): SummaryEntry {
  const m = { total, covered };
  return { statements: m, branches: m, functions: m, lines: m };
}

export function run(): number {
  console.log('\n=== coverage areas (scripts/coverage-areas.ts) ===\n');
  let p = 0, f = 0;
  const ok = (name: string, fn: () => void): void => { if (test(name, fn)) p++; else f++; };

  ok('isView: components, App.tsx and main.tsx are views; hooks, lib, server and a components-named file elsewhere are not', () => {
    for (const v of ['client/src/components/Chevron.tsx', 'client/src/components/sessions/Row.tsx', 'client/src/App.tsx', 'client/src/main.tsx']) {
      assert.strictEqual(isView(v), true, v);
    }
    for (const v of ['client/src/hooks/usePins.ts', 'client/src/lib/format.ts', 'server/lib/scan.ts', 'client/src/componentsX.ts', 'server/components/a.ts']) {
      assert.strictEqual(isView(v), false, v);
    }
  });

  ok('areaTotals sums each area apart, skips the total key and strips the root prefix', () => {
    const s: Summary = {
      total: entry(999, 999),
      [`${ROOT}/client/src/components/A.tsx`]: entry(1, 10),
      [`${ROOT}/client/src/App.tsx`]: entry(0, 10),
      [`${ROOT}/server/lib/a.ts`]: entry(45, 50),
      [`${ROOT}/client/src/hooks/useX.ts`]: entry(45, 50)
    };
    const t = areaTotals(s, ROOT);
    assert.deepStrictEqual(t.views.statements, { total: 20, covered: 1, pct: 5 });
    assert.deepStrictEqual(t['non-view'].lines, { total: 100, covered: 90, pct: 90 });
  });

  ok('an area with nothing measured reads 100%, so an empty area never fails its floor', () => {
    const t = areaTotals({ [`${ROOT}/server/a.ts`]: entry(9, 10) }, ROOT);
    assert.strictEqual(t.views.functions.pct, 100);
    assert.deepStrictEqual(breaches(t), []);
  });

  ok('breaches names each area and metric under its floor, and a value equal to the floor passes', () => {
    const areas = [{ name: 'non-view', floors: { statements: 90, branches: 90, functions: 91, lines: 90 } }];
    const t = areaTotals({ [`${ROOT}/server/a.ts`]: entry(90, 100) }, ROOT);
    assert.deepStrictEqual(breaches(t, areas), ['non-view functions 90.00% < 91%']);
  });

  ok('AREAS gates non-view at 90 on all four metrics, and views on all four', () => {
    const nonView = AREAS.find(a => a.name === 'non-view');
    assert.ok(nonView, 'non-view area');
    for (const v of Object.values(nonView.floors)) assert.ok(v >= 90, `non-view floor ${v} >= 90`);
    const views = AREAS.find(a => a.name === 'views');
    assert.ok(views && Object.keys(views.floors).length === 4, 'views gated on four metrics');
  });

  ok('the script exits 0 when every area clears, 1 on a breach naming it, 2 with no summary', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cov-areas-'));
    try {
      const good = path.join(dir, 'good.json');
      fs.writeFileSync(good, JSON.stringify({ [`${REPO}/server/a.ts`]: entry(95, 100), [`${REPO}/client/src/App.tsx`]: entry(95, 100) }));
      const r0 = spawnSync(TSX, ['scripts/coverage-areas.ts', good], { cwd: REPO, encoding: 'utf8' });
      assert.strictEqual(r0.status, 0, r0.stdout + r0.stderr);
      const bad = path.join(dir, 'bad.json');
      fs.writeFileSync(bad, JSON.stringify({ [`${REPO}/server/a.ts`]: entry(80, 100) }));
      const r1 = spawnSync(TSX, ['scripts/coverage-areas.ts', bad], { cwd: REPO, encoding: 'utf8' });
      assert.strictEqual(r1.status, 1, r1.stdout + r1.stderr);
      assert.match(r1.stderr, /non-view statements 80\.00% < 90%/);
      const r2 = spawnSync(TSX, ['scripts/coverage-areas.ts', path.join(dir, 'missing.json')], { cwd: REPO, encoding: 'utf8' });
      assert.strictEqual(r2.status, 2, r2.stdout + r2.stderr);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

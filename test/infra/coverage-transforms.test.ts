/**
 * `scripts/coverage-transforms.ts` — the `pnpm test:coverage` check that no repo file ran as two different code bodies, which c8 would merge into wrong
 * numbers (#687). The pure half is fed hand-made V8 coverage records; the last two cases spawn real tsx children under NODE_V8_COVERAGE, so the reason the
 * check exists — a `.ts` child outside the repo runs the repo as CommonJS, a `.mts` one as ESM like the test runner — is pinned against tsx itself.
 */
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { mixedTransforms, readCoverageDir, type V8CoverageFile } from '../../scripts/coverage-transforms.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TSX = path.join(REPO, 'node_modules', '.bin', 'tsx');
const ROOT = '/repo';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** One process's coverage file: each entry is a URL plus the line lengths of the code it ran, or none for a file run untransformed. */
function proc(...files: [string, number[] | null][]): V8CoverageFile {
  const cache: V8CoverageFile['source-map-cache'] = {};
  for (const [url, lengths] of files) if (lengths) cache[url] = { lineLengths: lengths };
  return { result: files.map(([url]) => ({ url })), 'source-map-cache': cache };
}

const u = (rel: string): string => pathToFileURL(path.join(ROOT, rel)).href;

/** Runs a tsx child at `script` that imports `server/lib/atomic-write.ts`, collecting its coverage into `covDir`. */
function runChild(script: string, covDir: string): void {
  fs.writeFileSync(script, `import { writeFileAtomic } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'server', 'lib', 'atomic-write.ts')).href)};\n`
    + `if (typeof writeFileAtomic !== 'function') process.exit(3);\n`);
  const r = spawnSync(TSX, [script], { cwd: REPO, encoding: 'utf8', env: { ...process.env, NODE_V8_COVERAGE: covDir } });
  assert.strictEqual(r.status, 0, `child ${path.basename(script)} failed: ${r.stderr}`);
}

export function run(): number {
  console.log('\n=== coverage-transforms.ts (one transform per file) ===\n');
  let p = 0, f = 0;
  const ok = (name: string, fn: () => void): void => { if (test(name, fn)) p++; else f++; };

  ok('a file every process ran as the same code is not reported', () => {
    assert.deepStrictEqual(mixedTransforms([proc([u('server/a.ts'), [10, 20]]), proc([u('server/a.ts'), [10, 20]])], ROOT), []);
  });

  ok('a file two processes ran as different code is reported once, with both sizes, sorted by path', () => {
    const got = mixedTransforms([
      proc([u('server/b.ts'), [10, 20]], [u('server/a.ts'), [5]]),
      proc([u('server/b.ts'), [12, 20]], [u('server/a.ts'), [6]]),
      proc([u('server/b.ts'), [10, 20]]),
    ], ROOT);
    assert.deepStrictEqual(got, [{ file: 'server/a.ts', sizes: [5, 6] }, { file: 'server/b.ts', sizes: [30, 32] }]);
  });

  ok('one process ran it untransformed, another through a source map → reported as raw against the size', () => {
    assert.deepStrictEqual(mixedTransforms([proc([u('plugin/x.mjs'), null]), proc([u('plugin/x.mjs'), [9]])], ROOT), [{ file: 'plugin/x.mjs', sizes: ['raw', 9] }]);
  });

  ok('files outside the root, under node_modules, and node: built-ins are ignored even when mixed', () => {
    const got = mixedTransforms([
      proc(['file:///elsewhere/a.ts', [1]], [u('node_modules/pkg/i.js'), [1]], ['node:fs', null], [u('../repo-two/a.ts'), [1]]),
      proc(['file:///elsewhere/a.ts', [2]], [u('node_modules/pkg/i.js'), [2]], ['node:fs', [3]], [u('../repo-two/a.ts'), [2]]),
    ], ROOT);
    assert.deepStrictEqual(got, []);
  });

  ok('a root given with a trailing slash matches the same files', () => {
    assert.strictEqual(mixedTransforms([proc([u('a.ts'), [1]]), proc([u('a.ts'), [2]])], ROOT + '/').length, 1);
  });

  ok('readCoverageDir reads only coverage-*.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-covtx-'));
    fs.writeFileSync(path.join(dir, 'coverage-1-2-0.json'), JSON.stringify(proc([u('a.ts'), [1]])));
    fs.writeFileSync(path.join(dir, 'other.json'), '{not json');
    fs.writeFileSync(path.join(dir, 'coverage-notes.txt'), 'x');
    assert.deepStrictEqual(readCoverageDir(dir).map(c => c.result[0].url), [u('a.ts')]);
  });

  ok('real tsx: two .mts children outside the repo run a repo module as the same code', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-covtx-'));
    const cov = path.join(dir, 'cov');
    runChild(path.join(dir, 'one.mts'), cov);
    runChild(path.join(dir, 'two.mts'), cov);
    const procs = readCoverageDir(cov);
    const ran = procs.filter(c => c.result.some(r => r.url.endsWith('/server/lib/atomic-write.ts')));
    assert.strictEqual(ran.length, 2, 'each child ran the module');
    assert.deepStrictEqual(mixedTransforms(procs, REPO).filter(m => m.file === 'server/lib/atomic-write.ts'), []);
  });

  ok('real tsx: a .ts child outside the repo runs the same module as different code than a .mts one — the case the check catches', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-covtx-'));
    const cov = path.join(dir, 'cov');
    runChild(path.join(dir, 'esm.mts'), cov);
    runChild(path.join(dir, 'cjs.ts'), cov);
    const hit = mixedTransforms(readCoverageDir(cov), REPO).find(m => m.file === 'server/lib/atomic-write.ts');
    assert.ok(hit && hit.sizes.length === 2, `atomic-write.ts ran as two transforms: ${JSON.stringify(hit)}`);
  });

  ok('CLI: exit 1 naming each mixed file, exit 0 on one transform each, exit 2 with no directory', () => {
    const script = path.join(REPO, 'scripts', 'coverage-transforms.ts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-covtx-'));
    const file = pathToFileURL(path.join(REPO, 'server', 'lib', 'paths.ts')).href;
    fs.writeFileSync(path.join(dir, 'coverage-1-1-0.json'), JSON.stringify(proc([file, [4]])));
    const env = { ...process.env, NODE_V8_COVERAGE: '' };
    const clean = spawnSync(TSX, [script, dir], { encoding: 'utf8', env });
    assert.strictEqual(clean.status, 0, clean.stderr);
    fs.writeFileSync(path.join(dir, 'coverage-2-1-0.json'), JSON.stringify(proc([file, [5]])));
    const mixed = spawnSync(TSX, [script, dir], { encoding: 'utf8', env });
    assert.strictEqual(mixed.status, 1);
    assert.match(mixed.stderr, /1 files ran under two transforms[\s\S]*server\/lib\/paths\.ts \(4, 5\)[\s\S]*\.mts/);
    assert.strictEqual(spawnSync(TSX, [script], { encoding: 'utf8', env }).status, 2);
  });

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

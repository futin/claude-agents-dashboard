/**
 * Pins `pnpm test:coverage` (#687): one c8 process over all three suites — `test/run-all.ts`, kaizen's and git-sync's `node --test` suites — so the report
 * is one merged table, git-sync is counted once rather than reading 0% because its tests live outside `pnpm test`, and a failing suite or a total under
 * its threshold exits non-zero, and a file loaded under two transforms fails `scripts/coverage-transforms.ts`. The suite globs are read from `test` and `test:skills`, so a suite moved there and not here fails at once.
 * After c8, `scripts/coverage-areas.ts` gates the view layer and the rest on floors of their own, and `.github/workflows/coverage.yml` runs it all on main.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findRepoRoot } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const METRICS = ['statements', 'branches', 'functions', 'lines'] as const;

/** How many times `needle` occurs in `hay`, literally. */
function count(hay: string, needle: string): number {
  return hay.split(needle).length - 1;
}

/** The `node --test <glob>` targets one package.json script names. */
export function nodeTestGlobs(script: string): string[] {
  return script.match(/[^\s;'"]+\.test\.mjs/g) ?? [];
}

/** True when a TypeScript source has no runtime statement — only imports, types and interfaces — so v8 never counts it as loaded code. */
export function isTypeOnly(src: string): boolean {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  return !/^\s*(export\s+)?(default\b|(async\s+)?function\b|const\b|let\b|var\b|class\b|enum\b)|^\s*export\s*(\*|\{[^}]*\}\s*from)/m.test(code);
}

export function run(): number {
  console.log('\n=== coverage config (pnpm test:coverage) ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const scripts: Record<string, string> = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts;
  const cov = scripts['test:coverage'] ?? '';
  const rc = JSON.parse(fs.readFileSync(path.join(root, '.c8rc.json'), 'utf8'));
  const ok = (name: string, fn: () => void): void => { if (test(name, fn)) p++; else f++; };

  ok('isTypeOnly: interfaces and type imports are type-only; a const, function or re-export is not', () => {
    assert.strictEqual(isTypeOnly(`import type { A } from './a';\nexport interface B { a: A }\nexport type C = B;\n`), true);
    assert.strictEqual(isTypeOnly(`// export const x = 1;\n/* function f() {} */\nexport interface B {}\n`), true);
    assert.strictEqual(isTypeOnly(`export interface B {}\nexport const x = 1;\n`), false);
    assert.strictEqual(isTypeOnly(`export function f() {}\n`), false);
    assert.strictEqual(isTypeOnly(`export { a } from './a';\n`), false);
    assert.strictEqual(isTypeOnly(`export * from './a';\n`), false);
  });

  ok('test:coverage is one c8 process', () => {
    assert.match(cov, /^c8 /, `test:coverage must start with "c8 ", got: ${cov}`);
    assert.strictEqual(count(cov, 'c8 '), 1, 'a second c8 would split the report');
  });

  ok('test:coverage runs run-all.ts and every node --test glob of `test` and `test:skills`, each exactly once', () => {
    const globs = [...nodeTestGlobs(scripts.test), ...nodeTestGlobs(scripts['test:skills'])];
    assert.ok(globs.some(g => g.includes('kaizen')) && globs.some(g => g.includes('git-sync')), `globs read: ${globs.join(', ')}`);
    for (const needle of ['tsx test/run-all.ts', ...globs]) assert.strictEqual(count(cov, needle), 1, `${needle} in: ${cov}`);
  });

  ok('test:coverage exits non-zero when any one suite fails, not only the last', () => {
    const exits = [...cov.matchAll(/(\w+)=\$\?/g)].map(m => m[1]);
    assert.strictEqual(exits.length, 4, `each suite's exit and the transform check's are captured: ${cov}`);
    for (const v of exits) assert.ok(cov.includes(`[ $${v} -eq 0 ]`), `$${v} is checked in: ${cov}`);
  });

  ok('test:coverage runs the transform check after every suite, on the directory c8 collects into', () => {
    const check = cov.indexOf('tsx scripts/coverage-transforms.ts "$NODE_V8_COVERAGE"');
    assert.ok(check > 0, `the check runs on $NODE_V8_COVERAGE in: ${cov}`);
    for (const needle of ['tsx test/run-all.ts', ...nodeTestGlobs(cov)]) assert.ok(cov.indexOf(needle) < check, `${needle} runs before the check`);
  });

  ok('.c8rc.json gates all four metrics over --all', () => {
    assert.strictEqual(rc.all, true, 'all: true, or a file no test loads would not count');
    assert.strictEqual(rc['check-coverage'], true);
    for (const m of METRICS) assert.ok(typeof rc[m] === 'number' && rc[m] > 0 && rc[m] <= 100, `${m}: ${rc[m]}`);
  });

  ok('.c8rc.json counts the plugin (git-sync included) and never test/ or the built client', () => {
    assert.ok(rc.include.includes('plugin/**'), 'plugin/** included');
    for (const x of ['test/**', 'client/dist/**']) assert.ok(rc.exclude.includes(x), `${x} excluded`);
  });

  ok('every file .c8rc.json excludes by name exists and has no runtime code', () => {
    const named = (rc.exclude as string[]).filter(x => !x.includes('*'));
    assert.ok(named.length > 0);
    for (const file of named) {
      const abs = path.join(root, file);
      assert.ok(fs.existsSync(abs), `${file} is gone — drop it from exclude`);
      assert.ok(isTypeOnly(fs.readFileSync(abs, 'utf8')), `${file} has runtime code — it must be covered, not excluded`);
    }
  });

  ok('test:coverage runs the per-area check after c8, only when c8 passed, on the json-summary c8 writes', () => {
    assert.ok(cov.endsWith("' && tsx scripts/coverage-areas.ts"), `the area check follows the c8 command: ${cov}`);
    assert.ok((rc.reporter as string[]).includes('json-summary'), 'json-summary reporter, which coverage-areas.ts reads');
  });

  ok('coverage.yml runs pnpm test:coverage on every push to main and on demand', () => {
    const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'coverage.yml'), 'utf8');
    assert.match(wf, /^on:\n {2}push:\n {4}branches: \[main\]\n {2}workflow_dispatch:/m, 'push to main + workflow_dispatch');
    assert.match(wf, /^\s+pnpm install --frozen-lockfile\n\s+pnpm test:coverage$/m, 'install, then the one coverage command');
  });

  ok('the report directory is gitignored', () => {
    assert.ok(fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n').includes(`${rc['report-dir']}/`), `${rc['report-dir']}/ in .gitignore`);
  });

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

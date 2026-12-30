/**
 * `scripts/ci-scope.ts` — the CI check command that runs only what a PR's diff can break.
 *
 * The property that matters is one-sided: a wrong `docs` verdict skips typecheck and build on a change that needs them, while a wrong `full` only costs
 * minutes. So every case that should fall back to full is pinned here, as is the selection of the doc guards a docs-only PR still has to run.
 */
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  classify, handFiles, makePlan, mentions, nodeSuitePaths, pathTokens, prFiles, readSuites, scopeOf, selectSuites, tsxSuitePaths,
} from '../../scripts/ci-scope.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function run(): number {
  console.log('\n=== ci scope ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(test('classify: docs/** and any other *.md are docs, everything else is full', () => {
    for (const file of ['docs/overview.md', 'docs/guides/x/diagram.svg', 'README.md', '.claude/CLAUDE.md', 'plugin/skills/kaizen/SKILL.md', 'backlog/tasks/1.md']) {
      assert.strictEqual(classify(file), 'docs', file);
    }
    for (const file of ['server/index.ts', 'client/src/App.tsx', 'shared/types.ts', 'package.json', 'pnpm-lock.yaml', 'plugin/lib/cron.mjs', 'docsy.ts']) {
      assert.strictEqual(classify(file), 'full', file);
    }
  }));

  r(test('classify: audits/** is docs whatever the extension', () => {
    for (const file of ['audits/2026-11-29-audit.md', 'audits/2026-11-29-audit.json', 'audits/coverage.json']) assert.strictEqual(classify(file), 'docs', file);
    assert.strictEqual(scopeOf(['audits/2026-11-29-audit.json', 'audits/coverage.json']), 'docs');
  }));

  r(test('classify: scripts/, test/ and .github/ are full even when they are markdown', () => {
    for (const file of ['scripts/notes.md', 'test/fixtures/a.md', '.github/pull_request_template.md']) assert.strictEqual(classify(file), 'full', file);
  }));

  r(test('scopeOf: the widest file wins, and no list or an empty one is full', () => {
    assert.strictEqual(scopeOf(['docs/a.md', 'README.md']), 'docs');
    assert.strictEqual(scopeOf(['docs/a.md', 'server/index.ts']), 'full');
    assert.strictEqual(scopeOf([]), 'full');
    assert.strictEqual(scopeOf(null), 'full');
  }));

  r(test('pathTokens: top-level dir, parent and file rooted; basename; parent name', () => {
    assert.deepStrictEqual(pathTokens('docs/workflows/ci.md'), {
      rooted: ['docs', 'docs/workflows', 'docs/workflows/ci.md'], base: 'ci.md', parent: 'workflows',
    });
    assert.deepStrictEqual(pathTokens('docs/overview.md'), { rooted: ['docs', 'docs/overview.md'], base: 'overview.md', parent: 'docs' });
    assert.deepStrictEqual(pathTokens('README.md'), { rooted: ['README.md'], base: 'README.md', parent: null });
  }));

  r(test('mentions: a bounded path piece on a code line counts', () => {
    assert.ok(mentions("const d = path.join(root, 'docs');", ['docs/workflows/ci.md']), 'top-level dir as a join segment');
    assert.ok(mentions("read('docs/workflows/ci.md')", ['docs/workflows/ci.md']), 'the rooted path');
    assert.ok(mentions("new URL('../SKILL.md', import.meta.url)", ['plugin/skills/kaizen/SKILL.md']), 'the basename after a slash');
    assert.ok(mentions("path.join(root, 'workflows', x)", ['docs/workflows/ci.md']), 'the parent name as a join segment');
  }));

  r(test('mentions: comments, unbounded words and a nested dir of the same name do not count', () => {
    assert.ok(!mentions("// reads path.join(root, 'docs')\n * see 'docs/overview.md'", ['docs/overview.md']), 'comment lines are dropped');
    assert.ok(!mentions("const a = 'mydocs'; const b = 'docsy';", ['docs/overview.md']), 'unbounded');
    assert.ok(!mentions("import x from '../server/docs/thing.js';", ['docs/overview.md']), 'server/docs is not the root docs/');
    assert.ok(!mentions("read('overview.mdx')", ['docs/overview.md']), 'a longer basename');
  }));

  r(test('makePlan: full is the three checks the workflow used to list', () => {
    const plan = makePlan(['server/index.ts'], { tsx: [], node: [] });
    assert.strictEqual(plan.scope, 'full');
    assert.deepStrictEqual(plan.steps.map(s => [s.cmd, ...s.args].join(' ')), ['pnpm typecheck', 'pnpm build', 'pnpm test']);
    assert.strictEqual(makePlan(null, { tsx: [], node: [] }).scope, 'full');
  }));

  r(test('makePlan: docs runs only the suites of either runner that name the changed docs, and may run nothing', () => {
    const suites = {
      tsx: [{ file: 'test/a.test.ts', source: "join(root, 'docs')" }, { file: 'test/b.test.ts', source: "join(root, 'server')" }],
      node: [{ file: 'p/t/c.test.mjs', source: "new URL('../SKILL.md')" }],
    };
    const docs = makePlan(['docs/x.md'], suites);
    assert.strictEqual(docs.scope, 'docs');
    assert.deepStrictEqual(docs.steps.map(s => [s.cmd, ...s.args].join(' ')), ['pnpm exec tsx test/run-some.ts test/a.test.ts']);
    const skill = makePlan(['plugin/skills/kaizen/SKILL.md'], suites);
    assert.deepStrictEqual(skill.steps.map(s => [s.cmd, ...s.args].join(' ')), ['node --test p/t/c.test.mjs']);
    assert.deepStrictEqual(makePlan(['backlog/1.md'], suites).steps, []);
  }));

  r(test('prFiles: off a pull_request event it is null without touching git', () => {
    const got = prFiles(() => { throw new Error('git must not run'); }, 'push');
    assert.strictEqual(got.files, null);
    assert.match(got.why, /not a pull request/);
  }));

  r(test('prFiles: diffs the merge commit against its first parent with renames split; any odd shape is null', () => {
    const calls: string[] = [];
    const git = (parents: string[]) => (args: string[]) => {
      calls.push(args.join(' '));
      if (args[0] === 'cat-file') return ['tree t', ...parents.map(p => `parent ${p}`), 'author a'].join('\n');
      if (args[0] === 'diff') return 'docs/a.md\nREADME.md\n';
      return '';
    };
    const ok = prFiles(git(['base', 'head']), 'pull_request');
    assert.deepStrictEqual(ok.files, ['docs/a.md', 'README.md']);
    assert.deepStrictEqual(calls.slice(1), ['fetch --no-tags --depth=1 origin base', 'diff --name-only --no-renames base HEAD']);
    assert.strictEqual(prFiles(git(['only']), 'pull_request').files, null);
    assert.strictEqual(prFiles(() => { throw new Error('fetch failed'); }, 'pull_request').files, null);
  }));

  r(test('the suite lists come from the real tree: the discovered *.test.ts files and the test script glob', () => {
    const tsx = tsxSuitePaths(ROOT);
    assert.ok(tsx.includes('test/guards/docs-links.test.ts'));
    assert.ok(tsx.includes('test/infra/ci-scope.test.ts'));
    assert.ok(!tsx.includes('test/api-harness.ts') && !tsx.includes('test/run-all.ts'), 'helpers and the runner are not suites');
    assert.ok(nodeSuitePaths(ROOT).includes('plugin/skills/kaizen/test/skill.test.mjs'));
  }));

  r(test('a suite on disk is selectable without any line in run-all.ts naming it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ci-scope-'));
    try {
      fs.mkdirSync(path.join(dir, 'test', 'docs'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'run-all.ts'), "import './tmp-root.js';\n");
      fs.writeFileSync(path.join(dir, 'test', 'docs', 'reader.test.ts'), "const doc = 'docs/subsystems/x.md';\n");
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'tsx test/run-all.ts' } }));
      const suites = readSuites(dir);
      assert.deepStrictEqual(suites.tsx.map(s => s.file), ['test/docs/reader.test.ts']);
      assert.deepStrictEqual(selectSuites(['docs/subsystems/x.md'], suites.tsx), ['test/docs/reader.test.ts']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  r(test("this repo's doc guards are selected by the files they read", () => {
    const suites = readSuites(ROOT);
    assert.ok(selectSuites(['docs/subsystems/analytics.md'], suites.tsx).includes('test/guards/docs-links.test.ts'));
    assert.ok(selectSuites(['docs/subsystems/chat.md'], suites.tsx).includes('test/guards/doc-paths.test.ts'));
    assert.ok(selectSuites(['plugin/skills/kaizen/SKILL.md'], suites.node).includes('plugin/skills/kaizen/test/skill.test.mjs'));
  }));

  r(test('the CLI prints the plan under --dry-run and runs nothing', () => {
    const env = { ...process.env };
    delete env.GITHUB_ACTIONS;
    const out = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/ci-scope.ts', '--dry-run', '--files', 'docs/overview.md'], { cwd: ROOT, env, encoding: 'utf8' });
    assert.strictEqual(out.status, 0, out.stderr);
    assert.match(out.stdout, /^ci-scope: docs-only — files given by hand; running run-some/);
    assert.match(out.stdout, /would run: pnpm exec tsx test\/run-some\.ts .*test\/guards\/docs-links\.test\.ts/);
    assert.doesNotMatch(out.stdout, /typecheck\n|ALL PASS/);
  }));

  r(test('handFiles: the --files list ends at the next flag, and a list left empty falls back to full', () => {
    assert.strictEqual(handFiles(['--dry-run']), null);
    assert.deepStrictEqual(handFiles(['--files', 'a.md', 'b.md']), ['a.md', 'b.md']);
    assert.deepStrictEqual(handFiles(['--dry-run', '--files', 'a.md']), ['a.md']);
    assert.deepStrictEqual(handFiles(['--files', 'a.md', 'b.md', '--dry-run']), ['a.md', 'b.md']);
    assert.deepStrictEqual(handFiles(['--files', '--dry-run']), []);
    assert.strictEqual(scopeOf(handFiles(['--files', '--dry-run'])), 'full');
  }));

  r(test('the CLI reads a flag after the --files list as a flag, not as a changed file', () => {
    const env = { ...process.env };
    delete env.GITHUB_ACTIONS;
    const out = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/ci-scope.ts', '--files', 'docs/overview.md', '--dry-run'], { cwd: ROOT, env, encoding: 'utf8' });
    assert.strictEqual(out.status, 0, out.stderr);
    assert.match(out.stdout, /^ci-scope: docs-only — files given by hand; running run-some/);
    assert.doesNotMatch(out.stdout, /--dry-run/);
  }));

  // The real run path, not --dry-run: `pnpm` is a stub on a PATH that holds nothing else, so the full plan's three steps reach the stub and never the real
  // pnpm (which would run the whole suite inside this one). The stub echoes its arguments and fails when its first one equals STUB_FAIL.
  r(test('the CLI stops at the first failing step with a ::error:: line and exit 1, and exits 0 when every step passes', () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ci-scope-bin-'));
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ci-scope-empty-'));
    try {
      fs.writeFileSync(path.join(bin, 'pnpm'), '#!/bin/sh\necho "STUB $*"\n[ "$1" = "$STUB_FAIL" ] && exit 3\nexit 0\n', { mode: 0o755 });
      const cli = (dir: string, fail?: string) => {
        const env: NodeJS.ProcessEnv = { ...process.env, PATH: dir };
        delete env.GITHUB_ACTIONS;
        if (fail) env.STUB_FAIL = fail; else delete env.STUB_FAIL;
        return spawnSync(process.execPath, ['--import', 'tsx', 'scripts/ci-scope.ts', '--files', 'package.json'], { cwd: ROOT, env, encoding: 'utf8' });
      };
      const stubbed = (out: string) => [...out.matchAll(/^STUB (\S+)/gm)].map(m => m[1]);

      const tc = cli(bin, 'typecheck');
      assert.strictEqual(tc.status, 1, tc.stdout + tc.stderr);
      assert.match(tc.stdout, /::error::check failed: pnpm typecheck/);
      assert.deepStrictEqual(stubbed(tc.stdout), ['typecheck']);

      const build = cli(bin, 'build');
      assert.strictEqual(build.status, 1, build.stdout + build.stderr);
      assert.match(build.stdout, /::error::check failed: pnpm build/);
      assert.deepStrictEqual(stubbed(build.stdout), ['typecheck', 'build']);

      const ok = cli(bin);
      assert.strictEqual(ok.status, 0, ok.stdout + ok.stderr);
      assert.deepStrictEqual(stubbed(ok.stdout), ['typecheck', 'build', 'test']);
      assert.doesNotMatch(ok.stdout, /::error::/);

      const missing = cli(empty);
      assert.strictEqual(missing.status, 1, missing.stdout + missing.stderr);
      assert.match(missing.stdout, /::error::check failed: pnpm typecheck/);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
      fs.rmSync(empty, { recursive: true, force: true });
    }
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

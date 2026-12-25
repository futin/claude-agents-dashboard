/**
 * A documented `pnpm <script> -- <flag>` must work as written (#868).
 *
 * pnpm forwards the `--` itself, so the script receives it as its own argument. A script that does not skip it refuses the whole command (`hooks:install`
 * exited 2 on all three flag lines of its setup page) or ignores every flag after it (Playwright). Dropping the `--` from the page always works, so that is the
 * fix a failure names first.
 */
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findRepoRoot } from './docs-links.test.js';

const REPO = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

interface Page { file: string; text: string }

/** Tracked pages a reader follows today: `audits/` and `docs/superpowers/` are records of a moment, and quote commands as they were. */
function trackedPages(): Page[] {
  const out = execFileSync('git', ['ls-files', '-z', '--', '*.md', ':!audits', ':!docs/superpowers'], { cwd: REPO, encoding: 'utf8' });
  // A page deleted but not yet staged is still listed.
  return out.split('\0').filter(f => f && fs.existsSync(path.join(REPO, f))).map(file => ({ file, text: fs.readFileSync(path.join(REPO, file), 'utf8') }));
}

/** The file a package.json script runs, `null` when it runs a tool instead (`playwright test`). */
const scriptFile = (command: string): string | null => command.match(/[\w./-]+\.(?:sh|ts|mjs|js)\b/)?.[0] ?? null;

/** Whether the source has a statement that skips an argument that is exactly `--`: a `--) ;;` case arm, or an `if (arg === '--' …) continue`. */
const skipsSeparator = (file: string, source: string): boolean =>
  file.endsWith('.sh') ? /^\s*--\)\s*;;/m.test(source) : /^\s*if \(.*=== '--'.*\) continue;/m.test(source);

/** Every `pnpm <script> -- <flag>` in `pages` whose script does not skip the `--`. A name package.json does not have is another repo's command. */
function refusedCommands(pages: Page[], scripts: Record<string, string>, read: (file: string) => string): string[] {
  const refused: string[] = [];
  for (const { file, text } of pages) {
    text.split('\n').forEach((line, i) => {
      for (const [command, script] of line.matchAll(/\bpnpm (?:run )?([\w:.-]+) +-- +-[\w-]+/g)) {
        if (!Object.hasOwn(scripts, script)) continue;
        const target = scriptFile(scripts[script]);
        if (target === null || !skipsSeparator(target, read(target))) refused.push(`${file}:${i + 1} \`${command}\` (${target ?? scripts[script]})`);
      }
    });
  }
  return refused;
}

export function run(): number {
  console.log('\n=== pnpm flag docs: a documented `pnpm <script> -- <flag>` is accepted by the script ===\n');
  let p = 0, f = 0;

  const scripts = (JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
  const read = (file: string) => fs.readFileSync(path.join(REPO, file), 'utf8');
  const page = (text: string): Page[] => [{ file: 'page.md', text }];

  if (test('no tracked page documents a `--` its script does not skip', () => {
    const pages = trackedPages();
    // ci-scope.ts picks a docs-only PR's suites by the paths they name, so these also put this guard on such a PR.
    for (const known of ['README.md', '.claude/CLAUDE.md', 'docs/workflows/hooks-setup.md']) assert.ok(pages.some(x => x.file === known), `${known} is read`);
    assert.ok(!pages.some(x => x.file.startsWith('docs/superpowers/') || x.file.startsWith('audits/')), 'records are left out');
    const refused = refusedCommands(pages, scripts, read);
    assert.deepStrictEqual(refused, [], `drop the \`--\` (pnpm passes flags through without it), or make the script skip it:\n${refused.join('\n')}`);
  })) p++; else f++;

  if (test('the installer accepts the `--`, and is found when its case arm is gone', () => {
    const fixture = page('intro\npnpm hooks:install -- --dry-run     # print the plan\n');
    assert.deepStrictEqual(refusedCommands(fixture, scripts, read), []);
    const without = (file: string) => read(file).replace(/^\s*--\).*\n/m, '');
    assert.deepStrictEqual(refusedCommands(fixture, scripts, without), ['page.md:2 `pnpm hooks:install -- --dry-run` (scripts/install-hooks.sh)']);
  })) p++; else f++;

  if (test('a TypeScript script is judged the same way, and a comment about `--` does not count as a skip', () => {
    const s = { a: 'tsx scripts/a.ts' };
    const fixture = page('`pnpm run a -- --x` and `pnpm a -- --x`');
    assert.deepStrictEqual(refusedCommands(fixture, s, () => "    if (arg === '--' || arg === '') continue;\n"), []);
    assert.strictEqual(refusedCommands(fixture, s, () => "// if (arg === '--') continue;\n").length, 2);
  })) p++; else f++;

  if (test('a script that runs a tool is refused; prose about the `--`, a flag without it and an unknown script are not commands', () => {
    assert.strictEqual(refusedCommands(page('pnpm test:visual -- --update-snapshots'), scripts, read).length, 1);
    const prose = 'No `--` before the flag: pnpm forwards a literal `--`.\npnpm test:visual --update-snapshots\npnpm elsewhere -- --flag\n';
    assert.deepStrictEqual(refusedCommands(page(prose), scripts, read), []);
  })) p++; else f++;

  console.log(`\n  ${p}/${p + f} passed`);
  return f;
}

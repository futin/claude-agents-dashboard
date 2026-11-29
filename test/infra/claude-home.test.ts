/**
 * #617 Part A — the server's Claude root honours `CLAUDE_CONFIG_DIR` the way the hooks do (`${CLAUDE_CONFIG_DIR:-$HOME/.claude}`, `scripts/hook-common.sh`).
 * Two halves: `claudeHome()`'s resolution order, and a source guard that keeps every Claude-owned path going through it — a hand-built
 * `path.join(os.homedir(), '.claude', …)` reads `~/.claude` whatever the variable says, which is how the server and the hooks came to disagree.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { claudeHome } from '../../server/lib/paths.js';
import { projectsRoot } from '../../server/lib/scan.js';
import { findRepoRoot } from '../guards/docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Run `fn` with `HOME` and `CLAUDE_CONFIG_DIR` set as given (`undefined` deletes), restoring both after. POSIX `os.homedir()` reads `HOME` per call. */
function withEnv(env: { HOME?: string; CLAUDE_CONFIG_DIR?: string }, fn: () => void): void {
  const prev = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const put = (k: 'HOME' | 'CLAUDE_CONFIG_DIR', v: string | undefined): void => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  try {
    put('HOME', env.HOME ?? prev.HOME);
    put('CLAUDE_CONFIG_DIR', env.CLAUDE_CONFIG_DIR);
    fn();
  } finally {
    put('HOME', prev.HOME);
    put('CLAUDE_CONFIG_DIR', prev.CLAUDE_CONFIG_DIR);
  }
}

/**
 * Files that may spell `'.claude'` as a path segment, and why. Anything else must take the root from `claudeHome()`.
 * - `paths.ts` is `claudeHome()` itself.
 * - `management.ts` and `compact-window.ts` join a PROJECT's own `.claude` dir — a repo dir, not the Claude root.
 * - `routine-config.ts` takes its own `home` and compares `~/.claude/routines` with the legacy `~/.claude/schedules` for a one-time migration; moving one
 *   side under the variable could re-run it, so it stays home-relative (#617's assumptions).
 */
const ALLOWED = new Set(['server/lib/paths.ts', 'server/lib/management.ts', 'server/lib/compact-window.ts', 'server/lib/routine-config.ts']);

/** Every `*.ts` under `dir`, repo-relative with `/` separators. */
function tsFiles(root: string, dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...tsFiles(root, rel));
    else if (e.name.endsWith('.ts')) out.push(rel);
  }
  return out;
}

/** The lines of `src` (1-based numbers) that spell `'.claude'` as an exact string literal, comments skipped. `'.claude.json'` is a different file. */
export function claudeLiteralLines(src: string): number[] {
  const hits: number[] = [];
  src.split('\n').forEach((line, i) => {
    const t = line.trim();
    if (t.startsWith('*') || t.startsWith('//') || t.startsWith('/*')) return;
    if (/['"`]\.claude['"`]/.test(line)) hits.push(i + 1);
  });
  return hits;
}

/**
 * The `.sh` half (#643 Part B): hook lines that write under the Claude root take it from `CLAUDE_DIR` (`scripts/hook-common.sh`), the same
 * `${CLAUDE_CONFIG_DIR:-$HOME/.claude}` rule install-hooks.sh links the hooks with. These spellings stay `$HOME/.claude` on purpose, each matched by file plus
 * a substring of the line.
 */
const SH_ALLOWED: { file: string; has: string; why: string }[] = [
  // ~/.claude/bin/autopilot writes path.join(os.homedir(), '.claude', 'autopilot'); the reader must match its writer whatever CLAUDE_CONFIG_DIR says.
  { file: 'scripts/hook-common.sh', has: '"$HOME/.claude/autopilot/', why: "autopilot_running reads the autopilot CLI's hardcoded state dir" },
  // With the default root the installer writes the portable "$HOME/.claude/hooks/…" literal into settings.json, never the expanded path.
  { file: 'scripts/install-hooks.sh', has: '[ "$CLAUDE_DIR" = "$HOME/.claude" ]', why: 'the test for the default root that picks the portable literal' },
  { file: 'scripts/install-hooks.sh', has: `'bash "$HOME/.claude/hooks/%s"'`, why: 'the portable settings.json command literal itself' },
];

/** The lines of a shell `src` (1-based) that spell `$HOME/.claude` or `~/.claude` outside a `${CLAUDE_CONFIG_DIR:-…}` default; `#` comment lines skipped. */
export function shClaudeLines(src: string): number[] {
  const hits: number[] = [];
  src.split('\n').forEach((line, i) => {
    if (line.trimStart().startsWith('#')) return;
    const bare = line.replace(/\$\{CLAUDE_CONFIG_DIR:-[^}]*\}/g, '');
    if (/(\$HOME|\$\{HOME\}|~)\/\.claude(?![\w.-])/.test(bare)) hits.push(i + 1);
  });
  return hits;
}

export function run(): number {
  console.log('\n=== claude home / CLAUDE_CONFIG_DIR (#617) ===\n');
  let p = 0, f = 0;

  if (test('claudeHome: CLAUDE_CONFIG_DIR unset → $HOME/.claude', () => {
    withEnv({ HOME: '/tmp/h', CLAUDE_CONFIG_DIR: undefined }, () => assert.strictEqual(claudeHome(), '/tmp/h/.claude'));
  })) p++; else f++;

  if (test('claudeHome: CLAUDE_CONFIG_DIR=/tmp/cfg → /tmp/cfg', () => {
    withEnv({ HOME: '/tmp/h', CLAUDE_CONFIG_DIR: '/tmp/cfg' }, () => assert.strictEqual(claudeHome(), '/tmp/cfg'));
    withEnv({ HOME: '/tmp/h', CLAUDE_CONFIG_DIR: '  /tmp/cfg  ' }, () => assert.strictEqual(claudeHome(), '/tmp/cfg'));
  })) p++; else f++;

  if (test('claudeHome: an empty or whitespace-only CLAUDE_CONFIG_DIR counts as unset, as the shell :- does', () => {
    withEnv({ HOME: '/tmp/h', CLAUDE_CONFIG_DIR: '' }, () => assert.strictEqual(claudeHome(), '/tmp/h/.claude'));
    withEnv({ HOME: '/tmp/h', CLAUDE_CONFIG_DIR: '   ' }, () => assert.strictEqual(claudeHome(), '/tmp/h/.claude'));
  })) p++; else f++;

  if (test('claudeHome: a relative CLAUDE_CONFIG_DIR resolves to an absolute path', () => {
    withEnv({ CLAUDE_CONFIG_DIR: 'rel/dir' }, () => {
      assert.strictEqual(claudeHome(), path.resolve('rel/dir'));
      assert.ok(path.isAbsolute(claudeHome()));
    });
  })) p++; else f++;

  if (test('claudeHome: an explicit homeDir beats CLAUDE_CONFIG_DIR (the test seam)', () => {
    withEnv({ CLAUDE_CONFIG_DIR: '/tmp/cfg' }, () => assert.strictEqual(claudeHome('/tmp/x'), '/tmp/x/.claude'));
  })) p++; else f++;

  if (test('projectsRoot: follows CLAUDE_CONFIG_DIR', () => {
    withEnv({ HOME: '/tmp/h', CLAUDE_CONFIG_DIR: '/tmp/cfg' }, () => assert.strictEqual(projectsRoot(), '/tmp/cfg/projects'));
    withEnv({ HOME: '/tmp/h', CLAUDE_CONFIG_DIR: undefined }, () => assert.strictEqual(projectsRoot(), '/tmp/h/.claude/projects'));
  })) p++; else f++;

  if (test('claudeLiteralLines: flags a hand-built root, skips comments and .claude.json', () => {
    assert.deepStrictEqual(claudeLiteralLines("  return path.join(homeDir || os.homedir(), '.claude', 'projects');"), [1]);
    assert.deepStrictEqual(claudeLiteralLines(" * reads ~/.claude/projects, '.claude' in prose\n// '.claude'\nconst a = path.join(h, '.claude.json');"), []);
  })) p++; else f++;

  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  if (test("source guard: only the allowlisted server/ and scripts/ files spell '.claude' — everything else goes through claudeHome()", () => {
    const offenders: string[] = [];
    for (const file of [...tsFiles(root, 'server'), ...tsFiles(root, 'scripts')]) {
      if (ALLOWED.has(file)) continue;
      for (const n of claudeLiteralLines(fs.readFileSync(path.join(root, file), 'utf8'))) offenders.push(`${file}:${n}`);
    }
    assert.deepStrictEqual(offenders, [], `build the Claude root with claudeHome() (server/lib/paths.ts), not by hand: ${offenders.join(', ')}`);
  })) p++; else f++;

  if (test('shClaudeLines: flags a hardcoded root, skips comments and the CLAUDE_CONFIG_DIR default', () => {
    assert.deepStrictEqual(shClaudeLines('STATE_DIR="$HOME/.claude/hooks/x"\n  f="${HOME}/.claude/a"\ncat ~/.claude/b'), [1, 2, 3]);
    assert.deepStrictEqual(shClaudeLines('  # writes ~/.claude/hooks\nCLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"\nX="$HOME/.claude.json"'), []);
  })) p++; else f++;

  if (test('source guard: scripts/*.sh build the Claude root from CLAUDE_DIR — only the allow-listed lines spell $HOME/.claude', () => {
    const offenders: string[] = [];
    for (const name of fs.readdirSync(path.join(root, 'scripts')).filter(n => n.endsWith('.sh')).sort()) {
      const file = `scripts/${name}`;
      const lines = fs.readFileSync(path.join(root, file), 'utf8').split('\n');
      for (const n of shClaudeLines(lines.join('\n'))) {
        if (!SH_ALLOWED.some(a => a.file === file && lines[n - 1].includes(a.has))) offenders.push(`${file}:${n}`);
      }
    }
    assert.deepStrictEqual(offenders, [], `take the Claude root from CLAUDE_DIR (scripts/hook-common.sh), or allow-list the line with its reason: ${offenders.join(', ')}`);
  })) p++; else f++;

  if (test('source guard: every .sh allow-list entry still matches a line (no stale exception)', () => {
    for (const a of SH_ALLOWED) {
      const lines = fs.readFileSync(path.join(root, a.file), 'utf8').split('\n');
      assert.ok(lines.some(l => l.includes(a.has)), `${a.file}: no line holds ${a.has} (${a.why})`);
    }
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

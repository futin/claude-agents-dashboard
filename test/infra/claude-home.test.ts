/**
 * #617 Part A — the server's Claude root honours `CLAUDE_CONFIG_DIR` the way the hooks do (`${CLAUDE_CONFIG_DIR:-$HOME/.claude}`, `scripts/hook-common.sh`).
 * Two halves: `claudeHome()`'s resolution order, and a source guard that keeps every Claude-owned path going through it — a hand-built
 * `path.join(os.homedir(), '.claude', …)` reads `~/.claude` whatever the variable says, which is how the server and the hooks came to disagree.
 *
 * And the other way round (#890): `claudeHome()` is the folder this server reads, not the one a session or an account lives in, so its callers are listed, and
 * the identity file is found by `identityFile` (`account-folders.ts`) alone.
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

/** The lines of `src` (1-based) that `pattern` matches, comment lines skipped. */
export function codeLines(src: string, pattern: RegExp): number[] {
  return src.split('\n').flatMap((line, i) => {
    const t = line.trim();
    return t.startsWith('*') || t.startsWith('//') || t.startsWith('/*') || !pattern.test(line) ? [] : [i + 1];
  });
}

const CALLS_CLAUDE_HOME = /\bclaudeHome\(/;
const CALLS_CLAUDE_JSON_PATH = /\bclaudeJsonPath\(/;
const SPELLS_IDENTITY_FILE = /['"`/]\.claude\.json['"`]/;
/** Reads something off where the Claude root sits or what it is called: `CLAUDE_CONFIG_DIR` may put it anywhere, under any name. */
const READS_ROOT_NAME = /dirname\(\s*claudeHome\(|[!=]==?\s*['"`]\.claude['"`]|['"`]\.claude['"`]\s*[!=]==?/;

/** Who may build the identity file's path. */
const IDENTITY_FILES = new Set(['server/lib/paths.ts', 'server/lib/account-folders.ts']);

/**
 * Every `server/` file that calls `claudeHome()`, and why the folder this server reads is the right one there. A file about one session or one account takes
 * that account's login folder instead (`listLoginFolders`, `account-folders.ts`).
 */
const CLAUDE_HOME_CALLERS: Record<string, string> = {
  'server/api.ts': 'the root an empty global scope names, the one management.ts would have read',
  'server/lib/account-folders.ts': 'plainFolder, with the home always given, so never the variable',
  'server/lib/account.ts': "the profile when no folder is given: this process's own login",
  'server/lib/analytics.ts': 'session-analytics-log.md, an item every login folder shares',
  'server/lib/compact-window.ts': 'the fallback for a session whose account is unknown or signed in nowhere here',
  'server/lib/management.ts': "the global scope is this process's own folder; also the transcripts root",
  'server/lib/paths.ts': 'the definition, and the roots no project is offered from',
  'server/lib/routine-reconcile.ts': 'plugins/, an item every login folder shares',
  'server/lib/scan.ts': 'the transcripts root',
  'server/lib/session-registry.ts': 'the first folder to list when no login is the main one; every other login folder is listed beside it',
  'server/lib/sessionAnalyticsLog.ts': 'session-analytics-log.md, an item every login folder shares',
  'server/lib/settings.ts': 'the last folder asked for an env override, for a machine with no login on disk',
  'server/lib/token-refresh.ts': "the refresh turn's own working dir and its transcript, under the transcripts root",
  'server/lib/usage-alerts.ts': 'the alert claim, per machine and keyed by account inside',
  'server/lib/usage.ts': "the credential when no folder is given: this process's own login",
};

/** Where code may read the Claude root's name or place: the line must hold `has`. */
const ROOT_NAME_ALLOWED: { file: string; has: string; why: string }[] = [
  { file: 'server/lib/management.ts', has: "path.basename(dir) === '.claude'", why: "a PROJECT's settings folder, which is always called .claude" },
];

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

  const server = tsFiles(root, 'server').map(file => ({ file, src: fs.readFileSync(path.join(root, file), 'utf8') }));
  const matching = (pattern: RegExp): string[] => server.filter(s => codeLines(s.src, pattern).length > 0).map(s => s.file);

  if (test('codeLines: each #890 pattern flags its spellings and skips comments and other files', () => {
    assert.deepStrictEqual(codeLines("// claudeHome()\n * claudeHome()\nconst a = claudeHome(homeDir);", CALLS_CLAUDE_HOME), [3]);
    assert.deepStrictEqual(codeLines("import { claudeJsonPath } from './paths.js';\nconst p = claudeJsonPath(homeDir);", CALLS_CLAUDE_JSON_PATH), [2]);
    assert.deepStrictEqual(codeLines("path.join(h, '.claude.json')\n`${h}/.claude.json`\npath.join(h, '.claude', 'x.json')", SPELLS_IDENTITY_FILE), [1, 2]);
    assert.deepStrictEqual(codeLines(
      "path.dirname(claudeHome())\npath.basename(d) === '.claude'\nif ('.claude' !== n)\npath.join(h, '.claude')\nn === '.claude-x'", READS_ROOT_NAME), [1, 2, 3]);
  })) p++; else f++;

  if (test('source guard: only account-folders.ts and paths.ts build the path of .claude.json (#890)', () => {
    const offenders = [...new Set([...matching(CALLS_CLAUDE_JSON_PATH), ...matching(SPELLS_IDENTITY_FILE)])].filter(file => !IDENTITY_FILES.has(file));
    assert.deepStrictEqual(offenders, [],
      `only ~/.claude keeps its identity file beside it; ask identityFile(folder) (server/lib/account-folders.ts) for the login folder's own: ${offenders.join(', ')}`);
  })) p++; else f++;

  if (test('source guard: every claudeHome() caller is listed with its reason, and no listed one is gone (#890)', () => {
    const callers = matching(CALLS_CLAUDE_HOME);
    const unlisted = callers.filter(file => !(file in CLAUDE_HOME_CALLERS));
    assert.deepStrictEqual(unlisted, [], 'claudeHome() is the folder this server reads. For a file of one session or account use its login folder '
      + `(listLoginFolders, server/lib/account-folders.ts); for a shared item, the transcripts root or a per-machine file, list the caller here with that reason: ${unlisted.join(', ')}`);
    const stale = Object.keys(CLAUDE_HOME_CALLERS).filter(file => !callers.includes(file));
    assert.deepStrictEqual(stale, [], `listed, but no longer calls claudeHome(): ${stale.join(', ')}`);
  })) p++; else f++;

  if (test("source guard: nothing under server/ takes the parent of claudeHome() or compares a folder's name with '.claude' (#890)", () => {
    const offenders = server.flatMap(({ file, src }) => {
      const lines = src.split('\n');
      return codeLines(src, READS_ROOT_NAME).filter(n => !ROOT_NAME_ALLOWED.some(a => a.file === file && lines[n - 1]!.includes(a.has))).map(n => `${file}:${n}`);
    });
    assert.deepStrictEqual(offenders, [],
      `CLAUDE_CONFIG_DIR may put the Claude root anywhere, under any name: compare whole paths with claudeHome(), and take the user's home from os.homedir(): ${offenders.join(', ')}`);
    for (const a of ROOT_NAME_ALLOWED) {
      assert.ok(server.some(s => s.file === a.file && s.src.includes(a.has)), `${a.file}: no line holds ${a.has} (${a.why})`);
    }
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

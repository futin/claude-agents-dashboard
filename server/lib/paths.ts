/**
 * paths.ts — where Claude keeps its own files on this machine: `~/.claude`, `~/.claude.json`, and the roots Claude makes working dirs under. A leaf on
 * purpose (Node built-ins only): `scan.ts`, `management.ts`, `compact-window.ts` and the rest all need these, and while they lived in `management.ts`
 * every importer closed an import cycle back through it. `test/guards/import-cycles.test.ts` keeps them broken. Also {@link stateDir}, where the dashboard's own
 * state files go. Generated into `plugin/lib/paths.mjs` for `/kaizen` (`pnpm plugin:gen`), so it stays Node built-ins only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The Claude root. An explicit `homeDir` (a test seam) wins and gives `<homeDir>/.claude`; else `CLAUDE_CONFIG_DIR`, trimmed, when non-empty — the same
 * `${CLAUDE_CONFIG_DIR:-$HOME/.claude}` the hooks and the installer resolve (`scripts/hook-common.sh`), so server and hooks agree on where Claude lives;
 * else `~/.claude`.
 */
export function claudeHome(homeDir?: string): string {
  if (homeDir) return path.join(homeDir, '.claude');
  const configDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  return configDir ? path.resolve(configDir) : path.join(os.homedir(), '.claude');
}

/**
 * `~/.claude.json`, beside `~/.claude`: the identity file of that one login folder. Only `account-folders.ts` calls this; everything else asks its
 * `identityFile`, which knows that any other folder keeps the file inside. Never servable. `homeDir` is injectable so a test can point it at a fixture home.
 */
export function claudeJsonPath(homeDir?: string): string {
  return path.join(homeDir || os.homedir(), '.claude.json');
}

let claudeRootsOverride: readonly string[] | null = null;

/**
 * Test seam: replace {@link defaultClaudeRoots} process-wide, null to restore. The
 * API suites need it — their `$HOME`, and so every project they plant, is a tmpdir.
 */
export function overrideClaudeRoots(roots: readonly string[] | null): void {
  claudeRootsOverride = roots;
}

/**
 * The desktop app's data dirs, macOS layout: `Claude`, whether or not it exists, and every other `Claude*` one. A second copy of the app, started with its
 * own data dir to hold a second account, keeps its sessions and scratch workspaces there.
 */
export function desktopDataDirs(homeDir?: string): string[] {
  const support = path.join(homeDir || os.homedir(), 'Library', 'Application Support');
  let names: string[] = [];
  try { names = fs.readdirSync(support).filter(n => n.startsWith('Claude') && n !== 'Claude').sort(); } catch { /* not macOS, or no such dir */ }
  return ['Claude', ...names].map(n => path.join(support, n));
}

/** Every `~/.claude-*` folder that has been a login. The name alone is not enough: people keep their own things under such names too. */
function otherLoginDirs(home: string): string[] {
  try {
    return fs.readdirSync(home).filter(n => n.startsWith('.claude-')).map(n => path.join(home, n)).filter(d => fs.existsSync(path.join(d, '.claude.json')));
  } catch {
    return [];
  }
}

/**
 * Where Claude itself makes working dirs, never offered for pinning: the temp
 * dirs (`os.tmpdir()` and its realpath — macOS hands out a `/var` symlink —
 * `/tmp`, `/private/tmp`) that hold session scratchpads, `~/.claude` and every
 * other login folder, and the desktop app's data dirs, which hold its scratch
 * workspaces. Not platform-gated: a root that does not exist hides nothing.
 */
export function defaultClaudeRoots(homeDir?: string): readonly string[] {
  if (claudeRootsOverride) return claudeRootsOverride;
  const home = homeDir || os.homedir();
  const roots = [os.tmpdir(), '/tmp', '/private/tmp', path.join(home, '.claude'), claudeHome(homeDir), ...otherLoginDirs(home), ...desktopDataDirs(homeDir)];
  try { roots.push(fs.realpathSync(os.tmpdir())); } catch { /* keep the literal */ }
  return [...new Set(roots)];
}

/**
 * Where the dashboard writes its own state files (settings, remote toggle, usage ledger, history, profile): `DASHBOARD_STATE_DIR` when set, else
 * `fallback` unchanged. The production Docker image sets it to a volume, because its `/app` is the container's unmounted writable layer and a recreate
 * would wipe every file there (#407). Read from `process.env`, not `loadConfig` — the callers have no `Config` in scope. Does not create the directory.
 */
export function stateDir(fallback: string): string {
  const value = process.env.DASHBOARD_STATE_DIR?.trim();
  return value ? path.resolve(value) : fallback;
}

/**
 * The repo root, found by walking up for `package.json` from `startDir` (this module's own dir by default); `process.cwd()` when the walk reaches the
 * filesystem root. Walk up, never a fixed `../..` hop count — the rule the guide tooling follows too.
 *
 * **Never the cwd.** Every dashboard state file resolves from here through {@link dashboardStateDir} (#643): a state file keyed to the cwd resets when
 * the server starts from another directory — a nuisance for settings, and for the usage history weeks of learning silently replaced by an empty one.
 * The cost is that `process.chdir` no longer isolates a test or an ad-hoc script: they point `DASHBOARD_STATE_DIR` at a tmpdir instead, and
 * `test/tmp-root.ts` sets it for the whole run as a net under the suites that forget.
 *
 * Generated into `plugin/lib/paths.mjs` with the rest of this file, where the default walk would start at `plugin/lib/` — kaizen never calls it
 * (`grep -rn repoRoot plugin/skills` finds nothing, 2026-11-29).
 */
export function repoRoot(startDir: string = import.meta.dirname): string {
  let dir = startDir;
  for (;;) {
    try {
      if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    } catch {
      /* unreadable — keep walking */
    }
    const parent = path.dirname(dir);
    if (parent === dir) return process.cwd(); // hit the filesystem root
    dir = parent;
  }
}

/**
 * The directory every dashboard state file lives in — settings, the remote-answer toggle, plugin-trim files, the usage history, profile and ledger:
 * `DASHBOARD_STATE_DIR` when set, else {@link repoRoot}. `.env` (`config.ts`) and `client/dist` (`server/index.ts`) are not state and stay cwd-relative.
 */
export function dashboardStateDir(): string {
  return stateDir(repoRoot());
}

/** Strip a trailing slash so cwd strings compare consistently. */
export function normCwd(p: string): string {
  return p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p;
}

/** Whether `p` is `root` itself or lies inside it, by path alone — no symlink is resolved. */
export function isUnder(p: string, root: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Whether `p` is at or under one of `roots` ({@link defaultClaudeRoots}). */
export function isClaudeOwned(p: string, roots: readonly string[]): boolean {
  return roots.some(root => isUnder(p, root));
}

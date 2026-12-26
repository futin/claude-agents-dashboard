/**
 * sync-plugin.ts — reinstall the dashboard plugin so the installed copy matches the pushed repo.
 *
 *   pnpm plugin:sync
 *
 * A plugin install is a copy, not a link: an edit under plugin/ changes nothing for a running session until the plugin is reinstalled. And the cache is keyed
 * by the version in plugin.json, so `claude plugin update` stops at "already at the latest version" however far the commits behind it have moved — hence
 * uninstall + install rather than update. The marketplace is the GitHub repo, so the installer sees pushed `main` and nothing else; this script refuses any
 * tree that is less than that rather than reinstalling stale code and reporting success. Ported from backlog-manager's `scripts/sync-plugin.mjs`, minus its
 * sparse-checkout and version-pruning halves: this plugin is a subfolder, so neither problem exists here.
 *
 * The checkout is brought level with origin/main *before* the digests are compared, never after: plugin/ in a checkout that has not pulled a merged PR
 * still matches the old install byte for byte, so a drift check against it reports "in sync" and the newer skills never land (2026-10-15, #207).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../server/lib/config.js';
import { claudeHome } from '../server/lib/paths.js';

export const MARKETPLACE = 'claude-agents-dashboard-marketplace';
export const PLUGIN_ID = `claude-agents-dashboard@${MARKETPLACE}`;
export const MARKETPLACE_SOURCE = 'futin/claude-agents-dashboard';

/** What a session loads from the install. Anything else in the install dir (`.in_use`, `.orphaned_at`) is Claude Code's bookkeeping. */
export const PUBLISHED_PATHS = ['.claude-plugin', 'hooks', 'lib', 'skills'];

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLED = path.join(claudeHome(), 'plugins', 'installed_plugins.json');

export interface InstallRecord {
  scope?: string;
  installPath: string;
  version?: string;
  gitCommitSha?: string;
}

/**
 * The engine writes the hooks module's type declarations into `.claude-plugin/types/` whenever it loads the mod, on both sides of an install — never
 * published, and never drift.
 */
const GENERATED_DIRS = [path.join('.claude-plugin', 'types')];

/**
 * sha256 over every file's relative path and bytes, so a rename or deletion moves it too. '' for a root that does not exist, and for an empty `files` list.
 *
 * `files` (paths relative to `root`, `/`-separated) replaces the walk: the repo side passes what git tracks, because the install is a clone of GitHub main
 * and can never hold a gitignored file — a `.DS_Store` in the walk used to read as drift forever. A listed file that is missing throws rather than being
 * skipped, so a bug in the lister is loud.
 */
export function hashTree(root: string, files?: string[]): string {
  if (!fs.existsSync(root)) return '';
  let rels: string[];
  if (files) {
    if (files.length === 0) return '';
    rels = [...files].sort();
  } else {
    rels = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (!GENERATED_DIRS.some((g) => full.endsWith(path.sep + g))) walk(full); }
        else if (entry.isFile()) rels.push(path.relative(root, full).split(path.sep).join('/'));
      }
    };
    walk(root);
    rels.sort();
  }
  const digest = createHash('sha256');
  for (const rel of rels) {
    digest.update(rel);
    digest.update('\0');
    digest.update(fs.readFileSync(path.join(root, ...rel.split('/'))));
    digest.update('\0');
  }
  return digest.digest('hex');
}

/**
 * The files git tracks under `dir` (inside the repo at `repoRoot`), relative to `dir`, `/`-separated and sorted the way `hashTree` sorts. Symlinks (mode
 * 120000) are left out, as the walk's `isFile()` leaves them out on the install side.
 */
export function trackedFiles(repoRoot: string, dir: string): string[] {
  const out = execFileSync('git', ['ls-files', '-z', '--stage', '--', path.relative(repoRoot, dir) || '.'], {
    cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const prefix = path.relative(repoRoot, dir).split(path.sep).join('/');
  return out.split('\0').filter(Boolean)
    .filter((entry) => !entry.startsWith('120000 '))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1))
    .map((f) => (prefix ? f.slice(prefix.length + 1) : f))
    .filter((f) => !GENERATED_DIRS.some((g) => f.startsWith(g.split(path.sep).join('/') + '/')))
    .sort();
}

/** One digest per published path. `listFiles` names what to hash under each path's directory; without it, every file there is walked (the install side). */
export function publishedDigests(pluginRoot: string, listFiles?: (dir: string) => string[]): Record<string, string> {
  return Object.fromEntries(PUBLISHED_PATHS.map((p) => {
    const dir = path.join(pluginRoot, p);
    return [p, hashTree(dir, listFiles ? listFiles(dir) : undefined)];
  }));
}

export function driftedPaths(repo: Record<string, string>, installed: Record<string, string>): string[] {
  return PUBLISHED_PATHS.filter((p) => repo[p] !== installed[p]);
}

export interface CheckoutState { branch: string; dirty: string[]; ahead: number; behind: number }

export type CheckoutGate = { kind: 'ok' } | { kind: 'fast-forward' } | { kind: 'refuse'; message: string };

/**
 * What to do with this checkout before comparing it to the install. Most fundamental refusal first: off main, every later answer is about the wrong branch.
 * Behind but otherwise clean is the one case fixed rather than refused — a fast-forward cannot lose work, and refusing it is how a merged PR gets skipped.
 */
export function checkoutGate({ branch, dirty, ahead, behind }: CheckoutState): CheckoutGate {
  if (branch !== 'main') {
    return { kind: 'refuse', message: `on branch ${branch}, but the marketplace installs main — merge to main and sync from there.` };
  }
  if (dirty.length > 0) {
    return {
      kind: 'refuse',
      message: `uncommitted changes under plugin/ or .claude-plugin/:\n${dirty.map((l) => `  ${l}`).join('\n')}\n`
        + 'The installer reads GitHub, not the working tree — commit and push these first.',
    };
  }
  if (ahead > 0) {
    return { kind: 'refuse', message: `main is ${ahead} commit(s) ahead of origin/main. The marketplace clones from GitHub, so push first:\n  git push` };
  }
  if (behind > 0) return { kind: 'fast-forward' };
  return { kind: 'ok' };
}

export type CheckoutResult = { refused: string } | { refused?: undefined; fastForwarded: number; head: string };

/**
 * Fetch origin/main and bring the checkout at `cwd` level with it, fast-forwarding when it is merely behind. Returns the refusal, or how many commits were
 * fast-forwarded (0 when already level) and the resulting HEAD.
 */
export function bringCheckoutCurrent(cwd: string): CheckoutResult {
  const git = (args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const stderr = (error: unknown): string => String((error as { stderr?: unknown }).stderr ?? (error as Error).message).trim();
  try {
    git(['fetch', '--quiet', 'origin', 'main']);
  } catch (error) {
    return { refused: `could not fetch origin/main, so there is no telling whether this checkout has every merged PR:\n  ${stderr(error)}` };
  }
  const behind = Number(git(['rev-list', '--count', 'HEAD..origin/main']).trim());
  const gate = checkoutGate({
    branch: git(['branch', '--show-current']).trim(),
    dirty: git(['status', '--porcelain', '--', 'plugin', '.claude-plugin']).split('\n').filter(Boolean),
    ahead: Number(git(['rev-list', '--count', 'origin/main..HEAD']).trim()),
    behind,
  });
  if (gate.kind === 'refuse') return { refused: gate.message };
  if (gate.kind === 'fast-forward') {
    try {
      // --ff-only plus git's own overwrite check: an uncommitted edit elsewhere in the tree survives, or the merge refuses and nothing moves.
      git(['merge', '--ff-only', '--quiet', 'origin/main']);
    } catch (error) {
      return {
        refused: `main is ${behind} commit(s) behind origin/main and could not be fast-forwarded:\n  ${stderr(error)}\n`
          + 'Resolve that, then:\n  git pull --ff-only',
      };
    }
  }
  return { fastForwarded: gate.kind === 'fast-forward' ? behind : 0, head: git(['rev-parse', 'HEAD']).trim() };
}

/** The user-scope install record for this plugin, else its first record; undefined when it is not installed. */
export function readInstall(installedPath = INSTALLED): InstallRecord | undefined {
  if (!fs.existsSync(installedPath)) return undefined;
  const entries = JSON.parse(fs.readFileSync(installedPath, 'utf8'))?.plugins?.[PLUGIN_ID];
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  return entries.find((e: InstallRecord) => e.scope === 'user') ?? entries[0];
}

/**
 * Tell a running dashboard to reconcile its routines: a reinstall moves the plugin into a new versioned directory, and the wrapper path baked into every
 * launchd plist / crontab line moves with it. Resolves false on any failure — no server up is the normal case — and never throws.
 */
export function postReconcile(port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const body = JSON.stringify({ apply: true });
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/routines/reconcile', method: 'POST', timeout: timeoutMs,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300));
      res.on('error', () => resolve(false));
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end(body);
  });
}

const short = (sha?: string): string => sha?.slice(0, 7) ?? '?';

/**
 * The whole sync: bring the checkout at `repoRoot` level with origin/main, reinstall the plugin when its bytes differ from the install recorded in
 * `installedPath`, and check that they landed. Resolves to the exit code: 1 for a refusal, a failed `claude` step, or an install that is missing or still
 * different afterwards. `claude` is the one on `PATH`.
 */
export async function syncPlugin(repoRoot = REPO_ROOT, installedPath = INSTALLED): Promise<number> {
  const install = readInstall(installedPath);
  if (!install) {
    console.error(`${PLUGIN_ID} is not installed. Install it once, then this script keeps it current:`);
    console.error(`  claude plugin marketplace add ${MARKETPLACE_SOURCE} --sparse .claude-plugin plugin`);
    console.error(`  claude plugin install ${PLUGIN_ID}`);
    return 1;
  }

  const checkout = bringCheckoutCurrent(repoRoot);
  if (checkout.refused !== undefined) {
    console.error(checkout.refused);
    return 1;
  }
  if (checkout.fastForwarded > 0) console.log(`fast-forwarded main ${checkout.fastForwarded} commit(s) to origin/main @ ${short(checkout.head)}`);

  // Tracked files only on the repo side: the install is a clone and has no gitignored file to compare against.
  const repo = publishedDigests(path.join(repoRoot, 'plugin'), (dir) => trackedFiles(repoRoot, dir));
  const drifted = driftedPaths(repo, publishedDigests(install.installPath));
  // Digests only, not the install's commit: most commits never touch plugin/, and reinstalling identical bytes after each would be noise. So the install's
  // sha is the last commit a reinstall ran at, routinely older than HEAD — name both, or the mismatch reads as a stale install.
  if (drifted.length === 0) {
    console.log(`in sync — installed v${install.version} @ ${short(install.gitCommitSha)} carries the same ${PUBLISHED_PATHS.join(', ')}`
      + ` as plugin/ at origin/main @ ${short(checkout.head)}`);
    return 0;
  }
  console.log(`reinstalling — ${drifted.join(', ')} differ(s) from plugin/`);

  const claude = (args: string[]): void => { execFileSync('claude', args, { stdio: 'inherit' }); };
  try {
    claude(['plugin', 'marketplace', 'update', MARKETPLACE]);
    claude(['plugin', 'uninstall', PLUGIN_ID]);
    try {
      claude(['plugin', 'install', PLUGIN_ID]);
    } catch (error) {
      // The uninstall already ran, so this machine now has no plugin at all — say so rather than let the bare error imply a smaller mess.
      console.error(`install failed after the uninstall — ${PLUGIN_ID} is NOT installed right now. Fix with:`);
      console.error(`  claude plugin install ${PLUGIN_ID}`);
      throw error;
    }
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  }

  const after = readInstall(installedPath);
  if (!after) {
    console.error(`${PLUGIN_ID} is not installed after the reinstall`);
    return 1;
  }
  const still = driftedPaths(repo, publishedDigests(after.installPath));
  if (still.length > 0) {
    console.error(`installed ${still.join(', ')} still differ(s) from plugin/ at ${after.installPath} (installed commit ${short(after.gitCommitSha)})`);
    console.error('The cache is keyed by the version in plugin/.claude-plugin/plugin.json — if the bytes did not move, a version bump is the lever.');
    return 1;
  }
  console.log(`installed v${after.version} @ ${short(after.gitCommitSha)} → ${after.installPath}`);
  console.log('restart Claude Code for the new skills to load');
  await postReconcile(loadConfig({ envPath: path.join(repoRoot, '.env') }).port);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = await syncPlugin().catch((error: unknown) => {
    console.error((error as Error).message);
    return 1;
  });
}

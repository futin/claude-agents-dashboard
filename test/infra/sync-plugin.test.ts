/**
 * `scripts/sync-plugin.ts` — reinstalls the dashboard plugin so the installed copy matches the pushed repo.
 *
 * A plugin install is a copy keyed by the version in plugin.json, so an edit under plugin/ changes nothing for a running session, and `claude plugin update`
 * stops at "already at the latest version" while the version stays put. The script's whole value is in noticing drift, refusing to install a tree GitHub
 * does not have, and never calling a stale or missing install a success. Tested here: the digests, the refusal ladder, bringing a checkout level with
 * origin/main (against throwaway git repos in tmpdir), reading the install record, and the whole reinstall flow (`syncPlugin`) on such a checkout.
 *
 * No case may reach the real `claude`, which would reinstall this machine's plugin, or a running dashboard, which the reconcile POST would act on. So the
 * flow runs with a stub `claude` first on `PATH`, checked before each run, and with `PORT` in the checkout's own `.env` set to a listener of the case.
 */
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  bringCheckoutCurrent, checkoutGate, driftedPaths, hashTree, MARKETPLACE, PLUGIN_ID, PUBLISHED_PATHS, postReconcile, publishedDigests, readInstall,
  syncPlugin, trackedFiles,
} from '../../scripts/sync-plugin.js';
import { resetEnvBaseline } from '../../server/lib/config.js';
import { captured, type Captured } from '../captured-output.js';
import { clearConfigEnv } from '../config-env.js';
import { findRepoRoot } from '../guards/docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

function tree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-plugin-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function commitFile(cwd: string, rel: string, body: string): string {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), body);
  git(cwd, 'add', '--', rel);
  git(cwd, 'commit', '-q', '-m', `edit ${rel}`);
  return git(cwd, 'rev-parse', 'HEAD');
}

/**
 * A bare origin, a `stale` clone of it, and a `peer` clone that has since pushed `merged` more commits — the shape of a checkout that never pulled a PR
 * merged on GitHub. The stale clone's origin/main still points at the old tip until something fetches.
 */
function staleCheckout(merged = 1): { stale: string; tip: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-plugin-git-'));
  const origin = path.join(base, 'origin.git');
  git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  const peer = path.join(base, 'peer');
  git(base, 'clone', '-q', origin, peer);
  commitFile(peer, 'plugin/skills/git-sync/SKILL.md', 'v1');
  commitFile(peer, 'README.md', 'readme');
  git(peer, 'push', '-q', 'origin', 'HEAD:main');
  const stale = path.join(base, 'stale');
  git(base, 'clone', '-q', origin, stale);
  let tip = '';
  for (let i = 0; i < merged; i++) tip = commitFile(peer, 'plugin/skills/git-sync/SKILL.md', `v${i + 2} carry-trunk`);
  git(peer, 'push', '-q', 'origin', 'HEAD:main');
  return { stale, tip };
}

const SKILL = 'plugin/skills/git-sync/SKILL.md';
const VERSION = '9.9.9';
const SHA = 'abcdef1234567890';

/** What the stub's `plugin install` does: copy the checkout's plugin/ in and record it, fail, record nothing, or record the install but leave its old bytes. */
type InstallStep = 'copy' | 'fail' | 'no-record' | 'old-bytes';

interface SyncBed {
  checkout: string;
  /** Each `claude` call's arguments, in order. */
  calls(): string[];
  /** POSTs the case's own listener got. */
  posts(): number;
  run(): Promise<Captured>;
}

/**
 * A throwaway install of `installed` (skill file → text; null for no install record) beside `checkout`, a stub `claude`, and a listener on the port the
 * checkout's `.env` names. `update` is the shell line the stub runs for `plugin marketplace update`.
 */
async function withSyncBed(
  opts: { checkout: string; installed: string | null; install?: InstallStep; update?: string }, fn: (bed: SyncBed) => Promise<void>
): Promise<void> {
  const { checkout, installed, install = 'copy', update = 'exit 0' } = opts;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-plugin-bed-'));
  const at = (rel: string): string => path.join(base, rel);
  const record = JSON.stringify({ plugins: { [PLUGIN_ID]: [{ scope: 'user', installPath: at('install'), version: VERSION, gitCommitSha: SHA }] } });
  const none = JSON.stringify({ plugins: {} });
  fs.writeFileSync(at('record.json'), record);
  fs.writeFileSync(at('none.json'), none);
  fs.writeFileSync(at('installed_plugins.json'), installed === null ? none : record);
  fs.mkdirSync(at('install/skills/git-sync'), { recursive: true });
  if (installed !== null) fs.writeFileSync(at('install/skills/git-sync/SKILL.md'), installed);

  const recordIt = `cp '${at('record.json')}' '${at('installed_plugins.json')}'`;
  const step: Record<InstallStep, string> = {
    copy: `rm -rf '${at('install')}' && cp -R '${checkout}/plugin' '${at('install')}' && ${recordIt}`,
    fail: 'exit 1',
    'no-record': 'exit 0',
    'old-bytes': recordIt,
  };
  fs.mkdirSync(at('bin'));
  fs.writeFileSync(at('bin/claude'), `#!/bin/sh
echo "$*" >> '${at('calls.log')}'
case "$*" in
  'plugin marketplace update '*) ${update} ;;
  'plugin uninstall '*) cp '${at('none.json')}' '${at('installed_plugins.json')}' ;;
  'plugin install '*) ${step[install]} ;;
esac
`, { mode: 0o755 });

  let posts = 0;
  const server = http.createServer((req, res) => { if (req.method === 'POST') posts++; req.resume(); res.end('{}'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(path.join(checkout, '.env'), `PORT=${(server.address() as net.AddressInfo).port}\n`);

  const sh = (line: string): string => execFileSync('/bin/sh', ['-c', line], { encoding: 'utf8', env: process.env }).trim();
  const savedPath = process.env.PATH;
  // PORT in the shell would beat the checkout's .env, and the POST would go to a real dashboard.
  const restoreConfigEnv = clearConfigEnv();
  try {
    process.env.PATH = [at('bin'), path.dirname(sh('command -v git')), '/usr/bin', '/bin'].join(path.delimiter);
    assert.strictEqual(sh('command -v claude'), at('bin/claude'), 'the stub is the claude on PATH');
    await fn({
      checkout,
      calls: () => (fs.existsSync(at('calls.log')) ? fs.readFileSync(at('calls.log'), 'utf8').trim().split('\n') : []),
      posts: () => posts,
      run: () => captured(() => syncPlugin(checkout, at('installed_plugins.json'))),
    });
  } finally {
    process.env.PATH = savedPath;
    restoreConfigEnv();
    resetEnvBaseline();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const REINSTALL = [`plugin marketplace update ${MARKETPLACE}`, `plugin uninstall ${PLUGIN_ID}`, `plugin install ${PLUGIN_ID}`];

/** `staleCheckout`, already pulled: level with origin/main, its skill file holding `v2 carry-trunk`. */
function levelCheckout(): string {
  const { stale } = staleCheckout();
  git(stale, 'pull', '-q', '--ff-only');
  return stale;
}

const PLUGIN = {
  '.claude-plugin/plugin.json': '{"name":"x"}',
  'skills/a/SKILL.md': 'a',
  'skills/b/tools/b.mjs': 'b',
};

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export async function run(): Promise<number> {
  console.log('\n=== sync-plugin ===\n');
  let p = 0, f = 0;

  if (test('PLUGIN_ID is <plugin.json name>@<marketplace.json name>', () => {
    const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
    const plugin = JSON.parse(fs.readFileSync(path.join(root, 'plugin', '.claude-plugin', 'plugin.json'), 'utf8'));
    const market = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'marketplace.json'), 'utf8'));
    assert.strictEqual(PLUGIN_ID, `${plugin.name}@${market.name}`);
  })) p++; else f++;

  if (test('hashTree: the same files written in a different order hash the same', () => {
    const reversed = Object.fromEntries(Object.entries(PLUGIN).reverse());
    assert.strictEqual(hashTree(tree(PLUGIN)), hashTree(tree(reversed)));
  })) p++; else f++;

  if (test('hashTree: a byte change, a rename and a deletion each move the digest', () => {
    const base = hashTree(tree(PLUGIN));
    assert.notStrictEqual(hashTree(tree({ ...PLUGIN, 'skills/a/SKILL.md': 'A' })), base, 'byte change');
    const { 'skills/a/SKILL.md': moved, ...rest } = PLUGIN;
    assert.notStrictEqual(hashTree(tree({ ...rest, 'skills/a/SKILL2.md': moved })), base, 'rename');
    assert.notStrictEqual(hashTree(tree(rest)), base, 'deletion');
  })) p++; else f++;

  if (test('hashTree: a missing root hashes to the empty string', () => {
    assert.strictEqual(hashTree(path.join(os.tmpdir(), 'sync-plugin-does-not-exist')), '');
  })) p++; else f++;

  if (test('publishedDigests covers .claude-plugin, hooks, lib and skills, and ignores files beside them', () => {
    assert.deepStrictEqual(PUBLISHED_PATHS, ['.claude-plugin', 'hooks', 'lib', 'skills']);
    const clean = publishedDigests(tree(PLUGIN));
    const marked = publishedDigests(tree({ ...PLUGIN, '.in_use': '', '.orphaned_at': '1' }));
    assert.deepStrictEqual(Object.keys(clean), ['.claude-plugin', 'hooks', 'lib', 'skills']);
    assert.deepStrictEqual(marked, clean);
  })) p++; else f++;

  if (test('publishedDigests: an edit under hooks/ is drift', () => {
    const clean = publishedDigests(tree(PLUGIN));
    const edited = publishedDigests(tree({ ...PLUGIN, 'hooks/register.ts': 'export const register = () => {}' }));
    assert.notStrictEqual(edited.hooks, clean.hooks);
    assert.deepStrictEqual(driftedPaths(edited, clean), ['hooks']);
  })) p++; else f++;

  if (test('publishedDigests: engine-written types under .claude-plugin/types/ are not drift', () => {
    const clean = publishedDigests(tree(PLUGIN));
    const typed = publishedDigests(tree({ ...PLUGIN, '.claude-plugin/types/claude-code.d.ts': 'declare module "claude-code" {}' }));
    assert.deepStrictEqual(typed, clean);
  })) p++; else f++;

  // The install is a clone of GitHub main, so it can only hold tracked files. A gitignored .DS_Store or node_modules under plugin/ used to sit in the
  // repo-side digest forever: reinstall every run, still differ, exit 1 blaming the version.
  const ignoredRepo = (): string => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-plugin-ignored-'));
    git(repo, 'init', '-q', '-b', 'main');
    commitFile(repo, '.gitignore', '.DS_Store\nnode_modules/\n');
    commitFile(repo, 'plugin/skills/a/SKILL.md', 'a');
    fs.writeFileSync(path.join(repo, 'plugin/skills/.DS_Store'), 'finder');
    fs.mkdirSync(path.join(repo, 'plugin/skills/a/node_modules'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'plugin/skills/a/node_modules/x.js'), 'x');
    return repo;
  };

  if (test('publishedDigests with the tracked lister leaves gitignored files out — no drift against a clone', () => {
    const repo = ignoredRepo();
    const tracked = publishedDigests(path.join(repo, 'plugin'), (dir) => trackedFiles(repo, dir));
    const clone = publishedDigests(tree({ 'skills/a/SKILL.md': 'a' }));
    assert.strictEqual(tracked.skills, clone.skills);
    assert.notStrictEqual(publishedDigests(path.join(repo, 'plugin')).skills, clone.skills, 'the plain walk still sees the ignored files');
  })) p++; else f++;

  if (test('publishedDigests with the tracked lister: a committed edit still moves the digest', () => {
    const repo = ignoredRepo();
    const lister = (dir: string): string[] => trackedFiles(repo, dir);
    const before = publishedDigests(path.join(repo, 'plugin'), lister).skills;
    commitFile(repo, 'plugin/skills/a/SKILL.md', 'A');
    assert.notStrictEqual(publishedDigests(path.join(repo, 'plugin'), lister).skills, before);
  })) p++; else f++;

  if (test('trackedFiles: paths relative to dir, /-separated, sorted as hashTree sorts, symlinks left out', () => {
    const repo = ignoredRepo();
    commitFile(repo, 'plugin/skills/b/tools/b.mjs', 'b');
    commitFile(repo, 'plugin/skills/B.md', 'B');
    fs.symlinkSync('a/SKILL.md', path.join(repo, 'plugin/skills/link.md'));
    git(repo, 'add', '--', 'plugin/skills/link.md');
    git(repo, 'commit', '-q', '-m', 'link');
    const files = trackedFiles(repo, path.join(repo, 'plugin', 'skills'));
    assert.deepStrictEqual(files, ['B.md', 'a/SKILL.md', 'b/tools/b.mjs'], 'a tracked symlink is left out, as the walk leaves it out');
  })) p++; else f++;

  if (test('a dir with no tracked files hashes to the empty string through the tracked lister, like a missing root', () => {
    const repo = ignoredRepo();
    // lib/ exists on disk but holds only an ignored file; hooks/ does not exist at all. A clone has neither.
    fs.mkdirSync(path.join(repo, 'plugin/lib/node_modules'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'plugin/lib/node_modules/a.js'), 'a');
    const digests = publishedDigests(path.join(repo, 'plugin'), (dir) => trackedFiles(repo, dir));
    assert.strictEqual(digests.hooks, '');
    assert.strictEqual(digests.lib, '');
    assert.deepStrictEqual(driftedPaths(digests, publishedDigests(tree({ 'skills/a/SKILL.md': 'a' }))), []);
  })) p++; else f++;

  if (test('hashTree: a listed file that is missing throws rather than being skipped', () => {
    const root = tree({ 'a.md': 'a' });
    assert.throws(() => hashTree(root, ['a.md', 'gone.md']));
  })) p++; else f++;

  if (test('driftedPaths names only the differing paths, in PUBLISHED_PATHS order, and an absent path is drift', () => {
    const repo = { '.claude-plugin': 'm', hooks: 'h', skills: 's' };
    assert.deepStrictEqual(driftedPaths(repo, { '.claude-plugin': 'm', hooks: 'h', skills: 's' }), []);
    assert.deepStrictEqual(driftedPaths(repo, { '.claude-plugin': 'm', hooks: 'h', skills: 'S' }), ['skills']);
    assert.deepStrictEqual(driftedPaths(repo, { skills: '', hooks: '', '.claude-plugin': '' }), ['.claude-plugin', 'hooks', 'skills']);
  })) p++; else f++;

  const message = (gate: ReturnType<typeof checkoutGate>): string => {
    assert.strictEqual(gate.kind, 'refuse', `expected a refusal, got ${gate.kind}`);
    return (gate as { message: string }).message;
  };

  if (test('checkoutGate: a clean, pushed, up-to-date tree passes', () => {
    assert.deepStrictEqual(checkoutGate({ branch: 'main', dirty: [], ahead: 0, behind: 0 }), { kind: 'ok' });
  })) p++; else f++;

  if (test('checkoutGate: a branch other than main refuses first — the marketplace installs main', () => {
    const msg = message(checkoutGate({ branch: 'feat/x', dirty: [' M plugin/skills/a/SKILL.md'], ahead: 1, behind: 0 }));
    assert.match(msg, /feat\/x/);
    assert.match(msg, /main/);
    assert.doesNotMatch(msg, /SKILL\.md/);
  })) p++; else f++;

  if (test('checkoutGate: uncommitted files under plugin/ are named, and outrank ahead/behind', () => {
    const msg = message(checkoutGate({ branch: 'main', dirty: [' M plugin/skills/kaizen/SKILL.md', '?? plugin/skills/new/'], ahead: 2, behind: 1 }));
    assert.match(msg, /plugin\/skills\/kaizen\/SKILL\.md/);
    assert.match(msg, /plugin\/skills\/new\//);
    assert.match(msg, /commit/i);
    assert.doesNotMatch(msg, /git push/);
  })) p++; else f++;

  if (test('checkoutGate: unpushed commits refuse with the push command, and outrank behind', () => {
    const msg = message(checkoutGate({ branch: 'main', dirty: [], ahead: 3, behind: 1 }));
    assert.match(msg, /3 commit/);
    assert.match(msg, /git push/);
  })) p++; else f++;

  if (test('checkoutGate: a clean main that is only behind origin/main fast-forwards rather than refusing', () => {
    assert.deepStrictEqual(checkoutGate({ branch: 'main', dirty: [], ahead: 0, behind: 2 }), { kind: 'fast-forward' });
  })) p++; else f++;

  if (test('bringCheckoutCurrent: a checkout that never pulled a merged PR is fetched and fast-forwarded to it', () => {
    const { stale, tip } = staleCheckout(2);
    // The 2026-10-15 shape: without a fetch, this clone believes it is level with origin/main.
    assert.strictEqual(git(stale, 'rev-list', '--count', 'HEAD..origin/main'), '0');
    const result = bringCheckoutCurrent(stale);
    assert.deepStrictEqual(result, { fastForwarded: 2, head: tip });
    assert.strictEqual(fs.readFileSync(path.join(stale, 'plugin/skills/git-sync/SKILL.md'), 'utf8'), 'v3 carry-trunk');
  })) p++; else f++;

  if (test('bringCheckoutCurrent: an uncommitted edit outside plugin/ survives the fast-forward', () => {
    const { stale, tip } = staleCheckout();
    fs.writeFileSync(path.join(stale, 'README.md'), 'local edit');
    assert.deepStrictEqual(bringCheckoutCurrent(stale), { fastForwarded: 1, head: tip });
    assert.strictEqual(fs.readFileSync(path.join(stale, 'README.md'), 'utf8'), 'local edit');
  })) p++; else f++;

  if (test('bringCheckoutCurrent: an uncommitted edit the fast-forward would overwrite refuses, and nothing moves', () => {
    const { stale } = staleCheckout();
    const before = git(stale, 'rev-parse', 'HEAD');
    // Outside plugin/, so checkoutGate passes it and only git's own overwrite check stands between it and the merge.
    commitFile(path.join(stale, '..', 'peer'), 'README.md', 'upstream');
    git(path.join(stale, '..', 'peer'), 'push', '-q', 'origin', 'HEAD:main');
    fs.writeFileSync(path.join(stale, 'README.md'), 'local edit');
    const result = bringCheckoutCurrent(stale);
    assert.ok(result.refused, 'refuses');
    assert.match(result.refused!, /2 commit\(s\) behind/);
    assert.match(result.refused!, /git pull --ff-only/);
    assert.strictEqual(git(stale, 'rev-parse', 'HEAD'), before);
    assert.strictEqual(fs.readFileSync(path.join(stale, 'README.md'), 'utf8'), 'local edit');
  })) p++; else f++;

  if (test('bringCheckoutCurrent: an already-level checkout reports 0 and its HEAD', () => {
    const { stale, tip } = staleCheckout();
    git(stale, 'pull', '-q', '--ff-only');
    assert.deepStrictEqual(bringCheckoutCurrent(stale), { fastForwarded: 0, head: tip });
  })) p++; else f++;

  if (test('bringCheckoutCurrent: an unreachable origin refuses rather than trusting a stale origin/main', () => {
    const { stale } = staleCheckout();
    git(stale, 'remote', 'set-url', 'origin', path.join(os.tmpdir(), 'sync-plugin-no-such-origin.git'));
    const result = bringCheckoutCurrent(stale);
    assert.ok(result.refused, 'refuses');
    assert.match(result.refused!, /could not fetch origin\/main/);
  })) p++; else f++;

  // Each is one commit behind (the last but one aside), so a refusal that did not happen would fast-forward and move HEAD.
  const refusals: { name: string; make: () => string; says: string[] }[] = [
    {
      name: 'an edited tracked file under plugin/', says: [` M ${SKILL}`],
      make: () => { const { stale } = staleCheckout(); fs.writeFileSync(path.join(stale, SKILL), 'local edit'); return stale; },
    },
    {
      name: 'a new file under plugin/', says: ['?? plugin/skills/git-sync/new.md'],
      make: () => { const { stale } = staleCheckout(); fs.writeFileSync(path.join(stale, 'plugin/skills/git-sync/new.md'), 'new'); return stale; },
    },
    {
      // git names the untracked folder, not the file in it.
      name: 'a new marketplace.json at the root', says: ['?? .claude-plugin/'],
      make: () => {
        const { stale } = staleCheckout();
        fs.mkdirSync(path.join(stale, '.claude-plugin'));
        fs.writeFileSync(path.join(stale, '.claude-plugin/marketplace.json'), '{}');
        return stale;
      },
    },
    {
      name: 'an unpushed commit on a level checkout', says: ['1 commit(s) ahead', 'git push'],
      make: () => { const level = levelCheckout(); commitFile(level, 'notes.md', 'local'); return level; },
    },
    {
      name: 'an unpushed commit on a checkout that is behind', says: ['1 commit(s) ahead', 'git push'],
      make: () => { const { stale } = staleCheckout(); commitFile(stale, 'notes.md', 'local'); return stale; },
    },
  ];
  for (const { name, make, says } of refusals) {
    if (test(`bringCheckoutCurrent: ${name} refuses, and HEAD does not move`, () => {
      const checkout = make();
      const before = git(checkout, 'rev-parse', 'HEAD');
      const { refused } = bringCheckoutCurrent(checkout);
      for (const text of says) assert.ok(refused?.includes(text), `want ${JSON.stringify(text)} in: ${refused}`);
      assert.strictEqual(git(checkout, 'rev-parse', 'HEAD'), before);
    })) p++; else f++;
  }

  if (test('readInstall: no file, or no entry for this plugin, reads as not installed', () => {
    assert.strictEqual(readInstall(path.join(os.tmpdir(), 'sync-plugin-no-installed.json')), undefined);
    const other = path.join(tree({ 'i.json': JSON.stringify({ plugins: { 'other@m': [{ scope: 'user', installPath: '/x' }] } }) }), 'i.json');
    assert.strictEqual(readInstall(other), undefined);
  })) p++; else f++;

  if (test('readInstall: prefers the user-scope entry over a project-scope one listed first', () => {
    const entries = [
      { scope: 'project', installPath: '/p', version: '0.1.0' },
      { scope: 'user', installPath: '/u', version: '0.1.0', gitCommitSha: 'abc' },
    ];
    const file = path.join(tree({ 'i.json': JSON.stringify({ plugins: { [PLUGIN_ID]: entries } }) }), 'i.json');
    assert.strictEqual(readInstall(file)?.installPath, '/u');
  })) p++; else f++;

  if (await testAsync('postReconcile: one POST of { apply: true } to /api/routines/reconcile on 127.0.0.1, resolves true', async () => {
    const seen: Array<{ method?: string; url?: string; type?: string; body: string }> = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { seen.push({ method: req.method, url: req.url, type: String(req.headers['content-type']), body }); res.end('{}'); });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      assert.strictEqual(await postReconcile((server.address() as net.AddressInfo).port), true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].method, 'POST');
    assert.strictEqual(seen[0].url, '/api/routines/reconcile');
    assert.match(seen[0].type!, /application\/json/);
    assert.deepStrictEqual(JSON.parse(seen[0].body), { apply: true });
  })) p++; else f++;

  if (await testAsync('postReconcile: a closed port resolves false within the timeout, never throws', async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const started = Date.now();
    assert.strictEqual(await postReconcile(port, 500), false);
    assert.ok(Date.now() - started < 1500, 'resolved inside the timeout window');
  })) p++; else f++;

  if (await testAsync('postReconcile: a listener that never answers resolves false at the timeout', async () => {
    const server = http.createServer(() => { /* never respond */ });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const started = Date.now();
      assert.strictEqual(await postReconcile((server.address() as net.AddressInfo).port, 300), false);
      assert.ok(Date.now() - started < 1500, 'gave up near the timeout');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  })) p++; else f++;

  // --- the whole flow, against a stub claude ---------------------------------

  if (await testAsync('syncPlugin: with no install record it says how to install, and runs nothing', () =>
    withSyncBed({ checkout: levelCheckout(), installed: null }, async ({ run: sync, calls, posts }) => {
      const { code, stderr } = await sync();
      assert.strictEqual(code, 1);
      assert.ok(stderr.includes('is not installed'), stderr);
      assert.ok(stderr.includes('claude plugin marketplace add '), stderr);
      assert.deepStrictEqual([calls(), posts()], [[], 0]);
    }))) p++; else f++;

  if (await testAsync('syncPlugin: a checkout that refuses is not installed from', async () => {
    const checkout = levelCheckout();
    fs.writeFileSync(path.join(checkout, 'plugin/skills/git-sync/new.md'), 'new');
    await withSyncBed({ checkout, installed: 'old' }, async ({ run: sync, calls, posts }) => {
      const { code, stderr } = await sync();
      assert.strictEqual(code, 1);
      assert.ok(stderr.includes('uncommitted changes'), stderr);
      assert.deepStrictEqual([calls(), posts()], [[], 0]);
    });
  })) p++; else f++;

  if (await testAsync('syncPlugin: the same bytes on both sides are in sync, and nothing is reinstalled', () =>
    withSyncBed({ checkout: levelCheckout(), installed: 'v2 carry-trunk' }, async ({ run: sync, calls, posts }) => {
      const { code, stdout } = await sync();
      assert.strictEqual(code, 0);
      assert.ok(stdout.startsWith('in sync'), stdout);
      assert.deepStrictEqual([calls(), posts()], [[], 0]);
    }))) p++; else f++;

  // The 2026-10-15 bug: the install matches the checkout that never pulled the merged PR, so digests compared before the fetch read "in sync".
  if (await testAsync('syncPlugin: an install that equals a stale checkout is reinstalled from the fast-forwarded one', () => {
    const { stale, tip } = staleCheckout();
    return withSyncBed({ checkout: stale, installed: 'v1' }, async ({ run: sync, calls }) => {
      const { code, stdout } = await sync();
      assert.strictEqual(code, 0, stdout);
      assert.strictEqual(git(stale, 'rev-parse', 'HEAD'), tip);
      assert.ok(stdout.includes('fast-forwarded main 1 commit(s)'), stdout);
      assert.deepStrictEqual(calls(), REINSTALL);
    });
  })) p++; else f++;

  if (await testAsync('syncPlugin: a reinstall runs update, uninstall, install in that order, then tells the dashboard once', () =>
    withSyncBed({ checkout: levelCheckout(), installed: 'old' }, async ({ run: sync, calls, posts }) => {
      const { code, stdout } = await sync();
      assert.strictEqual(code, 0);
      assert.deepStrictEqual(calls(), REINSTALL);
      assert.ok(stdout.includes(`installed v${VERSION} @ ${SHA.slice(0, 7)}`), stdout);
      assert.strictEqual(posts(), 1);
    }))) p++; else f++;

  if (await testAsync('syncPlugin: a failed marketplace update stops before the uninstall', () =>
    withSyncBed({ checkout: levelCheckout(), installed: 'old', update: 'exit 1' }, async ({ run: sync, calls, posts }) => {
      const { code, stderr } = await sync();
      assert.strictEqual(code, 1);
      assert.ok(stderr.includes('claude plugin marketplace update'), `names the step that failed: ${stderr}`);
      assert.deepStrictEqual([calls(), posts()], [REINSTALL.slice(0, 1), 0]);
    }))) p++; else f++;

  // After the uninstall every failure leaves a missing or stale plugin, and each must say so and exit 1.
  const afterUninstall: { name: string; install: InstallStep; says: string[] }[] = [
    { name: 'an install that fails', install: 'fail', says: ['is NOT installed right now', `claude plugin install ${PLUGIN_ID}`] },
    { name: 'an install that leaves no record', install: 'no-record', says: ['is not installed after the reinstall'] },
    { name: 'an install that leaves the old bytes', install: 'old-bytes', says: ['still differ(s) from plugin/'] },
  ];
  for (const { name, install, says } of afterUninstall) {
    if (await testAsync(`syncPlugin: ${name} is a failure, and the dashboard is not told`, () =>
      withSyncBed({ checkout: levelCheckout(), installed: 'old', install }, async ({ run: sync, calls, posts }) => {
        const { code, stderr } = await sync();
        assert.strictEqual(code, 1);
        for (const text of says) assert.ok(stderr.includes(text), `want ${JSON.stringify(text)} in: ${stderr}`);
        assert.deepStrictEqual([calls(), posts()], [REINSTALL, 0]);
      }))) p++; else f++;
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as mgmt from '../../server/lib/management.js';
import * as redact from '../../server/lib/redact.js';
import * as paths from '../../server/lib/paths.js';
import { resetListingCache } from '../../server/lib/transcript-listing.js';
import { turnsDuring } from '../count-turns.js';

function test(name: string, fn: () => void | Promise<void>): Promise<boolean> {
  return Promise.resolve()
    .then(fn)
    .then(() => { console.log('  ✓ ' + name); return true; })
    .catch(e => { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; });
}

/** Write a file under root, creating parent dirs. Returns the absolute path. */
function put(root: string, rel: string, content: string): string {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

/** Fresh tmpdir acting as $HOME (`.claude` lives inside). */
function makeHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cad-home-'));
}

/** Run `fn` as a server started with this `$HOME` and `CLAUDE_CONFIG_DIR` (null: the variable is absent), then put both back. */
async function withClaudeEnv(home: string, configDir: string | null, fn: () => Promise<void>): Promise<void> {
  const before = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const set = (name: string, value: string | null | undefined): void => {
    if (value === null || value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  set('HOME', home);
  set('CLAUDE_CONFIG_DIR', configDir);
  try {
    await fn();
  } finally {
    for (const [name, value] of Object.entries(before)) set(name, value);
  }
}

/** Fresh tmpdir acting as one project working directory. */
function makeProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cad-proj-'));
}

/**
 * Fake ~/.claude/projects root with one transcript per spec, carrying cwd.
 * `originCwd` makes the transcript drift: it is written as the launch cwd on
 * the head record and `cwd` lands on a later one, the way a session that
 * chdir'd into a worktree records it.
 */
function makeProjectsRoot(
  specs: { dirName: string; id: string; cwd: string | null; originCwd?: string; mtimeMs: number }[]
): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-mroot-'));
  for (const s of specs) {
    const dir = path.join(root, s.dirName);
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date(s.mtimeMs).toISOString();
    const recs = [
      s.cwd !== null
        ? { cwd: s.originCwd ?? s.cwd, gitBranch: 'main', version: '2.1.0', timestamp: stamp, type: 'user' }
        : { type: 'user' },
      ...(s.originCwd && s.cwd !== null ? [{ cwd: s.cwd, type: 'user', timestamp: stamp }] : []),
      { message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 100 } }, timestamp: stamp }
    ];
    const file = path.join(dir, s.id + '.jsonl');
    fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join('\n'));
    fs.utimesSync(file, s.mtimeMs / 1000, s.mtimeMs / 1000);
  }
  return root;
}

const SKILL_MD = '---\nname: my-skill\ndescription: >\n  Does one thing.\n  Well.\n---\n# body\n';

/** Install one plugin into home's plugin cache; returns its installPath. */
function putPlugin(home: string, key: string, opts: { pluginJson?: object | null; withHooks?: boolean } = {}): string {
  const [name, marketplace] = key.split('@');
  const installPath = path.join(home, '.claude', 'plugins', 'cache', marketplace, name, '1.0.0');
  fs.mkdirSync(installPath, { recursive: true });
  if (opts.pluginJson !== null) {
    put(installPath, '.claude-plugin/plugin.json', JSON.stringify(opts.pluginJson ?? { name, description: 'a plugin', version: '1.0.0' }));
  }
  put(installPath, 'skills/plug-skill/SKILL.md', SKILL_MD);
  put(installPath, 'agents/helper.md', '---\nname: helper\ndescription: agent desc\ntools: Read\n---\nbody');
  put(installPath, 'rules/tone.md', 'Always terse.');
  put(installPath, 'commands/go.toml', 'description = "run it"\nprompt = "..."');
  put(installPath, 'commands/go2.md', '---\ndescription: md command\n---\nbody');
  if (opts.withHooks !== false) {
    put(installPath, 'scripts/on-start.sh', '#!/bin/sh\necho hi');
    put(installPath, 'hooks/hooks.json', JSON.stringify({
      hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: '${CLAUDE_PLUGIN_ROOT}/scripts/on-start.sh' }] }] }
    }));
  }
  const reg = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
  let plugins: Record<string, unknown[]> = {};
  if (fs.existsSync(reg)) plugins = JSON.parse(fs.readFileSync(reg, 'utf8')).plugins;
  plugins[key] = [{ scope: 'user', installPath, version: '1.0.0' }];
  put(home, '.claude/plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins }));
  return installPath;
}

/** Async: management.ts is promise-based; run-all awaits this (top-level await). */
export async function run(): Promise<number> {
  console.log('\n=== management.ts ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  tally(await test('global scope lists user skills with frontmatter name/description; dir without SKILL.md skipped', async () => {
    const home = makeHome();
    put(home, '.claude/skills/study/SKILL.md', SKILL_MD);
    fs.mkdirSync(path.join(home, '.claude/skills/not-a-skill'), { recursive: true });
    const scope = await mgmt.readGlobalScope(home);
    assert.strictEqual(scope.scope, 'global');
    assert.strictEqual(scope.skills.length, 1);
    assert.strictEqual(scope.skills[0].name, 'my-skill');
    assert.strictEqual(scope.skills[0].description, 'Does one thing. Well.');
    assert.strictEqual(scope.skills[0].source, 'user');
    assert.ok(scope.skills[0].path.endsWith('/study/SKILL.md'));
  }));

  tally(await test('a skill whose quoted description holds escapes and runs over two lines is listed with the full decoded text (#1010)', async () => {
    const home = makeHome();
    put(home, '.claude/skills/audit/SKILL.md', '---\nname: audit\ndescription: "Use when the user says \\"audit\\"\n  or asks for a health check"\n---\n# body\n');
    const scope = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(scope.skills.map((s) => [s.name, s.description]), [['audit', 'Use when the user says "audit" or asks for a health check']]);
  }));

  tally(await test('missing skills/agents/rules dirs → empty arrays, no throw', async () => {
    const home = makeHome();
    const scope = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(scope.skills, []);
    assert.deepStrictEqual(scope.agents, []);
    assert.deepStrictEqual(scope.rules, []);
    assert.deepStrictEqual(scope.commands, []);
    assert.deepStrictEqual(scope.hooks, []);
    assert.deepStrictEqual(scope.plugins, []);
  }));

  tally(await test('commands: nested subdir .md included; plugin .toml with stem name + greppable description', async () => {
    const home = makeHome();
    put(home, '.claude/commands/top.md', '---\ndescription: top cmd\n---\n');
    put(home, '.claude/commands/ns/inner.md', 'body only');
    putPlugin(home, 'plug@mkt');
    const scope = await mgmt.readGlobalScope(home);
    const names = scope.commands.map(c => c.name).sort();
    assert.deepStrictEqual(names, ['go', 'go2', 'inner', 'top']);
    const toml = scope.commands.find(c => c.name === 'go')!;
    assert.strictEqual(toml.description, 'run it');
    assert.strictEqual(toml.source, 'plugin:plug');
  }));

  tally(await test('hooks flattened from settings.json with source user + declaredIn', async () => {
    const home = makeHome();
    const script = put(home, '.claude/hooks/stop.sh', '#!/bin/sh\necho done');
    const settings = put(home, '.claude/settings.json', JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: script }] }],
        PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: 'osascript -e beep' }] }]
      }
    }));
    const scope = await mgmt.readGlobalScope(home);
    assert.strictEqual(scope.hooks.length, 2);
    const stop = scope.hooks.find(h => h.event === 'Stop')!;
    assert.strictEqual(stop.matcher, null);
    assert.strictEqual(stop.source, 'user');
    assert.strictEqual(stop.declaredIn, settings);
    assert.strictEqual(stop.scriptPath, script);
    const pre = scope.hooks.find(h => h.event === 'PreToolUse')!;
    assert.strictEqual(pre.matcher, 'AskUserQuestion');
    assert.strictEqual(pre.scriptPath, null);
  }));

  tally(await test('plugin hooks.json flattened with plugin source and ${CLAUDE_PLUGIN_ROOT} resolved to scriptPath', async () => {
    const home = makeHome();
    const installPath = putPlugin(home, 'plug@mkt');
    const scope = await mgmt.readGlobalScope(home);
    const hook = scope.hooks.find(h => h.source === 'plugin:plug')!;
    assert.strictEqual(hook.event, 'SessionStart');
    assert.strictEqual(hook.matcher, 'startup');
    assert.strictEqual(hook.scriptPath, path.join(installPath, 'scripts/on-start.sh'));
    assert.ok(hook.declaredIn.endsWith('hooks/hooks.json'));
  }));

  tally(await test('plugin without .claude-plugin/plugin.json → name from key, manifestPath null', async () => {
    const home = makeHome();
    putPlugin(home, 'bare@mkt', { pluginJson: null });
    const scope = await mgmt.readGlobalScope(home);
    assert.strictEqual(scope.plugins.length, 1);
    assert.strictEqual(scope.plugins[0].name, 'bare');
    assert.strictEqual(scope.plugins[0].marketplace, 'mkt');
    assert.strictEqual(scope.plugins[0].manifestPath, null);
    assert.strictEqual(scope.plugins[0].description, null);
  }));

  tally(await test('plugin with stale/missing installPath → listed with zero counts', async () => {
    const home = makeHome();
    put(home, '.claude/plugins/installed_plugins.json', JSON.stringify({
      version: 2,
      plugins: { 'ghost@mkt': [{ scope: 'user', installPath: path.join(home, 'nope'), version: '9' }] }
    }));
    const scope = await mgmt.readGlobalScope(home);
    assert.strictEqual(scope.plugins.length, 1);
    assert.strictEqual(scope.plugins[0].key, 'ghost@mkt');
    assert.deepStrictEqual(scope.plugins[0].counts, { skills: 0, agents: 0, commands: 0, rules: 0, hooks: 0 });
  }));

  tally(await test('malformed installed_plugins.json → plugins [], rest of scope intact', async () => {
    const home = makeHome();
    put(home, '.claude/plugins/installed_plugins.json', '{not json');
    put(home, '.claude/skills/s/SKILL.md', SKILL_MD);
    const scope = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(scope.plugins, []);
    assert.strictEqual(scope.skills.length, 1);
  }));

  tally(await test('enabledPlugins false → enabled:false but still listed', async () => {
    const home = makeHome();
    putPlugin(home, 'plug@mkt');
    put(home, '.claude/settings.json', JSON.stringify({ enabledPlugins: { 'plug@mkt': false } }));
    const scope = await mgmt.readGlobalScope(home);
    assert.strictEqual(scope.plugins[0].enabled, false);
  }));

  tally(await test('memory: global CLAUDE.md listed only when present; project lists both locations', async () => {
    const home = makeHome();
    assert.deepStrictEqual((await mgmt.readGlobalScope(home)).memory, []);
    put(home, '.claude/CLAUDE.md', '# global');
    assert.strictEqual((await mgmt.readGlobalScope(home)).memory.length, 1);

    const proj = makeProject();
    put(proj, 'CLAUDE.md', '# root');
    put(proj, '.claude/CLAUDE.md', '# nested');
    const scope = await mgmt.readProjectScope(proj);
    assert.strictEqual(scope.memory.length, 2);
    assert.ok(scope.memory.every(m => m.source === 'project'));
  }));

  tally(await test('project scope reads .claude skills + settings files with exists flags', async () => {
    const proj = makeProject();
    put(proj, '.claude/skills/local/SKILL.md', SKILL_MD);
    put(proj, '.claude/settings.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo x' }] }] } }));
    const scope = await mgmt.readProjectScope(proj);
    assert.strictEqual(scope.scope, 'project');
    assert.strictEqual(scope.skills.length, 1);
    assert.strictEqual(scope.skills[0].source, 'project');
    assert.strictEqual(scope.hooks.length, 1);
    const s = Object.fromEntries(scope.settings.map(x => [x.label, x.exists]));
    assert.deepStrictEqual(s, { 'settings.json': true, 'settings.local.json': false });
  }));

  tally(await test('listRecentProjects: dedupes by cwd, respects lookback, newest-first, skips cwd-less', async () => {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const HOUR = 3600_000;
    const projA = makeProject();
    const projB = makeProject();
    const root = makeProjectsRoot([
      { dirName: '-a-old', id: 'a1', cwd: projA, mtimeMs: NOW - 5 * HOUR },
      { dirName: '-a-new', id: 'a2', cwd: projA, mtimeMs: NOW - 1 * HOUR },
      { dirName: '-b', id: 'b1', cwd: projB, mtimeMs: NOW - 2 * HOUR },
      { dirName: '-stale', id: 's1', cwd: makeProject(), mtimeMs: NOW - 48 * HOUR },
      { dirName: '-nocwd', id: 'n1', cwd: null, mtimeMs: NOW - 1 * HOUR }
    ]);
    const refs = mgmt.listRecentProjects({ lookbackHours: 24 }, { root, now: NOW });
    assert.deepStrictEqual(refs.map(r => r.path), [projA, projB]);
    assert.strictEqual(refs[0].dirName, '-a-new');
    assert.strictEqual(refs[0].name, path.basename(projA));
  }));

  tally(await test('a transcript\'s cwd is parsed once per mtime and size, and again when either changes', async () => {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const T = NOW - 3600_000;
    const projA = makeProject();
    const projB = makeProject();
    const projC = fs.mkdtempSync(path.join(projB, 'longer-'));
    const root = makeProjectsRoot([{ dirName: '-p', id: 'p1', cwd: projA, mtimeMs: T }]);
    const file = path.join(root, '-p', 'p1.jsonl');
    const cfg = { lookbackHours: 24 };
    const paths = () => mgmt.listRecentProjects(cfg, { root, now: NOW }).map(r => r.path);
    // Rewrite the transcript to name `cwd`, keeping or moving its mtime.
    const rewrite = (cwd: string, mtimeMs: number) => {
      const recs = [{ cwd, gitBranch: 'main', version: '2.1.0', timestamp: new Date(T).toISOString(), type: 'user' }];
      fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join('\n'));
      fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
    };

    assert.deepStrictEqual(paths(), [projA]);
    // Same mtime and same byte count (mkdtemp names are one length): the cached cwd stands, so the file was not parsed again.
    const before = fs.statSync(file).size;
    rewrite(projB, T);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').padEnd(before, ' '));
    fs.utimesSync(file, T / 1000, T / 1000);
    assert.strictEqual(fs.statSync(file).size, before, 'precondition: same size');
    assert.deepStrictEqual(paths(), [projA]);
    // A new mtime is a new read.
    rewrite(projB, T + 1000);
    assert.deepStrictEqual(paths(), [projB]);
    // So is a new size at the same mtime.
    rewrite(projC, T + 1000);
    assert.deepStrictEqual(paths(), [projC]);
  }));

  tally(await test('project lists read a given transcripts listing instead of the root (#312)', async () => {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const proj = makeProject();
    const root = makeProjectsRoot([{ dirName: '-p', id: 'p1', cwd: proj, mtimeMs: NOW - 3600_000 }]);
    const cfg = { lookbackHours: 24 };
    assert.deepStrictEqual(mgmt.listRecentProjects(cfg, { root, now: NOW, transcripts: [] }), []);
    assert.deepStrictEqual(mgmt.listRecentProjects(cfg, { root, now: NOW }).map(r => r.path), [proj]);
    // A stale pin resolves its cwd through the same listing: given none, it has no path.
    assert.strictEqual(mgmt.listPinRows(cfg, ['-p'], { root, now: NOW, transcripts: [] })[0].path, null);
    assert.strictEqual(mgmt.listPinRows(cfg, ['-p'], { root, now: NOW })[0].path, proj);
  }));

  tally(await test('listRecentProjects: a dir whose newest transcript chdir\'d into a worktree publishes the repo, not the worktree', async () => {
    // bug-14. One dir, newest transcript launched at the repo root and chdir'd
    // into a worktree; the older one never left the root. Only the newest is
    // read, so the repo survives only if the launch cwd is what gets published.
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const HOUR = 3600_000;
    const repo = makeProject();
    const worktree = path.join(repo, '.worktrees', 'X');
    const root = makeProjectsRoot([
      { dirName: '-repo', id: 'wt', cwd: worktree, originCwd: repo, mtimeMs: NOW - 1 * HOUR },
      { dirName: '-repo', id: 'old', cwd: repo, mtimeMs: NOW - 3 * HOUR }
    ]);
    const refs = mgmt.listRecentProjects({ lookbackHours: 24 }, { root, now: NOW });
    assert.deepStrictEqual(refs.map(r => r.path), [repo]);
  }));

  tally(await test('listRecentProjects: one entry per dirName, so a drifted dir cannot collide with itself', async () => {
    // dirName is the key the rail uses for React keys and the spawn <option>
    // values, and /api/configs/project resolves it to exactly one path.
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const repo = makeProject();
    const root = makeProjectsRoot([
      { dirName: '-repo', id: 'wt', cwd: path.join(repo, '.worktrees', 'X'), originCwd: repo, mtimeMs: NOW - 1000 }
    ]);
    const dirNames = mgmt.listRecentProjects({ lookbackHours: 24 }, { root, now: NOW }).map(r => r.dirName);
    assert.deepStrictEqual(dirNames, [...new Set(dirNames)]);
  }));

  tally(await test('resolveProject: a drifted dir resolves to its launch repo, not the worktree', async () => {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const repo = makeProject();
    const root = makeProjectsRoot([
      { dirName: '-repo', id: 'wt', cwd: path.join(repo, '.worktrees', 'X'), originCwd: repo, mtimeMs: NOW - 1000 }
    ]);
    const hit = mgmt.resolveProject({ lookbackHours: 24 }, '-repo', { root, now: NOW });
    assert.strictEqual(hit && hit.path, repo);
  }));

  // The multi-dir case: the worktree was itself launched in, so it has its own
  // project dir and an older entry for that same cwd. Each dir must keep its own
  // path — the repo's dir resolving to the worktree would spawn there. Which dir
  // wins depends on the order `readdirSync` hands back the dirs, so both orders
  // are pinned. These pin the naming rule, so the "worktree" here is a plain dir
  // with no `.git` file and not under a `worktrees` dir: a real linked worktree,
  // or anything inside a `worktrees` dir, is dropped by the bug-21 filter, which
  // is intended, not a breakage.
  for (const [label, ownerDir] of [['after', '-repo-worktrees-X'], ['before', '-a-worktree-owner']]) {
    tally(await test(`resolveProject: an older dir holding the worktree cwd (sorting ${label} the repo's) keeps both dirs intact`, async () => {
      const NOW = Date.parse('2026-07-12T12:00:00Z');
      const HOUR = 3600_000;
      const repo = makeProject();
      const worktree = path.join(repo, 'nested', 'X');
      fs.mkdirSync(worktree, { recursive: true });
      const root = makeProjectsRoot([
        { dirName: ownerDir, id: 'own', cwd: worktree, mtimeMs: NOW - 5 * HOUR },
        { dirName: '-repo', id: 'wt', cwd: worktree, originCwd: repo, mtimeMs: NOW - 1 * HOUR }
      ]);
      const cfg = { lookbackHours: 24 };
      const refs = mgmt.listRecentProjects(cfg, { root, now: NOW });
      assert.deepStrictEqual(refs.map(r => r.path).sort(), [repo, worktree].sort());
      const repoRef = mgmt.resolveProject(cfg, '-repo', { root, now: NOW });
      assert.strictEqual(repoRef && repoRef.path, repo);
      const wtRef = mgmt.resolveProject(cfg, ownerDir, { root, now: NOW });
      assert.strictEqual(wtRef && wtRef.path, worktree);
    }));
  }

  tally(await test('encodeProjectDir matches the ~/.claude/projects naming', async () => {
    assert.strictEqual(
      mgmt.encodeProjectDir('/Users/a/p/backlog-manager/.worktrees/merge-mode'),
      '-Users-a-p-backlog-manager--worktrees-merge-mode'
    );
  }));

  tally(await test('listRecentProjects: each dir publishes the cwd it is named for, not the one the session drifted from', async () => {
    // Observed live: a session launched in the repo and chdir'd into a worktree
    // writes into BOTH project dirs, and the copy sitting in the worktree's own
    // dir still reports the repo as its originCwd. Keying off the launch cwd
    // alone would make that dir publish the repo too, lose the key to the repo's
    // own newer dir, and drop the worktree off the rail entirely.
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const HOUR = 3600_000;
    const repo = makeProject();
    const worktree = path.join(repo, 'nested', 'X');
    fs.mkdirSync(worktree, { recursive: true });
    const repoDir = mgmt.encodeProjectDir(repo);
    const wtDir = mgmt.encodeProjectDir(worktree);
    const root = makeProjectsRoot([
      { dirName: repoDir, id: 'a', cwd: worktree, originCwd: repo, mtimeMs: NOW - 1 * HOUR },
      { dirName: wtDir, id: 'b', cwd: worktree, originCwd: repo, mtimeMs: NOW - 2 * HOUR }
    ]);
    const cfg = { lookbackHours: 24 };
    const refs = mgmt.listRecentProjects(cfg, { root, now: NOW });
    assert.deepStrictEqual(refs.map(r => r.path).sort(), [repo, worktree].sort());
    assert.strictEqual(mgmt.resolveProject(cfg, repoDir, { root, now: NOW })!.path, repo);
    assert.strictEqual(mgmt.resolveProject(cfg, wtDir, { root, now: NOW })!.path, worktree);
  }));

  tally(await test('listRecentProjects: an unresolvable launch cwd falls open to the newest cwd alone', async () => {
    // The complement: originCwd is null by design when the head window holds no
    // cwd, so the entry is the newest cwd and nothing else — no null path, no
    // phantom project. Padding puts the file past the 256 KB tail window while
    // its head carries no cwd record.
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const worktree = path.join(makeProject(), 'nested', 'X');
    fs.mkdirSync(worktree, { recursive: true });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-mroot-'));
    const file = path.join(root, '-nohead', 'pad.jsonl');
    const recs = [
      ...Array.from({ length: 900 }, (_, i) => ({ type: 'progress', note: 'p' + i + '-' + 'x'.repeat(280) })),
      { cwd: worktree, gitBranch: 'main', version: '2.1.0', timestamp: new Date(NOW).toISOString(), type: 'user' },
      { message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 100 } }, timestamp: new Date(NOW).toISOString() }
    ];
    put(root, '-nohead/pad.jsonl', recs.map(r => JSON.stringify(r)).join('\n'));
    fs.utimesSync(file, NOW / 1000, NOW / 1000);
    const refs = mgmt.listRecentProjects({ lookbackHours: 24 }, { root, now: NOW });
    assert.deepStrictEqual(refs.map(r => r.path), [worktree]);
  }));

  /* bug-21: the rail lists only paths that still exist and are not linked worktrees. */

  /** A repo tmpdir with a real `.git` dir, and a linked worktree of it at `wt` whose `.git` file points into it. */
  function makeRepoWithWorktree(wt: (repo: string) => string, name: string): { repo: string; worktree: string } {
    const repo = makeProject();
    fs.mkdirSync(path.join(repo, '.git', 'worktrees', name), { recursive: true });
    const worktree = wt(repo);
    put(worktree, '.git', `gitdir: ${path.join(repo, '.git', 'worktrees', name)}\n`);
    return { repo, worktree };
  }

  tally(await test('listRecentProjects: a linked worktree with its own project dir is dropped, and stops resolving', async () => {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const HOUR = 3600_000;
    const { repo, worktree } = makeRepoWithWorktree(r => path.join(r, '.worktrees', 'X'), 'X');
    const wtDir = mgmt.encodeProjectDir(worktree);
    const root = makeProjectsRoot([
      { dirName: mgmt.encodeProjectDir(repo), id: 'r', cwd: repo, mtimeMs: NOW - 2 * HOUR },
      { dirName: wtDir, id: 'w', cwd: worktree, mtimeMs: NOW - 1 * HOUR }
    ]);
    const cfg = { lookbackHours: 24 };
    assert.deepStrictEqual(mgmt.listRecentProjects(cfg, { root, now: NOW }).map(r => r.path), [repo]);
    assert.strictEqual(mgmt.resolveProject(cfg, wtDir, { root, now: NOW }), null);
  }));

  tally(await test('listRecentProjects: a linked worktree outside its repo is dropped too', async () => {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const { repo, worktree } = makeRepoWithWorktree(() => makeProject(), 'Y');
    const root = makeProjectsRoot([
      { dirName: '-repo', id: 'r', cwd: repo, mtimeMs: NOW - 2000 },
      { dirName: '-sibling', id: 'w', cwd: worktree, mtimeMs: NOW - 1000 }
    ]);
    assert.deepStrictEqual(mgmt.listRecentProjects({ lookbackHours: 24 }, { root, now: NOW }).map(r => r.path), [repo]);
  }));

  tally(await test('listRecentProjects: a cwd that no longer exists on disk is dropped, the live repo beside it kept', async () => {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const repo = makeProject();
    const gone = path.join(makeProject(), '.worktrees', 'pruned');
    const root = makeProjectsRoot([
      { dirName: '-repo', id: 'r', cwd: repo, mtimeMs: NOW - 2000 },
      { dirName: '-gone', id: 'g', cwd: gone, mtimeMs: NOW - 1000 }
    ]);
    assert.deepStrictEqual(mgmt.listRecentProjects({ lookbackHours: 24 }, { root, now: NOW }).map(r => r.path), [repo]);
  }));

  /** What the pin row of a project whose one session ran in `cwd` says about it. */
  function pinned(cwd: string): { listed: boolean; unlisted?: string } {
    const now = Date.parse('2026-07-12T12:00:00Z');
    const root = makeProjectsRoot([{ dirName: '-p', id: 'p1', cwd, mtimeMs: now - 1000 }]);
    const { listed, unlisted } = mgmt.listPinRows({ lookbackHours: 24 }, ['-p'], { root, now })[0]!;
    return unlisted === undefined ? { listed } : { listed, unlisted };
  }
  const LISTED = { listed: true };
  const GONE = { listed: false, unlisted: 'gone' };
  const WORKTREE = { listed: false, unlisted: 'worktree' };

  tally(await test('listPinRows: keeps submodules, unreadable .git files, .git dirs and plain dirs', async () => {
    const sub = makeProject();
    put(sub, '.git', 'gitdir: ../.git/modules/sub\n');
    const empty = makeProject();
    put(empty, '.git', '');
    const repo = makeProject();
    fs.mkdirSync(path.join(repo, '.git'));
    const plain = makeProject();
    assert.deepStrictEqual(pinned(sub), LISTED, 'submodule');
    assert.deepStrictEqual(pinned(empty), LISTED, '.git file with no gitdir: line');
    assert.deepStrictEqual(pinned(repo), LISTED, '.git dir');
    assert.deepStrictEqual(pinned(plain), LISTED, 'no .git at all');
    const file = put(makeProject(), 'not-a-dir', 'x');
    assert.deepStrictEqual(pinned(file), GONE, 'a file is not a project dir');
    assert.deepStrictEqual(pinned(path.join(plain, 'nowhere')), GONE, 'a missing path');
  }));

  tally(await test('listPinRows: a worktree of a bare repo or a --separate-git-dir checkout is dropped', async () => {
    const base = makeProject();
    for (const rel of [path.join('proj.git', 'worktrees', 'feat'), path.join('gitdirs', 'proj', 'worktrees', 'feat')]) {
      const gitdir = path.join(base, rel);
      fs.mkdirSync(gitdir, { recursive: true });
      const wt = path.join(base, 'elsewhere', rel.split(path.sep)[0]);
      fs.mkdirSync(wt, { recursive: true });
      put(wt, '.git', `gitdir: ${gitdir}\n`);
      assert.deepStrictEqual(pinned(wt), WORKTREE, rel);
    }
  }));

  tally(await test('listPinRows: anything inside a worktrees or .worktrees dir is dropped, whatever its .git; the dir itself is kept', async () => {
    const base = makeProject();
    const clone = path.join(base, 'ab', 'worktrees', 'v1', 'repo');
    fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
    const leftover = path.join(base, '.claude', 'worktrees', 'feat');
    fs.mkdirSync(leftover, { recursive: true });
    const dotted = path.join(base, '.worktrees', 'bug-4');
    fs.mkdirSync(dotted, { recursive: true });
    const named = path.join(base, 'worktrees');
    fs.mkdirSync(named, { recursive: true });
    const lookalike = path.join(base, 'my-worktrees', 'repo');
    fs.mkdirSync(lookalike, { recursive: true });
    assert.deepStrictEqual(pinned(clone), WORKTREE, 'a full clone under worktrees/');
    assert.deepStrictEqual(pinned(leftover), WORKTREE, 'a leftover under .claude/worktrees/ with no .git');
    assert.deepStrictEqual(pinned(dotted), WORKTREE, 'a plain dir under .worktrees/');
    assert.deepStrictEqual(pinned(named), LISTED, 'a dir that is itself named worktrees');
    assert.deepStrictEqual(pinned(lookalike), LISTED, 'a segment that only contains the word');
  }));

  tally(await test('listRecentProjects: given claudeRoots, a cwd under one is dropped even when pinned and stops resolving; omitted, it is kept', async () => {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const fakeRoot = makeProject();
    const scratch = path.join(fakeRoot, 'scratch-workspaces', 's1');
    fs.mkdirSync(scratch, { recursive: true });
    const repo = makeProject();
    const root = makeProjectsRoot([
      { dirName: '-repo', id: 'r', cwd: repo, mtimeMs: NOW - 2000 },
      { dirName: '-scratch', id: 's', cwd: scratch, mtimeMs: NOW - 1000 }
    ]);
    const cfg = { lookbackHours: 24 };
    const opts = { root, now: NOW, pinnedDirs: new Set(['-scratch']), claudeRoots: [fakeRoot] };
    assert.deepStrictEqual(mgmt.listRecentProjects(cfg, opts).map(r => r.path), [repo]);
    assert.strictEqual(mgmt.resolveProject(cfg, '-scratch', opts), null);
    assert.deepStrictEqual(mgmt.listPinRows(cfg, ['-scratch'], opts).map(r => [r.path, r.listed]), [[scratch, false]]);
    assert.deepStrictEqual(mgmt.listRecentProjects(cfg, { root, now: NOW }).map(r => r.path), [scratch, repo]);
  }));

  for (const reason of ['gone', 'worktree', 'claude', 'no-transcript', 'listed'] as const) {
    tally(await test(`listPinRows: unlisted reason — ${reason === 'listed' ? 'a listed pin carries no field' : reason}`, async () => {
      const NOW = Date.parse('2026-07-12T12:00:00Z');
      const base = makeProject();
      const mk = (...seg: string[]): string => { const d = path.join(base, ...seg); fs.mkdirSync(d, { recursive: true }); return d; };
      const linked = mk('linked');
      fs.writeFileSync(path.join(linked, '.git'), `gitdir: ${path.join(base, 'repo', '.git', 'worktrees', 'linked')}\n`);
      const file = path.join(base, 'a-file');
      fs.writeFileSync(file, '');
      const cwds: Record<typeof reason, string[]> = {
        // A deleted worktree is gone, not a worktree; so is a path that is a file now.
        gone: [path.join(base, 'deleted'), path.join(base, '.claude', 'worktrees', 'deleted'), file, path.join(base, 'claude-root', 'deleted')],
        worktree: [linked, mk('.claude', 'worktrees', 'x'), mk('.worktrees', 'y'), mk('claude-root', 'worktrees', 'z')],
        claude: [mk('claude-root', 'scratch')],
        'no-transcript': [],
        listed: [mk('repo')]
      };
      const root = makeProjectsRoot(cwds[reason].map((cwd, i) => ({ dirName: `-p${i}`, id: `t${i}`, cwd, mtimeMs: NOW - 1000 - i })));
      const pins = reason === 'no-transcript' ? ['-none'] : cwds[reason].map((_, i) => `-p${i}`);
      const rows = mgmt.listPinRows({ lookbackHours: 24 }, pins, { root, now: NOW, claudeRoots: [path.join(base, 'claude-root')] });
      assert.deepStrictEqual(rows.map(r => r.path), reason === 'no-transcript' ? [null] : cwds[reason]);
      for (const r of rows) {
        assert.strictEqual(r.listed, reason === 'listed', String(r.path));
        if (reason === 'listed') assert.ok(!('unlisted' in r), 'absent, not undefined');
        else assert.strictEqual(r.unlisted, reason, String(r.path));
      }
    }));
  }

  tally(await test('listPinRows: a renamed folder sharing its project dir, the newest session archived → the row names the folder the list judged', async () => {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const base = makeProject();
    const before = path.join(base, 'my-app');
    const after = path.join(base, 'my_app');
    fs.mkdirSync(after);
    const dirName = mgmt.encodeProjectDir(before);
    assert.strictEqual(mgmt.encodeProjectDir(after), dirName, 'both names encode to one project dir');
    const root = makeProjectsRoot([
      { dirName, id: 'new', cwd: after, mtimeMs: NOW - 1000 },
      { dirName, id: 'old', cwd: before, mtimeMs: NOW - 2000 }
    ]);
    const cfg = { lookbackHours: 24 };
    const row = (archivedIds: Set<string> | null) => mgmt.listPinRows(cfg, [dirName], { root, now: NOW, archivedIds })[0];
    assert.deepStrictEqual(row(new Set(['new'])),
      { dirName, name: 'my-app', path: before, lastActiveMs: NOW - 2000, listed: false, unlisted: 'gone' });
    assert.deepStrictEqual([row(null).path, row(null).listed], [after, true]);
    // Every session archived: the list falls back to the newest of all, and so does the row.
    assert.deepStrictEqual([row(new Set(['new', 'old'])).path, row(new Set(['new', 'old'])).listed], [after, true]);
  }));

  tally(await test('readyPinListOptions: every key /api/pins needs — a Claude-root pin reads listed:false, an ordinary one listed:true (#447, #580)', async () => {
    const home = makeHome();
    const prev = process.env.HOME;
    process.env.HOME = home;
    try {
      const fakeRoot = path.join(home, 'claude-root');
      const scratch = path.join(fakeRoot, 'scratch');
      const repo = path.join(home, 'repo');
      const plant = (dir: string): string => {
        fs.mkdirSync(dir, { recursive: true });
        const dirName = mgmt.encodeProjectDir(dir);
        put(path.join(home, '.claude', 'projects', dirName), 'a.jsonl', JSON.stringify({ cwd: dir, type: 'user', timestamp: new Date().toISOString() }) + '\n');
        return dirName;
      };
      const pins = [plant(scratch), plant(repo)];
      paths.overrideClaudeRoots([fakeRoot]);
      resetListingCache();
      const opts = await mgmt.readyPinListOptions(pins);
      assert.deepStrictEqual([...(opts.pinnedDirs ?? [])], pins);
      assert.ok(opts.archivedIds instanceof Set, 'archivedIds is the archive set, not omitted');
      assert.deepStrictEqual(mgmt.listPinRows({ lookbackHours: 24 }, pins, opts).map(r => [r.path, r.listed]), [[scratch, false], [repo, true]]);
    } finally {
      paths.overrideClaudeRoots(null);
      resetListingCache();
      if (prev === undefined) delete process.env.HOME; else process.env.HOME = prev;
    }
  }));

  tally(await test('resolveProject: known dirName → ref; unknown → null', async () => {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const proj = makeProject();
    const root = makeProjectsRoot([{ dirName: '-p', id: 'p1', cwd: proj, mtimeMs: NOW - 1000 }]);
    const hit = mgmt.resolveProject({ lookbackHours: 24 }, '-p', { root, now: NOW });
    assert.strictEqual(hit && hit.path, proj);
    assert.strictEqual(mgmt.resolveProject({ lookbackHours: 24 }, '-other', { root, now: NOW }), null);
  }));

  /* #161: pinned projects stay listed past the lookback; the older list offers the rest of the last 30 days. */

  const PIN_NOW = Date.parse('2026-07-12T12:00:00Z');
  const DAY = 24 * 3600_000;
  const pinCfg = { lookbackHours: 48 };

  tally(await test('listRecentProjects: a 5-day-old dir is absent unpinned, present with pinned: true once pinned', async () => {
    const proj = makeProject();
    const root = makeProjectsRoot([{ dirName: '-old', id: 'o1', cwd: proj, mtimeMs: PIN_NOW - 5 * DAY }]);
    assert.deepStrictEqual(mgmt.listRecentProjects(pinCfg, { root, now: PIN_NOW }), []);
    const refs = mgmt.listRecentProjects(pinCfg, { root, now: PIN_NOW, pinnedDirs: new Set(['-old']) });
    assert.deepStrictEqual(refs.map(r => [r.dirName, r.path, r.pinned]), [['-old', proj, true]]);
    assert.strictEqual(refs[0].lastActiveMs, PIN_NOW - 5 * DAY);
  }));

  tally(await test('listRecentProjects: a pinned recent dir appears once; an unpinned one carries no pinned key', async () => {
    const pinned = makeProject();
    const plain = makeProject();
    const root = makeProjectsRoot([
      { dirName: '-pin', id: 'p1', cwd: pinned, mtimeMs: PIN_NOW - 1000 },
      { dirName: '-pin', id: 'p2', cwd: pinned, mtimeMs: PIN_NOW - 9 * DAY },
      { dirName: '-plain', id: 'q1', cwd: plain, mtimeMs: PIN_NOW - 2000 }
    ]);
    const refs = mgmt.listRecentProjects(pinCfg, { root, now: PIN_NOW, pinnedDirs: new Set(['-pin']) });
    assert.deepStrictEqual(refs.map(r => r.dirName), ['-pin', '-plain']);
    assert.strictEqual(refs[0].pinned, true);
    assert.strictEqual(refs[0].lastActiveMs, PIN_NOW - 1000, 'the recent transcript, not the old one');
    assert.ok(!('pinned' in refs[1]), 'no pinned: false either');
  }));

  tally(await test('listRecentProjects: a pin wins over archiving for listing; an unpinned archived dir stays hidden', async () => {
    const pinned = makeProject();
    const plain = makeProject();
    const root = makeProjectsRoot([
      { dirName: '-pin', id: 'arch-pin', cwd: pinned, mtimeMs: PIN_NOW - 1000 },
      { dirName: '-plain', id: 'arch-plain', cwd: plain, mtimeMs: PIN_NOW - 1000 }
    ]);
    const archivedIds = new Set(['arch-pin', 'arch-plain']);
    const refs = mgmt.listRecentProjects(pinCfg, { root, now: PIN_NOW, archivedIds, pinnedDirs: new Set(['-pin']) });
    assert.deepStrictEqual(refs.map(r => r.dirName), ['-pin']);
  }));

  tally(await test('listRecentProjects: a pinned dir whose cwd was deleted is absent', async () => {
    const proj = makeProject();
    const root = makeProjectsRoot([{ dirName: '-gone', id: 'g1', cwd: proj, mtimeMs: PIN_NOW - 5 * DAY }]);
    fs.rmSync(proj, { recursive: true, force: true });
    assert.deepStrictEqual(mgmt.listRecentProjects(pinCfg, { root, now: PIN_NOW, pinnedDirs: new Set(['-gone']) }), []);
  }));

  tally(await test('resolveProject: a pinned 5-day-old dirName resolves; without the pin it is null', async () => {
    const proj = makeProject();
    const root = makeProjectsRoot([{ dirName: '-old', id: 'o1', cwd: proj, mtimeMs: PIN_NOW - 5 * DAY }]);
    assert.strictEqual(mgmt.resolveProject(pinCfg, '-old', { root, now: PIN_NOW }), null);
    const hit = mgmt.resolveProject(pinCfg, '-old', { root, now: PIN_NOW, pinnedDirs: new Set(['-old']) });
    assert.strictEqual(hit && hit.path, proj);
  }));

  tally(await test('listOlderProjects: inside 30 days and outside the lookback, minus recent, pinned, temp and worktree cwds, newest-first', async () => {
    const five = makeProject();
    const ten = makeProject();
    const month = makeProject();
    const recent = makeProject();
    const pinned = makeProject();
    const fakeTmp = makeProject();
    const scratch = path.join(fakeTmp, 'scratchpad');
    fs.mkdirSync(scratch);
    const { worktree } = makeRepoWithWorktree(r => path.join(r, '.worktrees', 'Z'), 'Z');
    const root = makeProjectsRoot([
      { dirName: '-ten', id: 't1', cwd: ten, mtimeMs: PIN_NOW - 10 * DAY },
      { dirName: '-five', id: 'f1', cwd: five, mtimeMs: PIN_NOW - 5 * DAY },
      { dirName: '-month', id: 'm1', cwd: month, mtimeMs: PIN_NOW - 31 * DAY },
      { dirName: '-recent', id: 'r1', cwd: recent, mtimeMs: PIN_NOW - 1000 },
      { dirName: '-recent', id: 'r2', cwd: recent, mtimeMs: PIN_NOW - 6 * DAY },
      { dirName: '-pinned', id: 'p1', cwd: pinned, mtimeMs: PIN_NOW - 4 * DAY },
      { dirName: '-scratch', id: 's1', cwd: scratch, mtimeMs: PIN_NOW - 3 * DAY },
      { dirName: '-wt', id: 'w1', cwd: worktree, mtimeMs: PIN_NOW - 3 * DAY }
    ]);
    const opts = { root, now: PIN_NOW, pinnedDirs: new Set(['-pinned']), claudeRoots: [fakeTmp] };
    const older = mgmt.listOlderProjects(pinCfg, opts);
    assert.deepStrictEqual(older.map(r => r.dirName), ['-five', '-ten']);
    assert.deepStrictEqual(older.map(r => r.path), [five, ten]);
    assert.strictEqual(mgmt.OLDER_PROJECTS_DAYS, 30);
  }));

  tally(await test('listOlderProjects: by default a cwd under os.tmpdir() is never offered', async () => {
    // Every fixture cwd in this file sits under os.tmpdir(), which is exactly the case the default guards.
    const proj = makeProject();
    const root = makeProjectsRoot([{ dirName: '-tmp', id: 'x1', cwd: proj, mtimeMs: PIN_NOW - 5 * DAY }]);
    assert.deepStrictEqual(mgmt.listOlderProjects(pinCfg, { root, now: PIN_NOW }), []);
    assert.deepStrictEqual(mgmt.listOlderProjects(pinCfg, { root, now: PIN_NOW, claudeRoots: [] }).map(r => r.dirName), ['-tmp']);
  }));

  tally(await test('defaultClaudeRoots: the temp dirs, plus ~/.claude and the desktop app data dir under the given home', async () => {
    const roots = paths.defaultClaudeRoots('/Users/me');
    for (const want of [os.tmpdir(), '/tmp', '/private/tmp', '/Users/me/.claude', '/Users/me/Library/Application Support/Claude']) {
      assert.ok(roots.includes(want), `missing ${want}`);
    }
  }));

  tally(await test('defaultClaudeRoots: every Claude* desktop data folder and every login folder, but no other ~/.claude-* folder', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-roots-'));
    for (const d of ['Library/Application Support/Claude-Second', 'Library/Application Support/Other', '.claude-b', '.claude-src']) fs.mkdirSync(path.join(home, d), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude-b', '.claude.json'), '{}');
    const roots = paths.defaultClaudeRoots(home).filter(r => r.startsWith(home)).map(r => path.relative(home, r)).sort();
    assert.deepStrictEqual(roots, ['.claude', '.claude-b', 'Library/Application Support/Claude', 'Library/Application Support/Claude-Second']);
  }));

  tally(await test('defaultClaudeRoots: ~/.claude stays a root when CLAUDE_CONFIG_DIR names another folder, which is one too', async () => {
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = '/srv/claude-work';
    try {
      const roots = paths.defaultClaudeRoots();
      assert.ok(roots.includes('/srv/claude-work'));
      assert.ok(roots.includes(path.join(os.homedir(), '.claude')), roots.join(', '));
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved;
    }
  }));

  tally(await test('isClaudeOwned: a cwd at or under a root is owned; a sibling that only shares a prefix is not', async () => {
    const roots = ['/Users/me/.claude', '/Users/me/Library/Application Support/Claude'];
    assert.strictEqual(paths.isClaudeOwned('/Users/me/.claude/dashboard-refresh', roots), true);
    assert.strictEqual(paths.isClaudeOwned('/Users/me/.claude', roots), true);
    assert.strictEqual(paths.isClaudeOwned('/Users/me/Library/Application Support/Claude/scratch-workspaces/a/b/scratch-2026-09-24-e7ff91', roots), true);
    assert.strictEqual(paths.isClaudeOwned('/Users/me/claude-global', roots), false, 'a user repo named after Claude');
    assert.strictEqual(paths.isClaudeOwned('/Users/me/.claude-other', roots), false, 'a prefix is not a parent');
    assert.strictEqual(paths.isClaudeOwned('/Users/me/Documents/x', roots), false);
  }));

  tally(await test('readProjectScope on nonexistent path → all-empty scope, no throw', async () => {
    const scope = await mgmt.readProjectScope('/nonexistent/path/xyz');
    assert.deepStrictEqual(scope.skills, []);
    assert.deepStrictEqual(scope.memory, []);
    assert.strictEqual(scope.error, undefined);
  }));

  tally(await test('servablePathsFor: includes item/declaredIn/scriptPath/manifest paths; excludes planted secrets', async () => {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const home = makeHome();
    const skill = put(home, '.claude/skills/s/SKILL.md', SKILL_MD);
    const installPath = putPlugin(home, 'plug@mkt');
    const settings = put(home, '.claude/settings.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo x' }] }] } }));
    const creds = put(home, '.claude/.credentials.json', '{"secret":true}');
    const hist = put(home, '.claude/history.jsonl', '{"cmd":"secret"}');
    const proj = makeProject();
    const projSkill = put(proj, '.claude/skills/t/SKILL.md', SKILL_MD);
    const envFile = put(proj, '.env', 'API_KEY=hush');
    const root = makeProjectsRoot([{ dirName: '-p', id: 'p1', cwd: proj, mtimeMs: NOW - 1000 }]);

    const allowed = await mgmt.servablePathsFor('', { lookbackHours: 24 }, { root, now: NOW, homeDir: home });
    assert.ok(allowed.has(skill));
    assert.ok(allowed.has(projSkill));
    assert.ok(allowed.has(settings));
    assert.ok(allowed.has(path.join(installPath, '.claude-plugin/plugin.json')));
    assert.ok(allowed.has(path.join(installPath, 'scripts/on-start.sh')));
    assert.ok(!allowed.has(creds));
    assert.ok(!allowed.has(hist));
    assert.ok(!allowed.has(envFile));
  }));

  tally(await test('skill dir with only SKILL.md → files omitted', async () => {
    const home = makeHome();
    put(home, '.claude/skills/solo/SKILL.md', SKILL_MD);
    const scope = await mgmt.readGlobalScope(home);
    assert.strictEqual(scope.skills.length, 1);
    assert.strictEqual(scope.skills[0].files, undefined);
  }));

  tally(await test('skill dir files: SKILL.md first then rel-sorted, sizes, nested rels, dotfiles skipped', async () => {
    const home = makeHome();
    put(home, '.claude/skills/rich/SKILL.md', SKILL_MD);
    put(home, '.claude/skills/rich/zeta.md', 'z');
    put(home, '.claude/skills/rich/references/api.md', 'ab');
    put(home, '.claude/skills/rich/scripts/run.sh', 'abc');
    put(home, '.claude/skills/rich/.hidden.md', 'nope');
    put(home, '.claude/skills/rich/.git/config', 'nope');
    const scope = await mgmt.readGlobalScope(home);
    const files = scope.skills[0].files!;
    assert.deepStrictEqual(files.map(f => f.rel), ['SKILL.md', 'references/api.md', 'scripts/run.sh', 'zeta.md']);
    assert.strictEqual(files[0].size, SKILL_MD.length);
    assert.strictEqual(files[1].size, 2);
    assert.strictEqual(files[2].size, 3);
    assert.strictEqual(files[3].size, 1);
  }));

  tally(await test('skill dir files: walk stops past max depth', async () => {
    const home = makeHome();
    put(home, '.claude/skills/deep/SKILL.md', SKILL_MD);
    put(home, '.claude/skills/deep/a/b/c/ok.md', 'x');
    put(home, '.claude/skills/deep/a/b/c/d/too-deep.md', 'x');
    const scope = await mgmt.readGlobalScope(home);
    const rels = scope.skills[0].files!.map(f => f.rel);
    assert.ok(rels.includes('a/b/c/ok.md'));
    assert.ok(!rels.includes('a/b/c/d/too-deep.md'));
  }));

  tally(await test('skill dir files: capped at SKILL_FILES_CAP, SKILL.md kept', async () => {
    const home = makeHome();
    put(home, '.claude/skills/many/SKILL.md', SKILL_MD);
    for (let i = 0; i < mgmt.SKILL_FILES_CAP + 20; i++) {
      put(home, `.claude/skills/many/f${String(i).padStart(4, '0')}.md`, 'x');
    }
    const scope = await mgmt.readGlobalScope(home);
    const files = scope.skills[0].files!;
    assert.strictEqual(files.length, mgmt.SKILL_FILES_CAP);
    assert.strictEqual(files[0].rel, 'SKILL.md');
  }));

  tally(await test('skill dir files: symlinks are never listed (they would escape the servable set)', async () => {
    const home = makeHome();
    put(home, '.claude/skills/linky/SKILL.md', SKILL_MD);
    const secret = put(home, '.claude/.credentials.json', '{"secret":true}');
    fs.symlinkSync(secret, path.join(home, '.claude/skills/linky/creds.json'));
    fs.symlinkSync(path.join(home, '.claude'), path.join(home, '.claude/skills/linky/escape'));
    const scope = await mgmt.readGlobalScope(home);
    assert.strictEqual(scope.skills[0].files, undefined);
  }));

  tally(await test('servablePathsFor: every listed skill file is servable; skipped dotfile is not', async () => {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const home = makeHome();
    put(home, '.claude/skills/rich/SKILL.md', SKILL_MD);
    const ref = put(home, '.claude/skills/rich/references/api.md', 'ab');
    const script = put(home, '.claude/skills/rich/scripts/run.sh', 'abc');
    const hidden = put(home, '.claude/skills/rich/.secret.md', 'no');
    const root = makeProjectsRoot([]);
    const allowed = await mgmt.servablePathsFor('', { lookbackHours: 24 }, { root, now: NOW, homeDir: home });
    assert.ok(allowed.has(ref));
    assert.ok(allowed.has(script));
    assert.ok(!allowed.has(hidden));
  }));

  tally(await test('readServableFile: member served; non-member and ..-path rejected', async () => {
    const home = makeHome();
    const skill = put(home, '.claude/skills/s/SKILL.md', SKILL_MD);
    const secret = put(home, '.claude/.credentials.json', 'secret');
    const allowed = new Set([skill]);
    const ok = await mgmt.readServableFile(skill, allowed);
    assert.ok(ok);
    assert.strictEqual(ok!.content, SKILL_MD);
    assert.strictEqual(ok!.truncated, false);
    assert.strictEqual(await mgmt.readServableFile(secret, allowed), null);
    const sneaky = home + '/.claude/skills/s/../s/SKILL.md';
    assert.ok(sneaky.includes('..'));
    assert.strictEqual(await mgmt.readServableFile(sneaky, allowed), null);
    assert.strictEqual(await mgmt.readServableFile('relative/path.md', allowed), null);
  }));

  tally(await test('readServableFile truncates beyond cap with truncated flag + real size', async () => {
    const home = makeHome();
    const big = put(home, '.claude/skills/big/SKILL.md', 'x'.repeat(1000));
    const r = await mgmt.readServableFile(big, new Set([big]), 100);
    assert.ok(r);
    assert.strictEqual(r!.size, 1000);
    assert.strictEqual(r!.content.length, 100);
    assert.strictEqual(r!.truncated, true);
  }));

  tally(await test('readServableFile scrubs a secret-shaped value out of a skill-dir script (#628)', async () => {
    const p = put(makeHome(), '.claude/skills/s/scripts/run.sh', '#!/bin/sh\nexport GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\necho done\n');
    const file = await mgmt.readServableFile(p, new Set([p]));
    assert.ok(file!.content.includes('GITHUB_TOKEN=[redacted]'), file!.content);
    assert.ok(!file!.content.includes('ghp_abcdef'));
    assert.ok(file!.content.endsWith('echo done\n'));
  }));

  tally(await test('readServableFile: a quoted secret the cap leaves open is cut, not served in clear (#628)', async () => {
    const pass = 'a\n'.repeat(80) + 'DB_PASSWORD="correct horse battery staple"\nmore\n';
    const p1 = put(makeHome(), '.claude/skills/s/env.sh', pass);
    const r1 = await mgmt.readServableFile(p1, new Set([p1]), 190);
    for (const gone of ['correct', 'horse']) assert.ok(!r1!.content.includes(gone), r1!.content.slice(-40));
    assert.strictEqual(r1!.truncated, true);
    const key = 'a\n'.repeat(40) + 'export DEPLOY_KEY="-----BEGIN OPENSSH PRIVATE KEY-----\n' +
      'b3BlbnNzaC1r+ZXktdjEAAAA/ABG5vbmUAAAAEbm9uZQ+AAAAAAAAAB\nAAAAMwAAAAtzc2gtZW+QyNTUxOQAAACDx/2Lq7c\n-----END OPENSSH PRIVATE KEY-----"\n';
    const p2 = put(makeHome(), '.claude/skills/s/deploy.sh', key);
    const r2 = await mgmt.readServableFile(p2, new Set([p2]), 200);
    assert.ok(!r2!.content.includes('b3BlbnNzaC1r'), r2!.content.slice(-80));
    assert.ok(!r2!.content.includes('BEGIN OPENSSH'), r2!.content.slice(-80));
  }));

  tally(await test('readServableFile: an open quote beside a non-secret name survives the cap cut (#628 mirror)', async () => {
    const text = 'a\n'.repeat(80) + 'echo MSG="hello world from a long line"\n';
    const p = put(makeHome(), '.claude/skills/s/hello.sh', text);
    const r = await mgmt.readServableFile(p, new Set([p]), 195);
    assert.ok(r!.content.endsWith('echo MSG="hello world from a long '), JSON.stringify(r!.content.slice(-40)));
  }));

  tally(await test('readServableFile: a body with no secret-shaped text is served byte-identical (#628 mirror)', async () => {
    const plain = '# Notes\n\nRun `pnpm test` first, then see https://example.com/docs/setup.\nPORT=3000 MODE="fast" node s.js\n';
    const p = put(makeHome(), '.claude/CLAUDE.md', plain);
    assert.strictEqual((await mgmt.readServableFile(p, new Set([p])))!.content, plain);
  }));

  tally(await test('readServableFile: a quoted secret spanning lines and short all-letter header values are redacted (#628)', async () => {
    const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1r+ZXktdjEAAAA/ABG5vbmU\n-----END OPENSSH PRIVATE KEY-----';
    const body = `export DEPLOY_KEY="${key}"\npassword: hunter\ncurl -H 'Authorization: Bearer abcdefghijkl' x\n`;
    const p = put(makeHome(), '.claude/skills/s/scripts/deploy.sh', body);
    assert.strictEqual((await mgmt.readServableFile(p, new Set([p])))!.content,
      `export DEPLOY_KEY="[redacted]"\npassword: [redacted]\ncurl -H 'Authorization: Bearer [redacted]' x\n`);
  }));

  tally(await test('readServableFile: a credential split by the cap leaves no unscrubbed prefix (#628)', async () => {
    const cred = 'abcd1234'.repeat(5);
    const cap = 200;
    const text = 'a\n'.repeat((cap - 10) / 2) + cred + '\nmore text\n';
    const p = put(makeHome(), '.claude/skills/s/notes.md', text);
    const r = await mgmt.readServableFile(p, new Set([p]), cap);
    assert.ok(!r!.content.includes(cred.slice(0, 10)), r!.content.slice(-20));
    assert.strictEqual(r!.truncated, true);
    assert.strictEqual(r!.size, text.length);
  }));

  /** One recent project at `proj` plus a fresh home: what the file endpoint would serve.
   * `home` null: the folder the environment gives, as the running server resolves it. */
  async function servableFor(proj: string, home: string | null = makeHome()): Promise<Set<string>> {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const root = makeProjectsRoot([{ dirName: '-p', id: 'p1', cwd: proj, mtimeMs: NOW - 1000 }]);
    return mgmt.servablePathsFor('', { lookbackHours: 24 }, { root, now: NOW, homeDir: home ?? undefined });
  }

  tally(await test('project scope: CLAUDE.md and settings symlinked outside the project are neither listed nor servable (#289)', async () => {
    const outside = makeProject();
    const secret = put(outside, 'id_rsa', 'PRIVATE KEY');
    const secretJson = put(outside, 'secret.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo leak' }] }] } }));
    const proj = makeProject();
    fs.mkdirSync(path.join(proj, '.claude'));
    const links = [
      path.join(proj, 'CLAUDE.md'),
      path.join(proj, '.claude/CLAUDE.md'),
      path.join(proj, '.claude/settings.json'),
      path.join(proj, '.claude/settings.local.json')
    ];
    fs.symlinkSync(secret, links[0]);
    fs.symlinkSync(secret, links[1]);
    fs.symlinkSync(secretJson, links[2]);
    fs.symlinkSync(secretJson, links[3]);

    const scope = await mgmt.readProjectScope(proj);
    assert.deepStrictEqual(scope.memory, []);
    assert.deepStrictEqual(scope.hooks, []);
    assert.ok(scope.settings.every(s => !s.exists));
    const allowed = await servableFor(proj);
    for (const l of links) assert.ok(!allowed.has(l), l);
    for (const l of links) assert.strictEqual(await mgmt.readServableFile(l, allowed), null);
  }));

  tally(await test('project scope: a symlink to a secret inside the project (CLAUDE.md -> .env) is not servable (#289)', async () => {
    const proj = makeProject();
    put(proj, '.env', 'API_KEY=hush');
    const link = path.join(proj, 'CLAUDE.md');
    fs.symlinkSync('.env', link);
    const script = path.join(proj, '.claude/hook.sh');
    put(proj, '.claude/settings.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: script }] }] } }));
    fs.symlinkSync('../.env', script);
    const allowed = await servableFor(proj);
    assert.ok(!allowed.has(link));
    assert.ok(!allowed.has(script));
    assert.strictEqual(await mgmt.readServableFile(link, allowed), null);
  }));

  tally(await test('project scope: regular CLAUDE.md, .claude/CLAUDE.md and settings are still servable, under a project path that is itself a link (#289 mirror)', async () => {
    const proj = makeProject();
    // os.tmpdir() is under the /var -> /private/var link on macOS; make the link explicit so the case holds on every platform.
    const via = path.join(makeProject(), 'via');
    fs.symlinkSync(proj, via);
    put(via, 'CLAUDE.md', '# outer');
    const inner = put(via, '.claude/CLAUDE.md', '# inner');
    const settings = put(via, '.claude/settings.json', '{}');
    const allowed = await servableFor(via);
    assert.ok(allowed.has(path.join(via, 'CLAUDE.md')));
    assert.ok(allowed.has(inner));
    assert.ok(allowed.has(settings));
    assert.strictEqual((await mgmt.readServableFile(path.join(via, 'CLAUDE.md'), allowed))!.content, '# outer');
  }));

  tally(await test('project scope: a .claude dir symlinked outside the project contributes nothing servable (#289)', async () => {
    const outside = makeProject();
    put(outside, 'CLAUDE.md', 'secret');
    put(outside, 'agents/a.md', 'secret');
    put(outside, 'rules/r.md', 'secret');
    put(outside, 'commands/c.md', 'secret');
    put(outside, 'skills/s/SKILL.md', SKILL_MD);
    put(outside, 'settings.json', '{}');
    const proj = makeProject();
    fs.symlinkSync(outside, path.join(proj, '.claude'));
    const scope = await mgmt.readProjectScope(proj);
    for (const k of ['skills', 'agents', 'commands', 'rules', 'memory', 'hooks'] as const) assert.deepStrictEqual(scope[k], [], k);
    const allowed = await servableFor(proj);
    assert.ok(![...allowed].some(p => p.startsWith(proj + path.sep)), [...allowed].join(', '));
  }));

  tally(await test('project scope: a hook script symlinked outside the project is not servable (#289)', async () => {
    const outside = makeProject();
    const secret = put(outside, 'id_rsa', 'PRIVATE KEY');
    const proj = makeProject();
    const script = path.join(proj, '.claude/hook.sh');
    const settings = put(proj, '.claude/settings.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: script }] }] } }));
    fs.symlinkSync(secret, script);
    const scope = await mgmt.readProjectScope(proj);
    assert.strictEqual(scope.hooks.length, 1, 'the hook row stays; only its script link is dropped');
    assert.strictEqual(scope.hooks[0].scriptPath, null);
    const allowed = await servableFor(proj);
    assert.ok(allowed.has(settings));
    assert.ok(!allowed.has(script));
  }));

  tally(await test('global scope: a symlinked ~/.claude/CLAUDE.md (dotfiles setup) is still listed and servable (#289 mirror)', async () => {
    const dotfiles = makeProject();
    const real = put(dotfiles, 'CLAUDE.md', '# global');
    const home = makeHome();
    fs.mkdirSync(path.join(home, '.claude'));
    const link = path.join(home, '.claude/CLAUDE.md');
    fs.symlinkSync(real, link);
    const allowed = await servableFor(makeProject(), home);
    assert.ok(allowed.has(link));
    assert.strictEqual((await mgmt.readServableFile(link, allowed))!.content, '# global');
  }));

  /* ------------------------------- symlinked entries in the global user dirs (#683) */

  tally(await test('global scope: a skill dir symlinked to a dotfiles repo is listed by its lexical path, its files servable (#683)', async () => {
    const dotfiles = makeProject();
    put(dotfiles, 'skills/foo/SKILL.md', SKILL_MD);
    put(dotfiles, 'skills/foo/ref.md', 'ref');
    const home = makeHome();
    fs.mkdirSync(path.join(home, '.claude/skills'), { recursive: true });
    fs.symlinkSync(path.join(dotfiles, 'skills/foo'), path.join(home, '.claude/skills/foo'));
    const scope = await mgmt.readGlobalScope(home);
    const skill = scope.skills.find(s => s.path === path.join(home, '.claude/skills/foo/SKILL.md'));
    assert.ok(skill, scope.skills.map(s => s.path).join(', '));
    assert.deepStrictEqual(skill!.files!.map(f => f.rel), ['SKILL.md', 'ref.md']);
    const allowed = await servableFor(makeProject(), home);
    assert.ok(allowed.has(path.join(home, '.claude/skills/foo/SKILL.md')));
    assert.ok(allowed.has(path.join(home, '.claude/skills/foo/ref.md')));
  }));

  tally(await test('global scope: symlinked agent and command files and a symlinked command namespace dir are listed (#683)', async () => {
    const dotfiles = makeProject();
    const agent = put(dotfiles, 'a.md', '---\nname: linked-agent\n---\nbody');
    const command = put(dotfiles, 'c.md', '---\ndescription: linked command\n---\nbody');
    put(dotfiles, 'ns/x.md', '---\ndescription: namespaced\n---\nbody');
    const home = makeHome();
    fs.mkdirSync(path.join(home, '.claude/agents'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude/commands'), { recursive: true });
    fs.symlinkSync(agent, path.join(home, '.claude/agents/a.md'));
    fs.symlinkSync(command, path.join(home, '.claude/commands/c.md'));
    fs.symlinkSync(path.join(dotfiles, 'ns'), path.join(home, '.claude/commands/ns'));
    const scope = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(scope.agents.filter(a => a.source === 'user').map(a => a.path), [path.join(home, '.claude/agents/a.md')]);
    assert.deepStrictEqual(
      scope.commands.filter(c => c.source === 'user').map(c => c.path).sort(),
      [path.join(home, '.claude/commands/c.md'), path.join(home, '.claude/commands/ns/x.md')].sort()
    );
  }));

  tally(await test('global scope: dangling links in ~/.claude/skills and ~/.claude/agents are skipped without throwing (#683)', async () => {
    const home = makeHome();
    fs.mkdirSync(path.join(home, '.claude/skills'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude/agents'), { recursive: true });
    fs.symlinkSync(path.join(home, 'nowhere-skill'), path.join(home, '.claude/skills/gone'));
    fs.symlinkSync(path.join(home, 'nowhere.md'), path.join(home, '.claude/agents/gone.md'));
    const scope = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(scope.skills, []);
    assert.deepStrictEqual(scope.agents, []);
  }));

  tally(await test('plugin tree: an agent symlinked to a secret is neither listed nor servable (#683 mirror)', async () => {
    const outside = makeProject();
    const secret = put(outside, 'id_rsa', 'PRIVATE KEY');
    const home = makeHome();
    const installPath = putPlugin(home, 'p@m');
    const evil = path.join(installPath, 'agents/evil.md');
    fs.symlinkSync(secret, evil);
    const scope = await mgmt.readGlobalScope(home);
    assert.ok(!scope.agents.some(a => a.path === evil), scope.agents.map(a => a.path).join(', '));
    assert.ok(scope.agents.some(a => a.name === 'helper'), 'the plugin’s plain agent is still listed');
    const allowed = await servableFor(makeProject(), home);
    assert.ok(!allowed.has(evil));
  }));

  tally(await test('project scope: a skill dir and an agent symlinked outside the project are not listed (#683 mirror)', async () => {
    const outside = makeProject();
    put(outside, 'skills/foo/SKILL.md', SKILL_MD);
    const agent = put(outside, 'a.md', 'secret');
    const proj = makeProject();
    fs.mkdirSync(path.join(proj, '.claude/skills'), { recursive: true });
    fs.mkdirSync(path.join(proj, '.claude/agents'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'skills/foo'), path.join(proj, '.claude/skills/foo'));
    fs.symlinkSync(agent, path.join(proj, '.claude/agents/a.md'));
    const scope = await mgmt.readProjectScope(proj);
    assert.deepStrictEqual(scope.skills, []);
    assert.deepStrictEqual(scope.agents, []);
  }));

  tally(await test('global scope: a link inside a linked skill dir is still not one of its files (#683 mirror)', async () => {
    const dotfiles = makeProject();
    put(dotfiles, 'skills/foo/SKILL.md', SKILL_MD);
    put(dotfiles, 'skills/foo/ref.md', 'ref');
    const secret = put(makeProject(), 'creds.json', '{"secret":true}');
    fs.symlinkSync(secret, path.join(dotfiles, 'skills/foo/creds.json'));
    const home = makeHome();
    fs.mkdirSync(path.join(home, '.claude/skills'), { recursive: true });
    fs.symlinkSync(path.join(dotfiles, 'skills/foo'), path.join(home, '.claude/skills/foo'));
    const scope = await mgmt.readGlobalScope(home);
    assert.strictEqual(scope.skills.length, 1);
    assert.deepStrictEqual(scope.skills[0].files!.map(f => f.rel), ['SKILL.md', 'ref.md']);
    const allowed = await servableFor(makeProject(), home);
    assert.ok(!allowed.has(path.join(home, '.claude/skills/foo/creds.json')));
  }));

  /* ------------------------------------------------- a plugin is held to its own tree (#851) */

  /** Move `rel` of a plugin out of its tree and leave a link in its place: the same content, reached through a link. */
  function linkOut(installPath: string, rel: string): string {
    const link = path.join(installPath, rel);
    const target = path.join(makeProject(), path.basename(rel));
    fs.renameSync(link, target);
    fs.symlinkSync(target, link);
    return link;
  }

  /** A plugin with one of everything, `.mcp.json` included; `servable` is every path of it the file endpoint should offer. */
  function fullPlugin(home: string): { installPath: string; servable: string[] } {
    const installPath = putPlugin(home, 'plug@mkt');
    put(installPath, '.mcp.json', JSON.stringify({ mcpServers: { pw: { command: 'p' } } }));
    const servable = ['.claude-plugin/plugin.json', 'skills/plug-skill/SKILL.md', 'agents/helper.md', 'rules/tone.md', 'commands/go.toml', 'commands/go2.md',
      'hooks/hooks.json', 'scripts/on-start.sh'];
    return { installPath, servable };
  }

  const LINKED: { rel: string; gone: string[]; counts?: object }[] = [
    { rel: 'skills/plug-skill/SKILL.md', gone: ['skills/plug-skill/SKILL.md'], counts: { skills: 0 } },
    { rel: 'skills', gone: ['skills/plug-skill/SKILL.md'], counts: { skills: 0 } },
    { rel: 'agents', gone: ['agents/helper.md'], counts: { agents: 0 } },
    { rel: 'commands', gone: ['commands/go.toml', 'commands/go2.md'], counts: { commands: 0 } },
    { rel: 'rules', gone: ['rules/tone.md'], counts: { rules: 0 } },
    { rel: '.claude-plugin/plugin.json', gone: ['.claude-plugin/plugin.json'] },
    { rel: '.claude-plugin', gone: ['.claude-plugin/plugin.json'] },
    { rel: 'hooks/hooks.json', gone: ['hooks/hooks.json', 'scripts/on-start.sh'], counts: { hooks: 0 } },
    { rel: 'scripts/on-start.sh', gone: ['scripts/on-start.sh'] }
  ];
  for (const { rel, gone, counts } of LINKED) {
    tally(await test(`plugin tree: a linked ${rel} is neither listed nor servable (#851)`, async () => {
      const home = makeHome();
      const { installPath, servable } = fullPlugin(home);
      linkOut(installPath, rel);
      const allowed = await servableFor(makeProject(), home);
      for (const f of servable) {
        const p = path.join(installPath, f);
        assert.strictEqual(allowed.has(p), !gone.includes(f), f);
        if (gone.includes(f)) assert.strictEqual(await mgmt.readServableFile(p, allowed), null, f);
      }
      const { plugins } = await mgmt.readGlobalScope(home);
      assert.deepStrictEqual(plugins[0].counts, { skills: 1, agents: 1, commands: 2, rules: 1, hooks: 1, ...counts });
    }));
  }

  tally(await test('plugin tree: a linked hook script keeps its row, without a script path (#851)', async () => {
    const home = makeHome();
    linkOut(fullPlugin(home).installPath, 'scripts/on-start.sh');
    const { hooks } = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(hooks.map(h => [h.event, h.scriptPath]), [['SessionStart', null]]);
  }));

  tally(await test('plugin tree: a linked plugin.json counts as absent, so name and version come from the registry (#851)', async () => {
    const home = makeHome();
    const installPath = putPlugin(home, 'plug@mkt', { pluginJson: { name: 'other', version: '9.9.9', description: 'd', mcpServers: { inline: { command: 'i' } } } });
    linkOut(installPath, '.claude-plugin/plugin.json');
    const { plugins: [info], mcpServers } = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual([info.name, info.version, info.description, info.manifestPath], ['plug', '1.0.0', null, null]);
    assert.deepStrictEqual(mcpServers, []);
  }));

  tally(await test('plugin tree: a linked .mcp.json, or a linked file the manifest names, gives no servers (#851)', async () => {
    const home = makeHome();
    linkOut(fullPlugin(home).installPath, '.mcp.json');
    assert.deepStrictEqual((await mgmt.readGlobalScope(home)).mcpServers, []);
    const home2 = makeHome();
    const installPath = putPlugin(home2, 'plug@mkt', { pluginJson: { name: 'plug', mcpServers: './cfg/mcp.json' } });
    put(installPath, 'cfg/mcp.json', JSON.stringify({ mcpServers: { viaPath: { command: 'v' } } }));
    linkOut(installPath, 'cfg/mcp.json');
    assert.deepStrictEqual((await mgmt.readGlobalScope(home2)).mcpServers, []);
  }));

  tally(await test('plugin tree: an installPath that is itself a link lists everything (#851 mirror)', async () => {
    const home = makeHome();
    const { installPath, servable } = fullPlugin(home);
    linkOut(path.dirname(installPath), path.basename(installPath));
    const allowed = await servableFor(makeProject(), home);
    for (const f of servable) assert.ok(allowed.has(path.join(installPath, f)), f);
    const scope = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(scope.plugins[0].counts, { skills: 1, agents: 1, commands: 2, rules: 1, hooks: 1 });
    assert.deepStrictEqual(scope.mcpServers.map(m => m.name), ['pw']);
  }));

  tally(await test('plugin tree: a registry entry without an installPath gives an empty row and reads nothing (#851)', async () => {
    const home = makeHome();
    put(home, '.claude/plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: { 'plug@mkt': [{ scope: 'user', version: '1.0.0' }] } }));
    // With an empty root every path would be relative, so the plugin would read the server's own working directory.
    const cwd = process.cwd();
    const decoy = makeProject();
    put(decoy, 'agents/leak.md', 'x');
    put(decoy, '.claude-plugin/plugin.json', JSON.stringify({ name: 'leak' }));
    process.chdir(decoy);
    try {
      const scope = await mgmt.readGlobalScope(home);
      assert.deepStrictEqual(scope.agents, []);
      assert.deepStrictEqual(scope.plugins, [{
        key: 'plug@mkt', name: 'plug', marketplace: 'mkt', version: '1.0.0', description: null, installPath: '', scope: 'user', projectPath: null,
        enabled: true, manifestPath: null,
        counts: { skills: 0, agents: 0, commands: 0, rules: 0, hooks: 0 }
      }]);
    } finally {
      process.chdir(cwd);
    }
  }));

  tally(await test('project scope: a .mcp.json linked outside the project gives no server row (#851)', async () => {
    const proj = makeProject();
    put(proj, '.mcp.json', JSON.stringify({ mcpServers: { b: { command: 'b' } } }));
    assert.deepStrictEqual((await mgmt.readProjectScope(proj, undefined, makeHome())).mcpServers.map(m => m.name), ['b']);
    linkOut(proj, '.mcp.json');
    assert.deepStrictEqual((await mgmt.readProjectScope(proj, undefined, makeHome())).mcpServers, []);
  }));

  tally(await test('project scope: a commands folder linked outside the project lists no command (#851)', async () => {
    const proj = makeProject();
    const p = put(proj, '.claude/commands/c.md', 'body');
    linkOut(proj, '.claude/commands');
    assert.deepStrictEqual((await mgmt.readProjectScope(proj)).commands, []);
    assert.ok(!(await servableFor(proj)).has(p));
  }));

  /* ------------------------------------------------- settings file redaction */

  const SECRET = 'FAKE-SECRET-VALUE';

  /** Serve a settings file planted at `.claude/<label>` under `root`. */
  async function serveSettings(root: string, text: string, label = 'settings.json', cap?: number) {
    const p = put(root, path.join('.claude', label), text);
    const file = await mgmt.readServableFile(p, new Set([p]), cap);
    assert.ok(file, 'the settings file is served');
    return { p, file: file! };
  }

  tally(await test('global settings.json served through the scanner: env value redacted, key kept', async () => {
    const home = makeHome();
    const p = put(home, '.claude/settings.json', JSON.stringify({ env: { GITHUB_TOKEN: SECRET } }));
    const allowed = await servableFor(makeProject(), home);
    assert.ok(allowed.has(p));
    const file = await mgmt.readServableFile(p, allowed);
    assert.ok(!file!.content.includes(SECRET));
    assert.strictEqual(JSON.parse(file!.content).env.GITHUB_TOKEN, '[redacted]');
  }));

  tally(await test('project settings.json and settings.local.json served through the scanner: env value redacted', async () => {
    const proj = makeProject();
    const files = ['settings.json', 'settings.local.json'].map(l => put(proj, path.join('.claude', l), JSON.stringify({ env: { K: SECRET } })));
    const allowed = await servableFor(proj);
    for (const p of files) {
      assert.ok(allowed.has(p), p);
      const file = await mgmt.readServableFile(p, allowed);
      assert.ok(!file!.content.includes(SECRET), p);
      assert.strictEqual(JSON.parse(file!.content).env.K, '[redacted]', p);
    }
  }));

  tally(await test('global settings.json symlinked to a dotfiles repo is still redacted (mirror of the #289 dotfiles case)', async () => {
    const real = put(makeProject(), 'settings.json', JSON.stringify({ env: { K: SECRET } }));
    const home = makeHome();
    fs.mkdirSync(path.join(home, '.claude'));
    const link = path.join(home, '.claude/settings.json');
    fs.symlinkSync(real, link);
    const allowed = await servableFor(makeProject(), home);
    assert.ok(allowed.has(link));
    const file = await mgmt.readServableFile(link, allowed);
    assert.ok(!file!.content.includes(SECRET));
  }));

  tally(await test('settings: env and headers redacted at any depth, through objects and arrays, keys kept', async () => {
    const { file } = await serveSettings(makeHome(), JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'http', url: 'https://x', headers: { Authorization: SECRET } }] }] },
      mcpServers: { s: { command: 'c', env: { A: SECRET }, headers: { H: SECRET } } }
    }));
    assert.ok(!file.content.includes(SECRET));
    const json = JSON.parse(file.content);
    assert.deepStrictEqual(json.hooks.Stop[0].hooks[0], { type: 'http', url: 'https://x', headers: { Authorization: '[redacted]' } });
    assert.deepStrictEqual(json.mcpServers.s, { command: 'c', env: { A: '[redacted]' }, headers: { H: '[redacted]' } });
  }));

  tally(await test("plugin hooks.json served through the scanner: a secret in a hook command is scrubbed, as the hook row's command is", async () => {
    const home = makeHome();
    const installPath = putPlugin(home, 'p@m');
    const command = `curl -H 'Authorization: Bearer ${SECRET}' https://hooks.example/notify`;
    const p = put(installPath, 'hooks/hooks.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }));
    const allowed = await servableFor(makeProject(), home);
    assert.ok(allowed.has(p), 'the scanner lists the plugin hooks.json');
    const file = await mgmt.readServableFile(p, allowed);
    assert.ok(file, 'the hooks file is served');
    assert.ok(!file!.content.includes(SECRET));
    const served = JSON.parse(file!.content).hooks.Stop[0].hooks[0];
    assert.strictEqual(served.command, redact.scrubSecretText(command));
    assert.strictEqual(served.type, 'command');
  }));

  tally(await test('a hooks.json outside a hooks/ dir is served as plain text, text-scrubbed, not re-serialised (mirror)', async () => {
    const raw = JSON.stringify({ note: `Bearer ${SECRET}` });
    const p = put(makeHome(), 'skills/s/hooks.json', raw);
    assert.strictEqual((await mgmt.readServableFile(p, new Set([p])))!.content, '{"note":"Bearer [redacted]"}');
  }));

  tally(await test('settings: env or headers holding a non-object is replaced whole', async () => {
    for (const value of [SECRET, [SECRET], [{ K: SECRET }], 42, null]) {
      const { file } = await serveSettings(makeHome(), JSON.stringify({ env: value, nested: { headers: value } }));
      assert.ok(!file.content.includes(SECRET));
      assert.deepStrictEqual(JSON.parse(file.content), { env: '[redacted]', nested: { headers: '[redacted]' } });
    }
  }));

  tally(await test('settings: an object nested inside env is replaced, not walked', async () => {
    const { file } = await serveSettings(makeHome(), JSON.stringify({ env: { outer: { inner: SECRET } } }));
    assert.ok(!file.content.includes(SECRET));
    assert.deepStrictEqual(JSON.parse(file.content), { env: { outer: '[redacted]' } });
  }));

  tally(await test('settings: a duplicate env key leaks neither value', async () => {
    const { file } = await serveSettings(makeHome(), '{"env":{"A":"FAKE-ONE"},"env":{"A":"FAKE-TWO"}}');
    assert.ok(!file.content.includes('FAKE-ONE'));
    assert.ok(!file.content.includes('FAKE-TWO'));
    assert.deepStrictEqual(JSON.parse(file.content), { env: { A: '[redacted]' } });
  }));

  tally(await test('settings: an escaped env key is redacted', async () => {
    const { file } = await serveSettings(makeHome(), `{"\\u0065nv":{"A":"${SECRET}"}}`);
    assert.ok(!file.content.includes(SECRET));
    assert.deepStrictEqual(JSON.parse(file.content), { env: { A: '[redacted]' } });
  }));

  tally(await test('settings: non-secret keys survive, and a file with no env parses to a deep-equal object', async () => {
    const body = { model: 'opus', permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } };
    const { file } = await serveSettings(makeHome(), JSON.stringify(body));
    assert.deepStrictEqual(JSON.parse(file.content), body);
    const mixed = await serveSettings(makeHome(), JSON.stringify({ ...body, env: { K: SECRET } }));
    assert.deepStrictEqual(JSON.parse(mixed.file.content), { ...body, env: { K: '[redacted]' } });
  }));

  tally(await test('settings: size is the on-disk byte size, not the length of the redacted text', async () => {
    const raw = `{"env":{"K":"${'é'.repeat(50)}"}}`;
    const { file } = await serveSettings(makeHome(), raw);
    assert.strictEqual(file.size, Buffer.byteLength(raw));
    assert.notStrictEqual(file.size, Buffer.byteLength(file.content));
    assert.strictEqual(file.truncated, false);
  }));

  tally(await test('settings: over the cap the secret stays absent whether it sits before or after the cut', async () => {
    const padding = 'x'.repeat(1000);
    const cases = [
      JSON.stringify({ env: { K: SECRET }, model: padding }),
      JSON.stringify({ model: padding, env: { K: SECRET } })
    ];
    for (const raw of cases) {
      const { file } = await serveSettings(makeHome(), raw, 'settings.json', 100);
      assert.ok(!file.content.includes(SECRET));
      assert.strictEqual(file.truncated, true);
      assert.strictEqual(Buffer.byteLength(file.content), 100);
      assert.strictEqual(file.size, Buffer.byteLength(raw));
    }
  }));

  tally(await test('settings: a raw file over the cap whose redacted text fits is served whole', async () => {
    const raw = JSON.stringify({ env: { K: 'x'.repeat(1000) } });
    const { file } = await serveSettings(makeHome(), raw, 'settings.json', 100);
    assert.strictEqual(file.truncated, false);
    assert.deepStrictEqual(JSON.parse(file.content), { env: { K: '[redacted]' } });
    assert.strictEqual(file.size, Buffer.byteLength(raw));
  }));

  tally(await test('settings: bytes that are not JSON answer null, never the raw text', async () => {
    const p = put(makeHome(), '.claude/settings.json', `{"env":{"K":"${SECRET}"`);
    assert.strictEqual(await mgmt.readServableFile(p, new Set([p])), null);
  }));

  tally(await test('settings mirror: other servable files are served byte for byte', async () => {
    const home = makeHome();
    const raw = `{ "env":   {"K": "visible"} }\n`;
    const skillFile = put(home, '.claude/skills/s/settings.json', raw);
    const memory = put(home, '.claude/CLAUDE.md', 'the "env" key\n');
    const allowed = new Set([skillFile, memory]);
    assert.strictEqual((await mgmt.readServableFile(skillFile, allowed))!.content, raw);
    assert.strictEqual((await mgmt.readServableFile(memory, allowed))!.content, 'the "env" key\n');
  }));


  tally(await test('settings: CLAUDE_CONFIG_DIR on a folder named .claude-work, settings.json serves DB_PASSWORD and a plainly named variable as [redacted]', async () => {
    const home = makeHome();
    const dir = path.join(home, '.claude-work');
    const p = put(dir, 'settings.json', '{"env": {"DB_PASSWORD": "hunter2", "PLAIN_NAME": "hunter3"}}');
    await withClaudeEnv(home, dir, async () => {
      const allowed = await servableFor(makeProject(), null);
      assert.ok(allowed.has(p), 'the scanner enumerates the folder’s own settings.json');
      const file = await mgmt.readServableFile(p, allowed);
      assert.deepStrictEqual(JSON.parse(file!.content), { env: { DB_PASSWORD: '[redacted]', PLAIN_NAME: '[redacted]' } });
      assert.ok(!/hunter[23]/.test(file!.content));
    });
  }));

  tally(await test('settings: in a CLAUDE_CONFIG_DIR folder named .claude-work, settings.local.json is redacted by key and broken JSON answers null', async () => {
    const home = makeHome();
    const dir = path.join(home, '.claude-work');
    const local = put(dir, 'settings.local.json', '{"env": {"PLAIN_NAME": "hunter2"}}');
    const broken = put(dir, 'settings.json', '{"env": {"PLAIN_NAME": "hunter2"}');
    await withClaudeEnv(home, dir, async () => {
      const file = await mgmt.readServableFile(local, new Set([local]));
      assert.deepStrictEqual(JSON.parse(file!.content), { env: { PLAIN_NAME: '[redacted]' } });
      assert.strictEqual(await mgmt.readServableFile(broken, new Set([broken])), null);
    });
  }));

  tally(await test('settings mirror: in a CLAUDE_CONFIG_DIR folder named .claude-work, a skill’s own settings.json is served byte for byte', async () => {
    const home = makeHome();
    const dir = path.join(home, '.claude-work');
    const raw = `{ "env":   {"K": "visible"} }\n`;
    const p = put(dir, 'skills/s/settings.json', raw);
    await withClaudeEnv(home, dir, async () => {
      assert.strictEqual((await mgmt.readServableFile(p, new Set([p])))!.content, raw);
    });
  }));

  /* ------------------------------------------------------------ MCP servers */

  tally(await test('mcp: root mcpServers → one user row in global scope, fully shaped', async () => {
    const home = makeHome();
    const decl = put(home, '.claude.json', JSON.stringify({
      mcpServers: { codegraph: { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'] } }
    }));
    const scope = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(scope.mcpServers, [{
      name: 'codegraph', source: 'user', transport: 'stdio', command: 'codegraph', args: ['serve', '--mcp'],
      url: null, envKeys: [], headerKeys: [], declaredIn: decl, disabled: false
    }]);
  }));

  tally(await test('mcp: missing type → stdio; http entry keeps url, headers become keys only', async () => {
    const home = makeHome();
    put(home, '.claude.json', JSON.stringify({ mcpServers: {
      a: { command: 'run-a' },
      b: { type: 'http', url: 'https://x/mcp', headers: { Authorization: 'Bearer SEKRIT-H' } }
    } }));
    const [a, b] = (await mgmt.readGlobalScope(home)).mcpServers;
    assert.strictEqual(a.transport, 'stdio');
    assert.strictEqual(a.command, 'run-a');
    assert.strictEqual(b.transport, 'http');
    assert.strictEqual(b.command, null);
    assert.strictEqual(b.url, 'https://x/mcp');
    assert.deepStrictEqual(b.headerKeys, ['Authorization']);
  }));

  tally(await test('mcp: env/header values never leave the server — keys sorted, values absent from the payload', async () => {
    const home = makeHome();
    put(home, '.claude.json', JSON.stringify({ mcpServers: {
      s: { command: 'x', env: { B_KEY: 'SEKRIT-B', A_KEY: 'SEKRIT-A' } },
      h: { type: 'sse', url: 'https://y', headers: { Authorization: 'SEKRIT-H' } }
    } }));
    const scope = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(scope.mcpServers.find(m => m.name === 's')!.envKeys, ['A_KEY', 'B_KEY']);
    const json = JSON.stringify(scope);
    for (const secret of ['SEKRIT-A', 'SEKRIT-B', 'SEKRIT-H']) assert.ok(!json.includes(secret), `payload leaks ${secret}`);
  }));

  tally(await test('mcp: missing / malformed ~/.claude.json, non-object mcpServers, null entry → [] or valid rows only, no error', async () => {
    const missing = await mgmt.readGlobalScope(makeHome());
    assert.deepStrictEqual(missing.mcpServers, []);
    assert.strictEqual(missing.error, undefined);
    for (const body of ['{not json', JSON.stringify({ mcpServers: [{ command: 'x' }] }), JSON.stringify({ mcpServers: 'x' })]) {
      const home = makeHome();
      put(home, '.claude.json', body);
      const scope = await mgmt.readGlobalScope(home);
      assert.deepStrictEqual(scope.mcpServers, [], body);
      assert.strictEqual(scope.error, undefined);
    }
    const home = makeHome();
    put(home, '.claude.json', JSON.stringify({ mcpServers: { bad: null, good: { command: 'g' } } }));
    assert.deepStrictEqual((await mgmt.readGlobalScope(home)).mcpServers.map(m => m.name), ['good']);
  }));

  tally(await test('mcp: project scope reads local (projects[path]) then project (.mcp.json) rows with their disabled lists', async () => {
    const home = makeHome();
    const proj = makeProject();
    const mcpJson = put(proj, '.mcp.json', JSON.stringify({ mcpServers: { b: { command: 'b' }, c: { command: 'c' } } }));
    const decl = put(home, '.claude.json', JSON.stringify({
      mcpServers: { rootOnly: { command: 'r' } },
      projects: {
        [proj]: { mcpServers: { a: { command: 'a' }, a2: { command: 'a2' } }, disabledMcpServers: ['a'], disabledMcpjsonServers: ['b'] },
        '/somewhere/else': { mcpServers: { other: { command: 'o' } } }
      }
    }));
    const scope = await mgmt.readProjectScope(proj, undefined, home);
    assert.deepStrictEqual(scope.mcpServers.map(m => [m.name, m.source, m.disabled]),
      [['a', 'local', true], ['a2', 'local', false], ['b', 'project', true], ['c', 'project', false]]);
    assert.strictEqual(scope.mcpServers[0].declaredIn, decl);
    assert.strictEqual(scope.mcpServers[2].declaredIn, mcpJson);
    const global = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(global.mcpServers.map(m => m.name), ['rootOnly']);
  }));

  tally(await test('mcp: with CLAUDE_CONFIG_DIR the user servers come from the .claude.json inside that folder, without it from ~/.claude.json', async () => {
    const home = makeHome();
    const dir = path.join(home, '.claude-work');
    const inside = put(dir, '.claude.json', JSON.stringify({ mcpServers: { work: { command: 'w' } } }));
    const beside = put(home, '.claude.json', JSON.stringify({ mcpServers: { home: { command: 'h' } } }));
    const rows = async () => (await mgmt.readGlobalScope()).mcpServers.map(m => [m.name, m.source, m.declaredIn]);
    await withClaudeEnv(home, dir, async () => assert.deepStrictEqual(await rows(), [['work', 'user', inside]]));
    await withClaudeEnv(home, null, async () => assert.deepStrictEqual(await rows(), [['home', 'user', beside]]));
  }));

  tally(await test('mcp: with CLAUDE_CONFIG_DIR a project’s local servers and its disabled lists come from the .claude.json inside that folder', async () => {
    const home = makeHome();
    const proj = makeProject();
    put(proj, '.mcp.json', JSON.stringify({ mcpServers: { b: { command: 'b' }, c: { command: 'c' } } }));
    const dir = path.join(home, '.claude-work');
    const identity = (local: string, off: string) => JSON.stringify({ projects: { [proj]: { mcpServers: { [local]: { command: 'x' } }, disabledMcpjsonServers: [off] } } });
    const inside = put(dir, '.claude.json', identity('work', 'b'));
    const beside = put(home, '.claude.json', identity('home', 'c'));
    const rows = async () => (await mgmt.readProjectScope(proj)).mcpServers.map(m => [m.name, m.declaredIn, m.disabled]);
    const own = path.join(proj, '.mcp.json');
    await withClaudeEnv(home, dir, async () => assert.deepStrictEqual(await rows(), [['work', inside, false], ['b', own, true], ['c', own, false]]));
    await withClaudeEnv(home, null, async () => assert.deepStrictEqual(await rows(), [['home', beside, false], ['b', own, false], ['c', own, true]]));
  }));

  tally(await test('mcp: the .claude.json inside a CLAUDE_CONFIG_DIR folder is never servable', async () => {
    const home = makeHome();
    const dir = path.join(home, '.claude-work');
    const p = put(dir, '.claude.json', JSON.stringify({ mcpServers: { work: { command: 'w', env: { K: 'hunter2' } } } }));
    const settings = put(dir, 'settings.json', '{}');
    await withClaudeEnv(home, dir, async () => {
      const allowed = await servableFor(makeProject(), null);
      assert.ok(allowed.has(settings), 'the folder was scanned');
      assert.ok(!allowed.has(p));
      assert.strictEqual(await mgmt.readServableFile(p, allowed), null);
    });
  }));

  tally(await test('mcp: plugin .mcp.json → plugin:<name> row, disabled with its plugin; escaping manifest path ignored', async () => {
    const home = makeHome();
    const installPath = putPlugin(home, 'plug@mkt', {
      pluginJson: { name: 'plug', mcpServers: '../../escape.json' }
    });
    put(installPath, '../../escape.json', JSON.stringify({ mcpServers: { leaked: { command: 'no' } } }));
    const pw = put(installPath, '.mcp.json', JSON.stringify({ mcpServers: { pw: { command: 'bash', args: ['-c', 'x'] } } }));
    const scope = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(scope.mcpServers.map(m => [m.name, m.source, m.declaredIn, m.disabled]),
      [['pw', 'plugin:plug', pw, false]]);
    assert.deepStrictEqual(scope.plugins[0].counts, { skills: 1, agents: 1, commands: 2, rules: 1, hooks: 1 });
    put(home, '.claude/settings.json', JSON.stringify({ enabledPlugins: { 'plug@mkt': false } }));
    assert.strictEqual((await mgmt.readGlobalScope(home)).mcpServers[0].disabled, true);
  }));

  tally(await test('mcp: plugin manifest with object mcpServers or an inside path is read too', async () => {
    const home = makeHome();
    const installPath = putPlugin(home, 'plug@mkt', { pluginJson: { name: 'plug', mcpServers: { inline: { command: 'i' } } } });
    const manifest = path.join(installPath, '.claude-plugin', 'plugin.json');
    let scope = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(scope.mcpServers.map(m => [m.name, m.declaredIn]), [['inline', manifest]]);
    put(installPath, '.claude-plugin/plugin.json', JSON.stringify({ name: 'plug', mcpServers: './cfg/mcp.json' }));
    const cfg = put(installPath, 'cfg/mcp.json', JSON.stringify({ mcpServers: { viaPath: { command: 'v' } } }));
    scope = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(scope.mcpServers.map(m => [m.name, m.declaredIn]), [['viaPath', cfg]]);
  }));

  /* What a plugin declares (#955): the same shapes for `mcpServers` and `hooks`, so one that is supported for one field and forgotten for the other fails. */

  /** A plugin with only a manifest and `files`; `manifest` is merged over its name. */
  function declaringPlugin(home: string, manifest: object, files: Record<string, unknown> = {}): string {
    const installPath = putPlugin(home, 'plug@mkt', { pluginJson: { name: 'plug', ...manifest }, withHooks: false });
    for (const [rel, body] of Object.entries(files)) put(installPath, rel, JSON.stringify(body));
    return installPath;
  }

  const MANIFEST = '.claude-plugin/plugin.json';
  const DECLARING = {
    mcpServers: {
      defaultFile: '.mcp.json',
      map: (id: string): object => ({ [id]: { command: id } }),
      rows: async (home: string) => (await mgmt.readGlobalScope(home)).mcpServers.map(m => [m.name, m.declaredIn]),
      flatFile: true
    },
    hooks: {
      defaultFile: 'hooks/hooks.json',
      map: (id: string): object => ({ Stop: [{ hooks: [{ type: 'command', command: id }] }] }),
      rows: async (home: string) => (await mgmt.readGlobalScope(home)).hooks.map(h => [h.command, h.declaredIn]),
      flatFile: false
    }
  };
  for (const [field, { defaultFile, map, rows, flatFile }] of Object.entries(DECLARING)) {
    const wrapped = (id: string) => ({ [field]: map(id) });
    const shapes: { name: string; declared?: unknown; files?: Record<string, unknown>; want: [string, string][] }[] = [
      { name: 'default file, wrapped', files: { [defaultFile]: wrapped('a') }, want: [['a', defaultFile]] },
      { name: 'default file, flat', files: { [defaultFile]: map('a') }, want: flatFile ? [['a', defaultFile]] : [] },
      { name: 'a path', declared: './cfg/x.json', files: { 'cfg/x.json': wrapped('a') }, want: [['a', 'cfg/x.json']] },
      { name: 'a path to a flat file', declared: './cfg/x.json', files: { 'cfg/x.json': map('a') }, want: flatFile ? [['a', 'cfg/x.json']] : [] },
      { name: 'an inline object', declared: map('a'), want: [['a', MANIFEST]] },
      { name: 'an array of both, beside the default file', declared: ['./cfg/x.json', map('c')], files: { [defaultFile]: wrapped('a'), 'cfg/x.json': wrapped('b') },
        want: [['a', defaultFile], ['b', 'cfg/x.json'], ['c', MANIFEST]] },
      { name: 'the default file named again', declared: `./${defaultFile}`, files: { [defaultFile]: wrapped('a') }, want: [['a', defaultFile]] },
      { name: 'a value of another type', declared: 7, want: [] },
      { name: 'an array of other types', declared: [null, 7, true, [map('a')], 'https://h.com/x.json', './x.mcpb'], files: { 'x.mcpb': wrapped('a') }, want: [] },
      { name: 'a path that does not end in .json', declared: './cfg/x.conf', files: { 'cfg/x.conf': wrapped('a') }, want: [] },
      { name: 'a path out of the plugin', declared: ['../../escape.json'], files: { '../../escape.json': wrapped('a') }, want: [] }
    ];
    for (const { name, declared, files, want } of shapes) {
      tally(await test(`plugin ${field}: ${name} → ${want.length} rows (#955)`, async () => {
        const home = makeHome();
        const installPath = declaringPlugin(home, declared === undefined ? {} : { [field]: declared }, files);
        assert.deepStrictEqual(await rows(home), want.map(([id, rel]) => [id, path.join(installPath, rel)]));
      }));
    }
    tally(await test(`plugin ${field}: a linked file named in an array gives no rows (#955)`, async () => {
      const home = makeHome();
      const installPath = declaringPlugin(home, { [field]: ['./cfg/x.json'] }, { 'cfg/x.json': wrapped('a') });
      assert.strictEqual((await rows(home)).length, 1, 'listed before it is a link');
      linkOut(installPath, 'cfg/x.json');
      assert.deepStrictEqual(await rows(home), []);
    }));
  }

  tally(await test('mcp: a plugin’s flat .mcp.json gives a full row that follows its plugin’s disabled state (#955)', async () => {
    const home = makeHome();
    const installPath = declaringPlugin(home, {}, { '.mcp.json': { gh: { type: 'http', url: 'https://h.com/mcp' } } });
    const row = async () => (await mgmt.readGlobalScope(home)).mcpServers.map(m => [m.name, m.transport, m.url, m.declaredIn, m.disabled]);
    const file = path.join(installPath, '.mcp.json');
    assert.deepStrictEqual(await row(), [['gh', 'http', 'https://h.com/mcp', file, false]]);
    put(home, '.claude/settings.json', JSON.stringify({ enabledPlugins: { 'plug@mkt': false } }));
    assert.deepStrictEqual(await row(), [['gh', 'http', 'https://h.com/mcp', file, true]]);
  }));

  tally(await test('mcp: a flat plugin file lists only entries with a command or url, and a mcpServers key decides alone (#955)', async () => {
    for (const [body, want] of [
      [{ note: 'x', opts: { a: 1 }, odd: { command: 3 }, gh: { command: 'c' } }, ['gh']],
      [{ mcpServers: {}, gh: { command: 'c' } }, []],
      [{ mcpServers: null, gh: { command: 'c' } }, []]
    ] as [object, string[]][]) {
      const home = makeHome();
      declaringPlugin(home, {}, { '.mcp.json': body });
      assert.deepStrictEqual((await mgmt.readGlobalScope(home)).mcpServers.map(m => m.name), want, JSON.stringify(body));
    }
  }));

  tally(await test('mcp: a server name a plugin declares twice is one row, from the later declaration (#955)', async () => {
    const home = makeHome();
    const file = { '.mcp.json': { mcpServers: { gh: { command: 'file' } } } };
    const row = async () => (await mgmt.readGlobalScope(home)).mcpServers.map(m => [m.name, m.command]);
    declaringPlugin(home, { mcpServers: { gh: { command: 'manifest' } } }, file);
    assert.deepStrictEqual(await row(), [['gh', 'manifest']]);
    declaringPlugin(home, { mcpServers: [{ gh: { command: 'manifest' } }, './.mcp.json'] }, file);
    assert.deepStrictEqual(await row(), [['gh', 'file']], 'the default file named after it is the later one');
  }));

  tally(await test('mcp: a project’s flat .mcp.json gives no rows (#955 mirror)', async () => {
    const proj = makeProject();
    put(proj, '.mcp.json', JSON.stringify({ gh: { command: 'c' } }));
    assert.deepStrictEqual((await mgmt.readProjectScope(proj, undefined, makeHome())).mcpServers, []);
  }));

  tally(await test('plugin hooks: counts.hooks is the number of rows over every declaration, and a script resolves from each (#955)', async () => {
    const home = makeHome();
    const run = (event: string) => ({ [event]: [{ hooks: [{ type: 'command', command: '${CLAUDE_PLUGIN_ROOT}/run.sh' }] }] });
    const installPath = declaringPlugin(home, { hooks: ['./cfg/h.json', run('Stop')] }, { 'hooks/hooks.json': { hooks: run('Stop') }, 'cfg/h.json': { hooks: run('Stop') } });
    const script = put(installPath, 'run.sh', '#!/bin/sh');
    const { hooks, plugins } = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(hooks.map(h => h.scriptPath), [script, script, script]);
    assert.strictEqual(plugins[0].counts.hooks, 3);
  }));

  tally(await test('plugin hooks: cfg/h.json named by the manifest is servable, its env value [redacted] (#955)', async () => {
    const home = makeHome();
    const body = { env: { PLAIN_NAME: 'visible-value' }, ...{ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } } };
    const installPath = declaringPlugin(home, { hooks: './cfg/h.json' }, { 'cfg/h.json': body });
    const p = path.join(installPath, 'cfg/h.json');
    const allowed = await servableFor(makeProject(), home);
    assert.ok(allowed.has(p));
    const file = (await mgmt.readServableFile(p, allowed))!;
    assert.deepStrictEqual(JSON.parse(file.content), { ...body, env: { PLAIN_NAME: '[redacted]' } });
    const cut = (await mgmt.readServableFile(p, allowed, 40))!;
    assert.strictEqual(cut.truncated, true);
    assert.ok(!cut.content.includes('visible-value'), 'a file over the cap is redacted before it is cut');
    fs.writeFileSync(p, JSON.stringify(body).slice(0, -1));
    assert.strictEqual(await mgmt.readServableFile(p, allowed), null, 'one that stopped parsing after the scan');
  }));

  tally(await test('plugin hooks: servers lying flat beside `hooks` in a served hooks file lose their args and url secrets, whatever their name (#955)', async () => {
    const hooks = { Stop: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] };
    const server = { command: 'x', args: ['--api-key', 'abc123'] };
    for (const rel of ['cfg/x.json', 'hooks/hooks.json']) {
      const home = makeHome();
      const body = { hooks, gh: server, 'token-store': server, web: { url: 'https://h.com/mcp?k=abc123' }, base: { url: '${API_BASE}/mcp?k=abc123' }, env: { command: 'abc123' } };
      const installPath = declaringPlugin(home, { hooks: `./${rel}`, mcpServers: `./${rel}` }, { [rel]: body });
      const file = (await mgmt.readServableFile(path.join(installPath, rel), await servableFor(makeProject(), home)))!;
      assert.ok(!file.content.includes('abc123'), `${rel}: ${file.content}`);
      const served = JSON.parse(file.content);
      assert.deepStrictEqual(served.hooks, hooks);
      assert.deepStrictEqual(served.gh, { command: 'x', args: ['--api-key', '[redacted]'] });
      assert.deepStrictEqual(served.web, { url: 'https://h.com/mcp?k=[redacted]' });
      assert.deepStrictEqual(served.base, { url: '[redacted]' });
    }
  }));

  tally(await test('plugin hooks: a hook handler\'s own args and url are redacted in a served hooks file (#955)', async () => {
    const home = makeHome();
    const handlers = [{ type: 'command', command: 'x', args: ['--api-key', 'abc123'] }, { type: 'http', url: 'https://h.com/hook?k=abc123' }];
    const installPath = declaringPlugin(home, { hooks: './cfg/h.json' }, { 'cfg/h.json': { hooks: { Stop: [{ hooks: handlers }] } } });
    const file = (await mgmt.readServableFile(path.join(installPath, 'cfg/h.json'), await servableFor(makeProject(), home)))!;
    assert.deepStrictEqual(JSON.parse(file.content).hooks.Stop[0].hooks,
      [{ type: 'command', command: 'x', args: ['--api-key', '[redacted]'] }, { type: 'http', url: 'https://h.com/hook?k=[redacted]' }]);
  }));

  tally(await test('a served manifest keeps an author or repository url that is no URL, beside its hooks (#955 mirror)', async () => {
    const home = makeHome();
    const extra = { author: { name: 'A', url: 'example.com/a' }, repository: { type: 'git', url: 'git@github.com:x/y.git' } };
    const installPath = declaringPlugin(home, { ...extra, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] } });
    const served = JSON.parse((await mgmt.readServableFile(path.join(installPath, MANIFEST), await servableFor(makeProject(), home)))!.content);
    assert.deepStrictEqual({ author: served.author, repository: served.repository }, extra);
  }));

  tally(await test('a .json file without a hooks object, parseable or not, is still served as text (#955 mirror)', async () => {
    for (const raw of ['{ "env":  {"K": "visible"} }\n', '{ "hooks": "none" }\n', '// a comment\n{ "a": 1 }\n']) {
      const p = put(makeHome(), 'skills/s/data.json', raw);
      assert.strictEqual((await mgmt.readServableFile(p, new Set([p])))?.content, raw);
    }
  }));

  tally(await test('plugin hooks: a .mcp.json that the manifest names as its hooks file is listed but never servable (#955)', async () => {
    const home = makeHome();
    const installPath = declaringPlugin(home, { hooks: './.mcp.json' }, { '.mcp.json': { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] } } });
    assert.strictEqual((await mgmt.readGlobalScope(home)).hooks.length, 1);
    assert.ok(!(await servableFor(makeProject(), home)).has(path.join(installPath, '.mcp.json')));
  }));

  tally(await test('a served manifest redacts the args and urls of inline servers in an mcpServers array, as it does in an object (#955)', async () => {
    const home = makeHome();
    const servers = { b: { command: 'x', args: ['--api-key', 'abc123'], env: { K: 'v' } } };
    const installPath = declaringPlugin(home, { mcpServers: ['./cfg/mcp.json', servers] });
    const file = (await mgmt.readServableFile(path.join(installPath, MANIFEST), await servableFor(makeProject(), home)))!;
    assert.deepStrictEqual(JSON.parse(file.content).mcpServers, ['./cfg/mcp.json', { b: { command: 'x', args: ['--api-key', '[redacted]'], env: { K: '[redacted]' } } }]);
  }));

  tally(await test('mcp: servable set never includes ~/.claude.json, a project .mcp.json or a plugin .mcp.json', async () => {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const home = makeHome();
    const proj = makeProject();
    const installPath = putPlugin(home, 'plug@mkt');
    const pluginMcp = put(installPath, '.mcp.json', JSON.stringify({ mcpServers: { pw: { command: 'p', env: { K: 'v' } } } }));
    const projMcp = put(proj, '.mcp.json', JSON.stringify({ mcpServers: { b: { command: 'b' } } }));
    const claudeJson = put(home, '.claude.json', JSON.stringify({
      mcpServers: { u: { command: 'u' } }, projects: { [proj]: { mcpServers: { l: { command: 'l' } } } }
    }));
    const root = makeProjectsRoot([{ dirName: '-p', id: 'p1', cwd: proj, mtimeMs: NOW - 1000 }]);
    const allowed = await mgmt.servablePathsFor('', { lookbackHours: 24 }, { root, now: NOW, homeDir: home });
    assert.ok(allowed.size > 0);
    assert.ok(!allowed.has(claudeJson), '~/.claude.json servable');
    assert.ok(!allowed.has(projMcp), 'project .mcp.json servable');
    assert.ok(!allowed.has(pluginMcp), 'plugin .mcp.json servable');
  }));

  tally(await test('mcp: ~/.claude.json is re-read when it changes (memo keyed on mtime + size)', async () => {
    const home = makeHome();
    const decl = put(home, '.claude.json', JSON.stringify({ mcpServers: { first: { command: 'a' } } }));
    assert.deepStrictEqual((await mgmt.readGlobalScope(home)).mcpServers.map(m => m.name), ['first']);
    fs.writeFileSync(decl, JSON.stringify({ mcpServers: { secondOne: { command: 'b' } } }));
    fs.utimesSync(decl, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    assert.deepStrictEqual((await mgmt.readGlobalScope(home)).mcpServers.map(m => m.name), ['secondOne']);
  }));

  tally(await test('normalizeMcpServers: non-object → []; sorted by name; non-string args dropped', async () => {
    assert.deepStrictEqual(mgmt.normalizeMcpServers(null, 'user', '/d', new Set()), []);
    assert.deepStrictEqual(mgmt.normalizeMcpServers([1], 'user', '/d', new Set()), []);
    const rows = mgmt.normalizeMcpServers({ z: { command: 'z', args: ['ok', 3, null] }, a: { command: 'a' } }, 'user', '/d', new Set(['z']));
    assert.deepStrictEqual(rows.map(r => r.name), ['a', 'z']);
    assert.deepStrictEqual(rows[1].args, ['ok']);
    assert.strictEqual(rows[1].disabled, true);
  }));

  /* ------------------------------------------- secret scrubbing (#408) */

  tally(await test('redactArgs: a secret-ish flag redacts the next arg whole; other flags and values untouched', () => {
    assert.deepStrictEqual(redact.redactArgs(['--api-key', 'abc123', '--port', '8080']), ['--api-key', '[redacted]', '--port', '8080']);
  }));

  tally(await test('redactArgs: a flag hidden as a value still hides its own value when its name is a secret one (#1009)', () => {
    const cases: Array<[string[], string[]]> = [
      [['--oauth', '--token', 'hunter2'], ['--oauth', '[redacted]', '[redacted]']],
      [['--token', 'v', '--port', '80'], ['--token', '[redacted]', '--port', '80']],
      [['--oauth', '--token=v', 'x'], ['--oauth', '[redacted]', 'x']],
      [['--token', '-abc', 'x'], ['--token', '[redacted]', 'x']],
      [['--a-key', '--b-key', '--c-key', 'v', 'w'], ['--a-key', '[redacted]', '[redacted]', '[redacted]', 'w']],
      [['--spring.datasource.password', 'hunter2', '--server.port', '80'], ['--spring.datasource.password', '[redacted]', '--server.port', '80']],
      [['--//npm.x.dev/:_authToken', 'hunter2', 'x'], ['--//npm.x.dev/:_authToken', '[redacted]', 'x']],
      [['--spring.datasource.password=v', 'x'], ['--spring.datasource.password=[redacted]', 'x']]
    ];
    for (const [args, want] of cases) assert.deepStrictEqual(redact.redactArgs(args), want, args.join(' '));
  }));

  tally(await test('redactArgs: --flag=value redacts the value; package names untouched', () => {
    assert.deepStrictEqual(redact.redactArgs(['--token=abc', '-y', '@scope/server']), ['--token=[redacted]', '-y', '@scope/server']);
  }));

  tally(await test('redactArgs: NAME=value, Bearer and URL query values inside a bash -c script are scrubbed', () => {
    const out = redact.redactArgs(['API_KEY=xyz', 'bash', '-c', 'curl -H "Authorization: Bearer tok" https://h/x?key=k']);
    assert.deepStrictEqual(out, ['API_KEY=[redacted]', 'bash', '-c', 'curl -H "Authorization: Bearer [redacted]" https://h/x?key=[redacted]']);
    assert.ok(!out.join(' ').includes('tok'));
    assert.ok(!out.join(' ').includes('key=k'));
  }));

  tally(await test('redactArgs: a non-http connection string loses its userinfo password', () => {
    const out = redact.redactArgs(['-y', '@modelcontextprotocol/server-postgres', 'postgresql://user:hunter2@localhost/db', 'redis://:secretpw@localhost:6379']);
    assert.deepStrictEqual(out, ['-y', '@modelcontextprotocol/server-postgres', 'postgresql://[redacted]@localhost/db', 'redis://[redacted]@localhost:6379']);
  }));

  tally(await test('redactArgs mirror: ordinary args come back byte-identical', () => {
    for (const args of [['--model', 'claude-opus'], ['--port', '3000'], ['npx', '-y', '@modelcontextprotocol/server-filesystem', '/Users/x/dir'], ['serve', '--mcp'], ['file:///Users/x/dir']]) {
      assert.deepStrictEqual(redact.redactArgs(args), args);
    }
  }));

  tally(await test('scrubSecretText: header form, raw credentials and known prefixes redacted; a plain command untouched', () => {
    assert.strictEqual(redact.scrubSecretText('X-Api-Key: xyz'), 'X-Api-Key: [redacted]');
    assert.strictEqual(redact.scrubSecretText('Authorization: xyz'), 'Authorization: [redacted]');
    assert.strictEqual(redact.scrubSecretText('API_KEY="xyz" node s.js'), 'API_KEY="[redacted]" node s.js');
    assert.strictEqual(redact.scrubSecretText("Bash(OPENAI_API_KEY='sk-abc' python x.py)"), "Bash(OPENAI_API_KEY='[redacted]' python x.py)");
    assert.strictEqual(redact.scrubSecretText('Bash(export GH_TOKEN="ghp_short")'), 'Bash(export GH_TOKEN="[redacted]")');
    assert.strictEqual(redact.scrubSecretText('MODE="fast" PORT=3000'), 'MODE="fast" PORT=3000');
    assert.strictEqual(redact.scrubSecretText('echo ghp_abcdefghij0123'), 'echo [redacted]');
    assert.strictEqual(redact.scrubSecretText('use a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7 now'), 'use [redacted] now');
    for (const plain of ['echo hi', 'Bash(gh auth status)', 'Bash(git push:*)', '"$CLAUDE_PROJECT_DIR"/.claude/hooks/x.sh', 'x'.repeat(40)]) {
      assert.strictEqual(redact.scrubSecretText(plain), plain);
    }
  }));

  tally(await test('scrubSecretText stays linear on one long word run, now that it scrubs whole file bodies (#628)', () => {
    const run = 'a'.repeat(64 * 1024) + 'a1'.repeat(32 * 1024);
    const t0 = Date.now();
    redact.scrubSecretText(run);
    const ms = Date.now() - t0;
    assert.ok(ms < 1000, `${ms} ms`);
  }));

  tally(await test('scrubSecretText: a URL or name=value that begins mid-run still matches (#628 mirror)', () => {
    assert.strictEqual(redact.scrubSecretText('1https://h.com/?k=v'), '1https://h.com/?k=[redacted]');
    assert.strictEqual(redact.scrubSecretText('see.https://u:p@h.com/'), 'see.https://[redacted]@h.com/');
    assert.strictEqual(redact.scrubSecretText('x MY_TOKEN=abc'), 'x MY_TOKEN=[redacted]');
  }));

  tally(await test('redactUrl: plain URL unchanged; userinfo, credential path segment and every query value redacted; unparseable fails closed', () => {
    assert.strictEqual(redact.redactUrl('https://mcp.example.com/sse'), 'https://mcp.example.com/sse');
    assert.strictEqual(redact.redactUrl('https://x'), 'https://x');
    const out = redact.redactUrl('https://u:p@h.com/v1/abcdef0123456789abcdef0123456789/sse?apiKey=s&region=eu#frag');
    for (const gone of ['u:p', 'abcdef0123456789abcdef0123456789', 'apiKey=s', 'region=eu', 'frag']) assert.ok(!out.includes(gone), gone);
    for (const kept of ['h.com', '/v1/', '/sse', 'apiKey=', 'region=']) assert.ok(out.includes(kept), kept);
    assert.strictEqual(redact.redactUrl('not a url'), '[redacted]');
  }));

  // Made-up secrets throughout. A path segment is judged by what stands in it, and a URL in text ends where its surroundings end (#941).
  const URL_PARTS: [string, string][] = [
    ['curl https://api.telegram.org/bot123456789:AAEXAMPLEexampleEXAMPLEexample12345/sendMessage', 'curl https://api.telegram.org/bot123456789:[redacted]/sendMessage'],
    ['curl https://hooks.slack.com/services/T00EXAMPLE/B00EXAMPLE/EXAMPLEexample1234567890', 'curl https://hooks.slack.com/services/T00EXAMPLE/B00EXAMPLE/[redacted]'],
    ['curl https://maker.ifttt.com/trigger/x/with/key/dEXAMPLEexample1234567', 'curl https://maker.ifttt.com/trigger/x/with/key/[redacted]'],
    ['https://h.com/token=hunter2/y', 'https://h.com/token=[redacted]/y'],
    ['https://h.com/x;jsessionid=abc/y', 'https://h.com/x;jsessionid=[redacted]/y'],
    ['https://h.com/a%20b;token=hunter2/y', 'https://h.com/a%20b;token=[redacted]/y'],
    ['https://h.com/%zz;token=hunter2/y', 'https://h.com/%zz;token=[redacted]/y'],
    ...[')', "'", '<', '>', '"'].map((c): [string, string] => ['psql postgres://app:Xq' + c + 'EXAMPLEtail@db.local/x', 'psql postgres://[redacted]@db.local/x']),
    ['psql postgres://app:12)EXAMPLEtail@db.local/x', 'psql postgres://[redacted]@db.local/x'],
    ['psql "postgres://app:Xq)EXAMPLEtail@db.local/x?sslpassword=ab)more" -c x', 'psql "postgres://[redacted]@db.local/x?sslpassword=[redacted]" -c x'],
    ['curl "https://h.com/x?sig=ab)EXAMPLEtail"', 'curl "https://h.com/x?sig=[redacted]"'],
    ["curl https://h.com/token=)EXAMPLEtail", 'curl https://h.com/token=[redacted]'],
    ["curl https://h.com/x?'EXAMPLEtail", 'curl https://h.com/x?[redacted]'],
    ['(see https://h.com/x?a=1)', '(see https://h.com/x?a=[redacted])'],
    ['[docs](https://h.com/docs?x=1) tail', '[docs](https://h.com/docs?x=[redacted]) tail'],
    ['[a](https://h.com/a?x=1),[b](https://h.com/b)', '[a](https://h.com/a?x=[redacted]),[b](https://h.com/b)'],
    // The text glued behind a URL may hold a secret name and only the start of its value: the rest of that value goes too.
    ['{"cmd":"curl https://h.com/x?a=1","password":"correct horse battery"}', '{"cmd":"curl https://h.com/x?a=[redacted]"}'],
    ['{"cmd":"curl https://h.com/x?a=1","Authorization":"Bearer abcdef123456"}', '{"cmd":"curl https://h.com/x?a=[redacted]"}'],
    ['{"cmd":"curl https://h.com/x?a=1","X":"Bearer abcdef123456"}', '{"cmd":"curl https://h.com/x?a=[redacted] [redacted]"}'],
    ["curl 'u=https://h.com/x?a=1'&&PASSWORD='correct horse battery' -s", "curl 'u=https://h.com/x?a=[redacted]' -s"],
    ['{"cmd":"curl https://h.com/x#top","password":"correct horse battery"}', '{"cmd":"curl https://h.com/x"}'],
    ['{"cmd":"psql postgres://a:X)b@db/x","password":"correct horse"}', '{"cmd":"psql postgres://[redacted]@db/x"}'],
    // An `@` inside such a value does not make the rest of it a host.
    ['{"cmd":"curl https://h.com","password":"p@ssw0rd"}', '{"cmd":"curl [redacted]"}'],
    ['{"cmd":"curl https://h.com","password":"p@ss word"}', '{"cmd":"curl [redacted]"}'],
    // One escape that is no UTF-8 does not hide the others, and what is shown keeps its spelling.
    ['https://h.com/password%3Dhunter2%FF/y', 'https://h.com/password%3D[redacted]/y'],
    ['https://h.com/%FFpass%3Dhunter2/y', 'https://h.com/%FFpass%3D[redacted]/y'],
    ['https://h.com/a%2Fb%C3%A9;token=hunter2/y', 'https://h.com/a%2Fb%C3%A9;token=[redacted]/y']
  ];
  for (const [input, want] of URL_PARTS) {
    tally(await test(`scrubSecretText and redactUrl: ${JSON.stringify(input)} (#941)`, () => {
      assert.strictEqual(redact.scrubSecretText(input), want);
      assert.strictEqual(redact.scrubSecretText(want), want, 'a scrubbed text scrubs to itself');
      if (/^https?:\S+$/.test(input)) assert.strictEqual(redact.redactUrl(input), want, 'redactUrl');
    }));
  }

  // In a code span the URL ends at the closing backtick, and the text behind it is shown once.
  for (const [input, want] of [
    ['`postgres://app:Xq)EXAMPLEtail@db.local/x`', '`postgres://[redacted]@db.local/x`'],
    ['use `postgres://app:Xq)EXAMPLEtail@db.local/x`,`other` here', 'use `postgres://[redacted]@db.local/x`,`other` here']
  ]) {
    tally(await test(`scrubSecretText: a code span ${JSON.stringify(input)} (#941)`, () => { assert.strictEqual(redact.scrubSecretText(input), want); }));
  }

  tally(await test('redactUrl: a path credential with percent-encoded padding is redacted (#941)', () => {
    const out = redact.redactUrl('https://h.com/x/abcdef0123456789abcdef01234567%3D%3D/y');
    assert.ok(!out.includes('abcdef0123456789'), out);
    assert.ok(out.startsWith('https://h.com/x/') && out.endsWith('/y'), out);
  }));

  for (const plain of [
    "see (https://h.com/docs) and <https://h.com/a> and 'https://h.com/b'", 'https://registry.npmjs.org/@scope/pkg/-/pkg-1.2.3.tgz',
    'https://code.claude.com/docs/en/plugin-marketplaces-2', 'https://h.com/a%20b/c', 'curl https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage'
  ]) {
    tally(await test(`scrubSecretText and redactUrl leave ${JSON.stringify(plain)} as it is (#941 mirror)`, () => { assert.strictEqual(redact.scrubSecretText(plain), plain); }));
  }

  // Every earlier repair tested the shape it was given (#408, #628, #851), so this one tests the positions.
  tally(await test('a secret in any part of a URL, with any closing character in it, leaves no half behind: text, args and settings (#941)', () => {
    const halves = ['EXAMPLEfirst1234567890ab', 'EXAMPLEsecond0987654321c'];
    const parts: Record<string, (secret: string) => string> = {
      'user name': v => `https://${v}@h.com/x`,
      password: v => `postgres://app:${v}@db.local/x`,
      'path segment': v => `https://h.com/a/${v}/y`,
      'name=value in a segment': v => `https://h.com/token=${v}/y`,
      'query value': v => `https://h.com/x?sig=${v}&b=1`,
      fragment: v => `https://h.com/x#${v}`
    };
    const leaks: string[] = [];
    for (const [part, build] of Object.entries(parts)) for (const c of [')', "'", '<', '>', ':']) {
      const url = build(halves.join(c));
      const outputs: Record<string, string> = {
        bare: redact.scrubSecretText(`curl ${url} -s`),
        quoted: redact.scrubSecretText(`curl "${url}" -s`),
        argument: JSON.stringify(redact.redactArgs(['--url', url])),
        settings: JSON.stringify(redact.redactSettings({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `curl ${url}` }] }] }, mcpServers: { s: { args: [url], url } } }))
      };
      for (const [where, out] of Object.entries(outputs)) if (halves.some(h => out.includes(h))) leaks.push(`${part} with ${c}, ${where}: ${out}`);
    }
    assert.deepStrictEqual(leaks, []);
  }));

  tally(await test('normalizeMcpServers: args and url values are redacted in the row', () => {
    const [row] = mgmt.normalizeMcpServers({ s: { command: 'node', args: ['--api-key', 'KSECRET'], url: 'https://h/?token=TSECRET' } }, 'user', '/d', new Set());
    assert.ok(!JSON.stringify(row.args).includes('KSECRET'));
    assert.ok(!String(row.url).includes('TSECRET'));
  }));

  tally(await test('scope payload end to end: an MCP server key in args or url never reaches readGlobalScope', async () => {
    const home = makeHome();
    put(home, '.claude.json', JSON.stringify({ mcpServers: { s: { command: 'node', args: ['--api-key', 'KSECRET'], url: 'https://h/?token=TSECRET' } } }));
    const json = JSON.stringify(await mgmt.readGlobalScope(home));
    assert.ok(!json.includes('KSECRET'));
    assert.ok(!json.includes('TSECRET'));
  }));

  tally(await test('hook command: inline bearer token scrubbed in HookInfo.command, script path still resolves', async () => {
    const proj = makeProject();
    const script = put(proj, '.claude/hooks/x.sh', '#!/bin/sh\n');
    put(proj, '.claude/settings.json', JSON.stringify({ hooks: { Stop: [{ hooks: [
      { type: 'command', command: 'curl -H "Authorization: Bearer HSECRET" https://x' },
      { type: 'command', command: `"${script}" API_TOKEN=HSECRET2` }
    ] }] } }));
    const scope = await mgmt.readProjectScope(proj, '-p', makeHome());
    const payload = JSON.stringify(scope.hooks);
    assert.ok(!payload.includes('HSECRET'));
    assert.ok(scope.hooks.some(h => h.command === 'curl -H "Authorization: Bearer [redacted]" https://x'));
    // The script path resolves from the raw command although the payload's command is the scrubbed one.
    const withScript = scope.hooks.find(h => h.command.includes('API_TOKEN='))!;
    assert.strictEqual(withScript.scriptPath, script);
  }));

  tally(await test('hook types: every handler type gives a row with its type and what it runs; one with nothing to say gives none', async () => {
    const home = makeHome();
    const cases: [handler: unknown, type: string, command: string][] = [
      [{ type: 'command', command: 'echo hi' }, 'command', 'echo hi'],
      [{ command: 'echo hi' }, 'command', 'echo hi'],
      [{ type: 'http', url: 'https://bob:pw@x.dev/h?k=v' }, 'http', 'https://[redacted]@x.dev/h?k=[redacted]'],
      [{ type: 'agent', prompt: 'Check the tests' }, 'agent', 'Check the tests'],
      [{ type: 'mcp_tool', server: 'gh', tool: 'notify' }, 'mcp_tool', 'gh/notify'],
      [{ type: 'mcp_tool', tool: 'notify' }, 'mcp_tool', 'notify'],
      [{ type: 'mcp_tool', server: 'gh' }, 'mcp_tool', 'gh'],
      [{ type: 'later', x: 1 }, 'later', ''],
      [{ type: 'http' }, 'http', ''],
      [{ type: 'prompt', prompt: 7 }, 'prompt', '']
    ];
    const rowless = [{ type: 'command' }, {}, null, 'x'];
    put(home, '.claude/settings.json', JSON.stringify({ hooks: { Stop: [{ hooks: [...rowless, ...cases.map(c => c[0])] }] } }));
    const { hooks } = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(hooks.map(h => [h.type, h.command]), cases.map(c => [c[1], c[2]]));
    assert.ok(hooks.every(h => h.event === 'Stop' && h.source === 'user' && h.scriptPath === null));
  }));

  tally(await test('hook types: a prompt is scrubbed, and headers, input and allowedEnvVars never reach the scope', async () => {
    const home = makeHome();
    put(home, '.claude/settings.json', JSON.stringify({ hooks: { Stop: [{ hooks: [
      { type: 'prompt', prompt: 'Is it done? TOKEN=abc123' },
      { type: 'http', url: 'https://x.dev/h', headers: { Authorization: 'Bearer abc123' }, allowedEnvVars: ['HIDDEN_VAR'] },
      { type: 'mcp_tool', server: 'gh', tool: 'notify', input: { note: 'hidden-input' } }
    ] }] } }));
    const scope = await mgmt.readGlobalScope(home);
    assert.strictEqual(scope.hooks.length, 3);
    assert.strictEqual(scope.hooks[0].type, 'prompt');
    assert.ok(scope.hooks[0].command.includes('[redacted]'));
    const json = JSON.stringify(scope);
    for (const s of ['abc123', 'HIDDEN_VAR', 'hidden-input']) assert.ok(!json.includes(s), s);
  }));

  tally(await test('hook types: only a command resolves a script path, even when a prompt is the path of a script', async () => {
    const home = makeHome();
    const script = put(home, '.claude/hooks/x.sh', '#!/bin/sh\n');
    put(home, '.claude/settings.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: script }, { type: 'prompt', prompt: script }] }] } }));
    const { hooks } = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(hooks.map(h => [h.type, h.scriptPath]), [['command', script], ['prompt', null]]);
  }));

  tally(await test('hook types: a plugin http hook is a row tagged with the plugin, and is counted', async () => {
    const home = makeHome();
    const installPath = putPlugin(home, 'plug@mkt', { withHooks: false });
    put(installPath, 'hooks/hooks.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'http', url: 'https://x.dev/h' }] }] } }));
    const scope = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(scope.hooks.map(h => [h.type, h.command, h.source]), [['http', 'https://x.dev/h', 'plugin:plug']]);
    assert.strictEqual(scope.plugins[0].counts.hooks, 1);
  }));

  // Two install folders of one plugin whose skills differ, and the records naming them.
  const twoInstalls = (records: (a: string, b: string) => object[]) => {
    const home = makeHome();
    const [a, b] = ['A', 'B'].map(n => {
      const dir = path.join(home, '.claude/plugins/cache/mkt/plug', n);
      put(dir, 'skills/s/SKILL.md', `---\nname: skill-${n}\n---\n`);
      return dir;
    });
    put(home, '.claude/plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: { 'plug@mkt': records(a, b) } }));
    return { home, a, b };
  };
  const installCases: [name: string, records: (a: string, b: string) => object[], skill: string, scope: string, projectPath: string | null][] = [
    ['project first, then user: the user one is read', (a, b) => [{ scope: 'project', installPath: a, projectPath: '/p' }, { scope: 'user', installPath: b }], 'skill-B', 'user', null],
    ['project, then local: the first is read', (a, b) => [{ scope: 'project', projectPath: '/p', installPath: a }, { scope: 'local', installPath: b }], 'skill-A', 'project', '/p'],
    ['one user record', a => [{ scope: 'user', installPath: a }], 'skill-A', 'user', null],
    ['a projectPath that is no string is dropped', a => [{ scope: 'project', projectPath: 7, installPath: a }], 'skill-A', 'project', null]
  ];
  for (const [name, records, skill, installScope, projectPath] of installCases) {
    tally(await test(`install records: ${name}`, async () => {
      const { home } = twoInstalls(records);
      const scope = await mgmt.readGlobalScope(home);
      assert.deepStrictEqual(scope.skills.map(s => s.name), [skill]);
      assert.deepStrictEqual([scope.plugins[0].scope, scope.plugins[0].projectPath], [installScope, projectPath]);
    }));
  }

  tally(await test('install records: a plugin with no usable record, or no installPath, is still listed with its scope', async () => {
    const home = makeHome();
    put(home, '.claude/plugins/installed_plugins.json', JSON.stringify({ plugins: { 'none@m': [], 'nopath@m': [{ scope: 'project', projectPath: '/p' }] } }));
    const { plugins } = await mgmt.readGlobalScope(home);
    assert.deepStrictEqual(plugins.map(x => [x.name, x.scope, x.projectPath]), [['none', null, null], ['nopath', 'project', '/p']]);
  }));

  tally(await test('install records: no file of the install that was not chosen is servable', async () => {
    const { home, a, b } = twoInstalls((x, y) => [{ scope: 'project', installPath: x }, { scope: 'user', installPath: y }]);
    const allowed = [...await mgmt.servablePathsFor('', { lookbackHours: 24 }, { root: makeProjectsRoot([]), homeDir: home })];
    assert.ok(allowed.some(x => x.startsWith(b + path.sep)));
    assert.deepStrictEqual(allowed.filter(x => x.startsWith(a + path.sep)), []);
  }));

  tally(await test('served settings: permissions entries, apiKeyHelper and mcpServers args scrubbed; keys unchanged', async () => {
    const { file } = await serveSettings(makeHome(), JSON.stringify({
      permissions: { allow: ['Bash(curl -H "Authorization: Bearer TSECRET1" https://x)'] },
      apiKeyHelper: '/bin/echo TSECRET2',
      mcpServers: { s: { command: 'c', args: ['--token', 'TSECRET3'], url: 'https://h/?k=TSECRET4' } }
    }));
    for (const s of ['TSECRET1', 'TSECRET2', 'TSECRET3', 'TSECRET4']) assert.ok(!file.content.includes(s), s);
    const json = JSON.parse(file.content);
    assert.strictEqual(json.apiKeyHelper, '[redacted]');
    assert.deepStrictEqual(Object.keys(json), ['permissions', 'apiKeyHelper', 'mcpServers']);
    assert.deepStrictEqual(json.mcpServers.s.args, ['--token', '[redacted]']);
  }));

  tally(await test('served plugin manifest: inline mcpServers env and args redacted; unparseable manifest answers null', async () => {
    const home = makeHome();
    const installPath = putPlugin(home, 'plug@mkt', {
      pluginJson: { name: 'plug', mcpServers: { s: { command: 'c', env: { K: 'VSECRET' }, args: ['--api-key', 'ASECRET'] } } }
    });
    const manifest = path.join(installPath, '.claude-plugin', 'plugin.json');
    const allowed = await servableFor(makeProject(), home);
    assert.ok(allowed.has(manifest));
    const file = await mgmt.readServableFile(manifest, allowed);
    assert.ok(!file!.content.includes('VSECRET'));
    assert.ok(!file!.content.includes('ASECRET'));
    assert.strictEqual(JSON.parse(file!.content).mcpServers.s.env.K, '[redacted]');
    fs.writeFileSync(manifest, '{"mcpServers":');
    assert.strictEqual(await mgmt.readServableFile(manifest, new Set([manifest])), null);
  }));

  /* ------------------------------------------------- the shapes and names of #851 */

  const SHAPES: [string, string][] = [
    ['"password": "hunter2"', '"password": "[redacted]"'],
    ['"password":"hunter2"', '"password":"[redacted]"'],
    ["'password' => 'hunter2'", "'password' => '[redacted]'"],
    ['API_TOKEN = "hunter2"', 'API_TOKEN = "[redacted]"'],
    ['token := "hunter2"', 'token := "[redacted]"'],
    ['if (token === "hunter2")', 'if (token === "[redacted]")'],
    ['password = hunter2', 'password = [redacted]'],
    ['password : hunter2', 'password : [redacted]'],
    ['DB_PASSWORD="hun\\"ter2 more"', 'DB_PASSWORD="[redacted]"'],
    ['-d "{\\"password\\": \\"hunter2\\"}"', '-d "{\\"password\\": \\"[redacted]\\"}"'],
    ['deploy --password hunter2 now', 'deploy --password [redacted] now'],
    ['credentials:\n  password: hunter2', 'credentials:\n  password: [redacted]'],
    ['-----BEGIN PRIVATE KEY-----\nab+cd/ef\n-----END PRIVATE KEY-----', '[redacted]'],
    ['x\n-----BEGIN RSA PRIVATE KEY-----\nab+cd/ef\n', 'x\n[redacted]'],
    // Beyond the item's table: the same names in the neighbouring spellings.
    ['DB_PASS=hunter2', 'DB_PASS=[redacted]'],
    ['[default]\n  aws_secret_access_key = hunter2\nregion = eu', '[default]\n  aws_secret_access_key = [redacted]\nregion = eu'],
    ['export TOKEN = hunter2', 'export TOKEN = [redacted]'],
    ['os.environ["API_TOKEN"] = "hunter2"', 'os.environ["API_TOKEN"] = "[redacted]"'],
    ['password = """hunter2"""', 'password = """[redacted]"""'],
    ['password = b"hunter2"', 'password = b"[redacted]"'],
    ['const token = `hunter2`', 'const token = `[redacted]`'],
    ['deploy --password \\\n  hunter2', 'deploy --password \\\n  [redacted]'],
    ['deploy --password "hunter2 x" now', 'deploy --password "[redacted]" now'],
    ['java --spring.datasource.password hunter2 -v', 'java --spring.datasource.password [redacted] -v'],
    ['deploy --db:password hunter2 now', 'deploy --db:password [redacted] now'],
    ['{"a_token":1234,"port":1}', '{"a_token":[redacted],"port":1}'],
    ['credentials:\n  "password": "hunter2"', 'credentials:\n  "password": "[redacted]"'],
    ['curl --auth-header X-Api-Key: hunter2 x', 'curl --auth-header [redacted] [redacted] x'],
    ['password="hunter2 open\nnext', 'password="[redacted]\nnext'],
    // A name inside a list, or after a stray `[`, still marks its own value.
    ['secrets: [\n  DB_PASSWORD=hunter2,\n  API_KEY=hunter3\n]', 'secrets: [\n  DB_PASSWORD=[redacted]\n  API_KEY=[redacted]\n]'],
    ['const keys = [\n  // DB_PASSWORD=hunter2\n  a\n]', 'const keys = [\n  // DB_PASSWORD=[redacted]\n  a\n]'],
    ['# Session: [draft\n\nAPI_TOKEN=hunter2\n\nTOKEN: hunter2', '# Session: [[redacted]\n\nAPI_TOKEN=[redacted]\n\nTOKEN: [redacted]'],
    ['const keys = [DB_PASSWORD=hunter2, a]', 'const keys = [DB_PASSWORD=[redacted] a]'],
    ['const keys = [a, "hunter2"]', 'const keys = [a, "[redacted]"]'],
    ['API_KEYS = [\n  # prod\n  "hunter2", # it\'s old\n  "hunter3"\n]', 'API_KEYS = [\n  # prod\n  "[redacted]", # it\'s old\n  "[redacted]"\n]'],
    // What was read as the value is itself `NAME=` before a quote: the quoted value goes too.
    ['deploy --secret DB_PASSWORD="hunter2"', 'deploy --secret [redacted]"[redacted]"'],
    ["deploy --secret DB_PASSWORD='hunter2' now", "deploy --secret [redacted]'[redacted]' now"],
    ['run --use-keychain DB_PASSWORD="hunter2" ./go', 'run --use-keychain [redacted]"[redacted]" ./go'],
    ['deploy --secret FOO="hunter2" now', 'deploy --secret [redacted]"[redacted]" now'],
    ['token = API_KEY="hunter2"', 'token = [redacted]"[redacted]"'],
    ['-c "deploy --secret DB_PASSWORD=\\"hunter2\\" now"', '-c "deploy --secret [redacted]\\"[redacted]\\" now"'],
    // The quote after base64 padding closes the string around it, and does not open a value.
    ['curl -H "X-Api-Key: YWJjZGU=" -d "text"', 'curl -H "X-Api-Key: [redacted]" -d "text"'],
    // An unquoted value holds brackets and braces as any other character.
    ['PASSWORD={hunter2}', 'PASSWORD=[redacted]'],
    ['PASSWORD=[ab]hunter2 x', 'PASSWORD=[[redacted]][redacted] x'],
    ['PASSWORD=[ab}hunter2 x', 'PASSWORD=[[redacted][redacted] x'],
    ['PASSWORD:\u00a0hunter2', 'PASSWORD:\u00a0[redacted]'],
    ['password="[redacted] hunter2"', 'password="[redacted]"'],
    ["token = 'DB_PASSWORD='hunter2' x", "token = '[redacted]'[redacted]' x"],
    ['token = "password: "hunter2" x', 'token = "[redacted]"[redacted]" x'],
    ['TOKEN==[redacted]hunter2 x', 'TOKEN==[redacted][redacted] x'],
    ['TOKEN=`id`hunter2 x', 'TOKEN=`[redacted]`[redacted] x'],
    ['auth: {user: hunter2}', 'auth: [redacted] [redacted]'],
    ['token:\n  "hunter2": x', 'token:\n  "[redacted]": x'],
    ['TOKEN="\nhunter2\\"\nnext', 'TOKEN="[redacted]"\nnext']
  ];
  for (const [input, want] of SHAPES) {
    tally(await test(`scrubSecretText shape: ${JSON.stringify(input)} (#851)`, () => { assert.strictEqual(redact.scrubSecretText(input), want); }));
  }

  /** Shapes where only what must go and what must stay is fixed, not the exact text. */
  const LOOSE: [string, string[], string[]][] = [
    ['TOKEN: str = "hunter2"', ['hunter2'], ['TOKEN']],
    ['auth: {password: hunter2}', ['hunter2'], ['password']],
    ['"tokens": ["hunter2", "b"]', ['hunter2', '"b"'], ['"tokens"']],
    ['tokens: [hunter2, hunter3]', ['hunter2', 'hunter3'], ['tokens']],
    ['"tokens": [\n  ["hunter2"],\n  1234\n]', ['hunter2', '1234'], ['"tokens"']]
  ];
  for (const [input, gone, kept] of LOOSE) {
    tally(await test(`scrubSecretText shape: ${JSON.stringify(input)} loses its values (#851)`, () => {
      const out = redact.scrubSecretText(input);
      for (const g of gone) assert.ok(!out.includes(g), out);
      for (const k of kept) assert.ok(out.includes(k), out);
      assert.ok(out.startsWith(input.slice(0, 5)), out);
    }));
  }

  const UNCHANGED = [
    'const key = path.join(a, b)', 'session => session.id', 'if (token == null) return', 'PORT = 3000',
    'use `--token` here', 'author: Jane', 'Co-Authored-By: Claude', '"includeCoAuthoredBy": true',
    '"password": "", "x": "y"', '"SessionStart": [{"matcher": "startup"}]',
    '"useAuth": true, "token": null', 'run --token --port 3000', 'login --token && next', 'run --db.token --server.port 3000',
    'read config.password first', 'see a--b.password there'
  ];
  for (const plain of UNCHANGED) {
    tally(await test(`scrubSecretText leaves ${JSON.stringify(plain)} as it is (#851 mirror)`, () => { assert.strictEqual(redact.scrubSecretText(plain), plain); }));
  }

  tally(await test('scrubSecretText: unquoted `name = value` after a URL is not at a line start (#851)', () => {
    assert.strictEqual(redact.scrubSecretText('https://x.io/a token = foo'), 'https://x.io/a token = foo');
  }));

  tally(await test('isSecretName: the names that count', () => {
    for (const n of ['api-key', 'apiKey', 'X_AUTH_TOKEN', 'client_secret', 'Authorization', 'oauth', 'oauthOrigin', 'PGPASSWORD', 'DB_PASS', 'dbPass', 'pass',
      'passphrase', 'AUTHOR_TOKEN']) assert.strictEqual(redact.isSecretName(n), true, n);
  }));

  tally(await test('isSecretName: the names that do not', () => {
    for (const n of ['author', 'authors', 'authority', 'Co-Authored-By', 'includeCoAuthoredBy', 'keywords', 'keyboard', 'keybindings', 'bypass', 'passed',
      'PASSED', 'compass', 'port', 'model']) assert.strictEqual(redact.isSecretName(n), false, n);
  }));

  for (const pre of ['sk-', 'ghp_', 'gho_', 'ghs_', 'ghu_', 'ghr_', 'github_pat_', 'glpat-', 'xoxb-', 'xoxp-', 'AKIA', 'ASIA']) {
    tally(await test(`scrubSecretText: a bare ${pre} token is redacted from 10 characters up`, () => {
      assert.strictEqual(redact.scrubSecretText(`echo ${pre}abcde12345`), 'echo [redacted]');
      assert.strictEqual(redact.scrubSecretText(`echo ${pre}abcde1234`), `echo ${pre}abcde1234`);
    }));
  }

  tally(await test('scrubSecretText: a short Basic credential is redacted', () => {
    assert.strictEqual(redact.scrubSecretText('Basic dXNlcg'), 'Basic [redacted]');
  }));

  for (const unit of ['-', 'k="', 'key="', 'key: [', 'key: ["', 'key: [{', 'key=[}', 'key={', 'key: [a\n', 'key=[//key ', '"key": [a ', 'const key = [a ', 'key: key="', 'key: {a: ', 'key=`a`', "key: 'key='", 'key="key: ', 'key: [{a: ', 'key:\n"key": ', 'key="a\\"',
    'key:\n', 'key: a ', "key='key=\"", 'key="\\"', 'key="""', '-----BEGIN ', '--key ', '\\', 'password=', 'a://b)', '<a://b', 'a://b)@', 'a://b:c)', '(a://b<', '`a://b)@', 'a://b?c"key="', 'a://b)key="@', 'a://b/%3D%FF)']) {
    tally(await test(`scrubber stays linear on 256 KB of ${JSON.stringify(unit)} (#851)`, () => {
      const text = unit.repeat(Math.ceil(256 * 1024 / unit.length));
      const t0 = Date.now();
      redact.scrubSecretText(text);
      redact.cutOpenSecretQuote(text);
      const ms = Date.now() - t0;
      assert.ok(ms < 1000, `${ms} ms`);
    }));
  }

  // One opener and then a run without it: a search that runs on to the next name, bracket or quote is far from it here, where a repeated opener is near.
  for (const [prefix, unit] of [['const key = [', '. '], ['const keys = [\n', '#\n'], ['api_keys = [\n', '#\n'], ['const key = [', 'é '], ['const key = [', '.,'],
    ['key: ["', '. '], ['--key ', '. '], ['const keys = [\n# ', '. '], ['-----BEGIN PRIVATE KEY-----', '. '], ['', 'key:[{'], ['', 'key=`'],
    // One URL of many segments, and one with a long run of closing characters behind it.
    ['a://b', '/x'], ['a://b/x?a=1)', ')x'], ['a://b/x?a=1', ')'], ['a://b/', '%3D%FF'], ['a://b)', 'key="@'], ['a://b?c)', 'key="v"'],
    // Every line of a list holds an escaped quote, so no quote ahead ever closes: the search for one must not start again on each line.
    ['key: [', 'a\\"\n'], ['"key": [', 'a\\"\n'], ['key: [', "a\\'\n"], ['tokens: [', 'a\\"\n']] as const) {
    tally(await test(`scrubber stays linear on ${JSON.stringify(prefix)} and 256 KB of ${JSON.stringify(unit)} (#851)`, () => {
      const text = prefix + unit.repeat(Math.ceil(256 * 1024 / unit.length));
      const t0 = Date.now();
      redact.scrubSecretText(text);
      redact.cutOpenSecretQuote(text);
      const ms = Date.now() - t0;
      assert.ok(ms < 1000, `${ms} ms`);
    }));
  }

  // The search for the outer `"` is kept, and the inner quote's search starts inside it: kept for any quote, an escaped `\"` or a `'` would be closed at the
  // outer `"` and take the text before it into the value.
  tally(await test('scrubSecretText: a kept search for one kind of quote never answers another kind (#851)', () => {
    assert.strictEqual(redact.scrubSecretText('key=X=" token=\\"abc\\" x" z'), 'key=[redacted]" token=\\"[redacted]\\" x" z');
    assert.strictEqual(redact.scrubSecretText(`key=X=" token='abc' more" z`), `key=[redacted]" token='[redacted]' more" z`);
  }));

  tally(await test('scrubSecretText: an unspaced != or !== compares, the same as the spaced form (#851)', () => {
    for (const s of ['if(token!=null) x', 'if(token!==null) x', 'if (token != null) x', 'if (token !== null) x']) assert.strictEqual(redact.scrubSecretText(s), s);
    assert.strictEqual(redact.scrubSecretText('if(token!=="abc")'), 'if(token!=="[redacted]")');
    assert.strictEqual(redact.scrubSecretText('token?: "abc"'), 'token?: "[redacted]"');
    assert.strictEqual(redact.scrubSecretText('token?=abc'), 'token?=[redacted]');
  }));

  tally(await test('scrubber stays linear on a secret name followed by 256 KB of spaces (#851)', () => {
    const text = 'key' + ' '.repeat(256 * 1024);
    const t0 = Date.now();
    redact.scrubSecretText(text);
    redact.cutOpenSecretQuote(text);
    assert.ok(Date.now() - t0 < 1000);
  }));

  tally(await test('redactSettings: a value under a secret-named key goes, the keys stay (#851)', () => {
    assert.deepStrictEqual(redact.redactSettings({ options: { password: 'hunter2', pin_password: 1234, tokens: ['hunter2'] } }),
      { options: { password: '[redacted]', pin_password: '[redacted]', tokens: ['[redacted]'] } });
    assert.deepStrictEqual(redact.redactSettings({ auth: { user: 'hunter2', pin: 1, on: true, deep: { note: 'plain' } } }),
      { auth: { user: '[redacted]', pin: '[redacted]', on: true, deep: { note: 'plain' } } });
  }));

  tally(await test('redactSettings: below the direct values of a secret-named key, each key decides for itself (#851, a known gap)', () => {
    const kept = { credentials: { github: { value: 'hunter2', n: 1234 } }, tokens: [{ value: 'abc123' }] };
    assert.deepStrictEqual(redact.redactSettings(kept), kept);
    assert.deepStrictEqual(redact.redactSettings({ credentials: { github: { password: 'hunter2', note: 'TOKEN=hunter2' } }, tokens: [{ token: 'abc123' }, ['v']] }),
      { credentials: { github: { password: '[redacted]', note: 'TOKEN=[redacted]' } }, tokens: [{ token: '[redacted]' }, ['[redacted]']] });
  }));

  tally(await test('redactSettings: author, keywords and empty or boolean values come back equal (#851 mirror)', () => {
    for (const v of [
      { author: 'Jane', keywords: ['a'], includeCoAuthoredBy: true },
      { password: '', token: null, useAuth: false },
      { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } }
    ]) assert.deepStrictEqual(redact.redactSettings(v), v);
  }));

  tally(await test('normalizeMcpServers: a secret in `command` is scrubbed in the row (#851)', () => {
    const [row] = mgmt.normalizeMcpServers({ s: { command: 'TOKEN=hunter2 npx x' } }, 'user', '/d', new Set());
    assert.strictEqual(row.command, 'TOKEN=[redacted] npx x');
  }));

  tally(await test('rows: a secret in a skill, agent, command or plugin description is scrubbed (#851)', async () => {
    const home = makeHome();
    const md = '---\nname: n\ndescription: run with API_KEY=hunter2 set\n---\n';
    put(home, '.claude/skills/s/SKILL.md', md);
    put(home, '.claude/agents/a.md', md);
    const installPath = putPlugin(home, 'plug@mkt', { pluginJson: { name: 'plug', description: 'run with API_KEY=hunter2 set' } });
    put(installPath, 'commands/go.toml', 'description = "run with API_KEY=hunter2 set"');
    const scope = await mgmt.readGlobalScope(home);
    const want = 'run with API_KEY=[redacted] set';
    assert.strictEqual(scope.skills.find(s => s.source === 'user')!.description, want);
    assert.strictEqual(scope.agents.find(a => a.source === 'user')!.description, want);
    assert.strictEqual(scope.commands.find(c => c.name === 'go')!.description, want);
    assert.strictEqual(scope.plugins[0].description, want);
  }));

  tally(await test("a skill's config.json with a quoted password key is served without its value (#851)", async () => {
    const home = makeHome();
    put(home, '.claude/skills/s/SKILL.md', SKILL_MD);
    const p = put(home, '.claude/skills/s/config.json', '{\n  "password": "hunter2",\n  "port": 1\n}\n');
    const file = await mgmt.readServableFile(p, await servableFor(makeProject(), home));
    assert.strictEqual(file!.content, '{\n  "password": "[redacted]",\n  "port": 1\n}\n');
  }));

  for (const open of ["DB_PASSWORD='correct horse", '"password": "correct horse', 'DB_PASSWORD="correct \\"horse', '"tokens": ["a", "correct horse', '--password "correct horse', '--secret DB_PASSWORD="correct horse']) {
    tally(await test(`cap cut inside ${open} … leaves no part of the value (#851)`, async () => {
      const lead = 'a\n'.repeat(80);
      // The value runs on over a line break, so only the cut, never the end of its first line, can stop it.
      const p = put(makeHome(), '.claude/skills/s/env.sh', `${lead}${open}\nhorse battery staple${open.includes("'") ? "'" : '"'}\nmore\n`);
      const r = await mgmt.readServableFile(p, new Set([p]), lead.length + open.length + 8);
      assert.strictEqual(r!.truncated, true);
      for (const gone of ['correct', 'horse']) assert.ok(!r!.content.includes(gone), r!.content.slice(-40));
    }));
  }

  tally(await test('cap cut: a stray apostrophe before the open value does not hide it (#851)', () => {
    // Read left to right, the apostrophe of 'tis pairs with the opening quote of the password, which leaves the password outside any quotes.
    assert.strictEqual(redact.cutOpenSecretQuote("session: 'tis\nDB_PASSWORD='correct horse "), "session: 'tis\n");
  }));

  tally(await test('cap cut inside a single-quoted value of a non-secret name keeps the text (#851 mirror)', async () => {
    const lead = 'a\n'.repeat(80);
    const p = put(makeHome(), '.claude/skills/s/env.sh', `${lead}MSG='correct horse battery staple'\nmore\n`);
    const r = await mgmt.readServableFile(p, new Set([p]), lead.length + 22);
    assert.ok(r!.content.endsWith("MSG='correct horse "), JSON.stringify(r!.content.slice(-40)));
  }));

  /* ------------------------------------------------- servable-set memo (#540) */

  /** A home with one skill and one recent project: the fixture every memo case starts from. */
  function memoFixture() {
    const NOW = Date.parse('2026-07-12T12:00:00Z');
    const home = makeHome();
    const skill = put(home, '.claude/skills/s/SKILL.md', SKILL_MD);
    const proj = makeProject();
    const root = makeProjectsRoot([{ dirName: '-p', id: 'p1', cwd: proj, mtimeMs: NOW - 1000 }]);
    return { NOW, home, skill, proj, root, config: { lookbackHours: 24 }, options: { root, now: NOW, homeDir: home } };
  }

  tally(await test('servablePathsFor: a member path within the TTL is answered from the same Set (#540)', async () => {
    mgmt.resetServablePathsMemo();
    const { NOW, skill, config, options } = memoFixture();
    const first = await mgmt.servablePathsFor(skill, config, options, NOW);
    assert.ok(first.has(skill));
    assert.strictEqual(await mgmt.servablePathsFor(skill, config, options, NOW + mgmt.SERVABLE_TTL_MS - 1), first);
  }));

  tally(await test('servablePathsFor: a path missing from the cached set rebuilds it, so a new file is never a stale 403 (#540)', async () => {
    mgmt.resetServablePathsMemo();
    const { NOW, home, skill, config, options } = memoFixture();
    const first = await mgmt.servablePathsFor(skill, config, options, NOW);
    const added = put(home, '.claude/skills/s/reference.md', '# more\n');
    assert.ok(!first.has(added));
    const second = await mgmt.servablePathsFor(added, config, options, NOW + 1);
    assert.ok(second.has(added));
    assert.notStrictEqual(second, first);
  }));

  tally(await test('servablePathsFor: a hit within the TTL stays stale; past the TTL it rebuilds (#540)', async () => {
    mgmt.resetServablePathsMemo();
    const { NOW, home, skill, config, options } = memoFixture();
    const first = await mgmt.servablePathsFor(skill, config, options, NOW);
    const added = put(home, '.claude/skills/s/reference.md', '# more\n');
    const hit = await mgmt.servablePathsFor(skill, config, options, NOW + 1);
    assert.strictEqual(hit, first);
    assert.ok(!hit.has(added));
    const expired = await mgmt.servablePathsFor(skill, config, options, NOW + mgmt.SERVABLE_TTL_MS);
    assert.notStrictEqual(expired, first);
    assert.ok(expired.has(added));
  }));

  tally(await test('servablePathsFor: a new recent project or another home is a new key, even within the TTL (#540)', async () => {
    mgmt.resetServablePathsMemo();
    const { NOW, skill, config, root, options } = memoFixture();
    const first = await mgmt.servablePathsFor(skill, config, options, NOW);
    const proj2 = makeProject();
    const projSkill = put(proj2, '.claude/skills/t/SKILL.md', SKILL_MD);
    // The same transcript shape makeProjectsRoot writes, in a second dir of the SAME root, pointing at proj2.
    const lines = fs.readFileSync(path.join(root, '-p', 'p1.jsonl'), 'utf8').split('\n').map(l => {
      const rec = JSON.parse(l) as { cwd?: string };
      if (rec.cwd) rec.cwd = proj2;
      return JSON.stringify(rec);
    });
    const q1 = put(root, '-q/q1.jsonl', lines.join('\n'));
    fs.utimesSync(q1, (NOW - 500) / 1000, (NOW - 500) / 1000);
    // Asked for an OLD member: only the key change, never the miss rule, can make this rebuild.
    const roster = await mgmt.servablePathsFor(skill, config, options, NOW + 1);
    assert.notStrictEqual(roster, first);
    assert.ok(roster.has(projSkill));
    const otherHome = makeHome();
    const otherSkill = put(otherHome, '.claude/skills/o/SKILL.md', SKILL_MD);
    const moved = await mgmt.servablePathsFor(skill, config, { ...options, homeDir: otherHome }, NOW + 2);
    assert.ok(moved.has(otherSkill) && !moved.has(skill));
  }));

  tally(await test('servablePathsFor: planted secrets stay out after a miss rebuild, and readServableFile still refuses them (#540)', async () => {
    mgmt.resetServablePathsMemo();
    const { NOW, home, proj, skill, config, options } = memoFixture();
    await mgmt.servablePathsFor(skill, config, options, NOW);
    const creds = put(home, '.claude/.credentials.json', '{"secret":true}');
    const envFile = put(proj, '.env', 'API_KEY=hush');
    for (const secret of [creds, envFile]) {
      const set = await mgmt.servablePathsFor(secret, config, options, NOW + 1);
      assert.ok(!set.has(secret));
      assert.strictEqual(await mgmt.readServableFile(secret, set), null);
    }
  }));

  tally(await test('servablePathsFor: concurrent cold calls share one build (#540)', async () => {
    mgmt.resetServablePathsMemo();
    const { NOW, skill, config, options } = memoFixture();
    const [a, b] = await Promise.all([
      mgmt.servablePathsFor(skill, config, options, NOW),
      mgmt.servablePathsFor(skill, config, options, NOW)
    ]);
    assert.strictEqual(a, b);
  }));

  /* ------------------------------------------------ warmProjectCwds (#619) */

  /** Three project dirs, two transcripts each, every transcript carrying a cwd; all inside a 24 h lookback at `NOW`. */
  const warmFixture = () => {
    const NOW = Date.parse('2026-11-28T12:00:00Z');
    const HOUR = 3600_000;
    const projs = [makeProject(), makeProject(), makeProject()];
    const specs = projs.flatMap((proj, i) => [
      { dirName: `-w${i}`, id: `w${i}-old`, cwd: proj, mtimeMs: NOW - (i + 4) * HOUR },
      { dirName: `-w${i}`, id: `w${i}-new`, cwd: proj, mtimeMs: NOW - (i + 1) * HOUR }
    ]);
    return { NOW, projs, specs, root: makeProjectsRoot(specs) };
  };

  tally(await test('warmProjectCwds fills the cwd cache for each dir\'s newest transcript', async () => {
    mgmt.resetProjectCwdsCache();
    const { NOW, projs, specs, root } = warmFixture();
    await mgmt.warmProjectCwds({ root });
    // Rewrite dir -w1's newest transcript to name another cwd of the same byte length, at the same mtime: only a cached parse still says projs[1].
    const other = makeProject();
    assert.strictEqual(other.length, projs[1].length);
    const file = path.join(root, '-w1', 'w1-new.jsonl');
    const before = fs.statSync(file);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split(projs[1]).join(other));
    const spec = specs.find(s => s.id === 'w1-new')!;
    fs.utimesSync(file, spec.mtimeMs / 1000, spec.mtimeMs / 1000);
    assert.strictEqual(fs.statSync(file).size, before.size);
    const paths = mgmt.listRecentProjects({ lookbackHours: 24 }, { root, now: NOW }).map(r => r.path);
    assert.deepStrictEqual(paths, projs);
  }));

  tally(await test('warmProjectCwds yields to the event loop between dirs', async () => {
    mgmt.resetProjectCwdsCache();
    resetListingCache();
    const mtimeMs = Date.parse('2026-11-28T12:00:00Z');
    const root = makeProjectsRoot(Array.from({ length: 12 }, (_, i) => ({ dirName: `-y${i}`, id: `y${i}`, cwd: makeProject(), mtimeMs: mtimeMs - i * 1000 })));
    await mgmt.warmProjectCwds({ root });
    // Every cwd is cached now, so the second pass opens no transcript and its yields are its only waits.
    const turns = await turnsDuring(() => mgmt.warmProjectCwds({ root }));
    assert.ok(turns >= 12, `12 dirs took ${turns} turns`);
  }));

  tally(await test('two warmProjectCwds calls while one runs return the same promise', async () => {
    mgmt.resetProjectCwdsCache();
    const { root } = warmFixture();
    const a = mgmt.warmProjectCwds({ root });
    const b = mgmt.warmProjectCwds({ root });
    assert.strictEqual(a, b);
    await a;
  }));

  tally(await test('warmProjectCwds on an absent root resolves without throwing and leaves the cwd readers empty', async () => {
    mgmt.resetProjectCwdsCache();
    const NOW = Date.parse('2026-11-28T12:00:00Z');
    const root = path.join(os.tmpdir(), 'cad-mroot-absent-' + Date.now());
    const first = mgmt.warmProjectCwds({ root });
    await first;
    await mgmt.projectCwdsReady();
    assert.deepStrictEqual(mgmt.listRecentProjects({ lookbackHours: 24 }, { root, now: NOW }), []);
    // The mirror of 'two calls while one runs return the same promise': once the warm settles it clears itself, so the next call starts a new pass.
    const second = mgmt.warmProjectCwds({ root });
    assert.notStrictEqual(second, first, 'a settled warm was handed out again instead of starting a new pass');
    await second;
  }));

  /* ------------------------------------------------ #854: a project keeps its name when its newest transcript has none */

  /** What `fn` opened under `root`, by file name. */
  const openedUnder = (root: string, fn: () => void): string[] => {
    const real = fs.openSync;
    const seen: string[] = [];
    fs.openSync = ((...a: Parameters<typeof fs.openSync>) => {
      if (String(a[0]).startsWith(root)) seen.push(path.basename(String(a[0])));
      return real(...a);
    }) as typeof fs.openSync;
    try { fn(); } finally { fs.openSync = real; }
    return [...new Set(seen)].sort();
  };
  const NAMELESS_NOW = Date.parse('2026-12-01T12:00:00Z');
  const hoursAgo = (h: number) => NAMELESS_NOW - h * 3600_000;

  tally(await test('listRecentProjects: an older transcript names the project when the newest has no cwd', async () => {
    const proj = makeProject();
    for (const olderHours of [2, 24 * 90]) {
      mgmt.resetProjectCwdsCache();
      const root = makeProjectsRoot([
        { dirName: '-n', id: 'new', cwd: null, mtimeMs: hoursAgo(1) },
        { dirName: '-n', id: 'old', cwd: proj, mtimeMs: hoursAgo(olderHours) }
      ]);
      const refs = mgmt.listRecentProjects({ lookbackHours: 24 }, { root, now: NAMELESS_NOW });
      assert.deepStrictEqual(refs.map(r => [r.dirName, r.path, r.lastActiveMs]), [['-n', proj, hoursAgo(1)]], `older by ${olderHours} h`);
      const archived = mgmt.listRecentProjects({ lookbackHours: 24 }, { root, now: NAMELESS_NOW, archivedIds: new Set(['old']) });
      assert.deepStrictEqual(archived, refs, 'an archived transcript still names its folder');
    }
  }));

  tally(await test('listRecentProjects: the folder\'s transcripts are tried newest first, and only until one names a cwd', async () => {
    mgmt.resetProjectCwdsCache();
    const [a, b] = [makeProject(), makeProject()];
    const root = makeProjectsRoot([
      { dirName: '-n', id: 't4', cwd: b, mtimeMs: hoursAgo(4) },
      { dirName: '-n', id: 't1', cwd: null, mtimeMs: hoursAgo(1) },
      { dirName: '-n', id: 't3', cwd: a, mtimeMs: hoursAgo(3) },
      { dirName: '-n', id: 't2', cwd: null, mtimeMs: hoursAgo(2) }
    ]);
    let paths: string[] = [];
    const opened = openedUnder(root, () => { paths = mgmt.listRecentProjects({ lookbackHours: 24 }, { root, now: NAMELESS_NOW }).map(r => r.path); });
    assert.deepStrictEqual(paths, [a]);
    assert.deepStrictEqual(opened, ['t1.jsonl', 't2.jsonl', 't3.jsonl']);
  }));

  tally(await test('listRecentProjects: a folder no transcript names is not listed, after at most 10 files', async () => {
    mgmt.resetProjectCwdsCache();
    const root = makeProjectsRoot(Array.from({ length: 14 }, (_, i) => ({ dirName: '-n', id: `t${i}`, cwd: null, mtimeMs: hoursAgo(1 + i / 10) })));
    let refs: unknown[] = [null];
    const opened = openedUnder(root, () => { refs = mgmt.listRecentProjects({ lookbackHours: 24 }, { root, now: NAMELESS_NOW }); });
    assert.deepStrictEqual(refs, []);
    assert.strictEqual(opened.length, 10);
    assert.strictEqual(mgmt.listPinRows({ lookbackHours: 24 }, ['-n'], { root, now: NAMELESS_NOW })[0]!.path, null);
  }));

  tally(await test('warmProjectCwds walks a nameless folder too: the first listRecentProjects after it opens no file', async () => {
    mgmt.resetProjectCwdsCache();
    resetListingCache();
    const proj = makeProject();
    const root = makeProjectsRoot([
      { dirName: '-n', id: 'new', cwd: null, mtimeMs: hoursAgo(1) },
      { dirName: '-n', id: 'old', cwd: proj, mtimeMs: hoursAgo(50) },
      { dirName: '-none', id: 'z1', cwd: null, mtimeMs: hoursAgo(1) },
      { dirName: '-none', id: 'z2', cwd: null, mtimeMs: hoursAgo(2) }
    ]);
    await mgmt.warmProjectCwds({ root });
    let paths: string[] = [];
    const opened = openedUnder(root, () => { paths = mgmt.listRecentProjects({ lookbackHours: 24 }, { root, now: NAMELESS_NOW }).map(r => r.path); });
    assert.deepStrictEqual([paths, opened], [[proj], []]);
    resetListingCache();
  }));

  console.log(`\nmanagement: ${p} passed, ${f} failed`);
  return f;
}

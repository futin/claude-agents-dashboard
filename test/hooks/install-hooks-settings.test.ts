/**
 * The `settings.json` merge of `scripts/install-hooks.sh` — `add_entry`, `drop_entry`, `entry_present`, `has_entry` and `write_settings` (backlog #507, #508).
 *
 * The bug that started it: the script runs under `set -u` only, so a failed jq never stopped it. A trailing comma made every row take the add path,
 * `add_entry`'s jq exited 5 with no stdout, `current` became "", and the write guard (`jq empty`, which accepts empty input) let it through — settings.json
 * was replaced by a newline, every user key gone, and each re-run wrote the newline again. So this file drives the real script WITHOUT `--dry-run`, against
 * a throwaway `CLAUDE_CONFIG_DIR` and `HOME`, and asserts on the bytes left on disk:
 *
 *   - a file that is not exactly one JSON object is refused up front, byte-identical afterwards, no backup, no links — in every mode;
 *   - a valid object jq cannot merge our rows into is refused per row (install and `--uninstall`), never written, links untouched;
 *   - a valid file installs, and with our ten entries taken back out it is the user's file again, key order included — install, re-install and
 *     `--uninstall` alike, foreign hooks sharing a matcher group with ours kept in that group;
 *   - a symlinked `settings.json` (a dotfiles setup) is written through, the link kept, and a link that resolves to no file is refused up front;
 *   - `--dry-run` writes nothing, `--force` is what replaces a real file on a link path, and the default `~/.claude` keeps the literal `$HOME` commands;
 *   - `--uninstall` decides once per hook whether it is this checkout's, and the link and its entries go or stay together (#868); a bare `--` is skipped.
 */

import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { failMissingTools, missingTools } from '../hook-tools.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The installed link names — `LINKS` in the script. */
const LINK_NAMES = ['ask-remote.sh', 'plan-remote.sh', 'permission-notify.sh', 'stop-notify.sh', 'remote-decision.sh', 'kill-guard.sh', 'stop-failure.sh',
  'merged-offer.sh'];

interface Scratch {
  repo: string;
  claude: string;
  settings: string;
  cleanup(): void;
}

function makeScratch(): Scratch {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-installer-settings-'));
  const repo = path.join(dir, 'repo');
  const claude = path.join(dir, 'claude');
  // `scripts/` is copied, not linked: the script finds its root with `cd "$(dirname "$0")/.."`, which a symlinked dir would send to the real checkout.
  fs.cpSync(path.join(REPO, 'scripts'), path.join(repo, 'scripts'), { recursive: true });
  for (const entry of ['node_modules', 'server', 'shared', 'package.json']) {
    fs.symlinkSync(path.join(REPO, entry), path.join(repo, entry));
  }
  fs.mkdirSync(claude, { recursive: true });
  return { repo, claude, settings: path.join(claude, 'settings.json'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

interface Result {
  status: number | null;
  out: string;
}

function runScript(s: Scratch, env: Record<string, string | undefined>, flags: string[]): Result {
  delete env.ANSWER_TOKEN;
  const r = spawnSync('bash', [path.join(s.repo, 'scripts', 'install-hooks.sh'), ...flags], { encoding: 'utf8', env: env as NodeJS.ProcessEnv });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function install(s: Scratch, ...flags: string[]): Result {
  return runScript(s, { ...process.env, CLAUDE_CONFIG_DIR: s.claude, HOME: path.join(s.repo, '..') }, flags);
}

/** The default layout: no `CLAUDE_CONFIG_DIR`, so the script installs into `$HOME/.claude`. */
function installAtHome(s: Scratch, home: string): Result {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete env.CLAUDE_CONFIG_DIR;
  return runScript(s, env, []);
}

/** A second checkout beside the scratch's own, sharing its Claude folder. */
function secondCheckout(s: Scratch): Scratch {
  const repo = path.join(s.repo, '..', 'repo-b');
  fs.cpSync(path.join(REPO, 'scripts'), path.join(repo, 'scripts'), { recursive: true });
  return { ...s, repo };
}

interface Hook { type?: string; command: string; timeout?: number }
interface Group { matcher?: string; hooks: Hook[] }
interface Settings { hooks?: Record<string, Group[]>; [key: string]: unknown }

const read = (s: Scratch): Settings => JSON.parse(fs.readFileSync(s.settings, 'utf8')) as Settings;
const write = (s: Scratch, settings: Settings): void => fs.writeFileSync(s.settings, JSON.stringify(settings, null, 2) + '\n');

/** The command `entry_cmd` registers for `name` under a custom `CLAUDE_CONFIG_DIR` — the spelled-out path, not the literal `$HOME`. */
const ourCmd = (s: Scratch, name: string): string => `bash "${path.join(s.claude, 'hooks', name)}"`;

/** `ENTRIES` in the script: event, matcher, installed name. */
const ENTRY_ROWS: [string, string, string][] = [
  ['PreToolUse', 'AskUserQuestion', 'ask-remote.sh'],
  ['PreToolUse', 'Bash', 'kill-guard.sh'],
  ['PermissionRequest', 'ExitPlanMode', 'plan-remote.sh'],
  ['PermissionRequest', '', 'permission-notify.sh'],
  ['Notification', '', 'permission-notify.sh'],
  ['Stop', '', 'stop-notify.sh'],
  ['StopFailure', '', 'stop-failure.sh'],
  ['UserPromptSubmit', '', 'remote-decision.sh'],
  ['UserPromptSubmit', '', 'merged-offer.sh'],
  ['SessionStart', 'compact|resume|clear', 'remote-decision.sh'],
];
const expectedRows = (s: Scratch): string[] => ENTRY_ROWS.map(([ev, m, name]) => `${ev}|${m}|${ourCmd(s, name)}`).sort();

/** Every registration of one of our commands as `event|matcher|command`, sorted — a duplicate shows up as a repeated row. */
function ourRows(s: Scratch, settings: Settings): string[] {
  const mine = new Set(LINK_NAMES.map(n => ourCmd(s, n)));
  return Object.entries(settings.hooks ?? {})
    .flatMap(([ev, groups]) => groups.flatMap(g => g.hooks.filter(h => mine.has(h.command)).map(h => `${ev}|${g.matcher ?? ''}|${h.command}`)))
    .sort();
}

/** `settings` with our commands taken out, and the groups and events that leaves empty — what an install should be the exact inverse of. */
function withoutOurs(s: Scratch, settings: Settings): Settings {
  const mine = new Set(LINK_NAMES.map(n => ourCmd(s, n)));
  const copy = structuredClone(settings);
  for (const [ev, groups] of Object.entries(copy.hooks ?? {})) {
    const kept = groups.map(g => ({ ...g, hooks: g.hooks.filter(h => !mine.has(h.command)) })).filter(g => g.hooks.length > 0);
    if (kept.length > 0) copy.hooks![ev] = kept; else delete copy.hooks![ev];
  }
  return copy;
}

/**
 * A user's own settings.json: keys we never touch, a hook of theirs in the very groups ours join (`PreToolUse` `Bash`, the matcher-less `Stop`), one in
 * a `PreToolUse` group we never write, and one under an event we never register.
 */
const FOREIGN: Settings = {
  model: 'opus',
  env: { FOO: '1' },
  hooks: {
    PreToolUse: [
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-bash-guard', timeout: 3 }] },
      { matcher: 'Edit', hooks: [{ type: 'command', command: 'my-edit' }] },
    ],
    Stop: [{ hooks: [{ type: 'command', command: 'my-stop' }] }],
    PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'my-post' }] }],
  },
  statusLine: { type: 'command', command: 'my-status' },
};

const backups = (s: Scratch): string[] => fs.readdirSync(s.claude).filter(n => n.startsWith('settings.json.bak.'));
const links = (s: Scratch): string[] => {
  const dir = path.join(s.claude, 'hooks');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => fs.lstatSync(path.join(dir, n)).isSymbolicLink()) : [];
};
/** Install from `s` into a user's own file, and drop the backup that made, so that any backup found later is the uninstall's. */
function installed(s: Scratch): void {
  write(s, FOREIGN);
  const r = install(s);
  assert.strictEqual(r.status, 0, r.out);
  assert.strictEqual(links(s).length, LINK_NAMES.length);
  for (const b of backups(s)) fs.rmSync(path.join(s.claude, b));
}
/** Every entry and link of `names` is there, complete, and no other of ours is. */
function assertOnlyHooks(s: Scratch, names: string[]): void {
  assert.deepStrictEqual(ourRows(s, read(s)), expectedRows(s).filter(row => names.some(n => row.endsWith(`|${ourCmd(s, n)}`))));
  assert.strictEqual(JSON.stringify(withoutOurs(s, read(s))), JSON.stringify(FOREIGN));
  assert.deepStrictEqual(fs.readdirSync(path.join(s.claude, 'hooks')).filter(n => LINK_NAMES.includes(n)).sort(), [...names].sort());
}
const planLines = (out: string): string[] => out.match(/^ {2}(?:remove|kept|absent) .*$/gm) ?? [];
const commands = (settings: unknown): string[] =>
  Object.values((settings as { hooks?: Record<string, { hooks: { command: string }[] }[]> }).hooks ?? {})
    .flatMap(groups => groups.flatMap(g => g.hooks.map(h => h.command)));

/**
 * Run the script on `body` and assert the refusal: non-zero exit, a REFUSED line, the file byte-identical, no backup written, and the hooks/ links exactly
 * as they were — a refusal that lands after the symlinks leaves an install half-done (links with no entries, or entries pointing at removed links).
 */
function assertRefused(s: Scratch, body: string, flags: string[] = []): Result {
  fs.writeFileSync(s.settings, body);
  const before = links(s).sort();
  const r = install(s, ...flags);
  assert.notStrictEqual(r.status, 0, `expected a non-zero exit, got 0:\n${r.out}`);
  assert.match(r.out, /REFUSED/, `expected a REFUSED line:\n${r.out}`);
  assert.strictEqual(fs.readFileSync(s.settings, 'utf8'), body, 'settings.json must be left byte-identical');
  assert.deepStrictEqual(backups(s), [], 'a refused run writes no backup');
  assert.deepStrictEqual(links(s).sort(), before, 'the refusal comes before the symlinks: no link made or removed');
  return r;
}

/**
 * A dotfiles setup: `settings.json` is a relative link to `../dotfiles/settings.json`, which holds `body` — or does not exist, when `body` is undefined.
 * Returns the link's target path.
 */
function linkSettings(s: Scratch, body?: string): string {
  const dotfiles = path.join(s.claude, '..', 'dotfiles');
  fs.mkdirSync(dotfiles);
  const target = path.join(dotfiles, 'settings.json');
  if (body !== undefined) fs.writeFileSync(target, body);
  fs.symlinkSync(LINK_TEXT, s.settings);
  return target;
}
const LINK_TEXT = '../dotfiles/settings.json';

/** `settings.json` is still the link `linkSettings` made, and nothing was left beside its target. */
function assertLinkKept(s: Scratch, target: string): void {
  assert.ok(fs.lstatSync(s.settings).isSymbolicLink(), 'settings.json must still be a symlink');
  assert.strictEqual(fs.readlinkSync(s.settings), LINK_TEXT);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(target)), ['settings.json'], 'no temp file or backup beside the target');
}

/** A link that resolves to no file: refused in every mode before the hooks/ dir is made, the link as it was. */
function assertLinkRefused(s: Scratch, linkText: string, named: string): void {
  for (const flags of [[], ['--uninstall'], ['--dry-run']]) {
    const r = install(s, ...flags);
    assert.notStrictEqual(r.status, 0, `expected a non-zero exit for [${flags.join(' ')}], got 0:\n${r.out}`);
    assert.match(r.out, /REFUSED/);
    assert.ok(r.out.includes(s.settings) && r.out.includes(named), `the refusal names the link and ${named}:\n${r.out}`);
    assert.strictEqual(fs.readlinkSync(s.settings), linkText);
    assert.deepStrictEqual(fs.readdirSync(s.claude), ['settings.json'], 'no hooks/ dir, no backup, no temp file');
  }
}

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== install-hooks.sh: the settings.json merge — refusals, install, re-install, --uninstall, --dry-run, --force ===\n');

  const missing = missingTools(['jq']);
  if (missing.length > 0) return failMissingTools(missing, 'install-hooks.sh exits before the merge without it');

  let p = 0, f = 0;
  const fresh = (fn: (s: Scratch) => void) => () => { const s = makeScratch(); try { fn(s); } finally { s.cleanup(); } };

  if (test('a trailing comma (a hand edit) is refused and the file left byte-identical', fresh(s => {
    assertRefused(s, '{\n  "model": "opus",\n  "permissions": {"allow": []},\n}\n');
  }))) p++; else f++;

  if (test('a re-run on a refused file refuses again, never degrading it', fresh(s => {
    const body = '{"model": "opus",}';
    assertRefused(s, body);
    assertRefused(s, body);
  }))) p++; else f++;

  if (test('a whitespace-only file (what the old bug left behind) is refused, not read as {}', fresh(s => {
    assertRefused(s, '\n');
  }))) p++; else f++;

  if (test('valid JSON that is not an object is refused', fresh(s => {
    assertRefused(s, '[]\n');
    assertRefused(s, '"settings"\n');
  }))) p++; else f++;

  if (test('two concatenated objects (a snippet pasted after the original) are refused, not read as the last one', fresh(s => {
    assertRefused(s, '{"model": "opus"}\n{"hooks": {}}\n');
  }))) p++; else f++;

  if (test('--uninstall and --dry-run refuse a malformed file too', fresh(s => {
    assertRefused(s, '{"model": "opus",}', ['--uninstall']);
    assertRefused(s, '{"model": "opus",}', ['--dry-run']);
  }))) p++; else f++;

  if (test('an object whose hooks block jq cannot merge into is refused per row, not written empty', fresh(s => {
    assertRefused(s, '{"model": "opus", "hooks": {"Stop": "oops"}}\n');
  }))) p++; else f++;

  if (test('--uninstall refuses a hooks block jq cannot read, keeping the entries and the links', fresh(s => {
    const ok = install(s);
    assert.strictEqual(ok.status, 0, ok.out);
    assert.strictEqual(links(s).length, LINK_NAMES.length);
    // A string hook under an event we never register: jq errors (exit 5) reading it, which must not pass for "not registered".
    const merged = JSON.parse(fs.readFileSync(s.settings, 'utf8'));
    merged.hooks.Foo = [{ hooks: ['x'] }];
    const body = JSON.stringify(merged, null, 2) + '\n';
    for (const b of backups(s)) fs.rmSync(path.join(s.claude, b));
    assert.strictEqual(links(s).length, LINK_NAMES.length);
    assertRefused(s, body, ['--uninstall']);
  }))) p++; else f++;

  if (test('a valid file keeps every user key and gains all ten entries, with a backup', fresh(s => {
    fs.writeFileSync(s.settings, JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }] } }));
    const r = install(s);
    assert.strictEqual(r.status, 0, r.out);
    const after = JSON.parse(fs.readFileSync(s.settings, 'utf8'));
    assert.strictEqual(after.model, 'opus');
    assert.deepStrictEqual(after.permissions, { allow: ['Bash(ls)'] });
    const cmds = commands(after);
    assert.ok(cmds.includes('mine'), 'a hook the user registered is kept');
    assert.strictEqual(cmds.length, 11, `ten entries plus the user's own, got:\n${cmds.join('\n')}`);
    assert.strictEqual(backups(s).length, 1);
    assert.strictEqual(links(s).length, LINK_NAMES.length);
    const again = install(s);
    assert.strictEqual(again.status, 0, again.out);
    assert.match(again.out, /no changes needed/, 'a re-run changes nothing');
  }))) p++; else f++;

  if (test('no settings file and a zero-byte one both install from {}', fresh(s => {
    for (const setup of [() => fs.rmSync(s.settings, { force: true }), () => fs.writeFileSync(s.settings, '')]) {
      setup();
      const r = install(s);
      assert.strictEqual(r.status, 0, r.out);
      assert.strictEqual(commands(JSON.parse(fs.readFileSync(s.settings, 'utf8'))).length, 10);
    }
  }))) p++; else f++;

  if (test('install into a user’s file adds each of the ten entries once, and taking them back out leaves their file, key order included', fresh(s => {
    write(s, FOREIGN);
    const r = install(s);
    assert.strictEqual(r.status, 0, r.out);
    const after = read(s);
    assert.deepStrictEqual(ourRows(s, after), expectedRows(s));
    assert.strictEqual(JSON.stringify(withoutOurs(s, after)), JSON.stringify(FOREIGN), 'nothing of the user’s was changed, moved or reordered');
    const group = (ev: string, m?: string) => after.hooks![ev].find(g => g.matcher === m)!.hooks.map(h => h.command);
    assert.deepStrictEqual(group('PreToolUse', 'Bash'), ['my-bash-guard', ourCmd(s, 'kill-guard.sh')], 'kill-guard joins the user’s Bash group, after theirs');
    assert.deepStrictEqual(group('Stop'), ['my-stop', ourCmd(s, 'stop-notify.sh')], 'stop-notify joins the user’s matcher-less Stop group');
  }))) p++; else f++;

  if (test('StopFailure → stop-failure.sh with timeout 10 after install, and gone after --uninstall (#735)', fresh(s => {
    write(s, FOREIGN);
    assert.strictEqual(install(s).status, 0);
    const entry = read(s).hooks!.StopFailure?.flatMap(g => g.hooks).find(h => h.command === ourCmd(s, 'stop-failure.sh'));
    assert.ok(entry, 'a StopFailure entry for stop-failure.sh');
    assert.strictEqual(entry.timeout, 10);
    assert.strictEqual(install(s, '--uninstall').status, 0);
    assert.strictEqual(read(s).hooks?.StopFailure, undefined, 'the whole StopFailure event goes when ours was its only entry');
  }))) p++; else f++;

  if (test('a re-install leaves the file byte-identical — no duplicate, no second backup, a hand-tuned timeout kept', fresh(s => {
    write(s, FOREIGN);
    assert.strictEqual(install(s).status, 0);
    const tuned = read(s);
    tuned.hooks!.Stop[0].hooks.find(h => h.command === ourCmd(s, 'stop-notify.sh'))!.timeout = 900;
    write(s, tuned);
    const before = fs.readFileSync(s.settings, 'utf8');
    const again = install(s);
    assert.strictEqual(again.status, 0, again.out);
    assert.match(again.out, /no changes needed/);
    assert.strictEqual(fs.readFileSync(s.settings, 'utf8'), before);
    assert.strictEqual(backups(s).length, 1, 'only the first install wrote a backup');
    assert.deepStrictEqual(ourRows(s, read(s)), expectedRows(s));
  }))) p++; else f++;

  if (test('a re-install after one entry was removed by hand adds back that one alone — presence is per event, not per command', fresh(s => {
    assert.strictEqual(install(s).status, 0);
    const cut = read(s);
    delete cut.hooks!.Notification;
    write(s, cut);
    const r = install(s);
    assert.strictEqual(r.status, 0, r.out);
    assert.deepStrictEqual(r.out.match(/^ {2}add .*$/gm), ['  add      Notification -> permission-notify.sh (timeout 5s)'], r.out);
    assert.deepStrictEqual(ourRows(s, read(s)), expectedRows(s));
  }))) p++; else f++;

  if (test('--uninstall takes out our entries wherever they were and the links, leaving the user’s file exactly as it was', fresh(s => {
    write(s, FOREIGN);
    assert.strictEqual(install(s).status, 0);
    const hand = read(s);
    // One of ours registered by hand under an event the script never writes: uninstall is command-scoped, so it goes too.
    hand.hooks!.SubagentStop = [{ hooks: [{ type: 'command', command: ourCmd(s, 'stop-notify.sh') }] }];
    write(s, hand);
    const r = install(s, '--uninstall');
    assert.strictEqual(r.status, 0, r.out);
    assert.strictEqual(JSON.stringify(read(s)), JSON.stringify(FOREIGN), 'foreign hooks stay in their own groups, in their own order');
    assert.deepStrictEqual(links(s), []);
  }))) p++; else f++;

  if (test('a bare `--` is skipped: `-- --dry-run`, `-- --uninstall` and `-- --force` do what they do without it, and an unknown option still exits 2', fresh(s => {
    const plain = install(s, '--dry-run');
    const dashed = install(s, '--', '--dry-run');
    assert.strictEqual(dashed.status, 0, dashed.out);
    assert.strictEqual(dashed.out, plain.out);
    assert.deepStrictEqual(fs.readdirSync(s.claude), [], 'nothing written');

    installed(s);
    const real = path.join(s.claude, 'hooks', 'stop-notify.sh');
    fs.rmSync(real);
    fs.writeFileSync(real, '# my copy\n');
    const forced = install(s, '--', '--force');
    assert.strictEqual(forced.status, 0, forced.out);
    assert.strictEqual(fs.readlinkSync(real), path.join(s.repo, 'scripts', 'stop-notify-hook.sh'));

    const un = install(s, '--', '--uninstall');
    assert.strictEqual(un.status, 0, un.out);
    assertOnlyHooks(s, []);

    for (const flags of [['--nope'], ['--', '--nope']]) {
      const bad = install(s, ...flags);
      assert.strictEqual(bad.status, 2);
      assert.match(bad.out, /unknown option: --nope/);
    }
  }))) p++; else f++;

  // The command string is the same for every checkout, so the entries used to go while the links stayed: the other checkout's hooks went silent (#868).
  if (test('--uninstall from a second checkout keeps the first one’s hooks: links and settings.json as they were, no backup, exit 0, --force or not', fresh(s => {
    installed(s);
    const b = secondCheckout(s);
    const body = fs.readFileSync(s.settings, 'utf8');
    for (const flags of [['--uninstall'], ['--uninstall', '--force']]) {
      const r = install(b, ...flags);
      assert.strictEqual(r.status, 0, r.out);
      assert.strictEqual(fs.readFileSync(s.settings, 'utf8'), body);
      assert.deepStrictEqual(backups(s), []);
      assertOnlyHooks(s, LINK_NAMES);
      for (const n of LINK_NAMES) assert.ok(fs.readlinkSync(path.join(s.claude, 'hooks', n)).startsWith(path.join(s.repo, 'scripts')), n);
      const kept = planLines(r.out);
      assert.strictEqual(kept.length, LINK_NAMES.length, `one line per hook:\n${r.out}`);
      for (const line of kept) assert.match(line, /^ {2}kept .*--uninstall/);
      assert.ok(kept.every(line => line.includes(path.join(s.repo, 'scripts'))), `each line names the first checkout's script:\n${r.out}`);
    }
  }))) p++; else f++;

  if (test('--uninstall from a second checkout takes the one hook linked to it, both its entries included, and --dry-run prints the same plan', fresh(s => {
    installed(s);
    const b = secondCheckout(s);
    const link = path.join(s.claude, 'hooks', 'permission-notify.sh');
    fs.rmSync(link);
    fs.symlinkSync(path.join(b.repo, 'scripts', 'permission-notify-hook.sh'), link);
    const body = fs.readFileSync(s.settings, 'utf8');
    const dry = install(b, '--dry-run', '--uninstall');
    assert.strictEqual(dry.status, 0, dry.out);
    assert.strictEqual(fs.readFileSync(s.settings, 'utf8'), body);
    assert.strictEqual(links(s).length, LINK_NAMES.length);
    assert.deepStrictEqual(backups(s), []);

    const r = install(b, '--uninstall');
    assert.strictEqual(r.status, 0, r.out);
    assertOnlyHooks(s, LINK_NAMES.filter(n => n !== 'permission-notify.sh'));
    assert.deepStrictEqual(planLines(dry.out), planLines(r.out));
    assert.strictEqual(planLines(r.out).filter(l => l.startsWith('  remove ')).length, 3, `one link, two entries:\n${r.out}`);
  }))) p++; else f++;

  if (test('--uninstall removes the entries of a hook whose link was deleted by hand', fresh(s => {
    installed(s);
    fs.rmSync(path.join(s.claude, 'hooks', 'remote-decision.sh'));
    const r = install(s, '--uninstall');
    assert.strictEqual(r.status, 0, r.out);
    assertOnlyHooks(s, []);
  }))) p++; else f++;

  if (test('--uninstall clears dangling links and their entries: the checkout they point at was deleted', fresh(s => {
    installed(s);
    const b = secondCheckout(s);
    fs.rmSync(s.repo, { recursive: true });
    const r = install(b, '--uninstall');
    assert.strictEqual(r.status, 0, r.out);
    assertOnlyHooks(s, []);
  }))) p++; else f++;

  if (test('--uninstall keeps a real file on a link path together with its entry, and removes the other seven hooks', fresh(s => {
    installed(s);
    const real = path.join(s.claude, 'hooks', 'stop-notify.sh');
    fs.rmSync(real);
    fs.writeFileSync(real, '# my copy\n');
    const r = install(s, '--uninstall');
    assert.strictEqual(r.status, 0, r.out);
    assertOnlyHooks(s, ['stop-notify.sh']);
    assert.strictEqual(fs.readFileSync(real, 'utf8'), '# my copy\n');
    assert.match(r.out, /kept +stop-notify\.sh.*real file/);
  }))) p++; else f++;

  if (test('--uninstall knows its own scripts under another spelling of the path: installed through a symlinked folder, removed through the real one, and back', fresh(s => {
    const alias = path.join(s.repo, '..', 'alias');
    fs.symlinkSync(s.repo, alias);
    for (const [from, to] of [[alias, s.repo], [s.repo, alias]]) {
      installed({ ...s, repo: from });
      const r = install({ ...s, repo: to }, '--uninstall');
      assert.strictEqual(r.status, 0, r.out);
      assertOnlyHooks(s, []);
    }
  }))) p++; else f++;

  if (test('--dry-run writes nothing — no settings change, no backup, no link — on install and on --uninstall', fresh(s => {
    write(s, FOREIGN);
    const body = fs.readFileSync(s.settings, 'utf8');
    const dry = install(s, '--dry-run');
    assert.strictEqual(dry.status, 0, dry.out);
    assert.match(dry.out, /add +PreToolUse \(Bash\) -> kill-guard\.sh/, 'the plan is still printed');
    assert.strictEqual(fs.readFileSync(s.settings, 'utf8'), body);
    assert.deepStrictEqual(backups(s), []);
    assert.ok(!fs.existsSync(path.join(s.claude, 'hooks')), 'not even the hooks/ dir is made');

    assert.strictEqual(install(s).status, 0);
    const installed = fs.readFileSync(s.settings, 'utf8');
    const kept = backups(s);
    const dryUn = install(s, '--dry-run', '--uninstall');
    assert.strictEqual(dryUn.status, 0, dryUn.out);
    assert.match(dryUn.out, /remove +Stop -> stop-notify\.sh/);
    assert.strictEqual(fs.readFileSync(s.settings, 'utf8'), installed);
    assert.deepStrictEqual(backups(s), kept);
    assert.strictEqual(links(s).length, LINK_NAMES.length);
  }))) p++; else f++;

  if (test('a real file on a link path is kept without --force and replaced with it; a link pointing elsewhere is relinked either way', fresh(s => {
    const hooks = path.join(s.claude, 'hooks');
    fs.mkdirSync(hooks);
    const real = path.join(hooks, 'stop-notify.sh');
    fs.writeFileSync(real, '# my copy\n');
    fs.symlinkSync('/nowhere/kill-guard-hook.sh', path.join(hooks, 'kill-guard.sh'));
    const r = install(s);
    assert.strictEqual(r.status, 0, r.out);
    assert.match(r.out, /SKIPPED +stop-notify\.sh/);
    assert.match(r.out, /relink +kill-guard\.sh/);
    assert.ok(!fs.lstatSync(real).isSymbolicLink());
    assert.strictEqual(fs.readFileSync(real, 'utf8'), '# my copy\n');
    assert.strictEqual(fs.readlinkSync(path.join(hooks, 'kill-guard.sh')), path.join(s.repo, 'scripts', 'kill-guard-hook.sh'));
    assert.strictEqual(links(s).length, LINK_NAMES.length - 1);

    const forced = install(s, '--force');
    assert.strictEqual(forced.status, 0, forced.out);
    assert.match(forced.out, /replace +stop-notify\.sh/);
    assert.strictEqual(fs.readlinkSync(real), path.join(s.repo, 'scripts', 'stop-notify-hook.sh'));
    assert.strictEqual(links(s).length, LINK_NAMES.length);
  }))) p++; else f++;

  // settings.json often holds tokens in its `env` block, so a file the user locked down must stay locked down after the rewrite (#599).
  if (test('a 0600 settings.json is still 0600 after install and --uninstall, and a 0644 one keeps 0644', fresh(s => {
    const mode = () => fs.statSync(s.settings).mode & 0o777;
    write(s, FOREIGN);
    fs.chmodSync(s.settings, 0o600);
    const r = install(s);
    assert.strictEqual(r.status, 0, r.out);
    assert.strictEqual(ourRows(s, read(s)).length, ENTRY_ROWS.length, 'the install did write');
    assert.strictEqual(mode().toString(8), '600');
    const un = install(s, '--uninstall');
    assert.strictEqual(un.status, 0, un.out);
    assert.strictEqual(mode().toString(8), '600');

    fs.chmodSync(s.settings, 0o644);
    assert.strictEqual(install(s).status, 0);
    assert.strictEqual(mode().toString(8), '644', 'the original mode is copied, not forced to 0600');
  }))) p++; else f++;

  // A file locked read-only against edits is still merged into, stays read-only, and leaves no temp file behind — copying the mode onto the temp file
  // first made its write fail while the installer printed "written" and exited 0 (#599 review).
  if (test('a 0444 settings.json is installed into and stays 0444, with no temp file left', fresh(s => {
    if (process.getuid?.() === 0) { console.log('    (skipped: root may write a 0444 file, so the installer leaves it 0644)'); return; }
    write(s, FOREIGN);
    fs.chmodSync(s.settings, 0o444);
    const r = install(s);
    assert.strictEqual(r.status, 0, r.out);
    assert.strictEqual(ourRows(s, read(s)).length, ENTRY_ROWS.length, 'the install did write');
    assert.strictEqual((fs.statSync(s.settings).mode & 0o777).toString(8), '444');
    assert.deepStrictEqual(fs.readdirSync(s.claude).filter(n => n.startsWith('settings.json.tmp.')), []);
  }))) p++; else f++;

  if (test('a settings.json the installer creates is born 0600', fresh(s => {
    const r = install(s);
    assert.strictEqual(r.status, 0, r.out);
    assert.strictEqual((fs.statSync(s.settings).mode & 0o777).toString(8), '600');
  }))) p++; else f++;

  // The rename used to land on the link itself, so the dotfiles copy silently stopped receiving edits (#805).
  if (test('install through a symlinked settings.json merges into the target and keeps the link', fresh(s => {
    const target = linkSettings(s, JSON.stringify(FOREIGN, null, 2) + '\n');
    const r = install(s);
    assert.strictEqual(r.status, 0, r.out);
    assertLinkKept(s, target);
    const merged = JSON.parse(fs.readFileSync(target, 'utf8')) as Settings;
    assert.deepStrictEqual(ourRows(s, merged), expectedRows(s));
    assert.strictEqual(JSON.stringify(withoutOurs(s, merged)), JSON.stringify(FOREIGN));
    assert.strictEqual(backups(s).length, 1, 'the backup stays beside the link, in ~/.claude');
    assert.ok(r.out.includes(`write    ${s.settings} -> `), `the run says where the write landed:\n${r.out}`);
  }))) p++; else f++;

  if (test('--uninstall through a symlinked settings.json takes our entries out of the target and keeps the link', fresh(s => {
    const target = linkSettings(s, JSON.stringify(FOREIGN, null, 2) + '\n');
    assert.strictEqual(install(s).status, 0);
    const r = install(s, '--uninstall');
    assert.strictEqual(r.status, 0, r.out);
    assertLinkKept(s, target);
    assert.strictEqual(JSON.stringify(JSON.parse(fs.readFileSync(target, 'utf8'))), JSON.stringify(FOREIGN));
  }))) p++; else f++;

  if (test('a symlinked settings.json keeps its target’s mode: 0600 stays 0600, 0444 stays 0444', fresh(s => {
    const target = linkSettings(s, JSON.stringify(FOREIGN, null, 2) + '\n');
    for (const [mode, flags, rows] of [[0o600, [], ENTRY_ROWS.length], [0o444, ['--uninstall'], 0]] as [number, string[], number][]) {
      if (mode === 0o444 && process.getuid?.() === 0) { console.log('    (skipped: root may write a 0444 file, so the installer leaves it 0644)'); continue; }
      fs.chmodSync(target, mode);
      const r = install(s, ...flags);
      assert.strictEqual(r.status, 0, r.out);
      assertLinkKept(s, target);
      assert.strictEqual(ourRows(s, JSON.parse(fs.readFileSync(target, 'utf8')) as Settings).length, rows, 'the run did write the target');
      assert.strictEqual((fs.statSync(target).mode & 0o777).toString(8), mode.toString(8));
    }
  }))) p++; else f++;

  if (test('a dangling settings.json link is refused in every mode: link unchanged, target not created, no hook links', fresh(s => {
    const target = linkSettings(s);
    assertLinkRefused(s, LINK_TEXT, LINK_TEXT);
    assert.ok(!fs.existsSync(target));
  }))) p++; else f++;

  if (test('a settings.json link that loops is refused, not followed forever', fresh(s => {
    fs.symlinkSync('settings.json', s.settings);
    assertLinkRefused(s, 'settings.json', 'loop');
  }))) p++; else f++;

  // The temp file goes beside the target, so a read-only dotfiles mount or store path cannot be written: the run must say so before it touches hooks/.
  if (test('a settings.json link into a directory that cannot be written is refused before the hook links change, and is fine when nothing has to', fresh(s => {
    if (process.getuid?.() === 0) return; // root writes into a 0555 directory, so there is nothing to refuse
    const target = linkSettings(s, JSON.stringify(FOREIGN, null, 2) + '\n');
    const dir = path.dirname(target);
    const refused = (...flags: string[]) => {
      const body = fs.readFileSync(target, 'utf8'), linksBefore = links(s).sort(), backupsBefore = backups(s);
      const r = install(s, ...flags);
      assert.notStrictEqual(r.status, 0, `expected a non-zero exit for [${flags.join(' ')}], got 0:\n${r.out}`);
      assert.match(r.out, /REFUSED/);
      assert.ok(r.out.includes(LINK_TEXT), `the refusal names the target:\n${r.out}`);
      assert.deepStrictEqual(links(s).sort(), linksBefore, 'no hook link made or removed');
      assert.strictEqual(fs.readFileSync(target, 'utf8'), body);
      assert.deepStrictEqual(backups(s), backupsBefore);
      assertLinkKept(s, target);
    };
    try {
      fs.chmodSync(dir, 0o555);
      refused();
      refused('--dry-run');
      fs.chmodSync(dir, 0o755);
      assert.strictEqual(install(s).status, 0);
      fs.chmodSync(dir, 0o555);
      refused('--uninstall');
      assert.strictEqual(links(s).length, LINK_NAMES.length);
      const again = install(s);
      assert.strictEqual(again.status, 0, again.out);
      assert.match(again.out, /no changes needed/, 'entries already there: no write, so no refusal');
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  }))) p++; else f++;

  if (test('a chain of links is followed to the last target, each relative link read from its own directory, and every link is kept', fresh(s => {
    const root = path.join(s.claude, '..');
    for (const d of ['a', 'a/real', 'b']) fs.mkdirSync(path.join(root, d));
    const real = path.join(root, 'a', 'real', 'settings.json');
    fs.writeFileSync(real, JSON.stringify(FOREIGN));
    fs.symlinkSync('real/settings.json', path.join(root, 'a', 'settings.json'));
    fs.symlinkSync(path.join(root, 'a', 'settings.json'), path.join(root, 'b', 'settings.json'));
    fs.symlinkSync('../b/settings.json', s.settings);
    const r = install(s);
    assert.strictEqual(r.status, 0, r.out);
    for (const l of [s.settings, path.join(root, 'b', 'settings.json'), path.join(root, 'a', 'settings.json')]) {
      assert.ok(fs.lstatSync(l).isSymbolicLink(), `${l} must still be a symlink`);
    }
    assert.ok(fs.lstatSync(real).isFile());
    assert.strictEqual(ourRows(s, JSON.parse(fs.readFileSync(real, 'utf8')) as Settings).length, ENTRY_ROWS.length);
  }))) p++; else f++;

  if (test('--dry-run through a symlinked settings.json changes nothing and names the target it would write', fresh(s => {
    const body = JSON.stringify(FOREIGN, null, 2) + '\n';
    const target = linkSettings(s, body);
    const r = install(s, '--dry-run');
    assert.strictEqual(r.status, 0, r.out);
    assertLinkKept(s, target);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), body);
    assert.deepStrictEqual(fs.readdirSync(s.claude), ['settings.json'], 'no hooks/ dir, no backup, no temp file');
    assert.ok(r.out.includes(`write    ${s.settings} -> `), r.out);
  }))) p++; else f++;

  if (test('under the default ~/.claude the commands carry a literal $HOME, and a re-run recognises them', fresh(s => {
    const home = path.join(s.repo, '..');
    const r = installAtHome(s, home);
    assert.strictEqual(r.status, 0, r.out);
    const cmds = commands(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')));
    assert.strictEqual(cmds.length, 10);
    assert.deepStrictEqual([...new Set(cmds)].sort(), LINK_NAMES.map(n => `bash "$HOME/.claude/hooks/${n}"`).sort());
    const again = installAtHome(s, home);
    assert.strictEqual(again.status, 0, again.out);
    assert.match(again.out, /no changes needed/);
  }))) p++; else f++;

  console.log(`\n  ${p}/${p + f} passed`);
  return f;
}

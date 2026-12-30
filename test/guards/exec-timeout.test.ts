/**
 * No child process of the server or of the routine wrapper can hold its caller for ever (#721, #862).
 *
 * Synchronous: every call passes a literal `timeout` above 0 and `killSignal: 'SIGKILL'`. A wedged `sysctl` or `ps` without the first holds the event loop, or the wrapper's
 * lock step, for as long as it hangs; without the second Node sends SIGTERM and goes on waiting for a child that ignores it.
 *
 * Asynchronous: only `server/lib/child-run.ts` starts a child, because it settles from its own timer. `OWN_LAUNCHES` lists the files that start one themselves.
 *
 * The routine lock path also compares boot ids only through `sameBoot` (shared/routine-file.ts) and never reads the boot time (#853): macOS moves that value with the
 * wall clock, and a hand-written `===` beside it read a live wrapper's lock as another boot's. Whether a lock is held is decided only in `lockHolder` there (#944):
 * a second copy put together from `isWrapperCommand` and `sameBoot` read "cannot tell" as "no", and the job ran twice. What is found is a call of either, or of
 * `wrapperAlive` (server/lib/routine-store.ts), outside the places `PART_CALLS` lists; a check that calls none of the three is not seen.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { LIB_MODULES } from '../../scripts/gen-plugin-lib.js';
import { findRepoRoot } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/**
 * The files that use `spawn` or `execFile` themselves: how often, and why each use is right as it is. Counted, so that a new launch in a listed file is found
 * too. A child that something waits for belongs in `runChild`; an entry here is for one that nothing waits for, or that has a hard end of its own.
 */
const OWN_LAUNCHES: Record<string, { uses: number; why: string }> = {
  'server/lib/child-run.ts': { uses: 1, why: 'the runner itself' },
  'server/index.ts': { uses: 3, why: 'open the browser on `pnpm start`; nothing waits for them' },
  'server/lib/account-login.ts': { uses: 1, why: 'a sign-in waits for a person; its own timer ends it with SIGTERM, then SIGKILL' },
  'server/lib/git-fetch.ts': { uses: 1, why: 'settles from its own timer and ends the whole process group, which git and ssh need' },
  'server/lib/spawn.ts': { uses: 3, why: 'the `--version` probe settles from its own timer; the other two are the session launcher, whose child is meant to run on' },
  'server/lib/transcribe.ts': { uses: 1, why: 'the `-h` probe settles from its own timer, where a timeout means the binary is present' },
  'plugin/lib/run-routine.mjs': { uses: 2, why: 'a routine step: its own timer ends the whole process group, and the wrapper cannot import from server/; '
    + 'and the step watcher, which nothing waits for and which ends when the wrapper does' },
};

const ASYNC_LAUNCHERS = new Set(['execFile', 'spawn', 'exec', 'fork']);
const SYNC_LAUNCHERS = new Set(['execFileSync', 'spawnSync', 'execSync']);

/**
 * The two parts `lockHolder` is made of, and `wrapperAlive`, which asks the first about a pid. Asked about a lock anywhere else, any of them is a second copy
 * of its decision.
 */
const LOCK_PARTS = new Set(['isWrapperCommand', 'sameBoot', 'wrapperAlive']);
const LOCK_HOME = 'shared/routine-file.ts';

/** The calls of {@link LOCK_PARTS} that are no lock check, so right as they are: which ones, and why. */
const PART_CALLS: Record<string, { calls: string[]; why: string }> = {
  'server/lib/routine-store.ts': {
    calls: ['isWrapperCommand', 'sameBoot'],
    why: 'wrapperAlive judges a pid out of the run log, which holds no lock, and keeps "cannot tell" apart; claimOwner compares the boot id of owner.json, whose pid is a server',
  },
  'server/lib/routine-boot.ts': { calls: ['wrapperAlive'], why: 'handed to the run-log reader, whose pids come from run records, not from a lock' },
};

/** The {@link LOCK_PARTS} `src` calls, by the name it imports them under or as a member (`rf.sameBoot(…)`), in source order. */
export function lockPartCalls(src: string): string[] {
  const calls: string[] = [];
  if (![...LOCK_PARTS].some(name => src.includes(name))) return calls;
  const file = ts.createSourceFile('scanned.ts', src, ts.ScriptTarget.Latest);
  const local = new Map([...LOCK_PARTS].map(name => [name, name]));
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && node.propertyName && LOCK_PARTS.has(node.propertyName.text)) local.set(node.name.text, node.propertyName.text);
    if (ts.isCallExpression(node)) {
      const name = ts.isIdentifier(node.expression) ? local.get(node.expression.text)
        : ts.isPropertyAccessExpression(node.expression) && LOCK_PARTS.has(node.expression.name.text) ? node.expression.name.text : undefined;
      if (name) calls.push(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return calls;
}

/**
 * Whether `call` passes a literal options object with a `timeout` that is a number literal above 0 and `killSignal: 'SIGKILL'`. Node takes a timeout of 0 or
 * `undefined` as no limit, and the value of a variable or a shorthand cannot be read here, so each of those is a fault. So is a limit with a spread, a quoted
 * key or a computed key after it: the later property wins, and it may be another `timeout` or `killSignal`.
 */
function hardLimit(call: ts.CallExpression): boolean {
  return call.arguments.some(arg => {
    if (!ts.isObjectLiteralExpression(arg)) return false;
    const props = new Map<string, ts.ObjectLiteralElementLike>();
    for (const prop of arg.properties) {
      if (prop.name && ts.isIdentifier(prop.name)) props.set(prop.name.text, prop);
      else props.clear();
    }
    const limit = props.get('timeout');
    const kill = props.get('killSignal');
    return limit !== undefined && ts.isPropertyAssignment(limit) && ts.isNumericLiteral(limit.initializer) && Number(limit.initializer.text) > 0
      && kill !== undefined && ts.isPropertyAssignment(kill) && ts.isStringLiteralLike(kill.initializer) && kill.initializer.text === 'SIGKILL';
  });
}

/**
 * How `src` uses `node:child_process`, under whatever name it is bound: `async` is every use of an async launch function, called or only handed on, and
 * `unbounded` every use of a synchronous one that is not a call with a {@link hardLimit}. Parsed, so a name in a comment or a string is not a use.
 */
export function launchScan(src: string): { async: string[]; unbounded: string[] } {
  const found = { async: [] as string[], unbounded: [] as string[] };
  if (!src.includes('child_process')) return found;
  const file = ts.createSourceFile('scanned.ts', src, ts.ScriptTarget.Latest, true);
  const isCp = (node: ts.Node | undefined): boolean => node !== undefined && ts.isStringLiteralLike(node) && /^(node:)?child_process$/.test(node.text);
  /** Local name → the name child_process exports it under; `*` for the module itself. */
  const bound = new Map<string, string>();
  const bindings = new Set<ts.Node>();
  const collect = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && isCp(node.moduleSpecifier) && node.importClause && !node.importClause.isTypeOnly) {
      const { name, namedBindings } = node.importClause;
      if (name) bound.set(name.text, '*');
      if (namedBindings && ts.isNamespaceImport(namedBindings)) bound.set(namedBindings.name.text, '*');
      if (namedBindings && ts.isNamedImports(namedBindings)) for (const el of namedBindings.elements) bound.set(el.name.text, (el.propertyName ?? el.name).text);
      bindings.add(node);
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = ts.isAwaitExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (ts.isCallExpression(init) && isCp(init.arguments[0])) {
        if (ts.isIdentifier(node.name)) bound.set(node.name.text, '*');
        else if (ts.isObjectBindingPattern(node.name)) for (const el of node.name.elements) if (ts.isIdentifier(el.name)) bound.set(el.name.text, (el.propertyName ?? el.name).getText(file));
        bindings.add(node);
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(file);
  const visit = (node: ts.Node): void => {
    if (bindings.has(node) || ts.isTypeNode(node)) return;
    let launcher: string | undefined;
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && bound.get(node.expression.text) === '*') launcher = node.name.text;
    else if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
      && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)) launcher = bound.get(node.text);
    if (launcher) {
      const call = ts.isCallExpression(node.parent) && node.parent.expression === node ? node.parent : null;
      const text = (call ?? node).getText(file).replace(/\s+/g, ' ');
      if (ASYNC_LAUNCHERS.has(launcher)) found.async.push(text);
      if (SYNC_LAUNCHERS.has(launcher) && !(call && hardLimit(call))) found.unbounded.push(text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** The boot-time sysctl key, split so this file does not name it: a search for the key finds only real uses. */
const BOOT_TIME_KEY = ['kern', 'boottime'].join('.');

const BOOT_ID_NAME = /bootId$/i;
const COMPARISONS = new Set([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);

/** Whether `node`, as one side of a comparison, is a boot id: `bootId`, `x.bootId`, `x['bootId']` or a call of one, under any parens, cast or `??`. */
function isBootId(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isCallExpression(node)) return isBootId(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return isBootId(node.left) || isBootId(node.right);
  if (ts.isPropertyAccessExpression(node)) return BOOT_ID_NAME.test(node.name.text);
  if (ts.isElementAccessExpression(node)) return ts.isStringLiteralLike(node.argumentExpression) && BOOT_ID_NAME.test(node.argumentExpression.text);
  return ts.isIdentifier(node) && BOOT_ID_NAME.test(node.text);
}

const isNullish = (node: ts.Expression): boolean => node.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(node) && node.text === 'undefined');

/**
 * What `src` does with a boot id. `used`: its code names one, a comment does not count. `faults`: every line naming the boot-time key (comments too), and
 * every `==`, `===`, `!=` or `!==` with a boot id on either side, a null check excepted. Parsed, not matched by line, so a wrapped comparison is seen.
 */
export function bootIdScan(src: string): { used: boolean; faults: string[] } {
  const faults = src.split('\n').filter(l => l.includes(BOOT_TIME_KEY)).map(l => l.trim());
  let used = false;
  if (!/bootId/i.test(src)) return { used, faults };
  const file = ts.createSourceFile('scanned.ts', src, ts.ScriptTarget.Latest);
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && BOOT_ID_NAME.test(node.text)) used = true;
    if (ts.isElementAccessExpression(node) && isBootId(node)) used = true;
    if (ts.isBinaryExpression(node) && COMPARISONS.has(node.operatorToken.kind) && (isBootId(node.left) || isBootId(node.right))
      && !isNullish(node.left) && !isNullish(node.right)) faults.push(node.getText(file).replace(/\s+/g, ' '));
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { used, faults };
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sourceFiles(full);
    return /\.[cm]?[jt]s$/.test(e.name) ? [full] : [];
  });
}

/**
 * Every source file under server/, shared/ and plugin/lib/ of `root`, repo-relative, found on disk so that lock code moved to a new file is read too.
 * A generated plugin/lib/ copy is left out only while its own source is among the files read.
 */
function lockSources(root: string): string[] {
  const all = ['server', 'shared', 'plugin/lib'].flatMap(dir => sourceFiles(path.join(root, dir))).map(file => path.relative(root, file));
  const copies = new Set(LIB_MODULES.filter(m => all.includes(m.source)).map(m => `plugin/lib/${m.out}`));
  return all.filter(rel => !copies.has(rel));
}

/** `bootIdScan` over the {@link lockSources} of `root`. */
export function bootIdReport(root: string): { users: string[]; faults: string[] } {
  const scans = lockSources(root).map(rel => ({ rel, ...bootIdScan(fs.readFileSync(path.join(root, rel), 'utf8')) }));
  return { users: scans.filter(s => s.used).map(s => s.rel), faults: scans.flatMap(s => s.faults.map(l => `${s.rel}: ${l}`)) };
}

export function run(): number {
  console.log('\n=== exec timeouts ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

  const scans = ['server', 'plugin/lib'].flatMap(dir => sourceFiles(path.join(root, dir)))
    .map(abs => ({ rel: path.relative(root, abs).split(path.sep).join('/'), ...launchScan(fs.readFileSync(abs, 'utf8')) }));

  if (test('server/ and plugin/lib/: every synchronous child has a literal timeout above 0 and killSignal SIGKILL', () => {
    assert.deepStrictEqual(scans.flatMap(s => s.unbounded.map(call => `${s.rel}: ${call}`)), []);
  })) p++; else f++;

  if (test('server/ and plugin/lib/: an async child is started by runChild, or by a file OWN_LAUNCHES lists', () => {
    const faults = scans.filter(s => s.async.length !== (OWN_LAUNCHES[s.rel]?.uses ?? 0))
      .map(s => `${s.rel}: ${s.async.length} uses, ${OWN_LAUNCHES[s.rel]?.uses ?? 0} listed: ${s.async.join(' | ')}`);
    assert.deepStrictEqual(faults, [], 'start the child with runChild (server/lib/child-run.ts), or give OWN_LAUNCHES the reason it does not need to');
    assert.deepStrictEqual(Object.keys(OWN_LAUNCHES).filter(rel => !scans.some(s => s.rel === rel)), [], 'OWN_LAUNCHES lists a file that is gone');
  })) p++; else f++;

  if (test('mirror: a synchronous call short of either half of its limit is caught; one with both, and one in a comment, are not', () => {
    const imported = "import { execFileSync, spawnSync as run } from 'node:child_process';\n";
    for (const bad of ["execFileSync('ps', ['-A'], { encoding: 'utf8' })", "execFileSync('ps', ['-A'], { timeout: 2000 })", "execFileSync('ps', ['-A'], { killSignal: 'SIGKILL' })",
      "execFileSync('ps', ['-A'], { timeout: 2000, killSignal: 'SIGTERM' })", "execFileSync('ps')", "run('ps', [], { timeout: 2000 })"]) {
      assert.deepStrictEqual(launchScan(`${imported}const out = ${bad};`), { async: [], unbounded: [bad] }, bad);
    }
    assert.deepStrictEqual(launchScan("import * as cp from 'child_process';\ncp.execSync('ps');").unbounded, ["cp.execSync('ps')"]);
    assert.deepStrictEqual(launchScan(`${imported}execFileSync('ps', ['-A'], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' });\n// execFileSync('ps')`),
      { async: [], unbounded: [] });
  })) p++; else f++;

  if (test('mirror: a synchronous call whose timeout is 0, undefined or a shorthand is caught, with SIGKILL beside it', () => {
    const imported = "import { execFileSync } from 'node:child_process';\n";
    for (const limit of ['timeout: 0', 'timeout: undefined', 'timeout']) {
      const bad = `execFileSync('ps', ['-A'], { ${limit}, killSignal: 'SIGKILL' })`;
      assert.deepStrictEqual(launchScan(`${imported}const out = ${bad};`), { async: [], unbounded: [bad] }, bad);
    }
  })) p++; else f++;

  if (test('mirror: a spread, a quoted key or a computed key after the limit is caught, since it can replace it; a spread before the limit is not', () => {
    const imported = "import { execFileSync } from 'node:child_process';\n";
    const limit = "timeout: 2000, killSignal: 'SIGKILL'";
    for (const later of ['...{ timeout: 0 }', '...opts', "'timeout': 0", '[key]: 0']) {
      const bad = `execFileSync('ps', [], { ${limit}, ${later} })`;
      assert.deepStrictEqual(launchScan(`${imported}const out = ${bad};`), { async: [], unbounded: [bad] }, bad);
    }
    const between = "execFileSync('ps', [], { timeout: 2000, ...opts, killSignal: 'SIGKILL' })";
    assert.deepStrictEqual(launchScan(`${imported}${between};`).unbounded, [between]);
    assert.deepStrictEqual(launchScan(`${imported}execFileSync('ps', [], { ...opts, ${limit} });`).unbounded, []);
  })) p++; else f++;

  if (test('mirror: an async launch is caught under any name it is bound to, called or handed on; a type, a comment and another object\'s method are not', () => {
    const cases: [string, string[]][] = [
      ["import { execFile } from 'node:child_process';\nexecFile('ls', [], cb);", ["execFile('ls', [], cb)"]],
      ["import { spawn as nodeSpawn } from 'child_process';\nconst start = seam ?? nodeSpawn;", ['nodeSpawn']],
      ["import cp from 'node:child_process';\ncp.spawn('ls');", ["cp.spawn('ls')"]],
      ["const { fork } = await import('node:child_process');\nfork('x.js');", ["fork('x.js')"]],
      ["const cp = require('child_process');\ncp.exec('ls');", ["cp.exec('ls')"]],
      ["import type { spawn } from 'node:child_process';\nlet s: typeof spawn;\n// spawn('ls')", []],
      ["import { type ChildProcess } from 'node:child_process';\n/x/.exec('ls'); pool.spawn('ls'); const o = { spawn: 1 };", []],
      ["import { spawn } from './spawn.js';\nspawn('ls'); // not child_process", []],
    ];
    for (const [src, want] of cases) assert.deepStrictEqual(launchScan(src).async, want, src);
  })) p++; else f++;

  if (test('server/, shared/ and plugin/lib/ never read the boot time and compare a bootId only through sameBoot (#853)', () => {
    const { users, faults } = bootIdReport(root);
    for (const side of ['server/', 'plugin/lib/']) assert.ok(users.some(rel => rel.startsWith(side)), `no file under ${side} uses a bootId — retarget this guard`);
    assert.deepStrictEqual(faults, []);
  })) p++; else f++;

  if (test('whether a lock is held is decided only in lockHolder: no unlisted call of isWrapperCommand, sameBoot or wrapperAlive (#944)', () => {
    const calls = lockSources(root).filter(rel => rel !== LOCK_HOME).map(rel => ({ rel, calls: lockPartCalls(fs.readFileSync(path.join(root, rel), 'utf8')).sort() }));
    const faults = calls.filter(c => c.calls.join() !== (PART_CALLS[c.rel]?.calls ?? []).join()).map(c => `${c.rel}: calls ${c.calls.join(', ') || 'none'}`);
    assert.deepStrictEqual(faults, [], 'ask lockHolder (shared/routine-file.ts), or give PART_CALLS the reason it is no lock check');
  })) p++; else f++;

  if (test('mirror: a call of any of the three is caught, renamed or as a member too; an import, a comment and lockHolder itself are not', () => {
    const cases: [string, string[]][] = [
      ["import { sameBoot } from './routine-file.mjs';\nif (sameBoot(a, b) && isWrapperCommand(cmd, job)) go();", ['sameBoot', 'isWrapperCommand']],
      ["import { isWrapperCommand as mine } from './routine-file.mjs';\nmine(cmd, job);", ['isWrapperCommand']],
      ["import * as rf from './routine-file.mjs';\nrf.sameBoot(a, b);", ['sameBoot']],
      ["import { wrapperAlive } from './routine-store.js';\nconst held = wrapperAlive(JSON.parse(text).pid, job, probe) !== false;", ['wrapperAlive']],
      ["import { isWrapperCommand } from './routine-file.mjs';\n// sameBoot(a, b)\nlockHolder(text, job, boot, alive, command);", []],
    ];
    for (const [src, want] of cases) assert.deepStrictEqual(lockPartCalls(src), want, src);
  })) p++; else f++;

  if (test('mirror: the boot-time key and each hand-written bootId comparison are caught; sameBoot, a null check and a comment are not', () => {
    for (const line of [`execFileSync('sysctl', ['-n', '${BOOT_TIME_KEY}'])`, `// ${BOOT_TIME_KEY}`]) assert.deepStrictEqual(bootIdScan(line).faults, [line]);
    for (const bad of ['held.bootId !== mine', 'mine === held?.bootId', 'x === this.bootId', 'bootId() === held', 'held.bootId != mine', "held['bootId'] === mine",
      '(held.bootId as string) === mine', "(held.bootId ?? '') !== mine", 'held.bootId\n  !== mine']) {
      assert.deepStrictEqual(bootIdScan(`if (held && ${bad}) stale();`).faults, [bad.replace(/\s+/g, ' ')]);
    }
    for (const good of ['sameBoot(held.bootId, mine)', 'held.bootId != null', 'held.bootId === undefined', "typeof held.bootId === 'string'", 'const mine = bootId();']) {
      assert.deepStrictEqual(bootIdScan(good), { used: true, faults: [] });
    }
    assert.deepStrictEqual(bootIdScan('/** `bootId` */\n// held.bootId !== mine\nconst x = 1;'), { used: false, faults: [] });
  })) p++; else f++;

  if (test('mirror: a comparison in a file nobody listed is caught in each folder; a generated copy is reported once, by its source', () => {
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-id-guard-'));
    const write = (rel: string, src: string): void => {
      fs.mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true });
      fs.writeFileSync(path.join(tree, rel), src);
    };
    const bad = 'export const stale = (held, mine) => held.bootId !== mine;';
    const added = ['server/lib/new-lock.ts', 'shared/new-lock.ts', 'plugin/lib/lock/deep.mjs', 'plugin/lib/new-lock.mjs'];
    for (const rel of added) write(rel, bad);
    write('plugin/lib/run-routine.mjs', '// `bootId` moved to new-lock.mjs');
    write('shared/routine-file.ts', bad);
    write('plugin/lib/routine-file.mjs', bad);
    // Its source is not in this tree, so the copy itself is read.
    write('plugin/lib/cron.mjs', bad);
    const expected = [...added, 'shared/routine-file.ts', 'plugin/lib/cron.mjs'].sort();
    const { users, faults } = bootIdReport(tree);
    assert.deepStrictEqual(faults.sort(), expected.map(rel => `${rel}: held.bootId !== mine`));
    assert.deepStrictEqual(users.sort(), expected);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

/**
 * Every synchronous `execFileSync` in the routine lock path passes a `timeout` (#721): `bootId()` and the wrapper-alive check run inside the lock step of
 * both `server/lib/routine-store.ts` and the plugin wrapper `plugin/lib/run-routine.mjs`, and a wedged `sysctl` or `ps` without one would hold that step —
 * and, on the server, the event loop — for as long as the child hangs.
 *
 * The same path compares boot ids only through `sameBoot` (shared/routine-file.ts) and never reads the boot time (#853): macOS moves that value with the
 * wall clock, and a hand-written `===` beside it read a live wrapper's lock as another boot's.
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

const FILES = ['server/lib/routine-store.ts', 'plugin/lib/run-routine.mjs'];

/**
 * The text of every `execFileSync(...)` call in `src` that passes no `timeout`, each as written up to its balanced closing paren. Comments are blanked
 * first, so a call named in prose is not a call.
 */
export function untimedExecCalls(src: string): string[] {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const out: string[] = [];
  for (let at = code.indexOf('execFileSync('); at !== -1; at = code.indexOf('execFileSync(', at + 1)) {
    // An import or a type reference names it without calling it.
    if (/import\s*\{[^}]*$/.test(code.slice(Math.max(0, at - 200), at))) continue;
    let depth = 0, end = at + 'execFileSync'.length;
    for (; end < code.length; end++) {
      if (code[end] === '(') depth++;
      else if (code[end] === ')' && --depth === 0) break;
    }
    const call = code.slice(at, end + 1);
    if (!/\btimeout\s*:/.test(call)) out.push(call);
  }
  return out;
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
 * `bootIdScan` over every source file under server/, shared/ and plugin/lib/ of `root`, found on disk so that lock code moved to a new file is read too.
 * A generated plugin/lib/ copy is left out only while its own source is among the files read. Paths are repo-relative.
 */
export function bootIdReport(root: string): { users: string[]; faults: string[] } {
  const all = ['server', 'shared', 'plugin/lib'].flatMap(dir => sourceFiles(path.join(root, dir))).map(file => path.relative(root, file));
  const copies = new Set(LIB_MODULES.filter(m => all.includes(m.source)).map(m => `plugin/lib/${m.out}`));
  const scans = all.filter(rel => !copies.has(rel)).map(rel => ({ rel, ...bootIdScan(fs.readFileSync(path.join(root, rel), 'utf8')) }));
  return { users: scans.filter(s => s.used).map(s => s.rel), faults: scans.flatMap(s => s.faults.map(l => `${s.rel}: ${l}`)) };
}

export function run(): number {
  console.log('\n=== exec timeouts (routine lock path) ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

  for (const rel of FILES) {
    if (test(`${rel}: every execFileSync call passes a timeout`, () => {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.ok(src.includes('execFileSync('), `${rel} no longer calls execFileSync — retarget this guard`);
      assert.deepStrictEqual(untimedExecCalls(src), []);
    })) p++; else f++;
  }

  if (test('mirror: a sysctl call without a timeout is caught; one with it, and one only in a comment, are not', () => {
    const bare = "const out = execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' });";
    assert.deepStrictEqual(untimedExecCalls(bare), ["execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' })"]);
    assert.deepStrictEqual(untimedExecCalls("execFileSync('sysctl', ['-n', String(x)], { encoding: 'utf8', timeout: 2000 });"), []);
    assert.deepStrictEqual(untimedExecCalls("// execFileSync('sysctl', [])\nimport { execFileSync, spawn } from 'node:child_process';"), []);
  })) p++; else f++;

  if (test('server/, shared/ and plugin/lib/ never read the boot time and compare a bootId only through sameBoot (#853)', () => {
    const { users, faults } = bootIdReport(root);
    for (const side of ['server/', 'plugin/lib/']) assert.ok(users.some(rel => rel.startsWith(side)), `no file under ${side} uses a bootId — retarget this guard`);
    assert.deepStrictEqual(faults, []);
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

/**
 * Every map that lives as long as the server has a limit (#948). #662, #721 and #855 each bounded the maps somebody had named by then, and four more went on
 * growing by one entry per launch folder or pull request. So each module-level `new Map` in `server/` compares its own `size` with a cap, fills through
 * `putNewest` (`server/lib/bounded-map.ts`), or stands in `BOUNDED_BY` with the reason why it cannot grow without end.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { findRepoRoot } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const PER_FOLDER = 'one entry per login folder';
const PER_ACCOUNT = 'one entry per account';

/** File → map → what keeps it small. An entry is for a map that is right as it is. */
const BOUNDED_BY: Record<string, Record<string, string>> = {
  'server/lib/account-folders.ts': { identities: PER_FOLDER },
  'server/lib/account-usage.ts': { cycles: `${PER_ACCOUNT}, and a cycle whose account is signed out is deleted` },
  'server/lib/account.ts': { cache: PER_FOLDER },
  'server/lib/analytics.ts': { analysisCache: 'listReports deletes every path its latest call did not look up' },
  'server/lib/archived.ts': { cache: 'each sweep deletes the records that left the stores' },
  'server/lib/dir-cache.ts': { held: 'a directory that is gone, or that its parent no longer lists, is deleted with all below it' },
  'server/lib/git-fetch.ts': {
    running: 'deleted when the child exits',
    lastFetch: 'each fetch round deletes the repos that are no longer pinned',
  },
  'server/lib/git-locks.ts': { held: 'deleted when the lock is released' },
  'server/lib/git-stats.ts': {
    factsCache: 'each read deletes the repos that are no longer pinned',
    memo: 'each read deletes the branches it did not meet and the repos that are no longer pinned',
  },
  'server/lib/handover.ts': { timers: 'deleted when the watch ends' },
  'server/lib/permissions.ts': {
    entries: 'each entry has a timer that deletes it',
    handoffs: 'each new one deletes those past TERMINAL_HANDOFF_MS',
  },
  'server/lib/pr-detect.ts': { inflight: 'deleted when the fold settles' },
  'server/lib/pr-status.ts': { inFlight: 'deleted when the launch settles' },
  'server/lib/proposals.ts': { inflight: 'deleted when the fold settles' },
  'server/lib/scan.ts': { subagentVerdicts: 'pruneSubagentVerdicts deletes by age on every scan' },
  'server/lib/sessionAnalyticsLog.ts': { lessonCache: 'one entry per log path, and the server reads one log' },
  'server/lib/spawn.ts': {
    entries: 'a launch is deleted when it exits, is adopted without a child, or expires',
    stopped: 'each read deletes the marks past the active window',
  },
  'server/lib/task-folder.ts': { asking: 'deleted when the look settles' },
  'server/lib/tasks.ts': { warming: 'deleted when the warm settles' },
  'server/lib/token-refresh.ts': { states: PER_FOLDER },
  'server/lib/usage-ledger.ts': {
    cursors: 'each tick deletes the transcripts that left the listing',
    sessionOwners: 'each tick deletes the sessions that left the listing',
  },
  'server/lib/usage-rate.ts': { bandMemo: PER_ACCOUNT, bandsInFlight: PER_ACCOUNT },
};

const COMPARISONS = new Set([
  ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken,
]);

/**
 * The module-level maps of `src`, by variable name, each with whether the file itself bounds it: it compares the map's `size` with something other than a
 * literal 0, or hands the map to `putNewest`. Parsed, so a comment, a string and a map made inside a function do not count.
 */
export function moduleMaps(src: string): Record<string, boolean> {
  const file = ts.createSourceFile('scanned.ts', src, ts.ScriptTarget.Latest, true);
  const maps: Record<string, boolean> = {};
  const makesMap = (node: ts.Node): boolean => {
    if (ts.isFunctionLike(node)) return false;
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Map') return true;
    return ts.forEachChild(node, child => makesMap(child) || undefined) ?? false;
  };
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const d of statement.declarationList.declarations) if (d.initializer && makesMap(d.initializer)) maps[d.name.getText(file)] = false;
  }
  const bound = (name: string): void => { if (Object.hasOwn(maps, name)) maps[name] = true; };
  const sizeOf = (node: ts.Expression): string | null =>
    ts.isPropertyAccessExpression(node) && node.name.text === 'size' && ts.isIdentifier(node.expression) ? node.expression.text : null;
  const isZero = (node: ts.Expression): boolean => ts.isNumericLiteral(node) && Number(node.text) === 0;
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && COMPARISONS.has(node.operatorToken.kind)) {
      const left = sizeOf(node.left), right = sizeOf(node.right);
      if (left !== null && !isZero(node.right)) bound(left);
      if (right !== null && !isZero(node.left)) bound(right);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'putNewest') {
      const [map] = node.arguments;
      if (map && ts.isIdentifier(map)) bound(map.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return maps;
}

/** What is wrong with the maps of `files` (repo-relative path → text) against `table`, one line each; empty when all is well. */
export function mapFaults(files: Record<string, string>, table: typeof BOUNDED_BY): string[] {
  const faults: string[] = [];
  for (const [rel, src] of Object.entries(files)) {
    for (const [name, bounded] of Object.entries(moduleMaps(src))) {
      if (!bounded && !table[rel]?.[name]) faults.push(`${rel}: ${name} has no limit; fill it through putNewest (server/lib/bounded-map.ts)`);
    }
  }
  for (const [rel, rows] of Object.entries(table)) {
    const maps = moduleMaps(files[rel] ?? '');
    for (const name of Object.keys(rows)) {
      if (!Object.hasOwn(maps, name)) faults.push(`${rel}: ${name} is listed but gone; remove the row`);
      else if (maps[name]) faults.push(`${rel}: ${name} is listed but the file bounds it; remove the row`);
    }
  }
  return faults.sort();
}

function tsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) tsFiles(abs, out);
    else if (entry.name.endsWith('.ts')) out.push(abs);
  }
  return out;
}

export function run(): number {
  console.log('\n=== server maps have a limit ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean): void => { if (ok) p++; else f++; };

  const cases: [string, string, Record<string, boolean>][] = [
    ['a bare map is found', `const x = new Map<string, number>();`, { x: false }],
    ['an exported, typed, reassignable one too', `export let x: Map<string, number> = new Map();`, { x: false }],
    ['one inside an object is found under the variable', `const state = { seen: new Map() };`, { state: false }],
    ['a size check bounds it', `const x = new Map(); function put() { if (x.size > MAX) x.clear(); }`, { x: true }],
    ['the cap on the left bounds it', `const x = new Map(); while (MAX < x.size) drop();`, { x: true }],
    ['a check against 0 does not', `const x = new Map(); if (x.size > 0) use(x);`, { x: false }],
    ['reading the size does not', `const x = new Map(); export const n = () => x.size;`, { x: false }],
    ['another map\'s check does not', `const x = new Map(); const y = new Map(); if (y.size > MAX) y.clear();`, { x: false, y: true }],
    ['putNewest bounds it', `const x = new Map(); putNewest(x, k, v, MAX);`, { x: true }],
    ['a map made in a function is not module-level', `const make = () => new Map(); function g() { const y = new Map(); }`, {}],
    ['comments and strings are not code', `// const x = new Map();\nconst s = 'new Map()';`, {}],
  ];
  for (const [name, src, want] of cases) r(test(`scanner: ${name}`, () => assert.deepStrictEqual(moduleMaps(src), want)));

  r(test('a map with no limit is named with its file; a listed one passes', () => {
    const files = { 'server/a.ts': 'const x = new Map();' };
    assert.deepStrictEqual(mapFaults(files, {}), ['server/a.ts: x has no limit; fill it through putNewest (server/lib/bounded-map.ts)']);
    assert.deepStrictEqual(mapFaults(files, { 'server/a.ts': { x: 'why' } }), []);
  }));

  r(test('a row is stale once its map is gone, its file is gone, or the file bounds the map', () => {
    const files = { 'server/a.ts': 'const y = new Map(); putNewest(y, k, v, 1);' };
    assert.deepStrictEqual(mapFaults(files, { 'server/a.ts': { x: 'why', y: 'why' }, 'server/gone.ts': { z: 'why' } }), [
      'server/a.ts: x is listed but gone; remove the row',
      'server/a.ts: y is listed but the file bounds it; remove the row',
      'server/gone.ts: z is listed but gone; remove the row',
    ]);
  }));

  r(test('server/: every module-level map has a limit', () => {
    const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
    const files: Record<string, string> = {};
    for (const abs of tsFiles(path.join(root, 'server'))) files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
    const faults = mapFaults(files, BOUNDED_BY);
    assert.deepStrictEqual(faults, [], faults.join('\n    '));
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

/**
 * Pins where two files may be ordered by mtime (#1084).
 *
 * A transcript's mtime does not say when its session was last active: Claude Code appends records with no time of their own (`cost-state`, `mode`,
 * `custom-title`) to idle transcripts, several in one second, and no turn runs. Code that took the mtime for it was fixed three times: the status, then the
 * row's `updatedMs`, then the row cut, which let idle sessions push a waiting one off the board. So each `<`, `>`, `<=`, `>=` or `-` between two `.mtimeMs`
 * is counted in `ALLOWED` with the reason why mtime is right there. An equality is a cache key and passes.
 *
 * It sees only that shape. An mtime first stored under another name passes: `refsByCwd` in `server/lib/management.ts` compares a `lastActiveMs` it filled
 * from one.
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

type Allowed = Record<string, { uses: number; why: string }>;

/** File → how many orderings by mtime it has and why each is right as it is. Counted, so that a new one in a listed file is found too. */
const ALLOWED: Allowed = {
  'server/lib/scan.ts': {
    uses: 3,
    why: 'lookbackRefs, whose order is the bound that ends the ranking walk and not the ranking; newestPerId and findTranscriptByPrefix, which pick the half '
      + 'of a split session now written',
  },
  'server/lib/management.ts': { uses: 2, why: 'which transcript names a project folder\'s cwd; any of the folder\'s would do' },
  'server/lib/archived.ts': { uses: 2, why: 'records of the desktop app\'s store, not transcripts' },
  'scripts/lib/latest-session.ts': { uses: 1, why: 'the session that runs the command has just written its own file' },
  'plugin/skills/kaizen/kaizen.mjs': {
    uses: 4,
    why: 'the session that runs the command has just written its own file, a split session\'s newer half, and the cohort reports, which read whole files '
      + 'offline; none hides a session from the board',
  },
};

const ORDERINGS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.MinusToken
]);

function isMtime(node: ts.Expression): boolean {
  while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
  return ts.isPropertyAccessExpression(node) && node.name.text === 'mtimeMs';
}

/** How often `src` orders two files by mtime. Parsed, so a comment or a string is not a use. */
export function mtimeOrderings(src: string): number {
  let found = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && ORDERINGS.has(node.operatorToken.kind) && isMtime(node.left) && isMtime(node.right)) found++;
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('scanned.ts', src, ts.ScriptTarget.Latest, true));
  return found;
}

/** What is wrong with the orderings in `files` (repo-relative path → text) against `allowed`, one line per file; empty when all is well. */
export function mtimeFaults(files: Record<string, string>, allowed: Allowed): string[] {
  const faults: string[] = [];
  for (const rel of new Set([...Object.keys(files), ...Object.keys(allowed)])) {
    const seen = mtimeOrderings(files[rel] ?? '');
    const listed = allowed[rel]?.uses ?? 0;
    if (seen > listed) {
      faults.push(`${rel}: two files ordered by mtime ${seen}×, ${listed} allowed; `
        + 'an mtime moves with no turn run, so rank sessions by lastActivityMs (server/lib/scan.ts)');
    }
    if (seen < listed) faults.push(`${rel}: two files ordered by mtime ${seen}×, ${listed} listed; correct the entry`);
  }
  return faults.sort();
}

const ROOTS = ['server', 'shared', 'scripts', 'plugin'];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(abs, out);
    else if (/\.(ts|mjs)$/.test(entry.name)) out.push(abs);
  }
  return out;
}

export function run(): number {
  console.log('\n=== mtime recency ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const files: Record<string, string> = {};
  for (const abs of ROOTS.flatMap(dir => sourceFiles(path.join(root, dir)))) {
    files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
  }

  const cases: [string, string, number][] = [
    ['a sort by mtime counts', `refs.sort((a, b) => a.mtimeMs - b.mtimeMs);`, 1],
    ['each comparison counts', `if (a.mtimeMs > b.mtimeMs || a.mtimeMs <= c.ref.mtimeMs) x(); if (a.mtimeMs < b.mtimeMs || a.mtimeMs >= b.mtimeMs) y();`, 4],
    ['a non-null, optional or parenthesised operand counts', `best!.mtimeMs - (t?.mtimeMs)! > 0;`, 1],
    ['an equality is a cache key', `prev.mtimeMs === st.mtimeMs && prev.mtimeMs !== st.mtimeMs;`, 0],
    ['an age is no ordering', `now - t.mtimeMs <= lookbackMs && st.mtimeMs < sinceMs;`, 0],
    ['comments and strings do not count', `// a.mtimeMs - b.mtimeMs\nconst s = 'a.mtimeMs > b.mtimeMs';`, 0],
  ];
  for (const [name, src, want] of cases) {
    if (test(`scanner: ${name}`, () => assert.strictEqual(mtimeOrderings(src), want))) p++; else f++;
  }

  const one = 'refs.sort((a, b) => a.mtimeMs - b.mtimeMs);';
  const allowed: Allowed = { 'server/a.ts': { uses: 1, why: '' } };

  if (test('an ordering in an unlisted file is named, with what to rank by instead', () => {
    const faults = mtimeFaults({ 'server/a.ts': one, 'server/lib/new.ts': one }, allowed);
    assert.strictEqual(faults.length, 1);
    assert.match(faults[0]!, /^server\/lib\/new\.ts: .*1×, 0 allowed.*lastActivityMs/);
  })) p++; else f++;

  if (test('a listed file with one use more than its count fails', () => {
    assert.match(mtimeFaults({ 'server/a.ts': one + one }, allowed).join(), /^server\/a\.ts: .*2×, 1 allowed/);
  })) p++; else f++;

  if (test('an entry is stale once its file has one use less, or is gone', () => {
    assert.match(mtimeFaults({ 'server/a.ts': '' }, allowed).join(), /^server\/a\.ts: .*0×, 1 listed; correct the entry$/);
    assert.match(mtimeFaults({}, allowed).join(), /^server\/a\.ts: .*0×, 1 listed; correct the entry$/);
  })) p++; else f++;

  if (test(`${ROOTS.join('/, ')}/: two files are ordered by mtime only where ALLOWED lists it`, () => {
    const faults = mtimeFaults(files, ALLOWED);
    assert.deepStrictEqual(faults, [], faults.join('\n    '));
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

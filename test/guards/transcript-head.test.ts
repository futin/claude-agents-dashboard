/**
 * Pins how a fact from the head of a transcript is read (#1005): with `firstRecordedCwd` or `sessionHead` in `server/lib/transcript-head.ts`, which stop at
 * the line that has the answer. `/kaizen` runs the generated copy, `plugin/lib/transcript-head.mjs`.
 *
 * Both `--latest` resolvers used to analyze a whole session, its subagents' transcripts included, and keep only its `cwd`. So `analyzeSession(…)` and
 * `analyzeSessionAsync(…)` may not be called for the `cwd` alone, and no other file may declare a head reader of its own.
 *
 * There is no exception list: a caller that needs the whole analysis keeps it in a variable, and reads the `cwd` from there.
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

const HOMES = ['plugin/lib/transcript-head.mjs', 'server/lib/transcript-head.ts'];
const READERS = ['headLines', 'sessionHead', 'firstRecordedCwd'];
const ANALYZERS = new Set(['analyzeSession', 'analyzeSessionAsync']);

/** Whether `node` is a call of an analyzer, under any `await`, parentheses, `!`, `as` or `?? …` / `|| …` fallback. */
function isAnalysis(node: ts.Node | undefined): boolean {
  if (!node) return false;
  if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)) return isAnalysis(node.expression);
  if (ts.isBinaryExpression(node)) return isAnalysis(node.left);
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  return ANALYZERS.has(ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : '');
}

/** What `src` does against the two rules, in source order: `cwd of an analysis`, `declares <reader>`. Parsed, so a comment or a string does not count. */
export function headFaults(rel: string, src: string): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'cwd' && isAnalysis(node.expression)) out.push('cwd of an analysis');
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'cwd' && isAnalysis(node.expression)) {
      out.push('cwd of an analysis');
    }
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && isAnalysis(node.initializer)
      && node.name.elements.some(el => (el.propertyName ?? el.name).getText() === 'cwd')) out.push('cwd of an analysis');
    if ((ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) && node.name && ts.isIdentifier(node.name) && READERS.includes(node.name.text)) {
      out.push(`declares ${node.name.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true));
  return out;
}

/** Every `.ts` and `.mjs` file under `dir`, tests aside, as repo-relative path → text. */
function sources(root: string, dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'test') continue;
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) sources(root, rel, out);
    else if (/\.(?:ts|mjs)$/.test(entry.name)) out[rel] = fs.readFileSync(path.join(root, rel), 'utf8');
  }
  return out;
}

export function run(): number {
  console.log('\n=== transcript head ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const CWD = ['cwd of an analysis'];

  const cases: [string, string, string[]][] = [
    ['the cwd taken straight off the call', 'const c = analyzeSession(t.file, t.id)?.cwd ?? null;', CWD],
    ['the same with no optional chain, and off a namespace', "const c = an.analyzeSession(f)!.cwd; const d = analyzeSession(f)['cwd'];", [...CWD, ...CWD]],
    ['the cwd off the awaited call', 'async function a() { return (await analyzeSessionAsync(f, id)).cwd; }', CWD],
    ['the cwd destructured from the call', 'const { cwd } = analyzeSession(f);', CWD],
    ['the cwd destructured under another name, with a fallback', 'const { id, cwd: here } = (await analyzeSessionAsync(f)) ?? {};', CWD],
    ['another field, or the analysis kept in a variable, is no fault', 'const n = analyzeSession(f)?.turns; const { id } = analyzeSession(f); const a = analyzeSession(f); use(a.cwd, a.turns);', []],
    ['the cwd of something else is no fault', 'const c = sessionHead(f).cwd; const { cwd } = readTranscript(f); const d = reanalyzeSession(f).cwd;', []],
    ['a comment or a string is no fault', "// analyzeSession(f)?.cwd\n/** function headLines() */\nconst s = 'analyzeSession(f)?.cwd';", []],
    ['a declared reader, as a function, a generator or a constant', 'function sessionHead(f) {}\nexport function* headLines(f) {}\nconst firstRecordedCwd = (f) => null;',
      ['declares sessionHead', 'declares headLines', 'declares firstRecordedCwd']],
    ['an import, a call or a longer name declares nothing', "import { headLines } from './transcript-head.js';\nfor (const l of headLines(f)) {}\nfunction sessionHeadOf(f) {}", []]
  ];
  for (const [name, src, want] of cases) {
    if (test(`scanner: ${name}`, () => assert.deepStrictEqual(headFaults('a.ts', src), want))) p++; else f++;
  }

  const files = Object.assign({}, ...['server', 'scripts', 'plugin'].map(dir => sources(root, dir))) as Record<string, string>;
  if (test('both copies of transcript-head declare every reader this guard looks for', () => {
    for (const home of HOMES) assert.deepStrictEqual(headFaults(home, files[home] ?? '').sort(), READERS.map(r => `declares ${r}`).sort(), home);
  })) p++; else f++;

  if (test('no other file under server/, scripts/ and plugin/ analyzes a session for its cwd or declares a head reader', () => {
    const faults = Object.entries(files).filter(([rel]) => !HOMES.includes(rel)).flatMap(([rel, src]) => headFaults(rel, src).map(x => `${rel}: ${x}`));
    assert.deepStrictEqual(faults.sort(), [], 'read the head with server/lib/transcript-head.ts, which stops at the line that has the answer');
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

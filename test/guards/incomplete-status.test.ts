/**
 * Keeps `incomplete` from being read as "the turn is over" (#940). The status covers two states: a turn that ended and waits for the user, and a turn that
 * went silent in the middle of one long command. The row says which through `Session.turnOpen` (`docs/subsystems/session-status.md`), so code that compares a
 * status with `incomplete` names `turnOpen` in the same function, or stands in {@link EXCEPTIONS} with the reason why the difference does not matter to it.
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

const STATUS = 'incomplete';
const ROOTS = ['server', 'client/src', 'shared'] as const;

const ASKS_THE_PROCESS = 'refuses a row with stopState or processLive itself; with no process left, a silent turn is what a resume is for';
const COPIES_A_TERMINAL =
  'a terminal row has no processLive, and a killed session keeps an open turn while another claude shares its folder: refusing would leave it without a copy';

/** `file#function` → why it may compare without `turnOpen`. A known defect does not belong here without the issue that removes it. */
const EXCEPTIONS: Record<string, string> = {
  'client/src/lib/resume.ts#resumeEligible': ASKS_THE_PROCESS,
  'client/src/lib/resume.ts#handOverState': ASKS_THE_PROCESS,
  'client/src/lib/resume.ts#stillRunningNote': 'shows its note only for a row with processLive, and a silent turn is still running too',
  'client/src/lib/continueOn.ts#copyable': COPIES_A_TERMINAL,
  'server/lib/resume-target.ts#copyTarget': COPIES_A_TERMINAL,
};

const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

/** Whether this literal is compared: an operand of an equality, a `case`, or a member of a list asked with `[…].includes(x)` or put in a `new Set([…])`. */
function isCompared(literal: ts.Node): boolean {
  const parent = literal.parent;
  if (ts.isBinaryExpression(parent)) return EQUALITY.has(parent.operatorToken.kind);
  if (ts.isCaseClause(parent)) return true;
  if (!ts.isArrayLiteralExpression(parent)) return false;
  const user = parent.parent;
  return (ts.isPropertyAccessExpression(user) && user.name.text === 'includes') || (ts.isNewExpression(user) && user.expression.getText() === 'Set');
}

/** The function's own name, or that of the variable or property it is assigned to. */
function functionName(fn: ts.Node): string {
  const named = (fn as ts.FunctionLikeDeclaration).name ?? (fn.parent as ts.VariableDeclaration | undefined)?.name;
  return named && ts.isIdentifier(named) ? named.text : '(anonymous)';
}

function namesTurnOpen(node: ts.Node): boolean {
  return (ts.isIdentifier(node) && node.text === 'turnOpen') || !!ts.forEachChild(node, child => namesTurnOpen(child) || undefined);
}

/** The functions in `src` that compare with {@link STATUS} and do not name `turnOpen`, once per comparison. Parsed, so a comment counts for neither. */
export function blindReaders(src: string, file = 'scanned.tsx'): string[] {
  const source = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && node.text === STATUS && isCompared(node)) {
      const fn = ts.findAncestor(node, ts.isFunctionLike);
      if (!namesTurnOpen(fn ?? source)) found.push(fn ? functionName(fn) : '(module)');
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sourceFiles(abs);
    return /\.tsx?$/.test(e.name) ? [abs] : [];
  });
}

export function run(): number {
  console.log('\n=== incomplete status ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const blind = ROOTS.flatMap(dir => sourceFiles(path.join(root, dir))).flatMap(abs => {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    return blindReaders(fs.readFileSync(abs, 'utf8'), rel).map(fn => `${rel}#${fn}`);
  });

  if (test('every comparison with `incomplete` names turnOpen in the same function, or is a listed exception', () => {
    const faults = blind.filter(at => !(at in EXCEPTIONS));
    assert.deepStrictEqual(faults, [], `\`incomplete\` does not say that the turn is over, read Session.turnOpen: ${faults.join(', ')}`);
  })) p++; else f++;

  if (test('every exception still compares without turnOpen', () => {
    assert.deepStrictEqual(Object.keys(EXCEPTIONS).filter(at => !blind.includes(at)), []);
  })) p++; else f++;

  if (test('mirror: each direct form of the comparison is caught; naming turnOpen beside it, a list, a type, an assignment and a comment are not', () => {
    const cases: [string, string[]][] = [
      ["function over(s) { return s.status === 'incomplete'; }", ['over']],
      ["const over = (s) => 'incomplete' !== s.status;", ['over']],
      ["const n = rows.filter(s => s.status == 'incomplete').length;", ['(anonymous)']],
      ["function f(s) { switch (s.status) { case 'incomplete': return 1; } }", ['f']],
      ["function f(s) { return ['idle', 'incomplete'].includes(s.status); }", ['f']],
      ["const OVER = new Set(['idle', 'incomplete']);", ['(module)']],
      ["const over = s.status === `incomplete`;", ['(module)']],
      ["function f(s) { // turnOpen\n return s.status === 'incomplete'; }", ['f']],
      ["function g(s) { return s.turnOpen; }\nfunction f(s) { return s.status === 'incomplete'; }", ['f']],
      ["function f(s) { return s.status === 'incomplete' && !s.turnOpen; }", []],
      ["function f({ status, turnOpen }) { return status === 'incomplete' && !turnOpen; }", []],
      ["const ALL = ['working', 'incomplete'];\ntype S = 'idle' | 'incomplete';\nfunction f() { let s; s = 'incomplete'; return s; } // === 'incomplete'", []],
    ];
    for (const [src, want] of cases) assert.deepStrictEqual(blindReaders(src), want, src);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

/**
 * Pins that the route table in `server/index.ts` hands every handler's promise back to the error floor around it (#1018).
 *
 * The floor answers for a handler that throws, but it sees only what the table returns. A handler called with `void`, or as a bare statement, fails where
 * nobody knows its response, and the request is never answered. That was repaired handler by handler twice (#377, #479) before the floor. There is no
 * exception list: no route has a reason to keep its promise back.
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

/** Whether the value of `node` is what a `return` gives back: through parentheses, a branch of `a ? b : c`, or a chained `.then(…)`. */
function isReturned(node: ts.Node): boolean {
  const { parent } = node;
  if (ts.isReturnStatement(parent)) return true;
  if (ts.isParenthesizedExpression(parent)) return isReturned(parent);
  if (ts.isConditionalExpression(parent)) return parent.condition !== node && isReturned(parent);
  if (ts.isPropertyAccessExpression(parent)) return ts.isCallExpression(parent.parent) && parent.parent.expression === parent && isReturned(parent.parent);
  return false;
}

/** The `serve*` calls inside `createRequestListener`: how many there are, and the line text of each one that is not returned. */
export function handlerCalls(src: string): { calls: number; loose: string[] } {
  const file = ts.createSourceFile('index.ts', src, ts.ScriptTarget.Latest, true);
  const listener = file.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === 'createRequestListener');
  if (!listener) throw new Error('createRequestListener not found in server/index.ts');
  let calls = 0;
  const loose: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^serve[A-Z]/.test(node.expression.text)) {
      calls++;
      if (!isReturned(node)) loose.push(src.split('\n')[file.getLineAndCharacterOfPosition(node.getStart()).line]!.trim());
    }
    ts.forEachChild(node, visit);
  };
  visit(listener);
  return { calls, loose };
}

export function run(): number {
  console.log('\nrequest floor (every handler is returned to it)');
  let p = 0;
  let f = 0;

  if (test('every serve* call in the route table is returned, none behind a void', () => {
    const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
    const { calls, loose } = handlerCalls(fs.readFileSync(path.join(root, 'server/index.ts'), 'utf8'));
    assert.deepStrictEqual(loose, [], 'return these handlers\' promises, or a throw in one leaves its request without an answer');
    assert.ok(calls > 50, `only ${calls} handler calls found — the table moved out of createRequestListener`);
  })) p++; else f++;

  const table = (line: string): string => `export function createRequestListener(config) {\n  const route = (req, res) => {\n    ${line}\n  };\n}`;

  for (const line of [
    'void serveX(config, res);',
    'return void serveX(config, res);',
    'return void (a ? serveX(res) : serveY(res));',
    'serveX(config, res);',
    'if (a) serveX(config, res);',
    'return other().then(() => { serveX(res); });',
    'return void serveX(res).catch(() => {});',
  ]) {
    if (test(`reports \`${line}\``, () => { assert.ok(handlerCalls(table(line)).loose.length > 0); })) p++; else f++;
  }

  for (const line of ['return serveX(config, res);', 'if (a) return serveX(res);', 'return (a ? serveX(res) : serveY(res));', 'return serveX(res).then(done);']) {
    if (test(`accepts \`${line}\``, () => { assert.deepStrictEqual(handlerCalls(table(line)).loose, []); })) p++; else f++;
  }

  if (test('throws on a source without createRequestListener', () => {
    assert.throws(() => handlerCalls('export function other() {}'), /createRequestListener not found/);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

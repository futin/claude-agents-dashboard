/**
 * No `'data'` listener under server/, plugin/ or scripts/ turns each chunk into text on its own (#1008). A pipe read can end inside a UTF-8 character, and each
 * half then decodes to U+FFFD: a routine's log and the board's launch error showed `�� done` for `✓ done`. The stream decodes (`setEncoding`), or a
 * `StringDecoder` does, or the listener keeps the Buffers and joins them. There is no shared helper to ask for: plugin/lib/run-routine.mjs imports nothing
 * from server/.
 *
 * Found: `.toString()`, `String()`, a template, `+` or `+=` on the chunk, in the listener or in a function of the same file it hands the chunk to, on a stream
 * that nothing around the listener called `setEncoding` on. A listener this cannot read (imported, or a member of an object) is reported too. Not seen: a chunk given
 * another name first, one handed to another file's function, and a `for await` over the stream.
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

/** `<file>: <stream>` of each listener that decodes chunk by chunk and is right as it is, with why. */
const ALLOWED: Record<string, string> = {
  'plugin/lib/run-routine.mjs: process.stdin': 'watchSteps: the wrapper writes only digits and newlines to that pipe',
  'plugin/skills/git-sync/tools/bounded-run.mjs: child.stdio[RESULT_FD]': 'the result pipe holds only an exit code',
};

const LISTEN = new Set(['on', 'once', 'addListener', 'prependListener', 'prependOnceListener']);

type Fn = ts.FunctionLikeDeclaration;
const isFn = (node: ts.Node | undefined): node is Fn => node !== undefined
  && (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node));

/** The streams whose `'data'` listener in `src` turns a chunk into text by itself, in source order, as written less `?` and `!`. */
export function chunkTextStreams(src: string): string[] {
  const found: string[] = [];
  if (!/['"`]data['"`]/.test(src)) return found;
  const file = ts.createSourceFile('scanned.ts', src, ts.ScriptTarget.Latest, true);

  /** The stream a chain like `x.setEncoding('utf8').on('end', f)` starts from, and whether the chain sets an encoding. */
  const chain = (node: ts.Expression): { stream: string; encoded: boolean } => {
    let encoded = false;
    let at = node;
    while (ts.isCallExpression(at) && ts.isPropertyAccessExpression(at.expression)
      && (LISTEN.has(at.expression.name.text) || at.expression.name.text === 'setEncoding')) {
      if (at.expression.name.text === 'setEncoding') encoded = true;
      at = at.expression.expression;
    }
    return { stream: at.getText(file).replace(/\?(?=\.)|!(?=\.|$)|\s+/g, ''), encoded };
  };

  const functions = new Map<string, Fn>();
  const encodings: { stream: string; scope: ts.Node }[] = [];
  const scopeOf = (node: ts.Node): ts.Node => {
    let at = node.parent;
    while (at.parent && !ts.isFunctionLike(at)) at = at.parent;
    return at;
  };
  const collect = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name) functions.set(node.name.text, node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isFn(node.initializer)) functions.set(node.name.text, node.initializer);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'setEncoding') {
      encodings.push({ stream: chain(node).stream, scope: scopeOf(node) });
    }
    ts.forEachChild(node, collect);
  };
  collect(file);

  /** Whether `fn` turns its parameter `index` into text, itself or through a function of this file. */
  const makesText = (fn: Fn, index: number, seen: Set<string>): boolean => {
    const param = fn.parameters[index]?.name;
    const key = `${fn.pos}:${index}`;
    if (!param || !ts.isIdentifier(param) || !fn.body || seen.has(key)) return false;
    seen.add(key);
    const isChunk = (node: ts.Expression): boolean => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)
      ? isChunk(node.expression) : ts.isIdentifier(node) && node.text === param.text;
    let hit = false;
    const look = (node: ts.Node): void => {
      if (hit) return;
      if (ts.isBinaryExpression(node) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.PlusEqualsToken].includes(node.operatorToken.kind)) {
        hit = isChunk(node.left) || isChunk(node.right);
      } else if (ts.isTemplateSpan(node)) {
        hit = isChunk(node.expression);
      } else if (ts.isCallExpression(node)) {
        const to = node.expression;
        if (ts.isPropertyAccessExpression(to)) hit = to.name.text === 'toString' && isChunk(to.expression);
        else if (ts.isIdentifier(to)) {
          const local = functions.get(to.text);
          hit = node.arguments.some((arg, i) => isChunk(arg) && (local ? makesText(local, i, seen) : to.text === 'String'));
        }
      }
      if (!hit) ts.forEachChild(node, look);
    };
    look(fn.body);
    return hit;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && LISTEN.has(node.expression.name.text)
      && node.arguments.length > 1 && ts.isStringLiteralLike(node.arguments[0]) && node.arguments[0].text === 'data') {
      const { stream, encoded } = chain(node.expression.expression);
      const around = (scope: ts.Node): boolean => scope.pos <= node.pos && scope.end >= node.end;
      if (!encoded && !encodings.some(e => e.stream === stream && around(e.scope))) {
        const given = node.arguments[1];
        const listener = ts.isIdentifier(given) ? functions.get(given.text) : given;
        if (!isFn(listener) || makesText(listener, 0, new Set())) found.push(stream);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Every source file under `dir`, test files left out. */
function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' || e.name === 'test' ? [] : sourceFiles(full);
    return /\.[cm]?[jt]s$/.test(e.name) && !/\.test\.[cm]?[jt]s$/.test(e.name) ? [full] : [];
  });
}

export function run(): number {
  console.log('\n=== chunk decoding ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

  if (test("server/, plugin/ and scripts/: no 'data' listener decodes a chunk by itself, but for the ones ALLOWED lists", () => {
    const found = ['server', 'plugin', 'scripts'].flatMap(dir => sourceFiles(path.join(root, dir))).flatMap(abs =>
      chunkTextStreams(fs.readFileSync(abs, 'utf8')).map(stream => `${path.relative(root, abs).split(path.sep).join('/')}: ${stream}`));
    assert.deepStrictEqual(found.filter(at => !(at in ALLOWED)), [], "call setEncoding('utf8') on the stream, or decode through a StringDecoder");
    assert.deepStrictEqual(Object.keys(ALLOWED).filter(at => !found.includes(at)), [], 'ALLOWED lists a listener that is gone');
  })) p++; else f++;

  if (test('mirror: each way to turn a chunk into text is caught, in the listener or in a function it hands the chunk to', () => {
    const cases: [string, string[]][] = [
      ["child.stdout.on('data', (c) => { const s = c.toString(); out = keep(out, s); });", ['child.stdout']],
      ["child.stderr?.on('data', (c: Buffer | string) => { tail = (tail + c.toString()).slice(-9); });", ['child.stderr']],
      ["s.on('data', chunk => (out += chunk));", ['s']],
      ["s.once('data', function (chunk) { lines = (partial + chunk).split('\\n'); });", ['s']],
      ["s.addListener('data', c => { out = `${out}${c}`; });", ['s']],
      ["s.on('data', c => out.push(String(c)));", ['s']],
      ["s.on('error', fail).on('data', c => { out += c as string; });", ['s']],
      ["const keep = (s, chunk) => { const t = s + chunk; return t.slice(-9); };\nchild.stdout!.on('data', c => { out = keep(out, c); });", ['child.stdout']],
      ["function onData(c) { out += c; }\ns.on('data', onData);", ['s']],
      ["import { onData } from './x.js';\ns.on('data', onData);\ns.on('data', sink.write);", ['s', 's']],
      ["a.setEncoding('utf8');\na.on('data', c => { x += c; });\nb.on('data', c => { y += c; });", ['b']],
      ["function one(s) { s.setEncoding('utf8'); }\nfunction two(s) { s.on('data', c => { out += c; }); }", ['s']],
    ];
    for (const [src, want] of cases) assert.deepStrictEqual(chunkTextStreams(src), want, src);
  })) p++; else f++;

  if (test('mirror: a stream that decodes, a StringDecoder, joined Buffers, a counted length and a comment are not', () => {
    for (const src of [
      "child.stdout?.setEncoding('utf8').on('data', (d: string) => { out += d; });",
      "res.setEncoding('utf8');\nres.on('data', (chunk: string) => { body += chunk; });",
      "s.setEncoding('utf8').on('error', fail).on('data', c => { out += c; });",
      "s.setEncoding('utf8');\nqueueMicrotask(() => { s.on('data', c => { out += c; }); });",
      "const decoder = new StringDecoder('utf8');\ns.on('data', c => { out = (out + decoder.write(c)).slice(-9); });",
      "s.on('data', (c: Buffer) => { size += c.length; chunks.push(c); });\ns.on('end', () => done(Buffer.concat(chunks).toString()));",
      "const add = (into, c) => { into.push(c); };\ns.on('data', c => add(chunks, c));",
      "s.on('data', () => { seen = true; });\ns.on('end', c => { out += c; });",
      "// s.on('data', c => { out += c; });",
    ]) assert.deepStrictEqual(chunkTextStreams(src), [], src);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

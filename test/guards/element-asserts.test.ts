/**
 * No suite hands a DOM node to an `assert.*equal` call (#972). When such a call fails, Node builds its message by inspecting both values to a depth of
 * 1000. For an element React has mounted that text was 103 MB at depth 14 (2026-12-27) and still growing, so the process eats the machine's memory instead
 * of reporting one failed case. Compare something small: `assert.ok(!root.querySelector(…), 'no …')`, `assert.ok(document.activeElement === field, '…')`,
 * or a text.
 *
 * The type checker reads the calls, not a pattern, so an element that arrives through a variable or a helper is found too, and so is a list of them. Not
 * found: an element typed `any` or `unknown`, and one inside an object literal. `assert.ok(element)` is right as it is: it fails only without an element.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { listSuites } from '../suites.js';
import { findRepoRoot } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** What a suite with a DOM names: the shared browser, or a DOM library of its own. The others are not read, which keeps the program small. */
const HAS_DOM = /client-dom|happy-dom|jsdom/;

/** Whether a value of type `type` can be a DOM node, or a list of them. */
function holdsNode(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (type.isUnionOrIntersection()) return type.types.some(t => holdsNode(t, checker));
  if (type.getProperty('nodeType') && type.getProperty('ownerDocument')) return true;
  const item = checker.getIndexTypeOfType(type, ts.IndexKind.Number);
  return item !== undefined && item !== type && holdsNode(item, checker);
}

/** Whether `call` is of one of Node's equality asserts, under whatever name it is imported. Read from the symbol: resolving each call would type the client. */
function isEqualityAssert(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  let symbol = checker.getSymbolAtLocation(call.expression);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  return symbol !== undefined && /equal$/i.test(symbol.name)
    && (symbol.declarations ?? []).some(d => /\/@types\/node\/assert(\/strict)?\.d\.ts$/.test(d.getSourceFile().fileName));
}

/** Every equality assert in `file` that is given a DOM node, as `<line>: <call>`. */
function elementAsserts(file: ts.SourceFile, checker: ts.TypeChecker): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isEqualityAssert(node, checker) && node.arguments.some(arg => holdsNode(checker.getTypeAtLocation(arg), checker))) {
      found.push(`${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}: ${node.getText(file).replace(/\s+/g, ' ')}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** The scanner's own cases, one call per line, typed in the same program as the suites. `true`: the line is a fault. */
const CASES: [name: string, line: string, fault: boolean][] = [
  ['a query compared with null', `assert.strictEqual(root.querySelector('.a'), null);`, true],
  ['a DOM property as the expected value', `assert.equal(null, document.activeElement);`, true],
  ['an element in a variable', `assert.notStrictEqual(held, null);`, true],
  ['an element from a helper', `assert.deepStrictEqual(find(), undefined);`, true],
  ['an array of elements', `assert.deepStrictEqual([...root.querySelectorAll('i')], []);`, true],
  ['a NodeList', `assert.deepEqual(root.childNodes, []);`, true],
  ['a named import under another name', `same(root.closest('a'), null);`, true],
  ['the strict module', `strict.equal(root.parentElement, null);`, true],
  ['a text of an element', `assert.strictEqual(root.querySelector('.a')?.textContent ?? null, null);`, false],
  ['a count of elements', `assert.strictEqual(root.querySelectorAll('i').length, 0);`, false],
  ['a list of texts', `assert.deepStrictEqual([...root.children].map(c => c.textContent), ['a']);`, false],
  ['a comparison inside assert.ok', `assert.ok(document.activeElement === held, 'focused');`, false],
  ['assert.ok on an element', `assert.ok(root.querySelector('.a'));`, false],
  ['an equal of something else', `other.strictEqual(held, null);`, false],
];

const HEAD = [
  `import assert, { strictEqual as same } from 'node:assert';`,
  `import strict from 'node:assert/strict';`,
  `declare const root: Element; declare const other: { strictEqual(a: unknown, b: unknown): void };`,
  `const held = root.querySelector('b'); const find = () => [...root.children].find(c => c.id);`,
];

export function run(): number {
  console.log('\n=== no DOM node in an equality assert ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

  const { config } = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent({ ...config, include: [], files: [] }, ts.sys, root);
  const casesFile = path.join(root, 'test', 'guards', '__element-asserts-cases__.ts');
  const casesText = [...HEAD, ...CASES.map(([, line]) => line)].join('\n');
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists } = host;
  host.fileExists = name => name === casesFile || fileExists(name);
  host.getSourceFile = (name, target, ...rest) =>
    (name === casesFile ? ts.createSourceFile(name, casesText, target, true) : getSourceFile(name, target, ...rest));
  const suites = listSuites(root).filter(s => HAS_DOM.test(fs.readFileSync(path.join(root, s), 'utf8')));
  const program = ts.createProgram([...suites.map(s => path.join(root, s)), casesFile], options, host);
  const checker = program.getTypeChecker();

  const faulty = new Set(elementAsserts(program.getSourceFile(casesFile)!, checker).map(s => Number(s.split(':')[0]) - HEAD.length - 1));
  CASES.forEach(([name, , fault], i) => tally(test(`${name}: ${fault ? 'found' : 'left alone'}`, () => assert.strictEqual(faulty.has(i), fault))));

  tally(test('no suite, nor a helper a suite imports, compares a DOM node', () => {
    const files = program.getSourceFiles().map(file => ({ file, rel: path.relative(root, file.fileName).split(path.sep).join('/') }))
      .filter(({ file, rel }) => rel.startsWith('test/') && file.fileName !== casesFile);
    assert.ok(suites.length > 0 && files.length >= suites.length, `${files.length} files read for ${suites.length} suites`);
    const faults = files.flatMap(({ file, rel }) => elementAsserts(file, checker).map(s => `${rel}:${s}`));
    assert.deepStrictEqual(faults, [], '\n      ' + faults.join('\n      '));
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

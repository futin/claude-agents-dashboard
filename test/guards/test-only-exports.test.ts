/**
 * Pins that no export exists only for the tests, unless its comment says so (#1077).
 *
 * A function that production stopped calling stays green for as long as its suite calls it, so the suite then proves code that nobody runs: ten such exports
 * had gathered by #1027. The way out is to point the tests at what production calls. A real test helper (a cache reset, a counter, a swapped runner) stays,
 * and its doc comment starts with `Test seam:`. There is no list of exceptions here: the comment is the exception.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { LIB_MODULES } from '../../scripts/gen-plugin-lib.js';
import { findRepoRoot } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Where an export is checked. */
const DECLARING = ['server/', 'shared/', 'client/src/'];
/** Where a use counts: the same, and what runs outside the server and the client. */
const USING = [...DECLARING, 'scripts/', 'plugin/'];
const PLUGIN_TESTS = /^plugin\/skills\/[^/]+\/test\//;
const SEAM = 'Test seam';

/** Each generated plugin module → its source: an import of the copy is a use of the source, and the copy itself uses nothing. */
const GENERATED: ReadonlyMap<string, string> = new Map(LIB_MODULES.map(m => [`plugin/lib/${m.out}`, m.source]));

interface Scan {
  /** One line per export that only tests can be using. */
  faults: string[];
  /** How many exports were checked. */
  checked: number;
}

/** The scanned file a relative `spec` in `from` means, or null: a package, a `node:` built-in, or a file outside the scan. */
function resolveSpec(from: string, spec: string, files: Record<string, string>): string | null {
  if (!spec.startsWith('.')) return null;
  const at = path.posix.join(path.posix.dirname(from), spec);
  const bare = at.replace(/\.jsx?$/, '');
  const hit = [at, `${bare}.ts`, `${bare}.tsx`, `${at}/index.ts`, `${at}/index.tsx`].find(rel => files[rel] !== undefined || GENERATED.has(rel));
  return hit === undefined ? null : GENERATED.get(hit) ?? hit;
}

/** Whether the doc comment directly above `node` names it a test seam. Only the nearest one: a comment over a group speaks for its first member. */
function isSeam(node: ts.Node, src: string): boolean {
  const above = ts.getLeadingCommentRanges(src, node.getFullStart())?.at(-1);
  if (!above) return false;
  const text = src.slice(above.pos, above.end);
  return text.startsWith('/**') && text.includes(SEAM);
}

/** Every function, class and variable `file` exports by name, each with the identifier that declares it and the statement its comment sits on. */
function exportsOf(file: ts.SourceFile): { name: ts.Identifier; statement: ts.Statement }[] {
  const declared: { name: ts.Identifier; statement: ts.Statement; exported: boolean }[] = [];
  const listed = new Set<string>();
  for (const statement of file.statements) {
    if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const el of statement.exportClause.elements) if (el.name.text !== 'default') listed.add((el.propertyName ?? el.name).text);
      continue;
    }
    const flags = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []).map(m => m.kind) : [];
    if (flags.includes(ts.SyntaxKind.DefaultKeyword)) continue;
    const exported = flags.includes(ts.SyntaxKind.ExportKeyword);
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
      declared.push({ name: statement.name, statement, exported });
    } else if (ts.isVariableStatement(statement)) {
      const add = (name: ts.BindingName): void => {
        if (ts.isIdentifier(name)) declared.push({ name, statement, exported });
        else for (const el of name.elements) if (ts.isBindingElement(el)) add(el.name);
      };
      for (const d of statement.declarationList.declarations) add(d.name);
    }
  }
  // An overloaded function declares its name once per signature: the first carries the comment.
  const seen = new Set<string>();
  return declared.filter(d => (d.exported || listed.has(d.name.text)) && !seen.has(d.name.text) && seen.add(d.name.text));
}

/**
 * The exports in `files` (repo-relative path → text) that no production code uses and no comment calls a test seam. A use is an identifier in the declaring
 * file that is not a member's name, or an import or re-export of that name from that file, whatever it is called on arrival. Files outside `USING`, tests among them, use nothing.
 */
export function testOnlyExports(files: Record<string, string>): Scan {
  const checked: { rel: string; name: string; seam: boolean }[] = [];
  /** `file name` pairs, and `file *` where the importer's reads cannot be followed. */
  const used = new Set<string>();

  for (const [rel, src] of Object.entries(files)) {
    if (GENERATED.has(rel) || PLUGIN_TESTS.test(rel) || !USING.some(dir => rel.startsWith(dir))) continue;
    const file = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true);
    const own = DECLARING.some(dir => rel.startsWith(dir)) ? exportsOf(file) : [];
    for (const { name, statement } of own) checked.push({ rel, name: name.text, seam: isSeam(statement, src) });
    const names = new Set(own.map(d => d.name.text));
    /** Local name → the module it is a namespace of. */
    const spaces = new Map<string, string>();

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const spec = node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : null;
        if (spec === null) return; // `export { a }`: the export itself, not a use of it.
        const target = resolveSpec(rel, spec, files);
        if (target === null) return;
        const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
        if (bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) {
          for (const el of bindings.elements) used.add(`${target} ${(el.propertyName ?? el.name).text}`);
        } else if (bindings && ts.isNamespaceImport(bindings)) {
          spaces.set(bindings.name.text, target);
        } else if (ts.isExportDeclaration(node)) {
          used.add(`${target} *`); // `export *`, with or without a name.
        }
        return;
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const [arg] = node.arguments;
        const target = arg && ts.isStringLiteralLike(arg) ? resolveSpec(rel, arg.text, files) : null;
        if (target !== null) used.add(`${target} *`);
      }
      if (ts.isIdentifier(node)) {
        const space = spaces.get(node.text);
        if (space !== undefined) {
          const { parent } = node;
          if (ts.isPropertyAccessExpression(parent) && parent.expression === node) used.add(`${space} ${parent.name.text}`);
          else if (ts.isQualifiedName(parent) && parent.left === node) used.add(`${space} ${parent.right.text}`);
          else used.add(`${space} *`); // Handed on whole, or read by a computed name.
        }
        if (names.has(node.text) && !own.some(d => d.name === node) && !redeclares(node) && !isMember(node)) used.add(`${rel} ${node.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }

  const faults = checked
    .filter(e => !e.seam && !used.has(`${e.rel} ${e.name}`) && !used.has(`${e.rel} *`))
    .map(e => `${e.rel}: ${e.name} is exported, but no production code uses it. Move its tests to what production calls and delete it, `
      + `or start its comment with \`${SEAM}:\``);
  return { faults: faults.sort(), checked: checked.length };
}

/** A later overload or the implementation of a function: the same declaration again, not a use of it. */
function redeclares(node: ts.Identifier): boolean {
  return ts.isFunctionDeclaration(node.parent) && node.parent.name === node && ts.isSourceFile(node.parent.parent);
}

/** The name of a member (`store.lone`, `{ lone: 1 }`, `lone(): void` in an interface), which is not the export of that name. `{ lone }` is a use. */
function isMember(node: ts.Identifier): boolean {
  const { parent } = node;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === node;
  if (ts.isQualifiedName(parent)) return parent.right === node;
  if (ts.isBindingElement(parent)) return parent.propertyName === node;
  return (ts.isPropertyAssignment(parent) || ts.isClassElement(parent) || ts.isTypeElement(parent) || ts.isJsxAttribute(parent)) && parent.name === node;
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(abs, out);
    else if (/\.(tsx?|mjs)$/.test(entry.name)) out.push(abs);
  }
  return out;
}

export function run(): number {
  console.log('\n=== test-only exports ===\n');
  let p = 0, f = 0;

  /** The `file: name` head of each finding. */
  const found = (files: Record<string, string>): string[] => testOnlyExports(files).faults.map(line => line.split(' is exported')[0]!);
  const A = 'server/lib/a.ts';
  const B = 'server/lib/b.ts';
  const lone = 'export function lone() { return 1; }\n';

  const cases: [string, Record<string, string>, string[]][] = [
    ['an export nobody uses is found', { [A]: lone }, [`${A}: lone`]],
    ['a use in its own file counts', { [A]: `${lone}export const other = lone();\nconsole.log(other);` }, []],
    ['a member of the same name in its own file is not a use, a shorthand is',
      { [A]: `${lone}store.lone();\nconst o = { lone: 1 };\nconsole.log(o);`, [B]: `${lone}console.log({ lone });` }, [`${A}: lone`]],
    ['a comment, a {@link} and a string are not uses', { [A]: `${lone}// lone()\n/** See {@link lone}. */\nconst s = 'lone()';\nconsole.log(s);` }, [`${A}: lone`]],
    ['a named import counts', { [A]: lone, [B]: `import { lone } from './a.js';\nlone();` }, []],
    ['a named import under an alias counts', { [A]: lone, [B]: `import { lone as only } from './a.js';\nonly();` }, []],
    ['a named re-export counts', { [A]: lone, [B]: `export { lone } from './a.js';` }, []],
    ['a client import without an extension counts', { 'client/src/lib/a.ts': lone, 'client/src/B.tsx': `import { lone } from './lib/a';\nlone();` }, []],
    ['the same name in another file is not a use', { [A]: lone, [B]: lone, 'server/c.ts': `import { lone } from './lib/b.js';\nlone();` }, [`${A}: lone`]],
    ['an import from test/ is not a use', { [A]: lone, 'test/a.test.ts': `import { lone } from '../server/lib/a.js';\nlone();` }, [`${A}: lone`]],
    ['an import from a plugin suite is not a use',
      { [A]: lone, 'plugin/skills/x/test/a.test.mjs': `import { lone } from '../../../../server/lib/a.ts';\nlone();` }, [`${A}: lone`]],
    ['an import from scripts/ counts', { [A]: lone, 'scripts/a.ts': `import { lone } from '../server/lib/a.js';\nlone();` }, []],
    ['an import of a generated plugin copy is a use of its source',
      { 'shared/cron.ts': lone, 'plugin/lib/cron.mjs': lone, 'plugin/lib/run-routine.mjs': `import { lone } from './cron.mjs';\nlone();` }, []],
    ['a generated plugin copy is not a user',
      { 'shared/cron.ts': lone, 'plugin/lib/routine-file.mjs': `import { lone } from './cron.mjs';\nlone();` }, ['shared/cron.ts: lone']],
    ['a `Test seam` comment directly above passes', { [A]: `/** Test seam: calls it alone. */\n${lone}` }, []],
    ['a comment that says it in other words does not', { [A]: `/** Tests only. */\n${lone}` }, [`${A}: lone`]],
    ['a `Test seam` comment above the export before it does not', { [A]: `/** Test seam: a group. */\nexport function first() {}\n${lone}` }, [`${A}: lone`]],
    ['a `Test seam` line comment is not a doc comment', { [A]: `// Test seam: calls it alone.\n${lone}` }, [`${A}: lone`]],
    ['a constant and a class are checked', { [A]: 'export const LONE = 1;\nexport class Lone {}' }, [`${A}: LONE`, `${A}: Lone`]],
    ['a name exported from a list is checked', { [A]: 'function lone() {}\nexport { lone };' }, [`${A}: lone`]],
    ['a type, an interface and a default export are not', { [A]: 'export type T = 1;\nexport interface I { a: T }\nexport default function lone() {}' }, []],
    ['a namespace import counts the members it reads',
      { [A]: `${lone}export function read() {}`, [B]: `import * as a from './a.js';\na.read();` }, [`${A}: lone`]],
    ['a namespace import handed on whole counts them all', { [A]: lone, [B]: `import * as a from './a.js';\nconsole.log(a);` }, []],
    ['a dynamic import counts them all', { [A]: lone, [B]: `const a = await import('./a.js');\nconsole.log(a);` }, []],
    ['an overload is not a use', { [A]: 'export function lone(a: string): void;\nexport function lone(a: unknown): void { void a; }' }, [`${A}: lone`]],
  ];
  for (const [name, files, want] of cases) {
    if (test(name, () => assert.deepStrictEqual(found(files), want))) p++; else f++;
  }

  if (test('a finding names the file, the export and both ways out', () => {
    assert.deepStrictEqual(testOnlyExports({ [A]: lone }).faults, [
      `${A}: lone is exported, but no production code uses it. Move its tests to what production calls and delete it, or start its comment with \`Test seam:\``,
    ]);
  })) p++; else f++;

  if (test('server/, shared/, client/src/: every export is used outside the tests, or its comment starts with `Test seam:`', () => {
    const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
    const files: Record<string, string> = {};
    for (const dir of USING) {
      for (const abs of sourceFiles(path.join(root, dir))) files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
    }
    const { faults, checked } = testOnlyExports(files);
    assert.ok(checked > 1500, `only ${checked} exports seen: the scan looks in the wrong place`);
    assert.deepStrictEqual(faults, [], `${faults.length} found:\n    ${faults.join('\n    ')}`);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

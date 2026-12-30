/**
 * `server/lib/idle.ts` is a leaf: the idle reading and the `atDesk` rule live there so every held-wait store (`wait-store.ts` → `idle.ts`) loads without
 * the push path behind `notify.ts` — the scanner, remote state, config, `node:http` and `node:https`. `notify.ts` depends on idle, never the reverse.
 * Pinned as the exact set of specifiers the file imports, type-only ones included, so a new edge back into the push path fails here by name.
 * `child-run.ts`, which it runs `ioreg` through, is pinned with it.
 *
 * Those two pins see one step only, so a second pass walks every runtime import from `wait-store.ts` down and pins both lists it finds: the files reached and
 * the package or `node:` modules they load. A new edge anywhere below the stores fails here by name; a harmless new leaf costs one line.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Every module specifier a source text names in an `import`/`export … from`, a side-effect import or a dynamic `import()`, comments stripped. */
export function importSpecifiers(src: string): string[] {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const out = new Set<string>();
  for (const m of code.matchAll(/\b(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"\n]+)['"]/g)) out.add(m[1]);
  for (const m of code.matchAll(/\bimport\s*\(?\s*['"]([^'"\n]+)['"]/g)) out.add(m[1]);
  return [...out].sort();
}

/** Whether an import or export clause names bindings and each is `type`: such a declaration loads nothing, like `import type`. */
function allTypes(clause: ts.Node | undefined): boolean {
  return clause !== undefined && (ts.isNamedImports(clause) || ts.isNamedExports(clause)) && clause.elements.length > 0 && clause.elements.every(el => el.isTypeOnly);
}

/** The specifiers `src` loads when it runs: static imports and re-exports, `import x = require()`, `import()` and `require()`; type-only ones left out. */
function runtimeSpecifiers(src: string): string[] {
  const out: string[] = [];
  const note = (spec: ts.Node | undefined): void => { if (spec && ts.isStringLiteralLike(spec)) out.push(spec.text); };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (!clause?.isTypeOnly && (clause?.name || !allTypes(clause?.namedBindings))) note(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly && !allTypes(node.exportClause)) note(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) note(node.moduleReference.expression);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      note(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('scanned.ts', src, ts.ScriptTarget.Latest));
  return out;
}

/**
 * Everything `entry` loads when it runs, itself included: the files reached over relative imports (repo-relative, `.js` read as its `.ts`) and the package or
 * `node:` modules any of them imports, both sorted. `read` gives a file's text and throws for one that is not there.
 */
export function runtimeGraph(entry: string, read: (rel: string) => string): { files: string[]; modules: string[] } {
  const files = new Set([entry]);
  const modules = new Set<string>();
  for (const rel of files) { // a Set visits what is added while it is walked, and each file once
    for (const spec of runtimeSpecifiers(read(rel))) {
      if (spec.startsWith('.')) files.add(path.posix.join(path.posix.dirname(rel), spec).replace(/\.js$/, '.ts'));
      else modules.add(spec);
    }
  }
  return { files: [...files].sort(), modules: [...modules].sort() };
}

export function run(): number {
  console.log('\n=== idle.ts imports (a leaf below notify.ts) ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(test('the scanner sees named, type-only, side-effect and dynamic imports', () => {
    const src = `import a from 'x';\nimport type { B } from './b.js';\nimport './c.js';\nconst d = await import('./d.js');\n// import e from './e.js';`;
    assert.deepStrictEqual(importSpecifiers(src), ['./b.js', './c.js', './d.js', 'x']);
  }));

  r(test('server/lib/idle.ts imports exactly ./child-run.js and ./settings.js, and child-run.ts nothing but node:child_process', () => {
    const imports = (file: string) => importSpecifiers(fs.readFileSync(path.join(ROOT, 'server', 'lib', file), 'utf8'));
    assert.deepStrictEqual(imports('idle.ts'), ['./child-run.js', './settings.js']);
    assert.deepStrictEqual(imports('child-run.ts'), ['node:child_process']);
  }));

  r(test('the walk reports a module two steps down, ends on a cycle and does not follow a type import', () => {
    const tree: Record<string, string> = {
      'lib/a.ts': `import { b } from './b.js';\nimport type { T } from './types.js';\nimport { type U } from './types.js';\nexport type { V } from './types.js';`,
      'lib/b.ts': `import fs from 'node:fs';\nexport { c } from '../c.js';\n// import './gone.js';`,
      'c.ts': `import './lib/a.js';\nconst http = await import('node:http');`,
      'lib/types.ts': `import 'node:net';`,
    };
    assert.deepStrictEqual(runtimeGraph('lib/a.ts', rel => tree[rel] ?? assert.fail(`${rel} was read`)),
      { files: ['c.ts', 'lib/a.ts', 'lib/b.ts'], modules: ['node:fs', 'node:http'] });
  }));

  r(test('server/lib/wait-store.ts reaches exactly these files and modules, however many steps down', () => {
    const { files, modules } = runtimeGraph('server/lib/wait-store.ts', rel => fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    assert.deepStrictEqual(files, ['account-folders', 'atomic-write', 'child-run', 'idle', 'paths', 'read-fault', 'settings', 'wait-store'].map(name => `server/lib/${name}.ts`));
    assert.deepStrictEqual(modules, ['node:child_process', 'node:crypto', 'node:fs', 'node:os', 'node:path']);
  }));

  console.log(`\n  ${p}/${p + f} passed`);
  return f;
}

/**
 * Every request body `shared/types.ts` declares is named by the server that parses it and by the client that sends it.
 *
 * The defect this file exists to prevent: four handlers cast their body to an inline shape (`{ dirName?: unknown; kind?: unknown }`) while `shared` already
 * had a type for it, so renaming a field in `shared` compiled, passed the client's tests, and broke the route (#473). A `<Name>Request` or `<Name>Patch` that
 * no `server/` file names is a body the server reads by some other shape. Comments and imports do not count: neither ties a body to the type.
 *
 * The sending side has the same hole: a body that goes through an untyped `body: object` compiles whatever its fields are called (#864). So `client/src` names
 * every one of them too, but for the bodies only a hook script sends ({@link HOOK_ONLY}).
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findRepoRoot } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Blanks `/* … *\/` and `// …` comments; `://` inside a URL string is left alone. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** The request-body types `shared/types.ts` exports: every `interface` or `type` whose name ends in `Request` or `Patch`. */
export function requestTypeNames(sharedSrc: string): string[] {
  return [...sharedSrc.matchAll(/^export (?:interface|type) (\w+(?:Request|Patch))\b/gm)].map(m => m[1]);
}

/**
 * The inline optional-unknown object casts (`as { x?: unknown }`, the shape may span lines) left in `src`'s code, comments stripped. A body cast this way
 * names no shared type, so a field renamed on either side still compiles (#542).
 */
export function inlineBodyCasts(src: string): string[] {
  return [...stripComments(src).matchAll(/\bas\s*\{[^}]*\?:\s*unknown[^}]*\}/g)].map(m => m[0].replace(/\s+/g, ' '));
}

/** Drops the `import … from '…'` statements: an import nothing uses compiles here, so it proves no use. */
function stripImports(src: string): string {
  return src.replace(/^import\b[^;'"]*?\bfrom\s*['"][^'"]*['"];?/gm, '');
}

/** The names no file's code (comments and imports stripped) mentions as a whole word, in declaration order. */
export function unreferenced(names: string[], files: Record<string, string>): string[] {
  const code = Object.values(files).map(src => stripImports(stripComments(src)));
  return names.filter(n => !code.some(src => new RegExp(`\\b${n}\\b`).test(src)));
}

/** The bodies no client code sends, and who does. */
export const HOOK_ONLY: Record<string, string> = {
  NotifyEventRequest: 'the notify hook posts it',
  HookWaitRequest: 'the ask hook posts it',
  MessageWaitRequest: 'the message hook posts it',
  PermissionNotifyRequest: 'the permission hook posts it',
};

/** What is wrong with the client's side, one line per name: a body no client code names, or an exception that is no longer one. */
export function clientFaults(names: string[], files: Record<string, string>, except: Record<string, string>): string[] {
  const unnamed = unreferenced(names, files);
  return [
    ...unnamed.filter(n => !(n in except)).map(n => `${n}: no client code names it`),
    ...Object.keys(except).filter(n => !names.includes(n)).map(n => `${n}: excepted, but shared/types.ts has no such type`),
    ...Object.keys(except).filter(n => names.includes(n) && !unnamed.includes(n)).map(n => `${n}: excepted, but client code names it`),
  ];
}

/** The `.ts` and `.tsx` sources under `dir`, by path from the repo root. */
function sources(root: string, dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) out[path.relative(root, full)] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(path.join(root, dir));
  return out;
}

export function run(): number {
  console.log('\nrequest-types.test.ts');
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const names = requestTypeNames(fs.readFileSync(path.join(root, 'shared/types.ts'), 'utf8'));
  const files = sources(root, 'server');
  const client = sources(root, 'client/src');
  let p = 0, f = 0;

  if (test('shared/types.ts declares the request bodies this guard is about', () => {
    for (const n of [
      'NotifyPatch', 'NotifyEventRequest', 'OpenFolderRequest', 'GitQuickRequest', 'SpawnRequest',
      'RemoteAnswerRequest', 'HookWaitRequest', 'MessageWaitRequest', 'PermissionNotifyRequest', 'SessionStopRequest', 'PinWriteRequest', 'PinOrderRequest',
      'RoutineWriteRequest', 'RoutineCreateRequest', 'RoutinePatch', 'RoutineReconcileRequest', 'RoutineRunRequest', 'RoutineRevealRequest',
      'RoutineValidateRequest',
    ]) {
      assert.ok(names.includes(n), `${n} not found by requestTypeNames`);
    }
  })) p++; else f++;

  if (test('every <Name>Request and <Name>Patch in shared/types.ts is named by code under server/', () => {
    assert.deepStrictEqual(unreferenced(names, files), []);
  })) p++; else f++;

  if (test('a server that stops naming OpenFolderRequest is caught, by name', () => {
    const without = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.replace(/\bOpenFolderRequest\b/g, 'X')]));
    assert.deepStrictEqual(unreferenced(names, without), ['OpenFolderRequest']);
  })) p++; else f++;

  if (test('a mention inside a comment is not a reference', () => {
    assert.deepStrictEqual(unreferenced(['FooRequest'], { 'a.ts': '/** reads a FooRequest */\n// FooRequest\nconst x = 1;' }), ['FooRequest']);
    assert.deepStrictEqual(unreferenced(['FooRequest'], { 'a.ts': 'const b = body as Unvalidated<FooRequest>;' }), []);
  })) p++; else f++;

  if (test('every request body is named by code under client/src/, but for the ones a hook sends', () => {
    assert.deepStrictEqual(clientFaults(names, client, HOOK_ONLY), []);
  })) p++; else f++;

  if (test('AccountsCard.tsx no longer naming AccountSignInRequest is caught, by name', () => {
    const card = path.join('client', 'src', 'components', 'settings', 'AccountsCard.tsx');
    const without = { ...client, [card]: client[card].replace(/\bAccountSignInRequest\b/g, 'X') };
    assert.deepStrictEqual(clientFaults(names, without, HOOK_ONLY), ['AccountSignInRequest: no client code names it']);
  })) p++; else f++;

  if (test('an import alone is not a reference: the body it was for may have lost its type', () => {
    const imported = "import type {\n  BarPatch, FooRequest\n} from './types';\nimport './side.css';\n";
    assert.deepStrictEqual(unreferenced(['FooRequest'], { 'a.ts': imported + 'send({});' }), ['FooRequest']);
    assert.deepStrictEqual(unreferenced(['FooRequest'], { 'a.ts': imported + 'send({} satisfies FooRequest);' }), []);
  })) p++; else f++;

  if (test('client side: a comment is not a reference, and an exception that is none any more is a fault', () => {
    const sent = { 'a.tsx': 'send({} satisfies FooRequest);' };
    assert.deepStrictEqual(clientFaults(['FooRequest'], { 'a.tsx': '// a FooRequest\n{/* FooRequest */}' }, {}), ['FooRequest: no client code names it']);
    assert.deepStrictEqual(clientFaults(['FooRequest'], { 'a.tsx': '' }, { FooRequest: 'a hook' }), []);
    assert.deepStrictEqual(clientFaults(['FooRequest'], sent, { FooRequest: 'a hook' }), ['FooRequest: excepted, but client code names it']);
    assert.deepStrictEqual(clientFaults(['FooRequest'], sent, { GoneRequest: 'a hook' }), ['GoneRequest: excepted, but shared/types.ts has no such type']);
  })) p++; else f++;

  if (test('server/api.ts casts no request body to an inline { x?: unknown } shape', () => {
    assert.deepStrictEqual(inlineBodyCasts(files[path.join('server', 'api.ts')]), []);
  })) p++; else f++;

  if (test('an inline optional-unknown cast is caught on one line or across lines; an Unvalidated<T> cast and a comment are not', () => {
    assert.strictEqual(inlineBodyCasts('const b = x as { x?: unknown } | null;').length, 1);
    assert.strictEqual(inlineBodyCasts('const b = x as\n    { a?: unknown; b?: unknown } | null;').length, 1);
    assert.deepStrictEqual(inlineBodyCasts('const b = x as Unvalidated<FooRequest> | null;'), []);
    assert.deepStrictEqual(inlineBodyCasts('// was: as { x?: unknown }\nconst y = 1;'), []);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

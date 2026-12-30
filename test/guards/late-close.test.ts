/**
 * A write answered after its overlay was left must not close, or replace, the overlay that is open by then (#1013). `onClose` and its like act on whichever
 * one the page shows, so a job's late 200 closed the New job drawer and dropped its text. So a component that calls one after an `await`, or in a promise
 * callback, asks `useGone` (client/src/hooks/useGone.ts) first, or is listed here with the reason it need not.
 *
 * Source, not behaviour: it sees that the file uses the hook, not that every late call asks it. The mounted suites of the overlays test that.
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

const HOME = 'client/src/components';
/** The props that close an overlay or put another in its place. */
const EXITS = new Set(['onClose', 'onLaunched', 'onOpenSession', 'onOpenChat']);

/** Files with a late call that is right without the hook, each with why. */
const ALLOWED: Record<string, string> = {
  'SpawnPanel.tsx': 'every exit is refused while the launch is pending (`close` and `keepOpen`), so the answer always finds this panel open',
  'ContinueOn.tsx': 'the target checks: ChatDrawer\'s `openCopy` asks `useGone`, and SessionsView\'s `openChat` opens nothing over an open chat'
};

/** The {@link EXITS} that `src` calls late, by name in source order: after an `await` of a function around the call, or in a `.then`, `.catch` or `.finally`. */
export function lateCalls(src: string): string[] {
  const file = ts.createSourceFile('scanned.tsx', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  /** An `await` that `fn` itself runs before `call` does. The one around the call (`await onClose()`) comes after it. */
  const awaitsBefore = (fn: ts.Node, call: ts.Node): boolean => {
    let hit = false;
    const look = (node: ts.Node): void => {
      if (hit || (node !== fn && ts.isFunctionLike(node))) return;
      const waits = ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier !== undefined);
      const around = node.pos <= call.pos && node.end >= call.end;
      if (waits && node.getStart() < call.end && !(around && ts.isAwaitExpression(node))) hit = true;
      else ts.forEachChild(node, look);
    };
    look(fn);
    return hit;
  };
  const late = (call: ts.CallExpression): boolean => {
    for (let node: ts.Node = call; node.parent; node = node.parent) {
      if (!ts.isFunctionLike(node)) continue;
      if (awaitsBefore(node, call)) return true;
      const to = node.parent;
      if (ts.isCallExpression(to) && to.arguments.some(a => a === node) && ts.isPropertyAccessExpression(to.expression)
        && ['then', 'catch', 'finally'].includes(to.expression.name.text)) return true;
    }
    return false;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : '';
      if (EXITS.has(name) && late(node)) found.push(name);
      // The prop itself as the callback: `.then(onClose)`.
      if (['then', 'catch', 'finally'].includes(name)) for (const a of node.arguments) if (ts.isIdentifier(a) && EXITS.has(a.text)) found.push(a.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const USES_HOOK = /\buseGone\(\)/;

/** What is wrong with `files` (path under {@link HOME} → source), one line each. */
export function problems(files: Map<string, string>, allowed: Record<string, string> = ALLOWED): string[] {
  const out: string[] = [];
  for (const [file, src] of files) {
    const calls = file in allowed || USES_HOOK.test(src) ? [] : lateCalls(src);
    if (calls.length) out.push(`${file}: calls ${calls.join(', ')} after a wait — ask useGone() first: another overlay may be open by then`);
  }
  for (const file of Object.keys(allowed)) if (!lateCalls(files.get(file) ?? '').length) out.push(`${file}: is allowed but has no late call — drop it`);
  return out;
}

export function run(): number {
  console.log('\n=== guard: a late answer closes no other overlay ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  tally(test('every component that calls an exit after a wait asks useGone, or is listed with a reason', () => {
    const root = path.join(findRepoRoot(path.dirname(fileURLToPath(import.meta.url))), HOME);
    const files = new Map((fs.readdirSync(root, { recursive: true }) as string[]).filter(n => /\.tsx?$/.test(n))
      .map(n => [n.split(path.sep).join('/'), fs.readFileSync(path.join(root, n), 'utf8')]));
    assert.ok(files.size > 50, `only ${files.size} files found: looking in the wrong place`);
    assert.ok(lateCalls(files.get('routines/JobDrawer.tsx') ?? '').length >= 2, 'the scan no longer sees the job drawer\'s late calls');
    const wrong = problems(files);
    assert.strictEqual(wrong.length, 0, `\n    ${wrong.join('\n    ')}`);
  }));

  tally(test('scanner: names a planted component that awaits a write and then closes, one with the hook passes, and a stale exception is reported', () => {
    const body = 'const save = async () => { const r = await send(); if (r.ok) onClose(); };';
    const found = problems(new Map([
      ['Planted.tsx', `export function Planted({ onClose }) { ${body} return <b onClick={save} />; }`],
      ['Asks.tsx', `export function Asks({ onClose }) { const gone = useGone(); ${body} return <b onClick={save} />; }`],
      ['Listed.tsx', body],
      ['Stale.tsx', '<b onClick={onClose} />']
    ]), { 'Listed.tsx': 'why', 'Stale.tsx': 'why' });
    assert.deepStrictEqual(found.map(l => l.split(':')[0]), ['Planted.tsx', 'Stale.tsx']);
  }));

  tally(test('scanner: which calls are late', () => {
    const late = [
      'async () => { await w(); props.onClose(); }',
      'async () => { try { await w(); } finally { onLaunched(r); } }',
      'async () => { const r = await w(); setTimeout(() => onClose(), 5); }',
      'async () => { onOpenChat(await w()); }',
      'async () => { for await (const x of w()) onClose(); }',
      '() => { w().then(r => { if (r.ok) onOpenSession(r.id); }); }',
      '() => { w().then(onClose); }',
      '() => { w().finally(() => onClose()); }'
    ];
    const onTime = [
      'async () => { onClose(); await w(); }',
      'async () => { await onClose(); }',
      '() => { const later = async () => { await w(); }; onClose(); }',
      '() => { list.map(() => onClose()); }',
      'async () => { await w(); done(); } // onClose()'
    ];
    assert.deepStrictEqual(late.filter(src => lateCalls(`const f = ${src}`).length !== 1), []);
    assert.deepStrictEqual(onTime.filter(src => lateCalls(`const f = ${src}`).length !== 0), []);
  }));

  console.log(`\nlate-close: ${p} passed, ${f} failed`);
  return f;
}

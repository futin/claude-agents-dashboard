/**
 * Pins the split behind the docs' two write terms (`docs/subsystems/remote-access.md` §Who may write) against `server/api.ts` itself.
 *
 * Every POST handler that writes calls `refuseWrite` — the write gate — as `if (refuseWrite(config, req, res)) return`. A **session write path** also
 * checks the remote-answer switch before the gate; a **gate-only write** does not. The docs count four session write paths by feature (answer, plan,
 * message, spawn) and list the rest as gate-only, and they drifted once already: the route table called pins and git fetch "write path" too, and
 * "token-guarded" outlived #223. Moving a handler from one set to the other is a security-posture change, so this test fails until the lists below — and
 * the docs that mirror them — are updated in the same change.
 *
 * Source text, not behaviour, on purpose: the per-route behaviour is covered by the api-* suites (`api-write-trust.test.ts` sends every handler listed
 * here an untrusted caller); what nothing else pins is which handlers sit in which set, and that each gate call returns early.
 *
 * Both lists above come from the gate calls themselves, so a new write handler that never calls `refuseWrite` would be in neither and nothing would
 * notice. The router (`server/index.ts`) is read too: every handler it dispatches on a non-GET method must be in one of the two lists or in
 * `UNGATED_WRITES`, the routes left outside the gate on purpose (#772).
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

const GATE = 'refuseWrite(config, req, res)';
/**
 * The only shape a gate call may take. `refuseWrite` has already sent the 403 when it returns true, so a bare `refuseWrite(config, req, res);` — the
 * `if`/`return` dropped — answers 403 and then runs the write anyway; matching the call text alone could not tell the two apart (#592).
 */
const EARLY_RETURN = /if \(refuseWrite\(config, req, res\)\) return\b/g;

/** answer, plan, message and spawn handlers, plus `serveTranscribe` — dictation rides the switch but acts on no session, so it is not a fifth path. */
export const SESSION_WRITE_PATHS = [
  'serveMessageWait', 'servePlanWait', 'serveQuestionWait', 'serveSessionAnswer', 'serveSessionMessageAnswer',
  'serveSessionPlanAnswer', 'serveSessionStop', 'serveSpawn', 'serveSpawnStop', 'serveTranscribe',
];

export const GATE_ONLY_WRITES = [
  'serveAccountDefault', 'serveAccountPatch', 'serveAccountSignIn', 'serveAccountSignInCancel', 'serveGitFetch', 'serveGitQuick', 'serveHub', 'serveNotifyEvent', 'serveNotifyTest', 'serveOpenFolder',
  'servePermissionNotify', 'servePinsOrder', 'servePinsWrite', 'serveRemoteAnswerToggle', 'serveRoutineCreate', 'serveRoutineDelete',
  'serveRoutinePatch', 'serveRoutineReconcile', 'serveRoutineReveal', 'serveRoutineRun', 'serveRoutineStop', 'serveRoutineWrite',
  'serveSettingsWrite',
];

/**
 * Non-GET routes that are ungated on purpose, each with why. A handler here must still be dispatched on a non-GET method and must not call the gate,
 * so the list cannot outlive the route or hide a gated one.
 */
export const UNGATED_WRITES: Record<string, string> = {
  serveRoutineValidate: 'POST /api/routines/validate parses a routine file and writes nothing (docs/subsystems/remote-access.md)',
};

/**
 * Gated handlers the router dispatches on any method: `serveHub` takes every `/api/hub/` path and gates its own POST, so method discovery cannot see it.
 */
const METHOD_AGNOSTIC_GATED = ['serveHub'];

/**
 * The `serve*` handlers the request listener in `server/index.ts` dispatches on a method other than GET/HEAD. A route block starts at any 4-space `if (` or
 * `const` line — `if (u.pathname === …)`, `const x = u.pathname.match(…)`, `const x = req.url && req.url.match(…)`; a handler call counts as a write when its own line tests `req.method === '<non-GET>'`, or,
 * with no method on its line, when its block refuses everything but POST (`if (req.method !== 'POST') return methodNotAllowed`). A block that refuses
 * everything but GET/HEAD, or names no method at all, is a read.
 */
export function routerWrites(indexSrc: string): string[] {
  const start = indexSrc.indexOf('export function createRequestListener');
  if (start < 0) throw new Error('createRequestListener not found in server/index.ts');
  const lines = indexSrc.slice(start).split('\n');
  const out = new Set<string>();
  let postOnly = false;
  for (const line of lines) {
    if (/^ {4}(?:if \(|const )/.test(line)) postOnly = false;
    if (/req\.method !== 'POST'\) return methodNotAllowed/.test(line)) postOnly = true;
    const calls = [...line.matchAll(/\b(serve\w+)\(/g)].map((m) => m[1]);
    if (calls.length === 0) continue;
    const methods = [...line.matchAll(/req\.method === '(\w+)'/g)].map((m) => m[1]);
    const write = methods.length > 0 ? methods.some((m) => m !== 'GET' && m !== 'HEAD') : postOnly;
    if (write) for (const c of calls) out.add(c);
  }
  return [...out].sort();
}

/** Each exported `serve*` function's text, from its `export` line up to the next top-level `export`. */
export function serveBodies(src: string): Map<string, string> {
  const out = new Map<string, string>();
  const starts = [...src.matchAll(/^export (?:async )?function (serve\w+)/gm)];
  const exportAt = [...src.matchAll(/^export /gm)].map((m) => m.index!);
  for (const m of starts) {
    const end = exportAt.find((i) => i > m.index!) ?? src.length;
    out.set(m[1], src.slice(m.index!, end));
  }
  return out;
}

/** The `serve*` handlers whose gate calls are not all the early-return shape — a call that refuses and then carries on. */
export function bareGates(src: string): string[] {
  const out: string[] = [];
  for (const [name, body] of serveBodies(src)) {
    if (body.split(GATE).length - 1 !== (body.match(EARLY_RETURN) ?? []).length) out.push(name);
  }
  return out.sort();
}

/** Splits the gated handlers by whether a `remoteAnswer)` switch check comes before the gate call. */
export function classify(src: string): { session: string[]; gateOnly: string[] } {
  const session: string[] = [];
  const gateOnly: string[] = [];
  for (const [name, body] of serveBodies(src)) {
    const gate = body.indexOf(GATE);
    if (gate < 0) continue;
    (body.slice(0, gate).includes('remoteAnswer)') ? session : gateOnly).push(name);
  }
  return { session: session.sort(), gateOnly: gateOnly.sort() };
}

export function run(): number {
  console.log('\nwrite paths (session write paths vs gate-only writes)');
  let p = 0;
  let f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const src = fs.readFileSync(path.join(root, 'server/api.ts'), 'utf8');
  const { session, gateOnly } = classify(src);

  if (test('session write paths: exactly the handlers that check the remote-answer switch before the write gate', () => {
    assert.deepStrictEqual(session, SESSION_WRITE_PATHS);
  })) p++; else f++;

  if (test('gate-only writes: exactly the gated handlers that skip the switch', () => {
    assert.deepStrictEqual(gateOnly, GATE_ONLY_WRITES);
  })) p++; else f++;

  if (test('every gate call sits in a classified serve* handler', () => {
    const total = SESSION_WRITE_PATHS.length + GATE_ONLY_WRITES.length;
    assert.strictEqual(session.length + gateOnly.length, total);
    assert.strictEqual(src.split(GATE).length - 1, total, `${GATE} appears outside the classified handlers, or twice in one`);
  })) p++; else f++;

  if (test('every gate call returns early: `if (refuseWrite(config, req, res)) return`', () => {
    assert.deepStrictEqual(bareGates(src), [], 'these handlers call the gate without returning on a refusal');
    assert.strictEqual((src.match(EARLY_RETURN) ?? []).length, src.split(GATE).length - 1, 'a gate call outside any serve* handler skips the early return');
  })) p++; else f++;

  const indexSrc = fs.readFileSync(path.join(root, 'server/index.ts'), 'utf8');
  const routed = routerWrites(indexSrc);
  const gated = new Set([...SESSION_WRITE_PATHS, ...GATE_ONLY_WRITES]);

  if (test('every non-GET route the router dispatches is gated, or listed in UNGATED_WRITES', () => {
    const loose = routed.filter((h) => !gated.has(h) && !(h in UNGATED_WRITES));
    assert.deepStrictEqual(loose, [], 'these handlers take a write method but never call refuseWrite — gate them, or list them in UNGATED_WRITES with why');
  })) p++; else f++;

  if (test('router discovery reaches every gated handler (bar the method-agnostic hub)', () => {
    const missed = [...gated].filter((h) => !routed.includes(h) && !METHOD_AGNOSTIC_GATED.includes(h)).sort();
    assert.deepStrictEqual(missed, [], 'routerWrites no longer sees these gated handlers — the router shape changed under it');
  })) p++; else f++;

  if (test('UNGATED_WRITES names only routed, ungated handlers', () => {
    const bodies = serveBodies(src);
    for (const h of Object.keys(UNGATED_WRITES)) {
      assert.ok(routed.includes(h), `${h} is no longer dispatched on a write method — drop it from UNGATED_WRITES`);
      assert.ok(bodies.has(h), `${h} is not an exported serve* handler in server/api.ts`);
      assert.ok(!bodies.get(h)!.includes(GATE), `${h} calls the gate now — move it to one of the gated lists`);
    }
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

/**
 * Pins the split behind the docs' two write terms (`docs/subsystems/remote-access.md` §Who may write) against `server/api.ts` itself.
 *
 * Every POST handler that writes calls `refuseWrite` — the write gate — as `if (refuseWrite(config, req, res)) return`. A **session write path** also
 * checks the remote-answer switch before the gate; a **gate-only write** does not. The docs count four session write paths by feature (answer, plan,
 * message, spawn) and say why the rest are gate-only; the lists below are the only full ones. The docs' own route list drifted once: it called pins and git
 * fetch "write path" too, and "token-guarded" outlived #223. Moving a handler from one set to the other is a security-posture change, so this test fails
 * until the lists below — and what the docs say of the two sets — are updated in the same change.
 *
 * Source text, not behaviour, on purpose: the per-route behaviour is covered by the api-* suites (`api-write-trust.test.ts` sends every handler listed
 * here an untrusted caller); what nothing else pins is which handlers sit in which set, and that each gate call returns early.
 *
 * Both lists above come from the gate calls themselves, so a new write handler that never calls `refuseWrite` would be in neither and nothing would
 * notice. The router (`server/index.ts`) is read too: every handler it dispatches on a non-GET method must be in one of the two lists or in
 * `UNGATED_WRITES`, the routes left outside the gate on purpose (#772). A route that checks no method answers a POST as well, so a handler it hands the bare
 * `req` — what reading a body, or calling the gate, takes — must be in `METHOD_AGNOSTIC_GATED` or `METHOD_AGNOSTIC_READS` (#918).
 *
 * Known limit: a method-less handler that writes from query parameters alone is handed no `req`, and is not seen.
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

/** answer, plan, message and spawn handlers (a proposed task's start and hide count as spawn), plus `serveTranscribe` — dictation rides the switch but acts on no session, so it is not a fifth path. */
export const SESSION_WRITE_PATHS = [
  'serveMessageWait', 'servePlanWait', 'serveProposalHide', 'serveProposalStart', 'serveQuestionWait', 'serveSessionAnswer', 'serveSessionMessageAnswer',
  'serveSessionPlanAnswer', 'serveSessionStop', 'serveSpawn', 'serveSpawnStop', 'serveTranscribe',
];

export const GATE_ONLY_WRITES = [
  'serveAccountDefault', 'serveAccountPatch', 'serveAccountRemove', 'serveAccountSignIn', 'serveAccountSignInCancel', 'serveGitFetch', 'serveGitQuick',
  'serveHub', 'serveNotifyEvent', 'serveNotifyTest', 'serveOpenFolder',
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
 * Gated handlers the router dispatches on any method: `serveHub` takes every `/api/hub/` path and gates its own POST, so `routerWrites` cannot see it;
 * `methodlessReqHandlers` does.
 */
const METHOD_AGNOSTIC_GATED = ['serveHub'];

/** Handlers the router hands `req` on any method that write nothing, each with why. A handler here must still be routed that way and must not call the gate. */
export const METHOD_AGNOSTIC_READS: Record<string, string> = {
  serveHealth: 'GET /api/health reads the peer address and headers for `origin` and `writeAccess`, and writes nothing',
};

/** The lines of `server/index.ts` from the request listener on. */
function listenerLines(indexSrc: string): string[] {
  const start = indexSrc.indexOf('export function createRequestListener');
  if (start < 0) throw new Error('createRequestListener not found in server/index.ts');
  return indexSrc.slice(start).split('\n');
}

/** A route block starts at any 4-space `if (` or `const` line: `if (u.pathname === …)`, `const x = u.pathname.match(…)`, `const x = req.url && req.url.match(…)`. */
const BLOCK_START = /^ {4}(?:if \(|const )/;

/**
 * The `serve*` handlers the request listener in `server/index.ts` dispatches on a method other than GET/HEAD. A handler call counts as a write when its own
 * line tests `req.method === '<non-GET>'`, or, with no method on its line, when its block refuses everything but POST
 * (`if (req.method !== 'POST') return methodNotAllowed`). A block that refuses everything but GET/HEAD is a read. A block that names no method takes a POST
 * too, but nothing on the router says so: it is left out here, and `methodlessReqHandlers` reports it when its handler gets `req`.
 */
export function routerWrites(indexSrc: string): string[] {
  const out = new Set<string>();
  let postOnly = false;
  for (const line of listenerLines(indexSrc)) {
    if (BLOCK_START.test(line)) postOnly = false;
    if (/req\.method !== 'POST'\) return methodNotAllowed/.test(line)) postOnly = true;
    const calls = [...line.matchAll(/\b(serve\w+)\(/g)].map((m) => m[1]);
    if (calls.length === 0) continue;
    const methods = [...line.matchAll(/req\.method === '(\w+)'/g)].map((m) => m[1]);
    const write = methods.length > 0 ? methods.some((m) => m !== 'GET' && m !== 'HEAD') : postOnly;
    if (write) for (const c of calls) out.add(c);
  }
  return [...out].sort();
}

/** The top-level arguments of the call whose `(` is at `open`, trimmed. Quotes are not read: no router call holds a bracket or a comma inside a string. */
function callArgs(text: string, open: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open; i < text.length; i++) {
    if ('([{'.includes(text[i])) depth++;
    else if (')]}'.includes(text[i])) depth--;
    if (depth === 0 || (depth === 1 && text[i] === ',')) { args.push(text.slice(from, i).trim()); from = i + 1; }
    if (depth === 0) break;
  }
  return args;
}

/**
 * The `serve*` handlers the listener calls with a bare `req` argument where no method is checked: the call's own line tests no `req.method`, and no earlier
 * line of its route block refuses a method (`methodNotAllowed`). The line after `if (req.method === 'POST') …` still takes every other method, so it counts.
 * `req.url` is not a bare `req`: a handler given only that can neither read a body nor call the gate.
 */
export function methodlessReqHandlers(indexSrc: string): string[] {
  const lines = listenerLines(indexSrc);
  const out = new Set<string>();
  let refused = false;
  lines.forEach((line, i) => {
    if (BLOCK_START.test(line)) refused = false;
    if (line.includes('methodNotAllowed')) refused = true;
    if (refused || line.includes('req.method')) return;
    for (const m of line.matchAll(/\bserve\w+\(/g)) {
      // The rest of the listener, not of the line: a call may wrap its arguments.
      const args = callArgs([line.slice(m.index), ...lines.slice(i + 1)].join('\n'), m[0].length - 1);
      if (args.includes('req')) out.add(m[0].slice(0, -1));
    }
  });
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

  const methodless = methodlessReqHandlers(indexSrc);

  if (test('every handler the router hands `req` without checking a method is gated, or listed in METHOD_AGNOSTIC_READS', () => {
    const loose = methodless.filter((h) => !METHOD_AGNOSTIC_GATED.includes(h) && !(h in METHOD_AGNOSTIC_READS));
    assert.ok(loose.length === 0, `${loose.join(', ')}: gets req on any method — check the method on the router, or list it with why`);
  })) p++; else f++;

  if (test('METHOD_AGNOSTIC_GATED and METHOD_AGNOSTIC_READS name only handlers routed that way; the first are gated, the second are not', () => {
    const bodies = serveBodies(src);
    const stale = [...METHOD_AGNOSTIC_GATED, ...Object.keys(METHOD_AGNOSTIC_READS)].filter((h) => !methodless.includes(h));
    assert.ok(stale.length === 0, `${stale.join(', ')}: no longer handed req on any method — drop it from its list`);
    const ungated = METHOD_AGNOSTIC_GATED.filter((h) => !gated.has(h));
    assert.ok(ungated.length === 0, `${ungated.join(', ')}: in METHOD_AGNOSTIC_GATED but never calls refuseWrite — gate it, or list it in METHOD_AGNOSTIC_READS with why`);
    for (const h of Object.keys(METHOD_AGNOSTIC_READS)) {
      assert.ok(bodies.has(h), `${h} is not an exported serve* handler in server/api.ts`);
      assert.ok(!bodies.get(h)!.includes(GATE), `${h} calls the gate now — move it to METHOD_AGNOSTIC_GATED and one of the gated lists`);
    }
  })) p++; else f++;

  // --- the scanners themselves, on made-up sources ---------------------------

  const router = (...body: string[]): string => ['export function createRequestListener(config) {', '  return (req, res) => {', ...body, '  };', '}'].join('\n');
  const block = (route: string, ...body: string[]): string[] => [`    if (u.pathname === '${route}') {`, ...body.map((l) => `      ${l}`), '    }'];

  if (test('methodlessReqHandlers: a one-line route that hands on req is reported; one that hands on the query or req.url is not', () => {
    assert.deepStrictEqual(methodlessReqHandlers(router("    if (u.pathname === '/api/x') return void serveX(config, req, res);")), ['serveX']);
    assert.deepStrictEqual(methodlessReqHandlers(router("    if (u.pathname === '/api/x') return void serveX(config, u.searchParams, res);")), []);
    assert.deepStrictEqual(methodlessReqHandlers(router("    return serveStatic(req.url || '/', res);")), []);
  })) p++; else f++;

  if (test('methodlessReqHandlers: a call that wraps its arguments over several lines is still read whole', () => {
    assert.deepStrictEqual(methodlessReqHandlers(router(...block('/api/x', 'return void serveX(', '  config, pick(a, b),', '  req, res', ');'))), ['serveX']);
  })) p++; else f++;

  if (test('methodlessReqHandlers: a block that refuses a method first is not reported, and its refusal does not reach the next block', () => {
    const readOnly = block('/api/x', "if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET');", 'return void serveX(config, req, res);');
    assert.deepStrictEqual(methodlessReqHandlers(router(...readOnly)), []);
    assert.deepStrictEqual(methodlessReqHandlers(router(...readOnly, ...block('/api/y', 'return void serveY(config, req, res);'))), ['serveY']);
  })) p++; else f++;

  if (test('methodlessReqHandlers: the line after a POST check still takes every other method', () => {
    const split = block('/api/x', "if (req.method === 'POST') return void serveW(config, req, res);", 'return void serveR(config, req, res);');
    assert.deepStrictEqual(methodlessReqHandlers(router(...split)), ['serveR']);
  })) p++; else f++;

  if (test('routerWrites: a POST-only block is a write, and the method-less block after it is not', () => {
    const twoBlocks = router(
      ...block('/api/x', "if (req.method !== 'POST') return methodNotAllowed(res);", 'return void serveX(config, req, res);'),
      ...block('/api/y', 'return void serveY(config, res);'),
    );
    assert.deepStrictEqual(routerWrites(twoBlocks), ['serveX']);
  })) p++; else f++;

  if (test('routerWrites: a call is judged by the method its own line tests', () => {
    const perLine = block('/api/x', "if (req.method === 'GET') return void serveG(config, res);", "if (req.method === 'DELETE') return void serveD(config, req, res);");
    assert.deepStrictEqual(routerWrites(router(...perLine)), ['serveD']);
  })) p++; else f++;

  if (test('both router scanners throw on a source without createRequestListener', () => {
    assert.throws(() => routerWrites('export function other() {}'), /createRequestListener not found/);
    assert.throws(() => methodlessReqHandlers('export function other() {}'), /createRequestListener not found/);
  })) p++; else f++;

  const EARLY = `  if (${GATE}) return;`;
  const SWITCH = '  if (!enabled(config.remoteAnswer)) return notFound(res);';
  const handler = (name: string, ...body: string[]): string => [`export async function ${name}(config, req, res) {`, ...body, '}', ''].join('\n');

  if (test('classify: the switch check counts only before the gate, and an ungated handler is in neither list', () => {
    const api = handler('serveA', SWITCH, EARLY) + handler('serveB', EARLY, SWITCH) + handler('serveC', '  res.end();');
    assert.deepStrictEqual(classify(api), { session: ['serveA'], gateOnly: ['serveB'] });
  })) p++; else f++;

  if (test('bareGates: a gate call that does not return is reported, also beside one that does', () => {
    const api = handler('serveA', EARLY) + handler('serveB', `  ${GATE};`) + handler('serveC', EARLY, `  ${GATE};`);
    assert.deepStrictEqual(bareGates(api), ['serveB', 'serveC']);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

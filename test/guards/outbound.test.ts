/**
 * Pins the backend's outbound network surface to what the docs say it is.
 *
 * The defect this file exists to prevent: README, `.claude/CLAUDE.md` and three reference docs all said the server makes "exactly one outbound call — the ntfy
 * push" long after `lib/usage.ts` started reading account limits from `api.anthropic.com` with the CLI's OAuth token. Nothing tied the sentence to the code,
 * so the call that carries a credential to a third party was the one a reader auditing the network surface from the docs would not find. The live half below
 * fails the moment a new network module or a network global (`fetch`, called or handed on, `WebSocket`, `EventSource`) lands in `server/`; the doc half
 * fails if the singular claim comes back.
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

const NET_MODULES = new Set(['http', 'https', 'http2', 'net', 'tls', 'dgram']);

/** Blanks `/* … *\/` and `// …` comments; `://` inside a URL string is left alone. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** True when an import clause brings in no runtime binding: `type X`, `type { … }`, or `{ type A, type B }`. */
function typeOnly(clause: string): boolean {
  const c = clause.trim();
  if (/^type\s/.test(c)) return true;
  const named = c.match(/^\{([\s\S]*)\}$/);
  if (!named) return false;
  const specs = named[1].split(',').map((s) => s.trim()).filter(Boolean);
  return specs.length > 0 && specs.every((s) => /^type\s/.test(s));
}

/** The globals that open a connection. */
const NET_GLOBALS = new Set(['fetch', 'WebSocket', 'EventSource']);

/** Whether `node` is the global object itself, under any parens, cast or `!`. */
function isGlobalObject(node: ts.Expression | undefined): boolean {
  if (!node) return false;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return isGlobalObject(node.expression);
  return ts.isIdentifier(node) && (node.text === 'globalThis' || node.text === 'global');
}

/**
 * The {@link NET_GLOBALS} `src` uses as a value: named bare, as a member of `globalThis` or `global`, or destructured from either. Parsed, because a type, a
 * property name and another object's property of the same name are no use. Scopes are not resolved: a local variable called `fetch` counts once it is read.
 */
function netGlobals(src: string): string[] {
  const found: string[] = [];
  if (![...NET_GLOBALS].some(name => src.includes(name))) return found;
  const note = (name: string): void => { if (NET_GLOBALS.has(name)) found.push(name); };
  const visit = (node: ts.Node): void => {
    // `class A extends WebSocket` is a use, though its heritage clause parses as a type.
    if (ts.isExpressionWithTypeArguments(node) && ts.isHeritageClause(node.parent) && node.parent.token === ts.SyntaxKind.ExtendsKeyword
      && ts.isClassLike(node.parent.parent)) { visit(node.expression); return; }
    if (ts.isTypeNode(node)) return;
    if (ts.isPropertyAccessExpression(node) && isGlobalObject(node.expression)) note(node.name.text);
    if (ts.isElementAccessExpression(node) && isGlobalObject(node.expression) && ts.isStringLiteralLike(node.argumentExpression)) note(node.argumentExpression.text);
    if (ts.isObjectBindingPattern(node) && !ts.isBindingElement(node.parent) && isGlobalObject(node.parent.initializer)) {
      for (const el of node.elements) {
        const key = el.propertyName ?? el.name;
        if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) note(key.text);
      }
    }
    if (ts.isIdentifier(node)) {
      const { name, propertyName } = node.parent as { name?: ts.Node; propertyName?: ts.Node };
      const isName = (name === node && !ts.isShorthandPropertyAssignment(node.parent)) || propertyName === node;
      if (!isName) note(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('scanned.ts', src, ts.ScriptTarget.Latest, true));
  return found;
}

/**
 * Per file, the network modules it pulls in at runtime (bare specifiers normalised to `node:`) plus each network global it uses ({@link netGlobals}). The
 * pattern for a `fetch(` call stays beside the parsed pass and also sees a member call, `x.fetch(`. Files with none are absent, so a deep-equal against an
 * allowlist names only the files that talk to the network.
 */
export function scanOutbound(files: Record<string, string>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [rel, text] of Object.entries(files)) {
    const src = stripComments(text);
    const found = new Set<string>();
    const note = (spec: string) => {
      const bare = spec.replace(/^node:/, '');
      if (NET_MODULES.has(bare)) found.add('node:' + bare);
    };
    for (const m of src.matchAll(/\bimport\s+([^'";]*?)\s*\bfrom\s*['"]([^'"]+)['"]/g)) {
      if (!typeOnly(m[1])) note(m[2]);
    }
    for (const m of src.matchAll(/\bimport\s*['"]([^'"]+)['"]/g)) note(m[1]);
    for (const m of src.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) note(m[1]);
    if (/(?<![\w$])fetch\s*\(/.test(src)) found.add('fetch');
    for (const name of netGlobals(text)) found.add(name);
    if (found.size > 0) out[rel] = [...found].sort();
  }
  return out;
}

/** The files that import `node:child_process` (or bare `child_process`) or the runner over it, `child-run.js`, at runtime, sorted — the launchers `.claude/CLAUDE.md` must name. */
export function scanLaunchers(files: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [rel, text] of Object.entries(files)) {
    const src = stripComments(text);
    const isCp = (spec: string) => spec.replace(/^node:/, '') === 'child_process' || /(^|\/)child-run\.js$/.test(spec);
    let hit = false;
    for (const m of src.matchAll(/\bimport\s+([^'";]*?)\s*\bfrom\s*['"]([^'"]+)['"]/g)) if (!typeOnly(m[1]) && isCp(m[2])) hit = true;
    for (const m of src.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) if (isCp(m[1])) hit = true;
    if (hit) out.push(rel);
  }
  return out.sort();
}

/**
 * The files that make a request (a `node:http` or `node:https` binding) and listen for the reply's `'end'` themselves, sorted. A reply that is cut never emits
 * it, and one that trickles puts it off for ever; `lib/http-reply.ts` has the one deadline that covers both (#862).
 */
export function scanReplyReaders(files: Record<string, string>): string[] {
  const makesRequests = scanOutbound(files);
  return Object.keys(files)
    .filter(rel => makesRequests[rel]?.some(mod => mod.startsWith('node:')) && /\.\s*(?:on|once|addListener)\s*\(\s*(['"`])end\1/.test(stripComments(files[rel])))
    .sort();
}

/** The callees whose first argument is a program to launch: child_process's own, and the runner seams server/ wraps them in. */
const LAUNCH_CALLEES = ['execFile', 'execFileSync', 'spawn', 'spawnSync', 'exec', 'execSync', 'fork', 'nodeSpawn', 'run', 'runner', 'spawner', 'runProbeChild', 'spawnProcess',
  'runChild', 'runChildOk'];
const LAUNCH_CALL = new RegExp(`(?<![\\w$.])(?:${LAUNCH_CALLEES.join('|')})\\s*\\(\\s*(['"\`])([\\w./-]+)\\1`, 'g');
/** `bin: 'gh'`, `bin = 'codegraph'` (a default), `const bin = opts.bin ?? 'git'`: a runner told which program to launch. */
const BIN_LITERAL = /\bbin\s*(?::|=(?!=))\s*(?:[\w$.]+\s*\?\?\s*)?(['"])([\w./-]+)\1/g;

/**
 * The top-level functions of one file that call `callee`, in source order, one entry per call; `(module)` for a call before the first of them. The
 * declaration of `callee` itself is not a call.
 */
export function scanCallers(text: string, callee: string): string[] {
  const src = stripComments(text);
  const heads = [...src.matchAll(/^(?:export\s+)?(?:async\s+)?function\s+([\w$]+)/gm)];
  const calls = [...src.matchAll(new RegExp(`(?<![\\w$.])(?<!function\\s+)${callee}\\s*\\(`, 'g'))];
  return calls.map((call) => heads.filter((h) => h.index < call.index).at(-1)?.[1] ?? '(module)');
}

/** The files that name `https.request` or `https.get` without importing `node:http` beside it: a configured `http://` address throws there (#856). */
export function scanHttpsOnly(files: Record<string, string>): string[] {
  const outbound = scanOutbound(files);
  return Object.keys(files).filter((rel) => /(?<![\w$.])https\s*\.\s*(?:request|get)\b/.test(stripComments(files[rel])) && !outbound[rel]?.includes('node:http')).sort();
}

/** child_process's own launch functions — the only callees the receiver pass below matches; the runner seams are bare calls, never members. */
const CP_LAUNCH_CALLEES = ['execFile', 'execFileSync', 'spawn', 'spawnSync', 'exec', 'execSync', 'fork'];

/**
 * The names a file binds the child_process module itself to at runtime: `import * as X`, a default `import X` (alone or beside `{ … }`), and
 * `const|let X = [await] import|require('child_process')`, bare or `node:`. Type-only imports bind nothing.
 */
function cpReceivers(src: string): string[] {
  const names = new Set<string>();
  const isCp = /^['"](?:node:)?child_process['"]$/;
  for (const m of src.matchAll(/\bimport\s+([^'";]*?)\s*\bfrom\s*(['"][^'"]+['"])/g)) {
    if (typeOnly(m[1]) || !isCp.test(m[2])) continue;
    const clause = m[1].trim();
    const ns = clause.match(/\*\s*as\s+([A-Za-z_$][\w$]*)/);
    if (ns) names.add(ns[1]);
    const def = clause.match(/^([A-Za-z_$][\w$]*)\s*(?:,|$)/);
    if (def) names.add(def[1]);
  }
  for (const m of src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:import|require)\s*\(\s*['"](?:node:)?child_process['"]\s*\)/g)) {
    names.add(m[1]);
  }
  return [...names];
}

/**
 * Per file, the programs it names to launch: a string literal as the first argument of a launch call (`LAUNCH_CALLEES`) or as a runner's `bin`, plus one
 * passed to a child_process function called through the module itself (`cp.execFile('curl', …)` after `import * as cp`), which the bare pattern's
 * lookbehind skips so that `/x/.exec('ps')` stays out. A program named only through config (`config.claudeBin`, the whisper and ffmpeg bins) is not a
 * literal and is not seen. Files naming none are absent.
 */
export function scanCommands(files: Record<string, string>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [rel, text] of Object.entries(files)) {
    const src = stripComments(text);
    const found = new Set<string>();
    for (const m of src.matchAll(LAUNCH_CALL)) found.add(m[2]);
    for (const m of src.matchAll(BIN_LITERAL)) found.add(m[2]);
    for (const recv of cpReceivers(src)) {
      const member = new RegExp(`(?<![\\w$.])${recv.replace(/\$/g, '\\$')}\\s*\\.\\s*(?:${CP_LAUNCH_CALLEES.join('|')})\\s*\\(\\s*(['"\`])([\\w./-]+)\\1`, 'g');
      for (const m of src.matchAll(member)) found.add(m[2]);
    }
    if (found.size > 0) out[rel] = [...found].sort();
  }
  return out;
}

/**
 * The programs each `server/` file launches by name. Adding one means naming it in `.claude/CLAUDE.md`'s zero-deps rule in the same change — the test
 * below checks every name here appears there in backticks.
 */
const COMMANDS: Record<string, string[]> = {
  'server/index.ts': ['cmd', 'open', 'xdg-open'], // opens the browser on `pnpm start`
  'server/lib/desktop.ts': ['open'], // a claude:// URL
  'server/lib/git-bin.ts': ['git'], // the `--exec-path` probe; git-stats.ts and git-fetch.ts (so git-quick.ts) launch its answer
  'server/lib/idle.ts': ['ioreg'],
  'server/lib/open-folder.ts': ['open'],
  'server/lib/pr-status.ts': ['gh'], // through git-fetch.ts's `makeFetchRunner`
  'server/lib/routine-reconcile.ts': ['crontab', 'launchctl', 'pgrep'],
  'server/lib/routine-store.ts': ['ps', 'sysctl'],
  'server/lib/scan.ts': ['lsof', 'ps'],
  'server/lib/usage.ts': ['security'],
};

/** Per file, how many string literals are exactly `claude`, whatever they are for: a launch may take its program from a variable, a default or a helper of any name. */
export function scanClaudeLiterals(files: Record<string, string>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [rel, text] of Object.entries(files)) {
    const n = [...stripComments(text).matchAll(/(['"`])claude\1/g)].length;
    if (n > 0) out[rel] = n;
  }
  return out;
}

/** The `claude` literals of `server/`, none of which a caller launches past `CLAUDE_BIN`. */
const CLAUDE_LITERALS: Record<string, number> = {
  'server/lib/config.ts': 1, // claudeCommand's answer to an empty CLAUDE_BIN, the one place that names the program
  'server/lib/management.ts': 2, // a reason a folder is not listed: the type and the value
  'server/lib/routine-reconcile.ts': 1, // a job's `run: claude`, compared
  'server/lib/scan.ts': 1, // looked for in a line of `ps`
};

/**
 * Every entry here is a network surface the docs must name. Adding one means updating README.md (intro + Dictation bullet), `.claude/CLAUDE.md` (the
 * zero-deps rule), the module's own header comment, `docs/subsystems/dictation.md` and `docs/subsystems/session-surfaces.md` in the same change.
 */
const ALLOWED: Record<string, string[]> = {
  'server/index.ts': ['node:http'], // the inbound listener, not an outbound call
  'server/lib/notify.ts': ['node:http', 'node:https'], // the ntfy push, over the scheme NTFY_SERVER names
  'server/lib/usage.ts': ['node:http', 'node:https'], // account limits from api.anthropic.com; http only for the test-only CLAUDE_USAGE_BASE_URL
};

const SINGULAR_CLAIM = /exactly one (kind of )?outbound|only outbound call|the one outbound call/i;

function tsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) tsFiles(abs, out);
    else if (entry.name.endsWith('.ts')) out.push(abs);
  }
  return out;
}

export function run(): number {
  console.log('\n=== outbound surface ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

  const cases: [string, string, Record<string, string[]>][] = [
    ['default import of node:https counts', `import https from 'node:https';`, { 'a.ts': ['node:https'] }],
    ['bare specifier is normalised to node:', `import * as net from 'net';`, { 'a.ts': ['node:net'] }],
    ['import type does not count', `import type { IncomingMessage } from 'node:http';`, {}],
    ['inline type-only named imports do not count', `import { type IncomingHttpHeaders } from 'node:http';`, {}],
    ['a runtime binding beside an inline type does count', `import { request, type RequestOptions } from 'node:https';`, { 'a.ts': ['node:https'] }],
    ['a call to the global fetch counts', `const r = await fetch(url);`, { 'a.ts': ['fetch'] }],
    ['prefetch( and a commented fetch( do not count', `prefetch(x);\n// fetch( later\n/* fetch(y) */`, {}],
    ['fetch with a URL string survives comment stripping', `await fetch('https://example.com');`, { 'a.ts': ['fetch'] }],
    ['dynamic import and require count', `await import('node:tls');\nconst d = require('dgram');`, { 'a.ts': ['node:dgram', 'node:tls'] }],
    ['http and https together are both reported, sorted', `import https from 'node:https';\nimport http from 'node:http';`, { 'a.ts': ['node:http', 'node:https'] }],
    ['fetch as a default counts', `const get = opts.fetchImpl ?? fetch;`, { 'a.ts': ['fetch'] }],
    ['fetch handed on by shorthand counts', `run({ fetch });`, { 'a.ts': ['fetch'] }],
    ['fetch as a member of globalThis counts', `const get = globalThis.fetch;`, { 'a.ts': ['fetch'] }],
    ['fetch as an element of globalThis counts', `const get = globalThis['fetch'];`, { 'a.ts': ['fetch'] }],
    ['fetch destructured from globalThis counts', `const { fetch: get } = globalThis;`, { 'a.ts': ['fetch'] }],
    ['a new WebSocket counts', `new WebSocket(url);`, { 'a.ts': ['WebSocket'] }],
    ['a class extending EventSource counts', `class Feed extends EventSource {}`, { 'a.ts': ['EventSource'] }],
    ['a property, a string, a type and a comment named fetch do not count', `const o = { fetch: clock() };\nuse(body.fetch);\nexecFile('git', ['fetch']);\n`
      + `let impl: typeof fetch;\ninterface Seams { fetch: () => void }\nconst { fetch: at } = body;\n// run(fetch)`, {}],
    ['a file with no network module is absent, not empty', `import fs from 'node:fs';`, {}],
  ];
  for (const [name, src, want] of cases) {
    if (test(`scanner: ${name}`, () => {
      assert.deepStrictEqual(scanOutbound({ 'a.ts': src }), want);
    })) p++; else f++;
  }

  const launcherCases: [string, string, string[]][] = [
    ['a runtime import of node:child_process counts', `import { execFileSync } from 'node:child_process';`, ['a.ts']],
    ['bare child_process counts', `import { spawn } from 'child_process';`, ['a.ts']],
    ['a type-only import does not count', `import type { ChildProcess } from 'node:child_process';`, []],
    ['a commented import does not count', `// import { spawn } from 'node:child_process';`, []],
    ['a dynamic import counts', `const cp = await import('node:child_process');`, ['a.ts']],
    ['a namespace import counts', `import * as cp from 'node:child_process';`, ['a.ts']],
    ['an import of the bounded runner counts', `import { runChild } from './child-run.js';`, ['a.ts']],
    ['a type-only import of the bounded runner does not count', `import type { ChildRunResult } from './child-run.js';`, []],
  ];
  for (const [name, src, want] of launcherCases) {
    if (test(`launcher scanner: ${name}`, () => {
      assert.deepStrictEqual(scanLaunchers({ 'a.ts': src }), want);
    })) p++; else f++;
  }

  const commandCases: [string, string, Record<string, string[]>][] = [
    ['a literal program in execFile counts', `execFile('ioreg', ['-c', 'IOHIDSystem'], cb);`, { 'a.ts': ['ioreg'] }],
    ['a literal on the next line counts', `const c = execFile(\n  'security',\n  ['-w'],\n);`, { 'a.ts': ['security'] }],
    ['a runner seam counts', `await runner('launchctl', ['print']); run('ps', ['-A']);`, { 'a.ts': ['launchctl', 'ps'] }],
    ['a literal program in runChild and runChildOk counts', `await runChild('ioreg', []); runChildOk('git', ['--exec-path']);`, { 'a.ts': ['git', 'ioreg'] }],
    ['a bin property, default and ?? fallback count', `makeFetchRunner({ bin: 'gh' });\nfunction r(bin = 'codegraph') {}\nconst bin = opts.bin ?? 'git';`, { 'a.ts': ['codegraph', 'gh', 'git'] }],
    ['a program from a variable is not seen', `execFile(cmd, args); spawn(config.claudeBin, []);`, {}],
    ['a regex .exec( does not count', `const m = /x/.exec('ps');`, {}],
    ['a run( whose first argument is not a literal does not count', `await run(toplevel, ['push', 'origin']);`, {}],
    ['a commented launch does not count', `// execFile('curl', [url])`, {}],
    ['a launch through a namespace import counts', `import * as cp from 'node:child_process'; cp.execFile('curl', [url]);`, { 'a.ts': ['curl'] }],
    ['a launch through a default import, literal on the next line, counts', `import cp from 'child_process'; cp.spawn(\n 'curl', []);`, { 'a.ts': ['curl'] }],
    ['a launch through a dynamic import counts', `const cp = await import('node:child_process'); cp.execFileSync('curl');`, { 'a.ts': ['curl'] }],
    ['a launch through a namespace bound as child_process counts', `import * as child_process from 'node:child_process'; child_process.spawn('curl');`, { 'a.ts': ['curl'] }],
    ['a member launch on a receiver that is not child_process does not count', `other.execFile('curl', []);`, {}],
    ['a seam name called through child_process does not count', `import * as cp from 'node:child_process'; cp.run('curl');`, {}],
  ];
  for (const [name, src, want] of commandCases) {
    if (test(`command scanner: ${name}`, () => {
      assert.deepStrictEqual(scanCommands({ 'a.ts': src }), want);
    })) p++; else f++;
  }

  const callerCases: [string, string, string[]][] = [
    ['a call is named by the function around it', `function a() {\n  go(1);\n}\nexport async function b() {\n  await go(2);\n}`, ['a', 'b']],
    ['the declaration is not a call', `function go(x) {}`, []],
    ['a call at the top of the file is (module)', `go(1);`, ['(module)']],
    ['a commented call and a member call do not count', `function a() {\n  // go(1)\n  other.go(2);\n}`, []],
  ];
  for (const [name, src, want] of callerCases) {
    if (test(`caller scanner: ${name}`, () => {
      assert.deepStrictEqual(scanCallers(src, 'go'), want);
    })) p++; else f++;
  }

  const httpsOnlyCases: [string, string, string[]][] = [
    ['https.request without node:http is found', `import https from 'node:https';\nhttps.request(url);`, ['a.ts']],
    ['https.get as a value is found', `import https from 'node:https';\nconst get = https.get;`, ['a.ts']],
    ['a type-only import of node:http does not help', `import https from 'node:https';\nimport type { ClientRequest } from 'node:http';\nhttps.request(url);`, ['a.ts']],
    ['beside a runtime import of node:http it is fine', `import http from 'node:http';\nimport https from 'node:https';\n(tls ? https.request : http.request)(url);`, []],
    ['a comment or the RequestOptions type does not count', `import https from 'node:https';\n// https.request\nlet o: https.RequestOptions;`, []],
  ];
  for (const [name, src, want] of httpsOnlyCases) {
    if (test(`https-only scanner: ${name}`, () => {
      assert.deepStrictEqual(scanHttpsOnly({ 'a.ts': src }), want);
    })) p++; else f++;
  }

  if (test('server/lib/notify.ts calls deliver( only from sendPush, which reports a failure, and sendTest, which returns it', () => {
    const src = fs.readFileSync(path.join(root, 'server/lib/notify.ts'), 'utf8');
    assert.deepStrictEqual(scanCallers(src, 'deliver'), ['sendPush', 'sendTest'], 'a send that skips sendPush loses a failed push without a line — go through sendPush');
  })) p++; else f++;

  if (test('no server/ file names https.request or https.get without importing node:http, so a configured http:// address can be followed', () => {
    const files: Record<string, string> = {};
    for (const abs of tsFiles(path.join(root, 'server'))) {
      files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
    }
    assert.deepStrictEqual(scanHttpsOnly(files), []);
  })) p++; else f++;

  const readerCases: [string, string, string[]][] = [
    ['a request whose reply is read by hand', `import https from 'node:https';\nhttps.request(u, res => { res.on('end', done); });`, ['a.ts']],
    ['the same with once and a bare specifier', `import { get } from 'http';\nget(u, res => res.once("end", done));`, ['a.ts']],
    ['an inbound body in a file that makes no request', `import type { IncomingMessage } from 'node:http';\nreq.on('end', done);`, []],
    ['a request handed to readReply', `import https from 'node:https';\nawait readReply(https.request(u), 5000); // not res.on('end')`, []],
  ];
  for (const [name, src, want] of readerCases) {
    if (test(`reply scanner: ${name}`, () => {
      assert.deepStrictEqual(scanReplyReaders({ 'a.ts': src }), want);
    })) p++; else f++;
  }

  if (test('server/**/*.ts reads a reply to its own request only through lib/http-reply.ts', () => {
    const files: Record<string, string> = {};
    for (const abs of tsFiles(path.join(root, 'server'))) {
      files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
    }
    assert.deepStrictEqual(scanReplyReaders(files), [], 'pass the request to readReply (server/lib/http-reply.ts) instead of listening for end');
  })) p++; else f++;

  if (test('server/**/*.ts launches only the programs COMMANDS names, file by file', () => {
    const files: Record<string, string> = {};
    for (const abs of tsFiles(path.join(root, 'server'))) {
      files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
    }
    assert.deepStrictEqual(scanCommands(files), COMMANDS, 'server/ launches a program COMMANDS does not name — add it there and to .claude/CLAUDE.md\'s zero-deps rule');
  })) p++; else f++;

  if (test('no server/ file is allowed the literal claude: CLAUDE_BIN says which one runs (#864)', () => {
    const literal = Object.keys(COMMANDS).filter((rel) => COMMANDS[rel].includes('claude'));
    assert.deepStrictEqual(literal, [], `take the program from claudeCommand (server/lib/config.ts) instead of naming claude in: ${literal.join(', ')}`);
  })) p++; else f++;

  const literalCases: [string, string, Record<string, number>][] = [
    ['a launch through a helper of any name counts', `child = doSpawn('claude', args);`, { 'a.ts': 1 }],
    ['a default in a variable and one after || count, in any quotes', 'let cmd = "claude";\nrun(bin || `claude`);', { 'a.ts': 2 }],
    ['a comment, a longer string and the config do not count', `// spawn('claude')\nlog('claude timed out'); doSpawn(config.claudeBin, args);`, {}],
  ];
  for (const [name, src, want] of literalCases) {
    if (test(`claude literals: ${name}`, () => {
      assert.deepStrictEqual(scanClaudeLiterals({ 'a.ts': src }), want);
    })) p++; else f++;
  }

  if (test('server/**/*.ts holds only the claude literals CLAUDE_LITERALS explains, however a launch gets its program (#864)', () => {
    const files: Record<string, string> = {};
    for (const abs of tsFiles(path.join(root, 'server'))) {
      files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
    }
    assert.deepStrictEqual(scanClaudeLiterals(files), CLAUDE_LITERALS, 'to launch claude, take the program from claudeCommand or config.claudeBin (server/lib/config.ts)');
  })) p++; else f++;

  if (test('.claude/CLAUDE.md zero-deps rule names every program COMMANDS lists', () => {
    const md = fs.readFileSync(path.join(root, '.claude/CLAUDE.md'), 'utf8').replace(/\s+/g, ' ');
    const rule = md.slice(md.indexOf('Keep new deps out of'));
    const head = rule.slice(0, rule.indexOf('`client/dist/`'));
    const names = [...new Set(Object.values(COMMANDS).flat())].sort();
    const missing = names.filter((name) => !new RegExp('`' + name.replace(/[.-]/g, '\\$&') + '[ `]').test(head));
    assert.deepStrictEqual(missing, [], `programs missing from .claude/CLAUDE.md's zero-deps rule: ${missing.join(', ')}`);
  })) p++; else f++;

  if (test('.claude/CLAUDE.md zero-deps rule names every server/ file that imports node:child_process or child-run.js', () => {
    const files: Record<string, string> = {};
    for (const abs of tsFiles(path.join(root, 'server'))) {
      files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
    }
    const md = fs.readFileSync(path.join(root, '.claude/CLAUDE.md'), 'utf8').replace(/\s+/g, ' ');
    const rule = md.slice(md.indexOf('Keep new deps out of'));
    const head = rule.slice(0, rule.indexOf('`client/dist/`'));
    const missing = scanLaunchers(files).filter((rel) => !head.includes('`' + rel + '`') && !head.includes('`' + rel.replace(/^server\//, '') + '`'));
    assert.deepStrictEqual(missing, [], `launchers missing from .claude/CLAUDE.md's zero-deps rule: ${missing.join(', ')}`);
  })) p++; else f++;

  if (test('server/**/*.ts talks to the network only where ALLOWED says', () => {
    const files: Record<string, string> = {};
    for (const abs of tsFiles(path.join(root, 'server'))) {
      files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
    }
    assert.deepStrictEqual(scanOutbound(files), ALLOWED, 'server/ network surface changed — update ALLOWED and every doc its comment names');
  })) p++; else f++;

  if (test('.claude/CLAUDE.md zero-deps rule names lib/git-fetch.ts, which launches the fetch', () => {
    const md = fs.readFileSync(path.join(root, '.claude/CLAUDE.md'), 'utf8').replace(/\s+/g, ' ');
    const rule = md.slice(md.indexOf('Keep new deps out of'));
    assert.match(rule.slice(0, rule.indexOf('`client/dist/`')), /lib\/git-fetch\.ts/);
  })) p++; else f++;

  if (test('.claude/CLAUDE.md zero-deps rule names lib/git-quick.ts, which launches fetch, merge --ff-only and push', () => {
    const md = fs.readFileSync(path.join(root, '.claude/CLAUDE.md'), 'utf8').replace(/\s+/g, ' ');
    const rule = md.slice(md.indexOf('Keep new deps out of'));
    assert.match(rule.slice(0, rule.indexOf('`client/dist/`')), /lib\/git-quick\.ts/);
  })) p++; else f++;

  if (test('.claude/CLAUDE.md zero-deps rule names lib/pr-status.ts, which launches gh pr view', () => {
    const md = fs.readFileSync(path.join(root, '.claude/CLAUDE.md'), 'utf8').replace(/\s+/g, ' ');
    const rule = md.slice(md.indexOf('Keep new deps out of'));
    const head = rule.slice(0, rule.indexOf('`client/dist/`'));
    for (const name of ['lib/pr-status.ts', '`gh pr view`']) assert.ok(head.includes(name), name);
  })) p++; else f++;

  if (test('.claude/CLAUDE.md zero-deps rule names lib/routine-reconcile.ts and lib/routine-store.ts, which launch launchctl, crontab, pgrep, ps, sysctl', () => {
    const md = fs.readFileSync(path.join(root, '.claude/CLAUDE.md'), 'utf8').replace(/\s+/g, ' ');
    const rule = md.slice(md.indexOf('Keep new deps out of'));
    const head = rule.slice(0, rule.indexOf('`client/dist/`'));
    for (const name of ['lib/routine-reconcile.ts', 'lib/routine-store.ts', '`launchctl`', '`crontab`', '`pgrep`', '`ps`', '`sysctl`']) assert.ok(head.includes(name), name);
  })) p++; else f++;

  if (test('no reference doc claims the server makes a single outbound call', () => {
    const docs = ['README.md', '.claude/CLAUDE.md', 'docs/overview.md'];
    const subsystems = path.join(root, 'docs', 'subsystems');
    for (const name of fs.readdirSync(subsystems)) if (name.endsWith('.md')) docs.push(`docs/subsystems/${name}`);
    const hits = docs.filter((rel) => SINGULAR_CLAIM.test(fs.readFileSync(path.join(root, rel), 'utf8').replace(/\s+/g, ' ')));
    assert.deepStrictEqual(hits, [], `singular outbound claim still in: ${hits.join(', ')}`);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

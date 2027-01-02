/**
 * Pins which `server/` files may read a transcript synchronously, and how often (#891).
 *
 * One such read is short. A request that makes one for each of many transcripts holds the event loop for all of them, and every other request waits: a cold
 * session detail did that with its subagents, and the spend batch with its ids. Code that needs a set reads it in slices (`SLICED` names the function), and
 * all sliced folds wait in one queue, `foldTurn` in `jsonl-tail.ts`. So the two fold caches may not call `setImmediate`: a queue of their own would let two
 * folds share an event-loop turn again.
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

/** Each synchronous reader, with what a caller that needs more than one file uses instead. */
const SLICED: Record<string, string> = {
  readTranscript: 'warmTranscripts, then read from the memo',
  readTail: 'warmTranscripts, then read from the memo',
  readAgents: 'readAgentsCachedAsync',
  readAgentsCached: 'readAgentsCachedAsync',
  readSessionFold: 'readSessionFoldAsync',
  readSessionSpend: 'readSessionSpendAsync',
  readSubagentUsage: 'readSubagentUsageAsync',
  readSubagentFacts: 'readSubagentFactsAsync',
  analyzeSession: 'analyzeSessionAsync',
  followJsonl: 'foldLinesInSlices',
  foldLines: 'foldLinesInSlices',
};

/** File → reader → how often it is used there and why that is right as it is. Counted, so that a new read in a listed file is found too. */
const ALLOWED: Record<string, Record<string, { uses: number; why: string }>> = {
  'server/lib/launch-account.ts': { readTranscript: { uses: 1, why: 'one file per call: the session being resumed' } },
  'server/lib/handover.ts': { readTranscript: { uses: 1, why: 'one file per hand-over poll step' } },
  'server/lib/resume-target.ts': { readTranscript: { uses: 3, why: 'one file per call: the session being resumed, or the original of a copy' } },
  'server/lib/account-of.ts': { readTranscript: { uses: 1, why: 'one file per call: the original of a copy' } },
  'server/lib/scan.ts': {
    readTranscript: {
      uses: 5,
      why: 'the row and scanCandidates, whose tails the poll warms first; warmScanCandidates, one file from the memo warmTranscripts has just filled; '
        + 'a subagent verdict, which warmSubagentVerdicts fills first; and lastMessageMs, one file per open question or plan, which the sweep warms first',
    },
    readAgentsCached: { uses: 1, why: 'the row\'s running check, whose fold the poll and the row route warm first' },
  },
  'server/lib/scan-snapshot.ts': { readTranscript: { uses: 1, why: 'warmPoll takes each candidate\'s cwd from the memo warmTranscripts has just filled' } },
  'server/lib/session-row.ts': { readTranscript: { uses: 1, why: 'one file per call, from the memo warmTranscripts has just filled' } },
  'server/lib/management.ts': {
    readTranscript: { uses: 1, why: 'transcriptCwds: warmed at startup, later only the project folders written since the last read' },
  },
  'server/lib/usage-ledger.ts': { foldLines: { uses: 1, why: 'the ledger\'s own tick: it yields after each file and reads only new bytes' } },
  'server/lib/routine-log.ts': { foldLines: { uses: 1, why: 'a routine log, not a transcript' } },
  'server/lib/routine-run.ts': { foldLines: { uses: 1, why: 'a routine log, not a transcript' } },
  'server/lib/tasks.ts': { foldLines: { uses: 1, why: 'the task fold\'s synchronous form, for one file; the poll warms a set through foldLinesInSlices' } },
  'server/lib/transcript.ts': {
    readTail: { uses: 1, why: 'readTailUntil, the one owner of the tail windows, inside readTranscript' },
    foldLines: { uses: 1, why: 'the first-turn read of one file, capped at FIRST_TURN_MAX_BYTES' },
    readTranscript: { uses: 1, why: 'warmTranscripts, the sliced version itself' },
  },
  'server/lib/jsonl-tail.ts': { foldLines: { uses: 2, why: 'one slice of foldLinesInSlices, and followJsonl' } },
  'server/lib/agents-cache.ts': {
    followJsonl: { uses: 1, why: 'one slice, or the rest of the file for the synchronous fold' },
    readSessionFold: { uses: 1, why: 'readAgentsCached, the synchronous form' },
    readAgents: { uses: 2, why: 'the whole-file fallback after an unexpected read failure, for one file' },
  },
  'server/lib/session-spend.ts': {
    followJsonl: { uses: 3, why: 'the synchronous forms, and one slice of the sliced one' },
    readSessionFold: { uses: 1, why: 'readSessionSpend, the synchronous form the tests compare the sliced one with' },
  },
  'server/lib/analyze.ts': { readSubagentUsage: { uses: 1, why: 'analyzeSession, the synchronous form scripts and tests use' } },
};

/** The two fold caches that once yielded on a `setImmediate` of their own. */
const QUEUED = ['server/lib/agents-cache.ts', 'server/lib/session-spend.ts'];

/**
 * How often `src` uses each of `names`, called or only handed on, under whatever name it imports it. Parsed, so a comment, a string, an import, a type or the
 * definition itself is not a use, and neither is a longer name.
 */
export function usesOf(src: string, names: ReadonlySet<string>): Record<string, number> {
  const found: Record<string, number> = {};
  const file = ts.createSourceFile('scanned.ts', src, ts.ScriptTarget.Latest, true);
  const alias = new Map<string, string>();
  const count = (name: string): void => { if (names.has(name)) found[name] = (found[name] ?? 0) + 1; };
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) return;
    if (ts.isImportDeclaration(node)) {
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) for (const el of bindings.elements) if (el.propertyName) alias.set(el.name.text, el.propertyName.text);
      return;
    }
    if (ts.isExportSpecifier(node)) {
      // A plain re-export keeps the name, so its users are still found; a renamed one would hide them.
      if (node.propertyName) count(node.propertyName.text);
      return;
    }
    if (ts.isIdentifier(node)) {
      const { parent } = node;
      const label = (ts.isFunctionDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)) && parent.name === node;
      if (!label) count(alias.get(node.text) ?? node.text);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** What is wrong with the synchronous reads in `files` (repo-relative path → text) against `allowed`, one line per file and reader; empty when all is well. */
export function syncReadFaults(files: Record<string, string>, allowed: typeof ALLOWED): string[] {
  const readers = new Set(Object.keys(SLICED));
  const faults: string[] = [];
  for (const rel of new Set([...Object.keys(files), ...Object.keys(allowed)])) {
    const uses = usesOf(files[rel] ?? '', readers);
    for (const reader of new Set([...Object.keys(uses), ...Object.keys(allowed[rel] ?? {})])) {
      const seen = uses[reader] ?? 0;
      const listed = allowed[rel]?.[reader]?.uses ?? 0;
      if (seen > listed) faults.push(`${rel}: ${reader} used ${seen}×, ${listed} allowed; for a set of transcripts use ${SLICED[reader]}`);
      if (seen < listed) faults.push(`${rel}: ${reader} used ${seen}×, ${listed} listed; correct the entry`);
    }
  }
  return faults.sort();
}

function tsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) tsFiles(abs, out);
    else if (entry.name.endsWith('.ts')) out.push(abs);
  }
  return out;
}

export function run(): number {
  console.log('\n=== sync transcript reads ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const files: Record<string, string> = {};
  for (const abs of tsFiles(path.join(root, 'server'))) files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');

  const cases: [string, string, Record<string, number>][] = [
    ['a call counts', `const t = readTranscript(file);`, { readTranscript: 1 }],
    ['each call counts', `readTranscript(a); foldLines(fd, c, n, take); readTranscript(b);`, { readTranscript: 2, foldLines: 1 }],
    ['a reader handed on by name counts', `const all = files.map(readTranscript);`, { readTranscript: 1 }],
    ['a call through a namespace counts', `import * as t from './transcript.js'; t.readTranscript(file);`, { readTranscript: 1 }],
    ['a call under an import alias counts', `import { readTranscript as parse } from './transcript.js'; parse(file);`, { readTranscript: 1 }],
    ['a renaming re-export counts', `export { readTranscript as parse } from './transcript.js';`, { readTranscript: 1 }],
    ['an import alone does not count', `import { readTranscript, readTail } from './transcript.js';`, {}],
    ['the definition does not count', `export function readTranscript(file: string) { return null; }`, {}],
    ['a type does not count', `type T = NonNullable<ReturnType<typeof readTranscript>>;`, {}],
    ['comments and strings do not count', `// readTranscript(a)\n/** foldLines(b) */\nconst s = 'readTail(c)';`, {}],
    ['a longer name does not count', `await readAgentsCachedAsync(f); await foldLinesInSlices(f); warmReadTranscript(f);`, {}],
  ];
  for (const [name, src, want] of cases) {
    if (test(`scanner: ${name}`, () => assert.deepStrictEqual(usesOf(src, new Set(Object.keys(SLICED))), want))) p++; else f++;
  }

  if (test('a read off the list is named with its file, its reader and the sliced version', () => {
    assert.deepStrictEqual(syncReadFaults({ 'server/a.ts': 'files.map(f => readTranscript(f));' }, {}),
      ['server/a.ts: readTranscript used 1×, 0 allowed; for a set of transcripts use warmTranscripts, then read from the memo']);
  })) p++; else f++;

  if (test('an entry is stale once its file reads less, or is gone', () => {
    const allowed = { 'server/a.ts': { foldLines: { uses: 2, why: '' } }, 'server/gone.ts': { readTail: { uses: 1, why: '' } } };
    assert.deepStrictEqual(syncReadFaults({ 'server/a.ts': 'foldLines(fd, c, n, take);' }, allowed),
      ['server/a.ts: foldLines used 1×, 2 listed; correct the entry', 'server/gone.ts: readTail used 0×, 1 listed; correct the entry']);
  })) p++; else f++;

  if (test('every reader and every sliced version on the list is a function under server/', () => {
    const defined = new Set(Object.values(files).flatMap(src => [...src.matchAll(/^export (?:async )?function (\w+)/gm)].map(m => m[1]!)));
    const named = Object.entries(SLICED).flatMap(([reader, sliced]) => [reader, sliced.split(',')[0]!]);
    assert.deepStrictEqual(named.filter(name => !defined.has(name)), [], 'renamed or gone: the guard would look for a name nobody uses');
  })) p++; else f++;

  if (test('server/: a transcript is read synchronously only where ALLOWED lists it', () => {
    const faults = syncReadFaults(files, ALLOWED);
    assert.deepStrictEqual(faults, [], faults.join('\n    '));
  })) p++; else f++;

  if (test('the fold caches wait in the shared queue (foldTurn), never on a setImmediate of their own', () => {
    const own = QUEUED.filter(rel => usesOf(files[rel]!, new Set(['setImmediate'])).setImmediate);
    assert.deepStrictEqual(own, [], `await foldTurn() from jsonl-tail.ts instead: ${own.join(', ')}`);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

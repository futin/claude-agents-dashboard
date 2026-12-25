/**
 * Pins the two reads that keep going until they have an answer (#854), so that no new caller brings back a single fixed look:
 *
 *  - `readTail(` is called only inside `readTailUntil` (`server/lib/transcript.ts`). One record can be larger than any fixed window (566 user records above
 *    256 KB in 3,944 transcripts, 2026-12-24), and a reader that takes one window then reports a session with no messages.
 *  - `readCwds(` and `transcriptCwds(` are called only by the two drivers of `cwdWalk` (`server/lib/management.ts`), which asks a folder's older transcripts
 *    when the newest one names no cwd.
 *
 * There is no exception list: a call anywhere else is the defect.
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

/** Each guarded reader, and the `file#function` homes that may call it. */
const HOMES: Record<string, readonly string[]> = {
  readTail: ['server/lib/transcript.ts#readTailUntil'],
  readCwds: ['server/lib/management.ts#warmFolderCwds'],
  transcriptCwds: ['server/lib/management.ts#folderCwds']
};

/** Blanks `/* … *\/` and `// …` comments; `://` inside a URL string is left alone. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** Every call of a guarded reader in `files` (repo-relative path → text), as reader and `file#top-level function`; the declaration is no call. */
export function readerCalls(files: Record<string, string>): { reader: string; home: string }[] {
  const out: { reader: string; home: string }[] = [];
  for (const [rel, text] of Object.entries(files)) {
    let within = '(top level)';
    for (const line of stripComments(text).split('\n')) {
      const decl = /^(?:export\s+)?(?:async\s+)?function\*?\s+(\w+)/.exec(line);
      if (decl) within = decl[1]!;
      else if (/^[^\s})]/.test(line)) within = '(top level)';
      for (const reader of Object.keys(HOMES)) {
        for (const m of line.matchAll(new RegExp(`(?<![\\w$])${reader}\\s*\\(`, 'g'))) {
          if (!/function\*?\s+$/.test(line.slice(0, m.index))) out.push({ reader, home: `${rel}#${within}` });
        }
      }
    }
  }
  return out;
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
  console.log('\n=== transcript windows ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const homesIn = (src: string): string[] => readerCalls({ 'a.ts': src }).map(c => `${c.reader} ${c.home}`);

  const cases: [string, string, string[]][] = [
    ['a call is named by its function', `export function facts(f: string) {\n  const t = readTail(f, 10);\n}`, ['readTail a.ts#facts']],
    ['a call after a function is not in it', `function a() {\n}\nconst t = readTail(f, 10);`, ['readTail a.ts#(top level)']],
    ['a method-style call counts', `function a() {\n  tr.readTail(f, 10);\n}`, ['readTail a.ts#a']],
    ['the declaration, a comment, an import and a longer name do not count',
      `import { readTail } from './t.js';\nexport function readTail(f: string) {}\n// readTail(f)\n/** readCwds(f) */\nreadTailUntil(f);\nrereadTail(f);`, []],
    ['an awaited call in an async function counts', `async function warm() {\n  await readCwds(f);\n}`, ['readCwds a.ts#warm']]
  ];
  for (const [name, src, want] of cases) {
    if (test(`scanner: ${name}`, () => assert.deepStrictEqual(homesIn(src), want))) p++; else f++;
  }

  const files: Record<string, string> = {};
  for (const abs of tsFiles(path.join(root, 'server'))) files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
  const calls = readerCalls(files);
  for (const [reader, homes] of Object.entries(HOMES)) {
    if (test(`under server/, ${reader}( is called in ${homes.join(', ')} and nowhere else`, () => {
      assert.deepStrictEqual([...new Set(calls.filter(c => c.reader === reader).map(c => c.home))].sort(), [...homes].sort());
    })) p++; else f++;
  }
  if (test('both drivers go through cwdWalk', () => {
    const src = stripComments(files['server/lib/management.ts']!);
    for (const fn of ['folderCwds', 'warmFolderCwds']) {
      const body = new RegExp(`^(?:async )?function ${fn}\\b[\\s\\S]*?^}`, 'm').exec(src);
      assert.ok(body && body[0].includes('cwdWalk('), `${fn} does not walk`);
    }
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

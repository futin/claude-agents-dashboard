/**
 * Pins the one place that decides whether a turn has ended: `scanWindow` in `server/lib/transcript.ts` (#939). A turn also ends on an API error, on an
 * interrupt and in a manual compaction, and a user record can be a command's echo that opens none (#854). A second copy of the rule knows one of these cases and
 * misses the rest, so any other file under `server/` asks `readTranscript().turnComplete`, or `isInterruptText` (`server/lib/transcript-text.ts`, a leaf that
 * `/kaizen` runs too, #943) for the interrupt alone.
 *
 * Two texts give a copy away: the start of the interrupt record, and the stop reason `end_turn`. Neither may be in the code of a file but its
 * home; a comment may name them.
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

/** Each mark, and the one file that may hold it. */
const HOMES = { '[Request interrupted': 'server/lib/transcript-text.ts', end_turn: 'server/lib/transcript.ts' } as const;
type Mark = keyof typeof HOMES;
const MARKS = Object.keys(HOMES) as Mark[];

/** Files that may hold a mark and are right as they are, each with its reason. A known defect does not belong here without the issue that removes it. */
const EXCEPTIONS: Record<string, string> = {};

/** The {@link MARKS} in the string, template and regex literals of `src`, once per literal. Parsed, so a comment does not count. */
export function turnEndMarks(src: string): Mark[] {
  const found: Mark[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isLiteralExpression(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      // A regex keeps its escapes in `text`: `/^\[Request interrupted/`.
      const text = node.text.replace(/\\/g, '');
      for (const mark of MARKS) if (text.includes(mark)) found.push(mark);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('scanned.ts', src, ts.ScriptTarget.Latest));
  return found;
}

function tsFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : tsFiles(abs);
    return e.name.endsWith('.ts') ? [abs] : [];
  });
}

export function run(): number {
  console.log('\n=== turn end ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const held = tsFiles(path.join(root, 'server'))
    .map(abs => ({ rel: path.relative(root, abs).split(path.sep).join('/'), marks: turnEndMarks(fs.readFileSync(abs, 'utf8')) }))
    .filter(h => h.marks.length > 0);

  if (test('each mark is in its home once: the guard looks for the texts the rule is written with', () => {
    for (const mark of MARKS) assert.deepStrictEqual(held.find(h => h.rel === HOMES[mark])?.marks.filter(m => m === mark), [mark], `${HOMES[mark]}: ${mark}`);
  })) p++; else f++;

  if (test('no other file under server/ decides whether a turn ended', () => {
    const faults = held.filter(h => !(h.rel in EXCEPTIONS)).flatMap(h => h.marks.filter(m => HOMES[m] !== h.rel).map(m => `${h.rel}: ${m}`));
    assert.deepStrictEqual(faults, [], `read turnComplete (${HOMES.end_turn}), or call isInterruptText (${HOMES['[Request interrupted']})`);
    assert.deepStrictEqual(Object.keys(EXCEPTIONS).filter(rel => !held.some(h => h.rel === rel)), [], 'EXCEPTIONS lists a file that holds no mark');
  })) p++; else f++;

  if (test('mirror: a copy is caught in a string, a template and a regex; a comment and a look-alike are not', () => {
    const cases: [string, string[]][] = [
      ["if (text.startsWith('[Request interrupted')) stop();", ['[Request interrupted']],
      ['const re = /^\\s*\\[Request interrupted/;', ['[Request interrupted']],
      ['const t = `[Request interrupted by ${who}]`;', ['[Request interrupted']],
      ["const done = m.stop_reason === 'end_turn';", ['end_turn']],
      ["const reason = m.stop_reason;\nif ('end_turn' !== reason) wait();", ['end_turn']],
      ["switch (m.stop_reason) { case \"end_turn\": done(); }", ['end_turn']],
      ["// '[Request interrupted'\n/** `end_turn` */\nconst s = m.stop_reason === 'tool_use' ? 'request interrupted' : '';", []],
    ];
    for (const [src, want] of cases) assert.deepStrictEqual(turnEndMarks(src), want, src);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

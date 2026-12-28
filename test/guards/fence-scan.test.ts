/**
 * One rule says where a fenced code block starts and ends: `shared/markdown-fence.ts`. Five readers beside the renderer used to carry a pattern of their own,
 * each wrong in its own way — a toggle on any fence line, backticks only, no more than three spaces — so a sample's `#` line became a plan's title or ended a
 * section, and a real marker after a code span was not seen (#865). A pattern or a `startsWith` for a line of three backticks or tildes anywhere else fails
 * here by file name, unless the list below says why that file reads a format of its own.
 *
 * The same module says where an inline code span ends. Three files each paired backticks in their own way, so a span in two backticks was read as text and its
 * content as marks (#953). A second scanner below fails on a new pairing the same way, with a list of its own.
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

const DIRS = ['client/src', 'server', 'shared', 'scripts', 'plugin', 'test/guards', 'docs/guides'];
const HOMES = ['plugin/lib/markdown-fence.mjs', 'shared/markdown-fence.ts'];

const JOB_FILE = "a job file's own block, from ```bash or longer to a line of exactly as many backticks, both at the margin; not Markdown at large";
const OWN_GUIDE = 'a guide tool: reads only the pages of its own guide, whose fences are all plain three-backtick ones';
/** Files with a fence pattern of their own, each with the reason. */
const ALLOWED: Record<string, string> = {
  'shared/routine-file.ts': JOB_FILE,
  'plugin/lib/routine-file.mjs': `${JOB_FILE} (generated from shared/routine-file.ts)`,
  'docs/guides/learning/dictation/tools/build.mjs': OWN_GUIDE,
  'docs/guides/learning/dictation/tools/check.mjs': OWN_GUIDE,
  'docs/guides/learning/dictation/tools/citations.mjs': OWN_GUIDE,
  'docs/guides/learning/hooks/tools/build.mjs': OWN_GUIDE,
  'docs/guides/learning/hooks/tools/check.mjs': OWN_GUIDE,
  'docs/guides/learning/hooks/tools/citations.mjs': OWN_GUIDE,
  'test/guards/guide-tools.test.ts': "finds the labelled excerpts in those same guides' pages",
  'test/guards/fence-scan.test.ts': 'this guard: its patterns and its samples'
};

const OWN_GUIDE_SPANS = 'a guide tool: reads only the pages of its own guide, none of which has a code span in two backticks';
/** Files that pair backticks, or compare a character with one, by themselves, each with the reason. */
const SPAN_ALLOWED: Record<string, string> = {
  'server/lib/redact.ts': "a template literal's quotes in source text and commands, not Markdown",
  'docs/guides/learning/dictation/tools/build.mjs': OWN_GUIDE_SPANS,
  'docs/guides/learning/hooks/tools/build.mjs': OWN_GUIDE_SPANS,
  'test/guards/fence-scan.test.ts': 'this guard: its samples'
};

/**
 * Whether `src` holds a pattern that starts a line, or an alternative, with a fence (three marks, written out or counted), or tests a line's start against
 * one. Any indent part, group or character class may come first.
 */
export function readsFences(src: string): boolean {
  const lead = String.raw`(?:\\s|\\t| |\[[^\]\n]*\]|\{[\d,]+\}|[*+?]|\((?:\?:)?)*`;
  const marks = String.raw`(?:\x60{3}|~{3}|(?:\x60|~|\[[\x60~]+\])\{3)`;
  const pattern = new RegExp(String.raw`[\^|]${lead}${marks}`);
  const start = new RegExp(String.raw`(?:startsWith|indexOf)\(\s*['"\x60](?:\\?\x60){3}|(?:startsWith|indexOf)\(\s*['"\x60]~{3}`);
  return pattern.test(src) || start.test(src);
}

/**
 * Whether `src` finds the end of a code span by itself: a class without the backtick between two backticks, a captured run with a back-reference to it, or a
 * character compared with a backtick.
 */
export function pairsBackticks(src: string): boolean {
  const tick = String.raw`\\?\x60`;
  const classed = new RegExp(String.raw`${tick}\(?(?:\?:)?\[\^[^\]\n]*\x60[^\]\n]*\](?:[*+?]|\{[\d,]+\})*\)?${tick}`);
  const captured = new RegExp(String.raw`\((?:\?<\w+>)?\x60(?:\+|\{[\d,]+\})\)[^\n]*\\(?:[1-9]|k<)`);
  const quoted = String.raw`(?:'${tick}'|"${tick}")`;
  const compared = new RegExp(String.raw`[=!]==?\s*${quoted}|${quoted}\s*[=!]==?|\bcase\s+${quoted}`);
  return classed.test(src) || captured.test(src) || compared.test(src);
}

function sources(root: string, dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (e.name === 'node_modules') continue;
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) sources(root, rel, out);
    else if (/\.(?:[cm]?[jt]s|tsx)$/.test(e.name)) out.push(rel);
  }
  return out;
}

export function run(): number {
  console.log('\n=== guard: one reader of Markdown fences and code spans ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const found = DIRS.flatMap(dir => sources(root, dir)).filter(rel => readsFences(fs.readFileSync(path.join(root, rel), 'utf8'))).sort();

  if (test('scanner: finds each hand-written form the shared module replaced', () => {
    for (const src of [
      'const FENCE_RE = /^\\s*(```+|~~~+)/;',
      'const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;',
      "if (line.trimStart().startsWith('```')) fenced = !fenced;",
      'if (line.startsWith("~~~")) fenced = !fenced;',
      'if (/^\\s*(```|~~~)/.test(line)) fenced = !fenced;',
      'if (/^[`~]{3}/.test(line)) fenced = !fenced;',
      'if (/^(#{1,6} |```|> )/.test(line)) break;'
    ]) assert.ok(readsFences(src), src);
  })) p++; else f++;

  if (test('scanner: a fence that is written, quoted in a comment or only inside a text is not a reader', () => {
    for (const src of [
      "const block = ['```bash', body, '```'];",
      '// the first ```bash fence',
      "const md = '````md\\n```sh\\n# x\\n```\\n````';",
      'const SPAN_RE = /(`+)(?!`)/g;'
    ]) assert.ok(!readsFences(src), src);
  })) p++; else f++;

  if (test('only shared/markdown-fence.ts, its generated copy and the listed files have a fence pattern', () => {
    const stray = found.filter(rel => !HOMES.includes(rel) && !(rel in ALLOWED));
    assert.deepStrictEqual(stray, [], `read the text through fenceScan (shared/markdown-fence.ts):\n    ${stray.join('\n    ')}`);
  })) p++; else f++;

  if (test('both homes and every listed file still have one', () => {
    assert.deepStrictEqual([...HOMES, ...Object.keys(ALLOWED)].filter(rel => !found.includes(rel)), []);
  })) p++; else f++;

  const spans = DIRS.flatMap(dir => sources(root, dir)).filter(rel => pairsBackticks(fs.readFileSync(path.join(root, rel), 'utf8'))).sort();

  if (test('span scanner: finds each hand-written form the shared module replaced', () => {
    for (const src of [
      'const SPAN_RE = /(`+)(?!`)[^\\n]*?(?<!`)\\1(?!`)/g;',
      "if (c === '`') { tick = !tick; continue; }",
      'return s.split(/(`[^`]*`)/);',
      'const INLINE_RE = /(`+)([\\s\\S]*?)\\1|\\*\\*x\\*\\*/;',
      'const X = /`([^`\\n]+)`/g;',
      'const X = /(?<run>`+)(.*?)\\k<run>/;',
      'while (s[i + n] === "`") n++;',
      "if ('`' !== ch) continue;",
      "switch (ch) { case '`': break; }"
    ]) assert.ok(pairsBackticks(src), src);
  })) p++; else f++;

  if (test('span scanner: a backtick in a comment, in a written string or in a pattern that pairs nothing is not a reader', () => {
    for (const src of [
      '// `a` and `b` are code, `[^x]*` too',
      "const md = '`' + name + '`';",
      'const cell = `\\`${name}\\``;',
      'const re = new RegExp(`[^${chars}]*`);',
      'const TEMPLATE_TEXT = /[^`\\n]*/y;',
      'const len = /^(`+)\\s*$/.exec(line);'
    ]) assert.ok(!pairsBackticks(src), src);
  })) p++; else f++;

  if (test('only shared/markdown-fence.ts, its generated copy and the listed files pair backticks', () => {
    const stray = spans.filter(rel => !HOMES.includes(rel) && !(rel in SPAN_ALLOWED));
    assert.deepStrictEqual(stray, [], `use codeSpanEnd or maskCodeSpans (shared/markdown-fence.ts):\n    ${stray.join('\n    ')}`);
  })) p++; else f++;

  if (test('both homes and every file listed for spans still pair backticks', () => {
    assert.deepStrictEqual([...HOMES, ...Object.keys(SPAN_ALLOWED)].filter(rel => !spans.includes(rel)), []);
  })) p++; else f++;

  console.log(`\nfence-scan: ${p} passed, ${f} failed`);
  return f;
}

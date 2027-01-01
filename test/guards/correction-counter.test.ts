/**
 * Pins the one home of the user-correction rule: `createCorrectionCounter` in `server/lib/transcript-text.ts`, which `/kaizen` runs as the generated
 * `plugin/lib/transcript-text.mjs`. The rule used to be written once in analyze.ts and once in kaizen.mjs, and a fix for counting a compaction's replayed
 * records twice missed it two times (#174, #751) while the parity tests agreed on the wrong number (#869). No other file may declare its patterns.
 *
 * Pins `turnKind` in the same file too, the one answer to "who wrote this user turn?". Four files kept a list of the harness's tags each, and a tag added to
 * one was missing from the others (#302, #505, #943). So no other file may have one of the tags in its code; a comment may name them.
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

const HOMES = ['plugin/lib/transcript-text.mjs', 'server/lib/transcript-text.ts'];
const DECLARES = /\b(?:const|let|var)\s+(?:CORRECTION_RE|HARNESS_TURN_RE)\b/;

/** The files, among `files` (repo-relative path → text), that declare one of the rule's patterns, sorted. */
function declarers(files: Record<string, string>): string[] {
  return Object.entries(files).filter(([, text]) => DECLARES.test(text)).map(([rel]) => rel).sort();
}

/** What `turnKind` and `cutReminders` look for. */
const TAGS = [
  'command-name', 'command-message', 'command-args', 'bash-input', 'bash-stdout', 'bash-stderr', 'local-command', 'task-notification', 'agent-message',
  'ci-monitor-event', 'create-pr-command', 'side-sessions-event', 'system-reminder', 'Request interrupted', 'Another Claude session sent a message'
] as const;
type Tag = (typeof TAGS)[number];

/** Per tag, a pattern that also reads it inside a regex's group: `bash-stdout` in `bash-(?:input|stdout)`. */
const SPELLINGS = TAGS.map(tag => {
  const cut = tag.lastIndexOf('-') + 1;
  const group = cut > 0 ? String.raw`(?:\((?:\?:)?(?:[\w-]+\|)*)?` : '';
  return { tag, re: new RegExp(String.raw`(?<![\w-])${tag.slice(0, cut)}${group}${tag.slice(cut)}(?!\w)`) };
});

/** The tags in the string, template and regex literals of `src`, in {@link TAGS} order. Parsed, so a comment does not count. */
export function harnessTags(rel: string, src: string): Tag[] {
  const found = new Set<Tag>();
  const visit = (node: ts.Node): void => {
    if (ts.isLiteralExpression(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      for (const { tag, re } of SPELLINGS) if (re.test(node.text)) found.add(tag);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(rel, src, ts.ScriptTarget.Latest));
  return TAGS.filter(tag => found.has(tag));
}

/** Files that have a tag and are right as they are: the tags each may have, and why. Another tag in the same file still fails. */
const TAG_EXCEPTIONS: Record<string, { tags: Tag[]; why: string }> = {
  'server/lib/agents.ts': { tags: ['task-notification'], why: 'reads the payload of a notification, wherever it stands in the record; does not ask who wrote the turn' },
  'plugin/lib/agents.mjs': { tags: ['task-notification'], why: 'generated from server/lib/agents.ts' },
  'server/lib/proposals.ts': { tags: ['system-reminder'], why: 'reads what the app\'s note about a started proposal says; who wrote the turn it asks turnKind' },
  'server/lib/analyze.ts': { tags: ['system-reminder'], why: 'a sentence in the report\'s notes' },
  'plugin/skills/kaizen/kaizen.mjs': {
    tags: ['command-name', 'command-args', 'system-reminder'],
    why: 'takes the name and arguments out of a turn turnKind called a command; the raw-text prefilter of --anywhere, which may let too much through; a sentence in the notes'
  }
};

/** `file: tag` for every tag in a file that neither is a home nor has an exception for it. */
function tagFaults(files: Record<string, string>): string[] {
  return Object.entries(files).filter(([rel]) => !HOMES.includes(rel))
    .flatMap(([rel, src]) => harnessTags(rel, src).filter(tag => !TAG_EXCEPTIONS[rel]?.tags.includes(tag)).map(tag => `${rel}: ${tag}`)).sort();
}

function sources(root: string, dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'test') continue;
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) sources(root, rel, out);
    else if (/\.(?:tsx?|m?js)$/.test(entry.name)) out[rel] = fs.readFileSync(path.join(root, rel), 'utf8');
  }
  return out;
}

export function run(): number {
  console.log('\n=== correction counter ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

  if (test('scanner: a declaration of either pattern counts, a use does not', () => {
    assert.deepStrictEqual(declarers({
      'a.ts': 'const CORRECTION_RE = /no/;', 'b.mjs': 'export const HARNESS_TURN_RE = /x/;', 'c.ts': 'if (CORRECTION_RE.test(t)) n++;', 'd.ts': 'const MY_CORRECTION_RE = /x/;'
    }), ['a.ts', 'b.mjs']);
  })) p++; else f++;

  if (test('only transcript-text declares the correction patterns under server/, plugin/ and scripts/', () => {
    const files = Object.assign({}, ...['server', 'plugin', 'scripts'].map(dir => sources(root, dir))) as Record<string, string>;
    assert.deepStrictEqual(declarers(files), HOMES, 'count corrections with createCorrectionCounter (server/lib/transcript-text.ts) instead of a second copy of the rule');
  })) p++; else f++;

  if (test('scanner: a tag counts in a string, a template and a regex, grouped or not; in a comment or a longer word it does not', () => {
    const cases: [string, Tag[]][] = [
      ['const X = /^<(command-name|bash-stdout)>/;', ['command-name', 'bash-stdout']],
      ['const X = /^<bash-(input|stdout|stderr)>/;', ['bash-input', 'bash-stdout', 'bash-stderr']],
      ['const X = /<command-(?:name|message)>/;', ['command-name', 'command-message']],
      ["if (t.startsWith('<local-command-stdout>')) skip();", ['local-command']],
      ['const t = `<agent-message from="${id}">`;', ['agent-message']],
      ['const X = /^\\[Request interrupted/;', ['Request interrupted']],
      ['// const X = /^<(command-name|bash-stdout)>/;\n/** `<system-reminder>` */\nconst y = 1;', []],
      ["const c = 'my-command-name bash-stdouts';", []]
    ];
    for (const [src, want] of cases) assert.deepStrictEqual(harnessTags('a.ts', src), want, src);
  })) p++; else f++;

  if (test('scanner: an exception covers its own tags only', () => {
    const src = 'const X = /<task-notification>/;';
    assert.deepStrictEqual(tagFaults({ 'server/lib/agents.ts': src, 'server/lib/x.ts': src, [HOMES[1]]: src }), ['server/lib/x.ts: task-notification']);
    assert.deepStrictEqual(tagFaults({ 'server/lib/agents.ts': `${src} const Y = /<bash-stdout>/;` }), ['server/lib/agents.ts: bash-stdout']);
  })) p++; else f++;

  if (test('only transcript-text names the tags of a harness-written turn', () => {
    const files = Object.assign({}, ...['server', 'shared', 'client/src', 'scripts', 'plugin'].map(dir => sources(root, dir))) as Record<string, string>;
    for (const home of HOMES) assert.deepStrictEqual(harnessTags(home, files[home]), [...TAGS], `${home} no longer has every tag this guard looks for`);
    assert.deepStrictEqual(tagFaults(files), [], 'ask turnKind (server/lib/transcript-text.ts) who wrote a user turn instead of matching its tags here');
    const unused = Object.entries(TAG_EXCEPTIONS).flatMap(([rel, { tags }]) => tags.filter(tag => !harnessTags(rel, files[rel] ?? '').includes(tag)).map(tag => `${rel}: ${tag}`));
    assert.deepStrictEqual(unused, [], 'TAG_EXCEPTIONS lists a tag the file does not have');
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

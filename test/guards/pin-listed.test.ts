/**
 * Pins what `PinRow.listed` may decide and what may be said about it (#866). `listed: false` has four causes, and only one of them is a folder that is gone.
 *
 * - `server/api.ts` reads `.listed` only in `pinSnapshot`, because routines run listed pins only. A route that acts on a pin the page draws takes every pin
 *   with a path (`pinWithPath`); a `listed` test there refuses a click the page offered.
 * - "Folder gone" and its variants stand only in {@link WORDS}, where the path was checked on disk.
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

const API = 'server/api.ts';

/** The files that may say a folder is gone, each with the check behind it. */
const WORDS: Record<string, string> = {
  'client/src/lib/projectsView.ts': "said for `unlisted: 'gone'`, which the server stat'd",
  'client/src/lib/gitStatsText.ts': "said for a `missing` repo with a path, which the server stat'd",
  'client/src/lib/gitChecks.ts': "said for a `missing` repo with a path, which the server stat'd",
  'client/src/lib/gitLevels.ts': "said for a `missing` repo with a path, which the server stat'd",
  'server/lib/hub-widgets.ts': "said for a `missing` repo with a path, which the server stat'd",
  'server/lib/resume-target.ts': "checks the session's working folder itself, through `isFolder`",
  'server/lib/task-launch.ts': "said for a start whose folder `askTaskFolder` has just stat'd",
  'client/src/lib/surface.ts': "said for `folderGone`, which the server stat'd",
  'client/src/components/ChatDrawer.tsx': "said for `folderGone`, which the server stat'd",
};

const GONE = /(folder|worktree) (is )?(gone|missing)|folder no longer exists|moved or was deleted|folder\b.*can.t be found/i;

/** Blanks `/* … *\/` and `// …` comments, newlines kept so a line number still points at the source; `://` inside a URL string is left alone. One pass, so a `/*` inside a line comment opens nothing. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, (c, lead: string | undefined) => (lead === undefined ? c.replace(/[^\n]/g, '') : lead));
}

/** Each line of `api` (the text of `server/api.ts`) reading `.listed` outside `pinSnapshot`, whose body ends at the first `}` in column 0. */
export function scanListedReads(api: string): string[] {
  const out: string[] = [];
  let inside = false;
  stripComments(api).split('\n').forEach((line, i) => {
    if (/^(export )?(async )?function pinSnapshot\b/.test(line)) inside = true;
    if (!inside && /\.listed\b/.test(line)) out.push(`${API}:${i + 1}`);
    if (line.startsWith('}')) inside = false;
  });
  return out;
}

/** Each line among `files` (repo-relative path → text) saying a folder is gone, {@link WORDS} excluded. */
export function scanGoneWords(files: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [rel, text] of Object.entries(files)) {
    if (rel in WORDS) continue;
    stripComments(text).split('\n').forEach((line, i) => { if (GONE.test(line)) out.push(`${rel}:${i + 1}`); });
  }
  return out;
}

function sources(root: string, dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(name)) continue;
    const rel = path.join(dir, name);
    out[rel.split(path.sep).join('/')] = fs.readFileSync(path.join(root, rel), 'utf8');
  }
  return out;
}

export function run(): number {
  console.log('\n=== pin listed ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const files = { ...sources(root, 'client/src'), ...sources(root, 'server') };

  if (test('scanner: a .listed read counts outside pinSnapshot only, and not in a comment', () => {
    const src = 'async function pinSnapshot() {\n  return rows.map(r => r.listed);\n}\n// r.listed\nfunction other() {\n  return r.listed === true;\n}';
    assert.deepStrictEqual(scanListedReads(src), [`${API}:6`]);
  })) p++; else f++;

  if (test('scanner: the gone words count in any case, not in a comment, not in a listed file', () => {
    assert.deepStrictEqual(scanGoneWords({
      'a.ts': "const a = 'Folder gone';\n// folder gone\nconst b = 'the folder is gone';\nconst c = 'folder missing';\nconst d = 'Folder no longer exists.';",
      'b.ts': "'The folder moved or was deleted.'",
      'b2.tsx': "label: 'worktree gone'\nIts folder <b>{path}</b> can’t be found.\nIts sandbox can’t be found.",
      'c.ts': "// memory/*.md\nconst a = 'Folder gone';\n/* folder gone */\n",
      'client/src/lib/projectsView.ts': "'Folder gone'",
    }), ['a.ts:1', 'a.ts:3', 'a.ts:4', 'a.ts:5', 'b.ts:1', 'b2.tsx:1', 'b2.tsx:2', 'c.ts:2']);
  })) p++; else f++;

  if (test('server/api.ts reads .listed only in pinSnapshot', () => {
    const stray = scanListedReads(files[API]);
    assert.deepStrictEqual(stray, [], `take any pin with a path (pinWithPath) instead: ${stray.join(', ')}`);
  })) p++; else f++;

  if (test('pinSnapshot still reads .listed — the guard watches a live name', () => {
    assert.match(stripComments(files[API]), /function pinSnapshot\b[\s\S]*?\.listed\b[\s\S]*?\n\}/);
  })) p++; else f++;

  if (test('only the files that checked the path say a folder is gone', () => {
    const stray = scanGoneWords(files);
    assert.deepStrictEqual(stray, [], `an unlisted pin is not a gone folder; use unlistedChip or gitStateSentence: ${stray.join(', ')}`);
  })) p++; else f++;

  if (test('every listed file still says it', () => {
    for (const rel of Object.keys(WORDS)) assert.match(stripComments(files[rel] ?? ''), GONE, rel);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

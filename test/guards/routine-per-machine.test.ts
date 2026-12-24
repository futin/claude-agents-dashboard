/**
 * Routine job files are per machine and never synced (`docs/subsystems/routines.md`), but they once lived in a git-synced folder, and wording from that
 * time outlived the move: the delete question promised that another machine would drop the job too (#860). This fails on that wording in the client, the
 * server and the page that owns the rule.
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

const DOC = 'docs/subsystems/routines.md';
/** A line break, with the comment marker or indent that follows it, counts as one space: the delete text wrapped in the middle of its phrase. */
const GAP = String.raw`(?:[^\S\n]+|\s*\n[\s*/]*)`;
const SYNCED = new RegExp(['other machine drops', 'on the other machine', 'git-sync pull', 'a git sync', 'sync\\.sh pull'].map(s => s.replaceAll(' ', GAP)).join('|'), 'g');

/** Each hit among `files` (path → text) as `file:line phrase`. */
function syncedWording(files: Record<string, string>): string[] {
  return Object.entries(files).flatMap(([file, text]) =>
    [...text.matchAll(SYNCED)].map(m => `${file}:${text.slice(0, m.index).split('\n').length} ${m[0].replace(/\s+/g, ' ')}`));
}

export function run(): number {
  console.log('\n=== routine jobs are per machine: no wording of a synced folder ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const files: Record<string, string> = { [DOC]: fs.readFileSync(path.join(root, DOC), 'utf8') };
  for (const dir of ['client/src', 'server']) {
    for (const rel of fs.readdirSync(path.join(root, dir), { recursive: true }) as string[]) {
      if (/\.tsx?$/.test(rel)) files[`${dir}/${rel.split(path.sep).join('/')}`] = fs.readFileSync(path.join(root, dir, rel), 'utf8');
    }
  }

  tally(test('client/src, server and routines.md describe no job file as shared between machines', () => {
    assert.deepStrictEqual(syncedWording(files), []);
  }));

  tally(test('each phrase is found, also when a line break splits it', () => {
    const hits = (text: string) => syncedWording({ a: text }).length;
    for (const text of ['The other machine drops it', 'deleted on the other machine;', '(a git-sync pull, another device)', 'mid-save, a git sync — sees', 'a `sync.sh pull` lands',
      'The\n              other\n              machine drops it', ' * renamed on the\n * other machine']) assert.strictEqual(hits(text), 1, text);
    assert.strictEqual(hits('A job with the same name on another machine is not touched.'), 0);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

/**
 * Pins the one home of "the branch's upstream, unless it is `origin/<trunk>`": `shared/gitUpstream.ts` (#866). The rule stood in five places and only four of
 * them read a payload without the field, so the Sync menu threw where the chip said "no upstream". Under `client/src/` and `server/` no file compares a value
 * with an `origin/${…trunk}` template, and `currentVsUpstream` is named only where {@link READERS} says why.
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

/** The files that may name `currentVsUpstream`, each with its reason. Everything else goes through `gitTracked` or `gitUpstreamShown`. */
const READERS: Record<string, string> = {
  'server/lib/git-stats.ts': 'fills the field',
  'client/src/lib/gitChecks.ts': "words the trunk's own upstream (`Tracks origin/main.`), which the shared rule drops",
};

const TRUNK_REF = '`origin/\\$\\{[^}]*trunk\\}`';
const COMPARES = new RegExp(`[!=]==?\\s*${TRUNK_REF}|${TRUNK_REF}\\s*[!=]==?`, 'i');

/** Blanks `/* … *\/` and `// …` comments, newlines kept so a line number still points at the source; `://` inside a URL string is left alone. One pass, so a `/*` inside a line comment opens nothing. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, (c, lead: string | undefined) => (lead === undefined ? c.replace(/[^\n]/g, '') : lead));
}

/** Each stray read among `files` (repo-relative path → text), as `file:line`, in file order. */
export function scanUpstreamRules(files: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [rel, text] of Object.entries(files)) {
    stripComments(text).split('\n').forEach((line, i) => {
      if (COMPARES.test(line) || (!(rel in READERS) && /\bcurrentVsUpstream\b/.test(line))) out.push(`${rel}:${i + 1}`);
    });
  }
  return out;
}

function sources(root: string, dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  // Names, not `Dirent`s: `Dirent.parentPath` needs Node 20.12 and the repo supports 20.11.
  for (const name of fs.readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(name)) continue;
    const rel = path.join(dir, name);
    out[rel.split(path.sep).join('/')] = fs.readFileSync(path.join(root, rel), 'utf8');
  }
  return out;
}

export function run(): number {
  console.log('\n=== git upstream rule ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const files = { ...sources(root, 'client/src'), ...sources(root, 'server') };

  const cases: [string, Record<string, string>, string[]][] = [
    ['a comparison with the trunk ref counts, in either order', { 'a.ts': 'x === `origin/${r.trunk}`;\n`origin/${trunk}` !== x;' }, ['a.ts:1', 'a.ts:2']],
    ['it counts in a listed reader too', { 'client/src/lib/gitChecks.ts': 'u.upstream === `origin/${repo.trunk}`' }, ['client/src/lib/gitChecks.ts:1']],
    ['naming the field outside a listed reader counts', { 'a.ts': '\nconst u = repo.currentVsUpstream;' }, ['a.ts:2']],
    ['building the ref without comparing does not count', { 'a.ts': 'const t = branch === trunk ? `origin/${trunk}` : up;' }, []],
    ['a comment does not count', { 'a.ts': '/** x === `origin/${trunk}` */\n// currentVsUpstream' }, []],
  ];
  for (const [name, given, want] of cases) {
    if (test(`scanner: ${name}`, () => { assert.deepStrictEqual(scanUpstreamRules(given), want); })) p++; else f++;
  }

  if (test('client/src and server leave the upstream rule to shared/gitUpstream.ts', () => {
    const stray = scanUpstreamRules(files);
    assert.deepStrictEqual(stray, [], `use gitTracked, gitUpstreamShown or isTrunkUpstream (shared/gitUpstream.ts): ${stray.join(', ')}`);
  })) p++; else f++;

  if (test('every listed reader still names the field', () => {
    for (const rel of Object.keys(READERS)) assert.match(stripComments(files[rel] ?? ''), /\bcurrentVsUpstream\b/, rel);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

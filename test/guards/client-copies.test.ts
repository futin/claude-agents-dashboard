/**
 * Keeps four client copies folded into one each (#642, #678): the token-carrying write (`lib/postWrite.ts`), the token prompt (`components/TokenPrompt.tsx`,
 * its sentence in `lib/answerToken.ts`), the narrow-window pick reveal (`lib/revealPane.ts`, the tier from `useNarrow`) and where the Answer token is set
 * (`TOKEN_SETTING` in `lib/writeRefusal.ts`). A second copy of any of them fails here, naming the file. So does a new place that scrolls the page: each one
 * here follows a user's act, where state that outlives the act made two of them scroll on a mount (#1045).
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Nearest ancestor of `from` that holds a `package.json`. */
function findRepoRoot(from: string): string {
  let dir = from;
  for (;;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`no package.json above ${from}`);
    dir = parent;
  }
}

const SRC = path.join(findRepoRoot(path.dirname(fileURLToPath(import.meta.url))), 'client', 'src');

/** A file's source with `//` and `*`/`/*`-led comment lines stripped, as `breakpoints.test.ts` does. */
function stripComments(source: string): string {
  return source
    .split('\n')
    .filter(line => {
      const t = line.trim();
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');
}

/** Every `.ts`/`.tsx` under `client/src`, as `/`-separated paths relative to it, with its comment-stripped source. */
function clientSources(): { rel: string; source: string }[] {
  const out: { rel: string; source: string }[] = [];
  const walk = (rel: string): void => {
    for (const entry of fs.readdirSync(path.join(SRC, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else if (/\.tsx?$/.test(entry.name)) out.push({ rel: child, source: stripComments(fs.readFileSync(path.join(SRC, child), 'utf8')) });
    }
  };
  walk('');
  return out;
}

/** Fails naming every file under `client/src/<under>` whose source matches `pattern`, minus the ones allowed to. */
function assertOnlyIn(pattern: RegExp, allowed: readonly string[], why: string, under = ''): void {
  const bad = clientSources().filter(f => f.rel.startsWith(under) && !allowed.includes(f.rel) && pattern.test(f.source)).map(f => f.rel);
  assert.deepStrictEqual(bad, [], `${bad.join(', ')}: ${why}`);
}

export function run(): number {
  console.log('\n=== client copies stay folded ===\n');
  let p = 0, f = 0;

  // JobDrawer: the one read whose answer depends on the token (#1009).
  if (test('authHeaders( is called only in lib/answerToken.ts, lib/postWrite.ts and the JobDrawer read', () => {
    assertOnlyIn(/\bauthHeaders\(/, ['components/routines/JobDrawer.tsx', 'lib/answerToken.ts', 'lib/postWrite.ts'],
      'sends the Answer token itself — send the write through postWrite');
  })) p++; else f++;

  if (test('the token prompt lives only in components/TokenPrompt.tsx and lib/answerToken.ts', () => {
    assertOnlyIn(/placeholder="ANSWER_TOKEN"|needs its answer token/, ['components/TokenPrompt.tsx', 'lib/answerToken.ts'],
      'draws its own token prompt — render <TokenPrompt> (its sentence is NEEDS_TOKEN_TEXT)');
  })) p++; else f++;

  if (test('no component reads prefers-reduced-motion or a max-width: revealPane and useNarrow own those', () => {
    assertOnlyIn(/prefers-reduced-motion|max-width:/, [], 'reads a media query itself — use revealPane and useNarrow', 'components/');
  })) p++; else f++;

  if (test('where the Answer token is set is written only in lib/writeRefusal.ts', () => {
    assertOnlyIn(/Local › Connection|dashboard token/, ['lib/writeRefusal.ts'],
      'writes the token location or the old token name itself — use needsTokenText or TOKEN_SETTING from lib/writeRefusal.ts');
  })) p++; else f++;

  if (test('the page is scrolled only by revealPane, the linked run and a filled composer, each from a user\'s act', () => {
    const why = 'scrolls the page — a scroll follows a user\'s act (a pick, an opened link), never a mount: arm it from the act, then list the file here';
    // RunsList: taken once per page (`takeDeepLinkRunReveal`), so a remount finds it spent.
    // useShowComposer: from an effect, but one only a tap that filled the composer arms.
    assertOnlyIn(/\bscrollIntoView\b/, ['components/routines/RunsList.tsx', 'hooks/useShowComposer.ts', 'lib/revealPane.ts'], why);
    // GitInspector: called by the click handler itself. ConfigsView: from an effect, but one only a pick arms.
    assertOnlyIn(/\brevealPane\(/, ['components/configs/ConfigsView.tsx', 'components/management/GitInspector.tsx', 'lib/revealPane.ts'], why);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

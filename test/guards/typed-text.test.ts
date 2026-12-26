/**
 * Text a person typed goes away only when the server accepted it or the person removed it (#889). A poll, a closed window or a re-render that takes a box
 * away has erased half-written replies more than once, each time in a box nobody had asked the question about. So every component with a text box is
 * listed here with the test that proves its text survives, and a new box fails until it is.
 *
 * Source text, not behaviour: the named suite is what mounts the box.
 *
 * It also refuses a NUL byte in source: `grep` calls such a file binary and prints none of its lines, so a search for a cause skips it in silence.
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

const BOX = /<textarea\b/;
/** Boxes that are no `<textarea`, by the class of their field: QuestionPanel's Other answer is a one-line input whose text a new question would take. */
const OTHER_BOXES: Record<string, string> = { 'QuestionPanel.tsx': 'className="qp-other"' };

/** Each component under `client/src/components` with a text box: the suite and the title of the case that proves the typed text survives. */
const SURVIVES: Record<string, [suite: string, title: string]> = {
  'MessagePanel.tsx': ['test/chat/chat-drawer-components.test.ts', 'a reply window that ends mid-sentence: the resume box opens with the text'],
  'PlanPanel.tsx': ['test/chat/plan-panel-components.test.ts', 'a plan that goes away with feedback typed leaves the text in a note that holds the drawer open'],
  'QuestionPanel.tsx': [
    'test/chat/question-panel-components.test.ts',
    'a question that goes away with Other answers typed leaves them in one note, a blank line between, that holds the drawer open'
  ],
  'ResumePanel.tsx': ['test/chat/chat-drawer-components.test.ts', 'text in the resume box is still there after the session was busy for a while'],
  'SpawnPanel.tsx': [
    'test/spawn/spawn-panel-components.test.ts',
    '✕ and Cancel close even over a typed prompt; the scrim and Escape close only an empty form; a click inside never closes'
  ],
  'routines/JobDrawer.tsx': [
    'test/routines/job-drawer-components.test.ts',
    'New job: another Kind card shows its template, and going back shows the edited text; Save sends the selected kind only'
  ],
  'routines/JobRows.tsx': ['test/routines/job-drawer-components.test.ts', 'New job: text typed in the form is kept per Kind card too'],
};

/** What is wrong, one line each; empty when every box in `components` (path → source) has a listed case that `suiteText` still holds. */
export function problems(components: Map<string, string>, suiteText: (file: string) => string, survives = SURVIVES): string[] {
  const out: string[] = [];
  const hasBox = (file: string, src: string) => BOX.test(src) || (file in OTHER_BOXES && src.includes(OTHER_BOXES[file]));
  for (const [file, src] of components) {
    if (hasBox(file, src) && !(file in survives)) out.push(`${file}: has a text box but is not in SURVIVES — test that a poll cannot erase its text, and list that test`);
  }
  for (const [file, [suite, title]] of Object.entries(survives)) {
    const src = components.get(file);
    if (src === undefined || !hasBox(file, src)) out.push(`${file}: is in SURVIVES but has no text box — drop it`);
    if (!suiteText(suite).includes(`test('${title}'`)) out.push(`${file}: ${suite} has no test titled "${title}"`);
  }
  return out;
}

const SOURCE = /\.(?:[cm]?[jt]sx?|css|html|json|md|sh|plist)$/;

/** Every source file under `dir`, as paths relative to `root`; build output and dependencies are left out. */
function sources(root: string, dir: string): string[] {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(e => {
    if (e.name === 'node_modules' || e.name === 'dist') return [];
    const rel = `${dir}/${e.name}`;
    return e.isDirectory() ? sources(root, rel) : e.isFile() && SOURCE.test(e.name) ? [rel] : [];
  });
}

export function run(): number {
  console.log('\n=== guard: typed text is never erased before it is accepted ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
  const HOME = 'client/src/components';

  tally(test('every component with a text box names a test that proves its text survives', () => {
    const components = new Map(sources(root, HOME).filter(f => f.endsWith('.tsx')).map(f => [f.slice(HOME.length + 1), read(f)]));
    assert.ok(components.size > 20, `only ${components.size} components found: looking in the wrong place`);
    const wrong = problems(components, read);
    assert.strictEqual(wrong.length, 0, `\n    ${wrong.join('\n    ')}`);
  }));

  tally(test('scanner: reports an unlisted box, a listed file without one, a listed file that is gone, and a title the suite lacks', () => {
    const list: typeof SURVIVES = { 'A.tsx': ['a.test.ts', 'keeps it'], 'B.tsx': ['a.test.ts', 'keeps it'], 'C.tsx': ['a.test.ts', 'renamed'], 'D.tsx': ['a.test.ts', 'keeps it'] };
    const files = new Map([['A.tsx', '<textarea\n value />'], ['B.tsx', '<div />'], ['C.tsx', '<textarea />'], ['New.tsx', '<textarea className="x" />'], ['Plain.tsx', '<p />']]);
    const found = problems(files, () => "tally(await test('keeps it', async () => {}))", list);
    assert.deepStrictEqual(found.map(l => l.split(':')[0]), ['New.tsx', 'B.tsx', 'C.tsx', 'D.tsx']);
  }));

  tally(test('no source file under client/src, server, shared or plugin holds a NUL byte', () => {
    const files = ['client/src', 'server', 'shared', 'plugin'].flatMap(dir => sources(root, dir));
    assert.ok(files.length > 200, `only ${files.length} files found: looking in the wrong place`);
    assert.deepStrictEqual(files.filter(f => fs.readFileSync(path.join(root, f)).includes(0)), [], 'write it as the escape \\0');
  }));

  console.log(`\ntyped-text: ${p} passed, ${f} failed`);
  return f;
}

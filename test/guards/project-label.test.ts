/**
 * A session's project is named by `projectName()` (`client/src/lib/projectName.ts`), so a session in a linked worktree shows its repo and not the worktree
 * folder. In the files that draw or order sessions, a direct `.project` read is right only as the title of a session without a name, written
 * `sessionName || <session>.project`: the folder is what tells two worktree sessions of one repo apart there. Any other read fails here with its file and
 * line. The session files are listed from disk, so a new view is covered by existing.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = path.join(ROOT, 'client', 'src');
const VIEWS = 'components/sessions';
/** The files outside `components/sessions/` that name or order a session by its project. */
const OTHERS = ['components/ChatDrawer.tsx', 'lib/filterSort.ts', 'lib/webNotify.ts'];

/** The line numbers of every `.project` read that is not a nameless session's title. Comments are blanked first, their line breaks kept. */
export function bareProjectReads(src: string): number[] {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, c => c.replace(/[^\n]/g, ' ')).replace(/(^|[^:])\/\/.*$/gm, '$1');
  return [...code.matchAll(/(sessionName\s*\|\|\s*)?[\w$)\]!]+\??\.project\b/g)].filter(m => !m[1]).map(m => code.slice(0, m.index).split('\n').length);
}

/** Every file the guard reads, as paths relative to `client/src/`. */
function scanned(): string[] {
  const views = (fs.readdirSync(path.join(SRC, VIEWS), { recursive: true }) as string[])
    .map(n => `${VIEWS}/${n.split(path.sep).join('/')}`).filter(n => /\.tsx?$/.test(n)).sort();
  return [...views, ...OTHERS];
}

const read = (n: string): string => fs.readFileSync(path.join(SRC, n), 'utf8');

export function run(): number {
  console.log('\n=== a session is named by its repo ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(test('the scanner names each bare read by line, and passes a nameless title, projectName, other fields and comments', () => {
    assert.deepStrictEqual(bareProjectReads('<i>{s.project}</i>\n\n{a.project.localeCompare(b.project)}'), [1, 3, 3]);
    assert.deepStrictEqual(bareProjectReads('s.repo ?? s.project; s?.project; rows[0].project; pick(s).project; s!.project;'), [1, 1, 1, 1, 1]);
    assert.deepStrictEqual(bareProjectReads('{session.projectPath || session.project}'), [1]);
    assert.deepStrictEqual(bareProjectReads('{s.sessionName || s.project} {projectName(s)} {s.projectPath} {view.projects} {s.pickerProject}'), []);
    assert.deepStrictEqual(bareProjectReads('/* a\n s.project */ // s.project\ns.project'), [3]);
  }));

  // Without this, a narrower listing (one extension, one folder level) would drop views and leave the case below green.
  r(test('the scan reaches all five views, the shared atoms and the three files outside them, and every file that draws a session\'s pill', () => {
    const files = new Set(scanned());
    const want = [...['BoardView', 'ListView', 'SplitView', 'TilesView', 'TriageView', 'atoms'].map(n => `${VIEWS}/${n}.tsx`),
      'components/ChatDrawer.tsx', 'lib/filterSort.ts', 'lib/webNotify.ts'];
    assert.deepStrictEqual(want.filter(n => !files.has(n)), [], 'not scanned');
    const onDisk = fs.readdirSync(path.join(SRC, VIEWS)).filter(n => /\.tsx?$/.test(n)).map(n => `${VIEWS}/${n}`);
    assert.deepStrictEqual(onDisk.filter(n => !files.has(n)), [], 'a file in components/sessions/ is not scanned');
    const users = (fs.readdirSync(SRC, { recursive: true }) as string[]).map(n => n.split(path.sep).join('/'))
      .filter(n => /\.tsx?$/.test(n) && n !== 'lib/projectName.ts' && /\bprojectName\(/.test(read(n)));
    assert.ok(users.length >= 5, `projectName( is called in ${users.length} files`);
    assert.deepStrictEqual(users.filter(n => !files.has(n)), [], 'a file that names sessions by projectName() is not scanned');
  }));

  r(test('no scanned file reads a session\'s project except as the title of a session without a name', () => {
    const bad = scanned().flatMap(n => bareProjectReads(read(n)).map(line => `client/src/${n}:${line}`));
    assert.deepStrictEqual(bad, [],
      `${bad.join(', ')}: use projectName(session) (client/src/lib/projectName.ts), so a worktree session shows its repo; only the title of a session ` +
      'without a name keeps the folder, written `sessionName || session.project`');
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

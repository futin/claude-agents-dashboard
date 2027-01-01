/**
 * Every client write says why it failed. `postWrite` never throws and hands back a `WriteResult`, so a caller that forgets a branch fails in silence: the
 * user presses, nothing changes and nothing is said. That came back after #828, which worded only one failure (#859).
 *
 * This finds each file in `client/src` that calls `postWrite(` and holds the set against `WORDED_BY`, which names the function that words that file's
 * failures and how many calls it words, so a new call in a listed file is found too. Source text, not behaviour: whether the text is drawn is each view's
 * own suite; what nothing else pins is that a new write has one at all.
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

const CALL = 'postWrite(';
/** Where `postWrite` is defined, so its own name is no call. */
const HOME = 'lib/postWrite.ts';

/** Each file under `client/src` that sends a write: the function whose text it shows when the write fails, and its number of `postWrite` calls. */
const WORDED_BY: Record<string, [words: string, calls: number]> = {
  'components/settings/AccountsCard.tsx': ['replyError', 1],
  'components/settings/SettingsView.tsx': ['pushTestText', 1],
  'hooks/useDictation.ts': ['transcribeErrorText', 1],
  'hooks/useGitFetch.ts': ['fetchFailureOf', 1],
  'hooks/useGitQuick.ts': ['quickFailureLine', 1],
  'hooks/useOpenFolder.ts': ['openFolderNote', 1],
  'hooks/usePendingReply.ts': ['failedWriteText', 1],
  'hooks/usePins.ts': ['pinWriteOutcome', 2],
  'hooks/useRemoteAnswer.ts': ['failedWriteText', 1],
  'hooks/useRoutineWrite.ts': ['writeFailureText', 1],
  'hooks/useServerSettings.ts': ['settingsSaveOutcome', 1],
  'hooks/useSpawn.ts': ['spawnOutcome', 1],
  'hooks/useStopSession.ts': ['stopOutcome', 1],
  'hooks/useTaskProposals.ts': ['taskWriteEnd', 1],
};

/** Calls that are silent on purpose. The validate call runs while the user types and writes nothing; Save asks the server again and shows its answer. */
const SILENT: Record<string, string> = {
  'components/routines/JobDrawer.tsx': "postWrite('/api/routines/validate'",
};

/** What is wrong with `sources` (path under `client/src` → text), one line each; empty when every write is worded. */
function problems(sources: Map<string, string>, wordedBy = WORDED_BY): string[] {
  const out: string[] = [];
  for (const [file, src] of sources) {
    if (file === HOME) continue;
    const calls = src.split(CALL).length - 1 - (SILENT[file] ? src.split(SILENT[file]).length - 1 : 0);
    const [words, listed] = wordedBy[file] ?? [undefined, 0];
    if (calls > 0 && !words) out.push(`${file}: calls postWrite but is not in WORDED_BY — show its failure (failedWriteText in lib/postWrite.ts) and list it`);
    if (calls === 0 && words) out.push(`${file}: no longer calls postWrite — drop it from WORDED_BY`);
    if (calls > 0 && words && calls !== listed) out.push(`${file}: ${calls} postWrite calls, WORDED_BY says ${listed} — show the new one's failure, then update the count`);
    if (calls > 0 && words && !src.includes(`${words}(`)) out.push(`${file}: does not call ${words}, which WORDED_BY says words its failures`);
  }
  for (const file of Object.keys(wordedBy)) if (!sources.has(file)) out.push(`${file}: is in WORDED_BY but does not exist`);
  for (const [file, call] of Object.entries(SILENT)) if (!sources.get(file)?.includes(call)) out.push(`${file}: no longer makes the call SILENT excuses`);
  return out;
}

export function run(): number {
  console.log('\n=== write failures: every postWrite has a text for its failure ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };
  const dir = path.join(findRepoRoot(path.dirname(fileURLToPath(import.meta.url))), 'client/src');
  const sources = new Map((fs.readdirSync(dir, { recursive: true }) as string[])
    .filter(file => /\.tsx?$/.test(file))
    .map(file => [file.split(path.sep).join('/'), fs.readFileSync(path.join(dir, file), 'utf8')]));
  const withFile = (file: string, src: string) => new Map([...sources, [file, src]]);

  tally(test('every file that calls postWrite is listed with the function that words its failure, and no entry is stale', () => {
    assert.deepStrictEqual(problems(sources), []);
  }));

  tally(test('an unlisted write, a second call beside the silent one or in a listed file, a dropped wording and a stale entry are each reported by file', () => {
    const drawer = 'components/routines/JobDrawer.tsx', remote = 'hooks/useRemoteAnswer.ts';
    const hits = (over: Map<string, string>) => problems(over).map(line => line.slice(0, line.indexOf(':')));
    assert.deepStrictEqual(hits(withFile('hooks/useNew.ts', "void postWrite('/api/x', { token });")), ['hooks/useNew.ts']);
    assert.deepStrictEqual(hits(withFile(drawer, `${sources.get(drawer)}\npostWrite('/api/x', { token });`)), [drawer]);
    assert.deepStrictEqual(hits(withFile(remote, "void postWrite('/api/remote-answer', { token });")), [remote]);
    assert.deepStrictEqual(hits(withFile(remote, '')), [remote]);
    assert.deepStrictEqual(hits(withFile(remote, `${sources.get(remote)}\nvoid postWrite('/api/x', { token });`)), [remote], 'a new call in a listed file');
    assert.deepStrictEqual(hits(withFile(drawer, '')), [drawer], 'a silent call that is gone');
    assert.deepStrictEqual(problems(sources, { ...WORDED_BY, 'hooks/useNoSuchWrite.ts': ['failedWriteText', 1] }), ['hooks/useNoSuchWrite.ts: is in WORDED_BY but does not exist']);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

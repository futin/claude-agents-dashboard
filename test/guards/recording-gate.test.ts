/**
 * Whether usage is being recorded has two gates, `SHOW_USAGE` and the Record usage history setting, and `recordingState` in `server/lib/settings.ts` is the
 * one place that asks both. Four routes asked only the setting, so with `SHOW_USAGE=false` every usage page was told that recording was on (#951). On the
 * client, the advice to turn the setting on is wrong while usage is off, so only a page that has asked which gate is shut may give it.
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

/** The files that may read the bare setting, each with why `SHOW_USAGE` is already settled there. */
const SETTING_READERS: Record<string, string> = {
  'server/lib/settings.ts': 'the home of recordingState',
  'server/lib/usage.ts': 'runs after a usage fetch, which SHOW_USAGE has allowed',
  'server/lib/usage-history.ts': 'the recorder, started only with SHOW_USAGE on',
  'server/lib/account-usage.ts': 'the refresh of every account, run by the recorder or a fetch',
  'server/lib/usage-ledger.ts': 'the ledger tick, run by the recorder or a fetch'
};
/** The push rows ask for `usageAvailable` before they give the advice. */
const ADVISERS: Record<string, string> = { 'client/src/lib/notifyRows.ts': 'notifyRowState answers the SHOW_USAGE note first' };

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** Does this source read the setting straight off `getSettings()`, as a property or by destructuring? */
export function readsBareSetting(src: string): boolean {
  const code = stripComments(src);
  return /\bgetSettings\([^)]*\)\s*\.\s*recordUsageHistory\b/.test(code) || /\{[^{}]*\brecordUsageHistory\b[^{}]*\}\s*=\s*getSettings\(/.test(code);
}

/** Does this source tell the reader to turn on Record usage history? JSX tags and line breaks inside the sentence do not hide it. */
export function advisesSetting(src: string): boolean {
  return /turn on record usage history/i.test(stripComments(src).replace(/<\/?\w+>/g, '').replace(/['"`]\s*\+\s*['"`]/g, '').replace(/\s+/g, ' '));
}

const asksWhichGate = (src: string): boolean => /\b(?:notRecording|recordingNotice)\(/.test(stripComments(src));

function sources(dir: string): [string, string][] {
  return (fs.readdirSync(path.join(ROOT, dir), { recursive: true }) as string[]).filter(n => /\.tsx?$/.test(n))
    .map(n => [`${dir}/${n.split(path.sep).join('/')}`, fs.readFileSync(path.join(ROOT, dir, n), 'utf8')]);
}

export function run(): number {
  console.log('\n=== usage recording: both gates, asked in one place ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(test('the scans see each spelling, and skip comments', () => {
    for (const src of ['x = getSettings().recordUsageHistory;', 'if (getSettings(home)\n  .recordUsageHistory) go();', 'const { idleSecs, recordUsageHistory } = getSettings();']) {
      assert.ok(readsBareSetting(src), src);
    }
    for (const src of ['// getSettings().recordUsageHistory', 'setSettings({ recordUsageHistory: true });', 'getSettings().idleSecs']) assert.ok(!readsBareSetting(src), src);
    for (const src of ['<p>Turn on <b>Record usage history</b> in</p>', '<p>Turn on\n   <b>Record usage\n history</b></p>', "'Turn on ' +\n 'Record usage history'"]) {
      assert.ok(advisesSetting(src), src);
    }
    for (const src of ['/* Turn on Record usage history */', 'name="Record usage history"']) assert.ok(!advisesSetting(src), src);
  }));

  r(test('server/: only the listed files read the bare setting', () => {
    const readers = sources('server').filter(([, src]) => readsBareSetting(src)).map(([file]) => file);
    assert.deepStrictEqual(readers.filter(file => !(file in SETTING_READERS)), [], 'ask recordingState(config.showUsage) instead');
  }));

  r(test('client/src/: a file that advises turning the setting on asks first which gate is shut', () => {
    const advisers = sources('client/src').filter(([, src]) => advisesSetting(src));
    assert.ok(advisers.length >= 4, `the scan found ${advisers.length} advising files, so it no longer sees the usage pages`);
    assert.deepStrictEqual(advisers.filter(([file, src]) => !(file in ADVISERS) && !asksWhichGate(src)).map(([file]) => file), []);
  }));

  r(test('every listed file still does what it is listed for', () => {
    const src = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.deepStrictEqual(Object.keys(SETTING_READERS).filter(file => !readsBareSetting(src(file))), []);
    assert.deepStrictEqual(Object.keys(ADVISERS).filter(file => !advisesSetting(src(file))), []);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

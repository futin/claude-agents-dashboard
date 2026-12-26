import assert from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_SETTINGS, LANDING_OPTIONS, LAYOUT_OPTIONS, LIMITS, MANAGEMENT_TAB_OPTIONS, ROUTINES_TAB_OPTIONS, SETTINGS_TAB_OPTIONS, THEMES,
  USAGE_TAB_OPTIONS, chatQuery, clampSettings, formatInterval, layoutForWidth, layoutOptions,
  resolveLayout, scanQuery, type DefaultLayout
} from '../../client/src/lib/settings.js';
import { DEFAULT_LAYOUT, LAYOUTS } from '../../client/src/lib/filterSort.js';
import { SECTIONS, isSection } from '../../client/src/lib/sections.js';
import { DEFAULTS } from '../../server/lib/config.js';
import { OWNED_KEYS } from '../../client/src/hooks/useSettings.js';
import { EFFORTS, MODELS } from '../../client/src/lib/spawnOptions.js';
import { settingsSaveFailure } from '../../client/src/lib/serverSettingsSave.js';

const CLIENT_SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'src');

/** Every `.ts`/`.tsx` file under `dir`, with its source. */
function sources(dir: string, found: [string, string][] = []): [string, string][] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) { sources(path, found); continue; }
    if (/\.tsx?$/.test(e.name)) found.push([path, readFileSync(path, 'utf8')]);
  }
  return found;
}

/**
 * Every localStorage key the client actually writes, read off the source: each `usePersistedState('<key>'`, plus each key written around it — the
 * first argument of a raw `localStorage.setItem(`, and the `storageKey:` handed to a ui-kit hook such as `useWhatsNew`, which writes that key itself.
 * Those two take a literal or a constant; a constant resolves against a `const <IDENT> = '<key>'` in the same file, else an `export const` in any.
 * One that resolves nowhere is skipped: that is `usePersistedState.ts`'s own `setItem(key, …)`, the generic writer, not a key.
 */
function persistedKeys(dir: string): Set<string> {
  const files = sources(dir);
  const CONST = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*'([^']+)'/g;
  const exported = new Map<string, string>();
  for (const [, src] of files) {
    for (const m of src.matchAll(/\bexport\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*'([^']+)'/g)) exported.set(m[1], m[2]);
  }
  const found = new Set<string>();
  for (const [, src] of files) {
    for (const m of src.matchAll(/usePersistedState\s*(?:<[^>]*>)?\s*\(\s*'([^']+)'/g)) found.add(m[1]);
    const local = new Map([...src.matchAll(CONST)].map(m => [m[1], m[2]] as [string, string]));
    for (const m of src.matchAll(/(?:localStorage\.setItem\s*\(|\bstorageKey\s*:)\s*(?:'([^']+)'|([A-Za-z_$][\w$]*))/g)) {
      const key = m[1] ?? local.get(m[2]) ?? exported.get(m[2]);
      if (key) found.add(key);
    }
  }
  return found;
}

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== client/lib/settings.ts ===\n');
  let p = 0, f = 0;

  if (test('anything unusable falls back to the defaults', () => {
    for (const raw of [null, undefined, 'nope', 42, []]) {
      assert.deepStrictEqual(clampSettings(raw), DEFAULT_SETTINGS, JSON.stringify(raw ?? String(raw)));
    }
  })) p++; else f++;

  if (test('one bad field cannot discard the rest', () => {
    const s = clampSettings({ theme: 'chartreuse', density: 'compact', maxSessions: 7 });
    assert.strictEqual(s.theme, DEFAULT_SETTINGS.theme, 'an unknown theme falls back');
    assert.strictEqual(s.density, 'compact', 'the good fields still survive');
    assert.strictEqual(s.maxSessions, 7);
  })) p++; else f++;

  if (test('numbers are clamped to the offered range', () => {
    assert.strictEqual(clampSettings({ maxSessions: 9999 }).maxSessions, LIMITS.maxSessions.max);
    assert.strictEqual(clampSettings({ maxSessions: 0 }).maxSessions, LIMITS.maxSessions.min);
    assert.strictEqual(clampSettings({ refreshMs: 10 }).refreshMs, LIMITS.refreshMs.min);
    assert.strictEqual(clampSettings({ fontScale: 400 }).fontScale, LIMITS.fontScale.max);
    assert.strictEqual(clampSettings({ lookbackHours: 'soon' }).lookbackHours, DEFAULT_SETTINGS.lookbackHours);
  })) p++; else f++;

  if (test('every advertised theme is a distinct id', () => {
    const ids = THEMES.map(t => t.id);
    assert.strictEqual(new Set(ids).size, ids.length);
    assert.ok(ids.includes(DEFAULT_SETTINGS.theme), 'the default must be one of them');
    assert.strictEqual(ids.length, 5);
  })) p++; else f++;

  if (test('Daylight is the default theme and the first one listed', () => {
    assert.strictEqual(DEFAULT_SETTINGS.theme, 'daylight');
    assert.strictEqual(THEMES[0].id, 'daylight', 'the picker follows THEMES order');
    assert.strictEqual(clampSettings({}).theme, 'daylight', 'no stored theme -> the default');
    assert.strictEqual(clampSettings({ theme: 'midnight' }).theme, 'midnight', 'a stored theme still wins');
  })) p++; else f++;

  if (test('the pre-paint stamp in index.html defaults to DEFAULT_SETTINGS.theme', () => {
    const html = readFileSync(resolve(CLIENT_SRC, '..', 'index.html'), 'utf8');
    const stamp = /r\.dataset\.theme\s*=\s*'([a-z]+)'\s*;\s*try\b/.exec(html);
    assert.ok(stamp, 'a default is stamped before the try that reads storage');
    assert.strictEqual(stamp![1], DEFAULT_SETTINGS.theme, 'else a fresh browser flashes the :root palette');
  })) p++; else f++;

  if (test('the Usage sub-tab defaults to the forecast and rejects anything else', () => {
    assert.strictEqual(DEFAULT_SETTINGS.usageTab, 'forecast');
    assert.strictEqual(clampSettings({ usageTab: 'rates' }).usageTab, 'rates');
    assert.strictEqual(clampSettings({ usageTab: 'history' }).usageTab, 'history');
    assert.strictEqual(clampSettings({ usageTab: 'nonsense' }).usageTab, 'forecast');
    assert.strictEqual(clampSettings({ usageTab: 7 }).usageTab, 'forecast');
  })) p++; else f++;

  // The Settings section is two pages, Local and Shared, picked the same way
  // the Usage sub-views are — so the field mirrors `usageTab` in every respect.
  if (test('the Settings scope defaults to local and rejects anything else', () => {
    assert.strictEqual(DEFAULT_SETTINGS.settingsTab, 'local');
    assert.strictEqual(clampSettings({ settingsTab: 'shared' }).settingsTab, 'shared');
    assert.strictEqual(clampSettings({ settingsTab: 'pinned' }).settingsTab, 'local', 'Pinned moved to Management');
    assert.strictEqual(clampSettings({ settingsTab: 'nonsense' }).settingsTab, 'local');
    assert.strictEqual(clampSettings({ settingsTab: 7 }).settingsTab, 'local');
  })) p++; else f++;

  // The Management section's sub-view (Git | Projects), picked like the other two.
  if (test('the Management sub-tab defaults to git, accepts projects and git, maps a stored pinned to projects and a stored codegraph to git', () => {
    assert.strictEqual(DEFAULT_SETTINGS.managementTab, 'git');
    assert.strictEqual(clampSettings({}).managementTab, 'git');
    assert.strictEqual(clampSettings({ managementTab: 'nonsense' }).managementTab, 'git');
    assert.strictEqual(clampSettings({ managementTab: 'projects' }).managementTab, 'projects');
    assert.strictEqual(clampSettings({ managementTab: 'pinned' }).managementTab, 'projects', 'a stored \'pinned\' is the renamed sub-view');
    assert.strictEqual(clampSettings({ managementTab: 'git' }).managementTab, 'git');
    assert.strictEqual(clampSettings({ managementTab: 'codegraph' }).managementTab, 'git', 'the removed CodeGraph sub-view falls back to Git');
  })) p++; else f++;

  // CodeGraph's two per-device keys outlive the view on devices that used it; Reset must still clear them.
  if (test('Reset still sweeps the retired CodeGraph keys', () => {
    assert.ok(OWNED_KEYS.includes('management.codegraphLayout'));
    assert.ok(OWNED_KEYS.includes('management.codegraphInboxFilter'));
  })) p++; else f++;

  // Routines was a Management sub-view before it became its own section: a device that stored it lands on the default, Git.
  if (test('a stored managementTab routines falls back to git', () => {
    assert.strictEqual(clampSettings({ managementTab: 'routines' }).managementTab, 'git');
  })) p++; else f++;

  if (test('the Routines sub-tab defaults to jobs, accepts jobs and runs, and round-trips', () => {
    assert.strictEqual(DEFAULT_SETTINGS.routinesTab, 'jobs');
    assert.strictEqual(clampSettings({}).routinesTab, 'jobs');
    assert.strictEqual(clampSettings({ routinesTab: 'nonsense' }).routinesTab, 'jobs');
    assert.strictEqual(clampSettings({ routinesTab: 'jobs' }).routinesTab, 'jobs');
    assert.strictEqual(clampSettings({ routinesTab: 'runs' }).routinesTab, 'runs');
    assert.strictEqual(clampSettings(clampSettings({ routinesTab: 'runs' })).routinesTab, 'runs');
  })) p++; else f++;

  if (test('the Runs filters default to all empty, and a missing key reads as the default', () => {
    const empty = { outcome: '', runner: '', job: '' };
    assert.deepStrictEqual(DEFAULT_SETTINGS.routineRunFilters, empty);
    assert.deepStrictEqual(clampSettings({}).routineRunFilters, empty);
    assert.deepStrictEqual(clampSettings({ routinesTab: 'runs' }).routineRunFilters, empty, 'settings stored before the key existed');
  })) p++; else f++;

  if (test('a stored valid Runs filter round-trips, a deleted job name included', () => {
    const v = { outcome: 'failed', runner: 'shell', job: 'gone-since' };
    assert.deepStrictEqual(clampSettings({ routineRunFilters: v }).routineRunFilters, v);
    assert.deepStrictEqual(clampSettings(clampSettings({ routineRunFilters: v })).routineRunFilters, v);
    assert.deepStrictEqual(clampSettings({ routineRunFilters: { outcome: 'lost', runner: 'claude', job: '' } }).routineRunFilters,
      { outcome: 'lost', runner: 'claude', job: '' });
  })) p++; else f++;

  if (test('an unknown outcome or runner, or a non-string field, clamps to empty on its own', () => {
    assert.deepStrictEqual(clampSettings({ routineRunFilters: { outcome: 'nope', runner: 'shell', job: 'a' } }).routineRunFilters,
      { outcome: '', runner: 'shell', job: 'a' });
    assert.deepStrictEqual(clampSettings({ routineRunFilters: { outcome: 'failed', runner: 'bash', job: 7 } }).routineRunFilters,
      { outcome: 'failed', runner: '', job: '' });
    for (const bad of [null, 'failed', 3, []]) {
      assert.deepStrictEqual(clampSettings({ routineRunFilters: bad }).routineRunFilters, { outcome: '', runner: '', job: '' }, String(bad));
    }
  })) p++; else f++;

  if (test('settings saved before the rename keep their place: schedulesTab, scheduleWindow, landing schedules', () => {
    const s = clampSettings({ schedulesTab: 'runs', scheduleWindow: 90, landing: 'schedules' });
    assert.deepStrictEqual([s.routinesTab, s.routineWindow, s.landing], ['runs', 90, 'routines']);
    const both = clampSettings({ schedulesTab: 'runs', routinesTab: 'jobs', scheduleWindow: 90, routineWindow: 7 });
    assert.deepStrictEqual([both.routinesTab, both.routineWindow], ['jobs', 7], 'the new keys win');
  })) p++; else f++;

  if (test('the Routines window defaults to 30 and accepts only 7, 30 and 90', () => {
    assert.strictEqual(DEFAULT_SETTINGS.routineWindow, 30);
    assert.strictEqual(clampSettings({}).routineWindow, 30);
    for (const w of [7, 30, 90]) assert.strictEqual(clampSettings({ routineWindow: w }).routineWindow, w);
    for (const bad of [14, 0, -7, 7.5, '7', '90', null, undefined, NaN, {}]) {
      assert.strictEqual(clampSettings({ routineWindow: bad }).routineWindow, 30, `${String(bad)} reads as the default`);
    }
  })) p++; else f++;

  // The shape the sessions list opens in. It used to live in the persisted
  // `dashboard.view`, which made the toolbar's choice sticky forever; it is a
  // setting now, with a `last` sentinel that opts back into the switcher's own
  // remembered shape — the same pair `landing` / `dashboard.section` make.
  if (test('the default session view defaults to last used, like Opens on', () => {
    assert.strictEqual(DEFAULT_SETTINGS.defaultLayout, 'last', 'sibling of `landing`, same default');
    assert.strictEqual(clampSettings({ defaultLayout: 'last' }).defaultLayout, 'last');
    assert.strictEqual(clampSettings({}).defaultLayout, 'last');
  })) p++; else f++;

  if (test('the default session view rejects anything the switcher cannot draw', () => {
    assert.strictEqual(clampSettings({ defaultLayout: 'triage' }).defaultLayout, 'triage');
    assert.strictEqual(clampSettings({ defaultLayout: 'rows' }).defaultLayout, 'last', 'a shape no build draws');
    assert.strictEqual(clampSettings({ defaultLayout: 3 }).defaultLayout, 'last');
    assert.strictEqual(clampSettings({ defaultLayout: 42 }).defaultLayout, 'last');
    assert.strictEqual(clampSettings({ defaultLayout: null }).defaultLayout, 'last');
    assert.strictEqual(clampSettings({ defaultLayout: { key: 'board' } }).defaultLayout, 'last');
    assert.strictEqual(clampSettings({ defaultLayout: '' }).defaultLayout, 'last');
  })) p++; else f++;

  if (test('one bad sibling cannot discard the default session view', () => {
    const s = clampSettings({ defaultLayout: 'tiles', theme: 'chartreuse', landing: 42 });
    assert.strictEqual(s.defaultLayout, 'tiles');
    assert.strictEqual(s.theme, DEFAULT_SETTINGS.theme);
    assert.strictEqual(clampSettings({ defaultLayout: 'rows', maxSessions: 7 }).maxSessions, 7);
  })) p++; else f++;

  // No regression for a value stored by the current release, where the field
  // could only ever be one of the five.
  if (test('every shape the switcher offers is an accepted default', () => {
    for (const l of LAYOUTS) {
      assert.strictEqual(clampSettings({ defaultLayout: l.key }).defaultLayout, l.key, l.key);
    }
  })) p++; else f++;

  // Spelled out literally, not derived from LAYOUTS — a test reading the same
  // array as the code under test passes whatever either one says.
  if (test('the view picker offers last used first, then the switcher\'s five', () => {
    assert.deepStrictEqual(
      LAYOUT_OPTIONS.map(o => o.value),
      ['last', 'board', 'list', 'split', 'tiles', 'triage']
    );
    assert.strictEqual(LAYOUT_OPTIONS.length, 6);
    assert.strictEqual(LAYOUT_OPTIONS[0].label, 'Last used');
  })) p++; else f++;

  // The phone picker. `last` survives the narrowing — it is not a shape, and it
  // resolves through `drawableLayout` like any other.
  if (test('the view picker on a phone drops List and Split', () => {
    assert.deepStrictEqual(
      layoutOptions(true).map(o => o.value),
      ['last', 'board', 'tiles', 'triage']
    );
    assert.deepStrictEqual(layoutOptions(false), LAYOUT_OPTIONS, 'wide is the full picker');
    assert.strictEqual(layoutOptions(true)[0].label, 'Last used');
  })) p++; else f++;

  // Unlike the switcher's coercion, this one is written back: a `<select>` with
  // a value none of its options carry renders blank.
  if (test('layoutForWidth: a phone rewrites a list/split default to the board', () => {
    assert.strictEqual(layoutForWidth('list', true), 'board');
    assert.strictEqual(layoutForWidth('split', true), 'board');
    assert.strictEqual(layoutForWidth('last', true), 'last', 'the sentinel is not a shape');
    for (const l of ['board', 'tiles', 'triage'] as DefaultLayout[]) {
      assert.strictEqual(layoutForWidth(l, true), l, l + ' is offered on a phone');
    }
  })) p++; else f++;

  if (test('layoutForWidth: a wide width leaves every setting alone', () => {
    for (const o of LAYOUT_OPTIONS) {
      assert.strictEqual(layoutForWidth(o.value, false), o.value, String(o.value));
    }
  })) p++; else f++;

  // ⚠️ The regression this whole shape exists to prevent: `last` is a *setting*
  // value, and LAYOUTS is the toolbar's button list. Growing it would ship a
  // sixth switcher button that draws nothing.
  if (test('LAYOUTS stays the five switcher buttons and never gains `last`', () => {
    assert.deepStrictEqual(LAYOUTS.map(l => l.key), ['board', 'list', 'split', 'tiles', 'triage']);
    assert.strictEqual(LAYOUTS.length, 5);
    assert.ok(!LAYOUTS.some(l => (l.key as string) === 'last'), 'no sixth toolbar button');
  })) p++; else f++;

  // The pure resolver the board seeds its shape from.
  if (test('resolveLayout: last used replays the stored shape', () => {
    for (const l of LAYOUTS) {
      assert.strictEqual(resolveLayout('last', l.key), l.key, l.key);
    }
  })) p++; else f++;

  if (test('resolveLayout: a concrete default wins whatever is stored', () => {
    assert.strictEqual(resolveLayout('tiles', 'triage'), 'tiles');
    assert.strictEqual(resolveLayout('tiles', 'board'), 'tiles');
    assert.strictEqual(resolveLayout('tiles', undefined), 'tiles');
    assert.strictEqual(resolveLayout('tiles', 'nonsense'), 'tiles');
  })) p++; else f++;

  if (test('resolveLayout: last used with nothing stored lands on the board', () => {
    assert.strictEqual(DEFAULT_LAYOUT, 'board');
    assert.strictEqual(resolveLayout('last', undefined), 'board');
    assert.strictEqual(resolveLayout('last', null), 'board');
    assert.strictEqual(resolveLayout('last', 'rows'), 'board', 'a hand-edited key');
    assert.strictEqual(resolveLayout('last', 'last'), 'board', 'the sentinel is never a shape');
  })) p++; else f++;

  // `fixed` is the drawn measure, so it has to be the default: `full` changes
  // the width of every section at once.
  if (test('content width defaults to fixed and rejects anything else', () => {
    assert.strictEqual(DEFAULT_SETTINGS.contentWidth, 'fixed');
    assert.strictEqual(clampSettings({ contentWidth: 'full' }).contentWidth, 'full');
    assert.strictEqual(clampSettings({ contentWidth: 'wide' }).contentWidth, 'fixed');
    assert.strictEqual(clampSettings({ contentWidth: true }).contentWidth, 'fixed');
  })) p++; else f++;

  if (test('one bad sibling cannot discard the Settings scope', () => {
    assert.strictEqual(clampSettings({ settingsTab: 'shared', theme: 'chartreuse' }).settingsTab, 'shared');
  })) p++; else f++;

  // task-12: `landing` had zero coverage while the picker and the validator
  // each carried their own hand-written list — they disagreed in both
  // directions ('usage' in neither, 'settings' validating but unpickable).
  if (test('the landing preference accepts usage, the section it used to drop', () => {
    assert.strictEqual(clampSettings({ landing: 'usage' }).landing, 'usage');
  })) p++; else f++;

  if (test('every rail section is an accepted landing', () => {
    for (const s of SECTIONS) {
      assert.strictEqual(clampSettings({ landing: s.id }).landing, s.id, s.id);
    }
  })) p++; else f++;

  if (test('last used is still accepted and still the default', () => {
    assert.strictEqual(clampSettings({ landing: 'last' }).landing, 'last');
    assert.strictEqual(clampSettings({}).landing, 'last');
    assert.strictEqual(DEFAULT_SETTINGS.landing, 'last');
  })) p++; else f++;

  if (test('junk and removed sections fall back to last used', () => {
    assert.strictEqual(clampSettings({ landing: 'guides' }).landing, 'last', 'a removed tab');
    assert.strictEqual(clampSettings({ landing: 42 }).landing, 'last');
    assert.strictEqual(clampSettings({ landing: '' }).landing, 'last');
  })) p++; else f++;

  // Spelled out literally, not derived from SECTIONS: a test that reads the
  // same array as the code under test passes whatever either one says. This
  // fails if a section joins the rail without a decision about landing on it.
  if (test('the picker offers exactly the eight intended choices', () => {
    assert.deepStrictEqual(
      LANDING_OPTIONS.map(o => o.value),
      ['last', 'sessions', 'routines', 'management', 'usage', 'configs', 'analytics', 'settings']
    );
    assert.strictEqual(LANDING_OPTIONS.length, 8);
  })) p++; else f++;

  if (test('each landing option carries the rail\'s own label', () => {
    const label = (v: string) => LANDING_OPTIONS.find(o => o.value === v)?.label;
    assert.strictEqual(label('usage'), 'Usage');
    assert.strictEqual(label('settings'), 'Settings');
    assert.strictEqual(label('last'), 'Last used');
  })) p++; else f++;

  // 'last' returning false is load-bearing: App.tsx leans on it never being
  // treated as a renderable section.
  if (test('isSection answers the rail, and last is not a section', () => {
    for (const s of SECTIONS) assert.ok(isSection(s.id), s.id);
    for (const v of ['last', 'guides', '', undefined, 42]) {
      assert.ok(!isSection(v), String(v));
    }
  })) p++; else f++;

  if (test('scanQuery takes a limit override and changes nothing else', () => {
    assert.strictEqual(scanQuery(DEFAULT_SETTINGS), '?limit=5&lookback=48&active=5');
    assert.strictEqual(scanQuery(DEFAULT_SETTINGS, 50), '?limit=50&lookback=48&active=5');
  })) p++; else f++;

  if (test('scanQuery carries all three knobs', () => {
    assert.strictEqual(
      scanQuery(clampSettings({ maxSessions: 3, lookbackHours: 48, activeWindowMin: 15 })),
      '?limit=3&lookback=48&active=15'
    );
  })) p++; else f++;

  if (test('scanQuery appends one encoded project param per picked project, after the knobs', () => {
    assert.strictEqual(scanQuery(DEFAULT_SETTINGS, undefined, []), '?limit=5&lookback=48&active=5');
    assert.strictEqual(scanQuery(DEFAULT_SETTINGS, undefined, ['a', 'b c&d']), '?limit=5&lookback=48&active=5&project=a&project=b%20c%26d');
    assert.deepStrictEqual(new URLSearchParams(scanQuery(DEFAULT_SETTINGS, undefined, ['b c&d'])).getAll('project'), ['b c&d']);
  })) p++; else f++;

  if (test('scanQuery appends the picked account last, encoded, and nothing for none', () => {
    assert.strictEqual(scanQuery(DEFAULT_SETTINGS, undefined, ['a'], 'x&y'), '?limit=5&lookback=48&active=5&project=a&account=x%26y');
    assert.strictEqual(scanQuery(DEFAULT_SETTINGS, undefined, [], null), '?limit=5&lookback=48&active=5');
  })) p++; else f++;

  if (test('full chat text is off by default and coerces to a boolean', () => {
    assert.strictEqual(DEFAULT_SETTINGS.chatFullText, false, 'today\'s behaviour stays the default');
    assert.strictEqual(clampSettings({ chatFullText: true }).chatFullText, true);
    assert.strictEqual(clampSettings({ chatFullText: 'yes' }).chatFullText, false, 'a non-boolean falls back');
  })) p++; else f++;

  if (test('chatQuery adds full=1 only when the toggle is on', () => {
    const off = clampSettings({});
    const on = clampSettings({ chatFullText: true });
    assert.strictEqual(chatQuery(off), '');
    assert.strictEqual(chatQuery(off, 'after=42'), '?after=42');
    assert.strictEqual(chatQuery(on), '?full=1');
    assert.strictEqual(chatQuery(on, 'before=42'), '?before=42&full=1');
  })) p++; else f++;

  if (test('intervals read as humans write them', () => {
    assert.strictEqual(formatInterval(3000), '3s');
    assert.strictEqual(formatInterval(30_000), '30s');
    assert.strictEqual(formatInterval(1500), '1500ms');
  })) p++; else f++;

  // bug-4: this default is not cosmetic — `scanQuery` sends it as `?limit=` on
  // every poll, unconditionally, so a browser with nothing stored overrides the
  // server's own default rather than inheriting it. The two must agree or the
  // documented server default is never the one anybody sees.
  if (test('the fresh-browser session cap matches the server default', () => {
    assert.strictEqual(DEFAULT_SETTINGS.maxSessions, DEFAULTS.MAX_SESSIONS);
    assert.ok(
      scanQuery(DEFAULT_SETTINGS).startsWith(`?limit=${DEFAULTS.MAX_SESSIONS}&`),
      `a fresh browser polls with ${scanQuery(DEFAULT_SETTINGS)}`
    );
  })) p++; else f++;

  // task-16: the browser-notify switch is per device and off until someone asks
  // for it — a banner nobody consented to is worse than none.
  if (test('browser notifications start off', () => {
    assert.strictEqual(DEFAULT_SETTINGS.notifyBrowser, false);
  })) p++; else f++;

  if (test('a hand-edited string is not a boolean', () => {
    assert.strictEqual(clampSettings({ notifyBrowser: 'true' }).notifyBrowser, false);
  })) p++; else f++;

  if (test('one bad sibling cannot discard the browser-notify switch', () => {
    assert.strictEqual(clampSettings({ notifyBrowser: true, theme: 'chartreuse' }).notifyBrowser, true);
  })) p++; else f++;

  if (test('Git Sync defaults: CLI model and effort', () => {
    const s = clampSettings({});
    assert.strictEqual(s.syncModel, '');
    assert.strictEqual(s.syncEffort, '');
  })) p++; else f++;

  if (test('valid Git Sync settings round-trip unchanged', () => {
    const blob = { syncModel: MODELS[0], syncEffort: EFFORTS[0] };
    const s = clampSettings(blob);
    assert.deepStrictEqual({ syncModel: s.syncModel, syncEffort: s.syncEffort }, blob);
  })) p++; else f++;

  if (test('each junk Git Sync field falls back alone, a valid sibling survives', () => {
    const s = clampSettings({ syncModel: 'gpt-4', syncEffort: 7, theme: 'graphite' });
    assert.strictEqual(s.syncModel, '');
    assert.strictEqual(s.syncEffort, '');
    assert.strictEqual(s.theme, 'graphite');
  })) p++; else f++;

  if (test('a syncPermissionMode or syncRemoteControl stored by the earlier build is dropped, not kept', () => {
    const s = clampSettings({ syncPermissionMode: 'plan', syncRemoteControl: false }) as unknown as Record<string, unknown>;
    assert.strictEqual('syncPermissionMode' in s, false);
    assert.strictEqual('syncRemoteControl' in s, false);
  })) p++; else f++;

  if (test('the New sessions model does not leak into Git Sync', () => {
    assert.strictEqual(clampSettings({ spawnDefaultModel: MODELS[0] }).syncModel, '');
  })) p++; else f++;

  if (test('the Git Sync model and effort do not leak into New sessions', () => {
    const s = clampSettings({ syncModel: 'opus', syncEffort: 'high' });
    assert.deepStrictEqual([s.spawnDefaultModel, s.spawnDefaultEffort], ['', '']);
  })) p++; else f++;

  if (test('saved New sessions defaults come back unchanged, beside different Git Sync ones', () => {
    const blob = { spawnDefaultModel: 'opus', spawnDefaultEffort: 'high', syncModel: 'sonnet', syncEffort: 'low' };
    const { spawnDefaultModel, spawnDefaultEffort, syncModel, syncEffort } = clampSettings(blob);
    assert.deepStrictEqual({ spawnDefaultModel, spawnDefaultEffort, syncModel, syncEffort }, blob);
  })) p++; else f++;

  if (test('each junk New sessions field falls back alone, the other one survives', () => {
    const pair = (raw: unknown) => { const s = clampSettings(raw); return [s.spawnDefaultModel, s.spawnDefaultEffort]; };
    assert.deepStrictEqual(pair({ spawnDefaultModel: 'gpt-4', spawnDefaultEffort: 'high' }), ['', 'high']);
    assert.deepStrictEqual(pair({ spawnDefaultModel: 'opus', spawnDefaultEffort: 7 }), ['opus', '']);
  })) p++; else f++;

  if (test('Reset clears every persisted view-state key the client writes', () => {
    // Scanned off the source rather than listed here, so a key added in a new
    // component fails this test instead of quietly surviving Reset — which is
    // how `dashboard.layout` and then `management.type` each got missed.
    const keys = persistedKeys(CLIENT_SRC);
    assert.ok(keys.has('dashboard.layout') && keys.has('configs.type') && keys.has('dashboard.releases.lastSeen'), 'the scan found the keys');
    // The settings blob is reset by writing the defaults, not by removal; the
    // answer token is a credential and Reset is not a sign-out. The Git Sync runs are live state, not a
    // preference: forgetting one would let a second sync start on a repo still syncing, and an ended run prunes itself.
    const exempt = new Set(['dashboard.settings', 'dashboard.answerToken', 'management.syncRuns']);
    const missed = [...keys].filter(k => !exempt.has(k) && !OWNED_KEYS.includes(k));
    assert.deepStrictEqual(missed, [], 'keys Reset would leave behind');
    // `management.*` are kept on purpose: the pre-rename keys, swept so Reset clears what an older build left behind (D13).
    const stale = OWNED_KEYS.filter(k => !keys.has(k) && !k.startsWith('management.'));
    assert.deepStrictEqual(stale, [], 'keys nothing writes any more');
  })) p++; else f++;

  if (test('settingsSaveFailure: 2xx and 403 say nothing here; 400, 500 and no answer each name why the row snapped back', () => {
    assert.strictEqual(settingsSaveFailure(200), null);
    assert.strictEqual(settingsSaveFailure(403), null, 'a 403 is the token / read-only row, not this one');
    assert.strictEqual(settingsSaveFailure(400), 'The server refused that value — the setting was not saved.');
    assert.strictEqual(settingsSaveFailure(500), "Couldn't save the setting (HTTP 500).");
    assert.strictEqual(settingsSaveFailure(0), "Couldn't reach the server — the setting was not saved.");
  })) p++; else f++;

  // The four sub-tab lists are the one source the rail's tree, the Usage band and `clampSettings` read (#724).
  const TAB_LISTS = [
    { key: 'usageTab', list: USAGE_TAB_OPTIONS, values: ['forecast', 'rates', 'history'] },
    { key: 'managementTab', list: MANAGEMENT_TAB_OPTIONS, values: ['git', 'projects'] },
    { key: 'routinesTab', list: ROUTINES_TAB_OPTIONS, values: ['jobs', 'runs'] },
    { key: 'settingsTab', list: SETTINGS_TAB_OPTIONS, values: ['local', 'shared'] }
  ] as const;

  if (test('each sub-tab options list covers its union exactly once, in rail order', () => {
    for (const { key, list, values } of TAB_LISTS) {
      const got = list.map(o => o.value as string);
      assert.strictEqual(new Set(got).size, got.length, `${key}: a duplicate value`);
      assert.deepStrictEqual(got, values, key);
    }
  })) p++; else f++;

  if (test('the Usage and Management sub-tab labels are the rail text, verbatim', () => {
    assert.deepStrictEqual(USAGE_TAB_OPTIONS.map(o => o.label), ['Forecast', 'Token value', 'History']);
    assert.deepStrictEqual(MANAGEMENT_TAB_OPTIONS.map(o => o.label), ['Git', 'Projects']);
  })) p++; else f++;

  if (test('every listed sub-tab survives clampSettings, so none is forced back to the default', () => {
    for (const { key, list } of TAB_LISTS) {
      for (const { value } of list) assert.strictEqual(clampSettings({ [key]: value })[key], value, `${key}: ${value}`);
    }
  })) p++; else f++;

  if (test('each sub-tab default is its list\'s first entry, the one a click on the rail row lands on', () => {
    for (const { key, list } of TAB_LISTS) assert.strictEqual(DEFAULT_SETTINGS[key], list[0].value, key);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

import assert from 'node:assert';

import type { LaunchingSession, Session } from '../../shared/types.js';
import {
  applyView,
  clearFilters,
  describeEmpty,
  distinctProjects,
  filterCount,
  drawableLayout,
  hasActiveFilters,
  isLayout,
  phantomRows,
  sessionsEmpty,
  layoutsFor,
  pruneProjects,
  availableProjects,
  DEFAULT_LAYOUT,
  DEFAULT_VIEW,
  LAYOUTS,
  WIDE_ONLY_LAYOUTS,
  SORT_HINT,
  SORT_LABEL,
  type Layout,
  type SortKey,
  type View
} from '../../client/src/lib/filterSort.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const NOW = 1_700_000_000_000;

/** Minimal Session; only fields the view logic touches carry meaning. */
function sess(p: Partial<Session>): Session {
  return {
    id: p.id ?? p.project ?? 'id',
    project: p.project ?? 'proj',
    projectPath: null,
    repo: p.repo ?? null,
    sessionName: p.sessionName ?? null,
    gitBranch: null,
    model: 'claude-opus-4-8',
    effort: null,
    tokens: p.tokens ?? 0,
    contextWindow: 200_000,
    contextPct: 0,
    status: p.status ?? 'idle',
    surface: p.surface ?? 'local',
    remoteQuestion: p.remoteQuestion ?? false,
    remotePlan: p.remotePlan ?? false,
    remoteReply: p.remoteReply ?? false,
    permissionWait: p.permissionWait ?? false,
    activity: null,
    lastTimestamp: null,
    updatedMs: p.updatedMs ?? NOW,
    version: null,
    kaizenLesson: p.kaizenLesson ?? null,
    tasks: null,
    taskPlan: null,
    ...('pickerProject' in p ? { pickerProject: p.pickerProject } : {})
  };
}

function view(patch: Partial<View>): View {
  return { ...DEFAULT_VIEW, ...patch };
}

export function run(): number {
  console.log('\n=== filterSort.ts ===\n');
  let p = 0, f = 0;

  const projects = () => distinctProjects([
    sess({ project: 'zeta' }), sess({ project: 'alpha' }), sess({ project: 'alpha' })
  ]);

  if (test('distinctProjects: unique + sorted', () => {
    assert.deepStrictEqual(projects(), ['alpha', 'zeta']);
  })) p++; else f++;

  if (test('default view: recency desc, no filtering', () => {
    const out = applyView([
      sess({ project: 'old', updatedMs: NOW - 5000 }),
      sess({ project: 'new', updatedMs: NOW - 1000 })
    ], DEFAULT_VIEW, NOW);
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0].project, 'new'); // newest first
    assert.strictEqual(out[1].project, 'old');
  })) p++; else f++;

  if (test('project filter: a worktree session files under its repo, not its own folder', () => {
    const rows = [
      sess({ id: 'main', project: 'dash' }),
      sess({ id: 'wt', project: 'wt-1a2b3c', repo: 'dash' }),
      sess({ id: 'other', project: 'other' })
    ];
    assert.deepStrictEqual(applyView(rows, view({ projects: ['dash'] }), NOW).map(s => s.id).sort(), ['main', 'wt']);
    assert.deepStrictEqual(applyView(rows, view({ projects: ['wt-1a2b3c'] }), NOW).map(s => s.id), [], 'the folder name is no chip');
    assert.deepStrictEqual(distinctProjects(rows), ['dash', 'other']);
  })) p++; else f++;

  if (test('project filter: the server\'s pickerProject wins, and a null one has no chip and shows only under All projects', () => {
    const rows = [
      sess({ id: 'a', project: 'a' }),
      sess({ id: 'scratch', project: 'scratchpad', pickerProject: null }),
      sess({ id: 'wt', project: 'wt-1a2b3c', repo: 'dash', pickerProject: 'dash' })
    ];
    assert.deepStrictEqual(distinctProjects(rows), ['a', 'dash']);
    assert.deepStrictEqual(applyView(rows, view({ projects: ['a'] }), NOW).map(s => s.id), ['a']);
    assert.deepStrictEqual(applyView(rows, view({ projects: ['scratchpad'] }), NOW).map(s => s.id), [], 'the folder name is no chip');
    assert.deepStrictEqual(applyView(rows, view({ projects: [] }), NOW).map(s => s.id).sort(), ['a', 'scratch', 'wt']);
    assert.deepStrictEqual(availableProjects({ sessions: rows }), ['a', 'dash'], 'the error-snapshot fallback offers no Claude-owned chip');
  })) p++; else f++;

  if (test('project filter: a row from an older server without pickerProject still files under repo ?? project', () => {
    const rows = [sess({ id: 'wt', project: 'wt-1a2b3c', repo: 'dash' }), sess({ id: 'pad', project: 'scratchpad' })];
    assert.strictEqual('pickerProject' in rows[0], false);
    assert.deepStrictEqual(distinctProjects(rows), ['dash', 'scratchpad']);
    assert.deepStrictEqual(applyView(rows, view({ projects: ['dash'] }), NOW).map(s => s.id), ['wt']);
  })) p++; else f++;

  if (test('status filter: keeps only matching', () => {
    const out = applyView([
      sess({ project: 'a', status: 'working' }),
      sess({ project: 'b', status: 'idle' })
    ], view({ statuses: ['working'] }), NOW);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].project, 'a');
  })) p++; else f++;

  if (test('status filter: multiple values keep any matching', () => {
    const out = applyView([
      sess({ project: 'w', status: 'working' }),
      sess({ project: 'i', status: 'idle' }),
      sess({ project: 'q', status: 'question' })
    ], view({ statuses: ['working', 'idle'] }), NOW);
    assert.deepStrictEqual(out.map(s => s.project).sort(), ['i', 'w']);
  })) p++; else f++;

  if (test('project filter: keeps only matching', () => {
    const out = applyView([
      sess({ project: 'a' }), sess({ project: 'b' })
    ], view({ projects: ['b'] }), NOW);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].project, 'b');
  })) p++; else f++;

  if (test('empty facet arrays = no filter (show all)', () => {
    const out = applyView([
      sess({ project: 'a', status: 'working' }),
      sess({ project: 'b', status: 'idle' })
    ], view({ projects: [], statuses: [] }), NOW);
    assert.strictEqual(out.length, 2);
  })) p++; else f++;

  if (test('activity window: boundary (inclusive) keeps, older drops', () => {
    const out = applyView([
      sess({ project: 'edge', updatedMs: NOW - 15 * 60_000 }),      // exactly 15m → kept
      sess({ project: 'stale', updatedMs: NOW - 15 * 60_000 - 1 })  // just over → dropped
    ], view({ window: '15m' }), NOW);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].project, 'edge');
  })) p++; else f++;

  if (test('sort tokens desc / asc', () => {
    const list = [sess({ project: 'lo', tokens: 100 }), sess({ project: 'hi', tokens: 900 })];
    assert.strictEqual(applyView(list, view({ sortKey: 'tokens', sortDir: 'desc' }), NOW)[0].project, 'hi');
    assert.strictEqual(applyView(list, view({ sortKey: 'tokens', sortDir: 'asc' }), NOW)[0].project, 'lo');
  })) p++; else f++;

  if (test('sort name asc (A→Z)', () => {
    const out = applyView([
      sess({ project: 'zebra' }), sess({ project: 'apple' })
    ], view({ sortKey: 'name', sortDir: 'asc' }), NOW);
    assert.strictEqual(out[0].project, 'apple');
  })) p++; else f++;

  if (test('sort name reads a worktree session by its repo, not its folder', () => {
    const out = applyView([
      sess({ project: 'mango' }), sess({ project: 'zen', repo: 'apple' })
    ], view({ sortKey: 'name', sortDir: 'asc' }), NOW);
    assert.deepStrictEqual(out.map(s => s.project), ['zen', 'mango']);
  })) p++; else f++;

  if (test('sort status: urgency order question→working→incomplete→idle', () => {
    const out = applyView([
      sess({ project: 'i', status: 'idle' }),
      sess({ project: 'w', status: 'working' }),
      sess({ project: 'q', status: 'question' }),
      sess({ project: 'p', status: 'incomplete' })
    ], view({ sortKey: 'status', sortDir: 'desc' }), NOW);
    assert.deepStrictEqual(out.map(s => s.project), ['q', 'w', 'p', 'i']);
  })) p++; else f++;

  if (test('combined filters AND together', () => {
    const out = applyView([
      sess({ project: 'a', status: 'working', updatedMs: NOW - 1000 }),
      sess({ project: 'a', status: 'idle', updatedMs: NOW - 1000 }),
      sess({ project: 'b', status: 'working', updatedMs: NOW - 1000 })
    ], view({ projects: ['a'], statuses: ['working'] }), NOW);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].project, 'a');
    assert.strictEqual(out[0].status, 'working');
  })) p++; else f++;

  if (test('pruneProjects: a name absent from the payload resets to all projects', () => {
    const out = pruneProjects(['gone'], ['a', 'b']);
    assert.deepStrictEqual(out, []);
  })) p++; else f++;

  if (test('pruneProjects: drops only the absent names, keeps the present ones', () => {
    const out = pruneProjects(['a', 'gone'], ['a', 'b']);
    assert.deepStrictEqual(out, ['a']);
  })) p++; else f++;

  if (test('pruneProjects: nothing to prune returns the same array reference', () => {
    const selected = ['a', 'b'];
    assert.strictEqual(
      pruneProjects(selected, ['a', 'b']),
      selected
    );
  })) p++; else f++;

  if (test('pruneProjects: an empty payload prunes nothing (no evidence of absence)', () => {
    const selected = ['a'];
    assert.strictEqual(pruneProjects(selected, []), selected);
  })) p++; else f++;

  if (test('pruneProjects: an empty selection is left alone', () => {
    const selected: string[] = [];
    assert.strictEqual(pruneProjects(selected, ['a']), selected);
  })) p++; else f++;

  if (test('pruneProjects result unhides the rows applyView was dropping', () => {
    const list = [sess({ project: 'a' }), sess({ project: 'b' })];
    const stale = view({ projects: ['gone'] });
    assert.strictEqual(applyView(list, stale, NOW).length, 0);
    const healed = view({ projects: pruneProjects(stale.projects, availableProjects({ sessions: list })) });
    assert.strictEqual(applyView(list, healed, NOW).length, 2);
  })) p++; else f++;

  if (test('availableProjects: the server list wins over the rows, which a ?project= filter narrowed', () => {
    assert.deepStrictEqual(availableProjects({ sessions: [sess({ project: 'a' })], projects: ['a', 'b', 'c'] }), ['a', 'b', 'c']);
  })) p++; else f++;

  if (test('availableProjects: no server list (error snapshot) falls back to the rows', () => {
    assert.deepStrictEqual(availableProjects({ sessions: [sess({ project: 'b' }), sess({ project: 'a' }), sess({ project: 'b' })] }), ['a', 'b']);
  })) p++; else f++;

  if (test('pruneProjects: a project absent from the rows but in the server list survives', () => {
    const selected = ['b'];
    assert.strictEqual(pruneProjects(selected, availableProjects({ sessions: [sess({ project: 'a' })], projects: ['a', 'b'] })), selected);
  })) p++; else f++;

  const TWO_HOURS = 2 * 60 * 60_000;

  if (test('describeEmpty: an empty payload is the payload, never a filter', () => {
    assert.deepStrictEqual(describeEmpty([], DEFAULT_VIEW, NOW), {
      payloadEmpty: true, total: 0, culprits: []
    });
  })) p++; else f++;

  if (test('describeEmpty: an empty payload blames no filter even with filters set', () => {
    const v = view({ projects: ['a'], window: '15m' });
    assert.deepStrictEqual(describeEmpty([], v, NOW), {
      payloadEmpty: true, total: 0, culprits: []
    });
  })) p++; else f++;

  if (test('describeEmpty: a project filter that rejects every row is named', () => {
    const list = [sess({ project: 'a' }), sess({ project: 'a' }), sess({ project: 'a' })];
    assert.deepStrictEqual(describeEmpty(list, view({ projects: ['b'] }), NOW), {
      payloadEmpty: false, total: 3, culprits: ['projects']
    });
  })) p++; else f++;

  if (test('describeEmpty: a status filter that rejects every row is named', () => {
    const list = [sess({ status: 'idle' }), sess({ status: 'idle' })];
    assert.deepStrictEqual(describeEmpty(list, view({ statuses: ['working'] }), NOW).culprits, ['statuses']);
  })) p++; else f++;

  if (test('describeEmpty: an activity window that rejects every row is named', () => {
    const list = [sess({ updatedMs: NOW - TWO_HOURS })];
    assert.deepStrictEqual(describeEmpty(list, view({ window: '15m' }), NOW).culprits, ['window']);
  })) p++; else f++;

  if (test('describeEmpty: culprits keep a fixed order, not view-key order', () => {
    const list = [sess({ project: 'a', updatedMs: NOW - TWO_HOURS })];
    const v = view({ window: '15m', projects: ['b'] });
    assert.deepStrictEqual(describeEmpty(list, v, NOW).culprits, ['projects', 'window']);
  })) p++; else f++;

  if (test('describeEmpty: a predicate that rejects nothing is never named', () => {
    const list = [sess({ project: 'a', status: 'idle' }), sess({ project: 'a', status: 'idle' })];
    const v = view({ projects: ['a'], statuses: ['working'] });
    assert.deepStrictEqual(describeEmpty(list, v, NOW).culprits, ['statuses']);
  })) p++; else f++;

  if (test('hasActiveFilters: only the three filter facets count, not sort', () => {
    assert.strictEqual(hasActiveFilters(DEFAULT_VIEW), false);
    assert.strictEqual(hasActiveFilters(view({ window: '1h' })), true);
    assert.strictEqual(hasActiveFilters(view({ projects: ['a'] })), true);
    assert.strictEqual(hasActiveFilters(view({ statuses: ['idle'] })), true);
    assert.strictEqual(hasActiveFilters(view({ sortKey: 'tokens', sortDir: 'asc' })), false);
  })) p++; else f++;

  if (test('clearFilters: resets the three facets and preserves sort', () => {
    const v = view({ projects: ['a'], statuses: ['idle'], window: '1h', sortKey: 'tokens', sortDir: 'asc' });
    assert.deepStrictEqual(clearFilters(v), {
      projects: [], statuses: [], window: 'all', sortKey: 'tokens', sortDir: 'asc'
    });
  })) p++; else f++;

  if (test('clearFilters: nothing active returns the same view by reference', () => {
    assert.strictEqual(clearFilters(DEFAULT_VIEW), DEFAULT_VIEW);
  })) p++; else f++;

  // The shape is NOT a facet of the persisted view any more — it is seeded from
  // Settings › Display (`defaultLayout`) and lives for as long as the page does,
  // so nothing in `View` may carry it.
  if (test('the view carries no layout: the shape is a setting, not a filter', () => {
    assert.ok(!('layout' in DEFAULT_VIEW), 'DEFAULT_VIEW must not persist a layout');
    assert.deepStrictEqual(
      Object.keys(DEFAULT_VIEW).sort(),
      ['projects', 'sortDir', 'sortKey', 'statuses', 'window']
    );
  })) p++; else f++;

  if (test('layout: the five come in switcher order, each labelled', () => {
    assert.deepStrictEqual(LAYOUTS.map(l => l.key), ['board', 'list', 'split', 'tiles', 'triage']);
    for (const l of LAYOUTS) assert.ok(l.label.length > 0, l.key + ' has a label');
    // The Settings picker prepends a `last` sentinel to this list; it must
    // never be prepended *into* it, or the toolbar grows a sixth button.
    assert.ok(!LAYOUTS.some(l => (l.key as string) === 'last'), 'LAYOUTS is the switcher, not the picker');
    assert.ok(LAYOUTS.some(l => l.key === DEFAULT_LAYOUT), 'the fallback shape is drawable');
  })) p++; else f++;

  // The phone measure: List is a seven-column table and Split is two panes, so
  // neither is offered under 700px. Spelled out literally rather than derived
  // from WIDE_ONLY_LAYOUTS — a test reading the same array as the code passes
  // whatever that array happens to say.
  if (test('layoutsFor: a narrow width keeps board, tiles and triage', () => {
    assert.deepStrictEqual(layoutsFor(true).map(l => l.key), ['board', 'tiles', 'triage']);
    assert.deepStrictEqual(layoutsFor(false), LAYOUTS, 'a wide width is the whole switcher');
    assert.deepStrictEqual([...WIDE_ONLY_LAYOUTS], ['list', 'split']);
    assert.ok(layoutsFor(true).some(l => l.key === DEFAULT_LAYOUT), 'the fallback shape survives');
  })) p++; else f++;

  if (test('drawableLayout: a narrow width draws the board for list and split', () => {
    assert.strictEqual(drawableLayout('list', true), 'board');
    assert.strictEqual(drawableLayout('split', true), 'board');
    for (const l of ['board', 'tiles', 'triage'] as Layout[]) {
      assert.strictEqual(drawableLayout(l, true), l, l + ' is drawn as itself');
    }
  })) p++; else f++;

  // ⚠️ The whole point of coercing the *render* rather than the choice: the
  // switcher's memory keeps saying `split`, so widening the window returns to
  // it without the user picking it again.
  if (test('drawableLayout: a wide width is the identity, and never edits the choice', () => {
    for (const l of LAYOUTS) assert.strictEqual(drawableLayout(l.key, false), l.key, l.key);
  })) p++; else f++;

  if (test('isLayout: guards a stale stored value', () => {
    const all: Layout[] = ['board', 'list', 'split', 'tiles', 'triage'];
    for (const l of all) assert.strictEqual(isLayout(l), true);
    assert.strictEqual(isLayout('rows'), false);
    assert.strictEqual(isLayout(undefined), false);
    assert.strictEqual(isLayout(3), false);
  })) p++; else f++;

  if (test('filterCount: one per facet, however many values it holds', () => {
    assert.strictEqual(filterCount(DEFAULT_VIEW), 0);
    assert.strictEqual(filterCount(view({ projects: ['a'] })), 1);
    assert.strictEqual(filterCount(view({ projects: ['a'], statuses: ['idle'] })), 2);
    assert.strictEqual(filterCount(view({ window: '1h' })), 1);
    assert.strictEqual(filterCount(view({ projects: ['a'], statuses: ['idle'], window: '1h' })), 3);
    assert.strictEqual(filterCount(view({ statuses: ['idle', 'working'] })), 1);
    assert.strictEqual(filterCount(view({ sortKey: 'tokens', sortDir: 'asc' })), 0);
  })) p++; else f++;

  if (test('SORT_LABEL / SORT_HINT: every sort key prints', () => {
    const keys: SortKey[] = ['recency', 'tokens', 'name', 'status'];
    for (const k of keys) {
      assert.ok(SORT_LABEL[k].length > 0, k + ' label');
      assert.ok(SORT_HINT[k].length > 0, k + ' hint');
    }
    assert.strictEqual(SORT_LABEL.recency, 'Recency');
  })) p++; else f++;

  // #581: which launches draw a phantom row, and when the board shows its empty state.
  const launch = (sessionId: string, state: LaunchingSession['state'], resume?: boolean): LaunchingSession => ({
    sessionId, projectName: 'p', projectPath: '/p', prompt: '', startedAtMs: NOW, state, ...(resume ? { resume } : {})
  });

  if (test('phantomRows: fresh launches always, a resume only once it failed, in input order', () => {
    const all = [launch('a', 'launching'), launch('b', 'failed'), launch('c', 'launching', true), launch('d', 'failed', true)];
    assert.deepStrictEqual(phantomRows(all).map(l => l.sessionId), ['a', 'b', 'd']);
    assert.deepStrictEqual(phantomRows(undefined), []);
  })) p++; else f++;

  if (test('sessionsEmpty: loading or nothing to draw is empty; a phantom or a session is not', () => {
    assert.strictEqual(sessionsEmpty(null, []), true);
    assert.strictEqual(sessionsEmpty([], []), true);
    assert.strictEqual(sessionsEmpty([], [launch('a', 'launching')]), false);
    assert.strictEqual(sessionsEmpty([sess({})], []), false);
  })) p++; else f++;

  console.log('\nPassed: ' + p + '  Failed: ' + f + '\n');
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);

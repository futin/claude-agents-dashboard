import type { LaunchingSession, Session, SessionsResponse } from '../../../shared/types';
import { projectName } from './projectName';

/** Human labels for each status. Shared by the session views and the Toolbar. */
export const STATUS_LABEL: Record<Session['status'], string> = {
  working: 'working',
  idle: 'idle',
  question: 'waiting',
  incomplete: 'pending'
};

/**
 * Urgency weight for the "status" sort key — higher = more urgent. Descending
 * sort (the default dir) surfaces question → working → incomplete → idle, so
 * "desc = most important first" matches tokens/recency.
 */
export const STATUS_ORDER: Record<Session['status'], number> = {
  question: 3,
  working: 2,
  incomplete: 1,
  idle: 0
};

export interface ActivityWindow {
  key: string;
  label: string;
  /** Compact label for the toolbar switch. */
  short: string;
  /** Max age in ms; undefined = no bound ("Any time"). */
  ms?: number;
}

/** Activity-recency filter options. `all` = no bound. */
export const ACTIVITY_WINDOWS: ActivityWindow[] = [
  { key: 'all', label: 'Any time', short: 'All' },
  { key: '15m', label: 'Last 15 min', short: '15min', ms: 15 * 60_000 },
  { key: '1h', label: 'Last 1 hour', short: '1h', ms: 60 * 60_000 },
  { key: '6h', label: 'Last 6 hours', short: '6h', ms: 6 * 60 * 60_000 },
  { key: '24h', label: 'Last 24 hours', short: '24h', ms: 24 * 60 * 60_000 }
];

export type SortKey = 'recency' | 'tokens' | 'name' | 'status';
export type SortDir = 'asc' | 'desc';

/** What the sort popover prints for each key, and the toolbar's `Sort: …` label. */
export const SORT_LABEL: Record<SortKey, string> = {
  recency: 'Recency',
  tokens: 'Tokens',
  name: 'Name',
  status: 'Status'
};

/** One-line hint under each sort key in the popover — what the order means. */
export const SORT_HINT: Record<SortKey, string> = {
  recency: 'last activity',
  tokens: 'context used',
  name: 'project, A → Z',
  status: 'waiting → working → pending → idle'
};

/**
 * The five shapes the same filtered, sorted list can take. The view switcher
 * lists them in this order; the mock's default is the board.
 *
 * Deliberately NOT part of `View` below: the shape is not a filter, and it is
 * not persisted with one. Which shape the page opens in is the per-device
 * `defaultLayout` setting (`lib/settings.ts`); the switcher's own choice is
 * remembered under its own key (`dashboard.layout`), which `defaultLayout:
 * 'last'` reads and any other value ignores — exactly how `landing` and
 * `dashboard.section` pair up.
 */
export type Layout = 'board' | 'list' | 'split' | 'tiles' | 'triage';

export const LAYOUTS: { key: Layout; label: string }[] = [
  { key: 'board', label: 'Board' },
  { key: 'list', label: 'List' },
  { key: 'split', label: 'Split' },
  { key: 'tiles', label: 'Tiles' },
  { key: 'triage', label: 'Triage' }
];

/**
 * The shape a fresh browser opens in, and the fallback when `defaultLayout` is
 * `last` but nothing has been stored yet. The board is the mock's default and
 * the switcher's first entry.
 */
export const DEFAULT_LAYOUT: Layout = 'board';

export function isLayout(v: unknown): v is Layout {
  return LAYOUTS.some(l => l.key === v);
}

/**
 * The shapes a phone is not offered.
 *
 * List is a seven-column table and Split is a two-pane master/detail; neither
 * survives a 375px measure — the table scrolls sideways past the columns that
 * carry the reading, and the split's detail pane has no room to be a pane. The
 * three that remain (board, tiles, triage) are single-column stacks by design.
 *
 * Withheld rather than degraded: a shape that has to be reinvented at one
 * breakpoint is a second shape wearing the first one's name.
 */
export const WIDE_ONLY_LAYOUTS: readonly Layout[] = ['list', 'split'];

/** The switcher's buttons at this width — all five, or the three that fit. */
export function layoutsFor(narrow: boolean): { key: Layout; label: string }[] {
  return narrow ? LAYOUTS.filter(l => !WIDE_ONLY_LAYOUTS.includes(l.key)) : LAYOUTS;
}

/**
 * The shape actually drawn at this width.
 *
 * The choice itself is left alone — `dashboard.layout` goes on saying `split`
 * while a narrow window draws the board, so widening it
 * comes back to the shape you were using. Only the render
 * is coerced.
 */
export function drawableLayout(layout: Layout, narrow: boolean): Layout {
  return narrow && WIDE_ONLY_LAYOUTS.includes(layout) ? DEFAULT_LAYOUT : layout;
}

/** A `View` stored before the shape moved out may still hold `layout`: nothing reads it, so it needs no migration. */
export interface View {
  /** Selected project names; empty = all projects. */
  projects: string[];
  /** Selected status values; empty = all statuses. */
  statuses: string[];
  /** ActivityWindow key. */
  window: string;
  sortKey: SortKey;
  sortDir: SortDir;
}

/** Default view = current behavior (recency, newest first, no filters). */
export const DEFAULT_VIEW: View = {
  projects: [],
  statuses: [],
  window: 'all',
  sortKey: 'recency',
  sortDir: 'desc'
};

/**
 * The project-picker name a session files under, or null when it has no chip (a dir Claude made for itself): the server's `pickerProject`, the same
 * answer that built the `projects` list the chips come from. A row from an older server lacks the field and files under `projectName`.
 */
export function filterProjectOf(s: Pick<Session, 'project' | 'repo' | 'pickerProject'>): string | null {
  return s.pickerProject !== undefined ? s.pickerProject : projectName(s);
}

/** Sorted unique picker names ({@link filterProjectOf}) present in the session list; a row with no chip adds none. */
export function distinctProjects(sessions: Session[]): string[] {
  const names = sessions.map(filterProjectOf).filter((p): p is string => p !== null);
  return Array.from(new Set(names)).sort((a, b) => a.localeCompare(b));
}

/**
 * The projects the toolbar offers and `pruneProjects` checks against: the server's lookback-wide `projects`, since with `?project=` set the rows hold
 * only the chosen ones. An error snapshot carries none, so the rows' own projects stand in.
 */
export function availableProjects(data: Pick<SessionsResponse, 'sessions' | 'projects'>): string[] {
  return data.projects ?? distinctProjects(data.sessions);
}

/**
 * Drop selected project names the server no longer offers (`availableProjects`), so a filter
 * persisted from an earlier visit cannot silently hide every row.
 * `describeEmpty` explains the cases this
 * deliberately leaves standing; healing a name that is simply gone is better
 * than explaining it.
 *
 * Rules, in the order they matter:
 * - An empty list prunes nothing. No projects is no evidence, not evidence
 *   of absence, and the very first poll of a mount arrives before any rows do.
 * - Names still present survive; only the absent ones go. Pruning the last
 *   survivor yields `[]`, which the toolbar's picks and applyView both read
 *   as "All projects".
 * - Nothing to prune returns `selected` itself, so a caller can compare by
 *   reference instead of deep-equality to decide whether to write state.
 */
export function pruneProjects(selected: string[], available: string[]): string[] {
  if (!selected.length || !available.length) return selected;
  const present = new Set(available);
  const kept = selected.filter(p => present.has(p));
  return kept.length === selected.length ? selected : kept;
}

/** Compare two sessions by the given key. Ascending; caller flips for desc. */
function compare(a: Session, b: Session, key: SortKey): number {
  switch (key) {
    case 'tokens': return a.tokens - b.tokens;
    case 'name': return projectName(a).localeCompare(projectName(b));
    case 'status': return STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
    case 'recency':
    default: return a.updatedMs - b.updatedMs;
  }
}

/** The three facets of `View` that can hide a row. Sort key/dir cannot. */
export type FilterKey = 'projects' | 'statuses' | 'window';

/**
 * Report order for `culprits` — fixed, so the empty state reads the same way
 * regardless of which facet the user touched last.
 */
const FILTER_KEYS: FilterKey[] = ['projects', 'statuses', 'window'];

/** True = this row survives that one facet. The predicates `applyView` ANDs together. */
function keeps(key: FilterKey, s: Session, view: View, nowMs: number): boolean {
  switch (key) {
    case 'projects': {
      // A row with no chip (null) can match no selection, so it shows only under "All projects".
      const p = filterProjectOf(s);
      return !view.projects.length || (p !== null && view.projects.includes(p));
    }
    case 'statuses': return !view.statuses.length || view.statuses.includes(s.status);
    case 'window': {
      const win = ACTIVITY_WINDOWS.find(w => w.key === view.window);
      return !win || win.ms === undefined || nowMs - s.updatedMs <= win.ms;
    }
  }
}

/** Filter (project, status, activity window) then sort. Pure — no mutation. */
export function applyView(sessions: Session[], view: View, nowMs: number): Session[] {
  const filtered = sessions.filter(s => FILTER_KEYS.every(k => keeps(k, s, view, nowMs)));
  const dir = view.sortDir === 'asc' ? 1 : -1;
  return filtered.sort((a, b) => dir * compare(a, b, view.sortKey));
}

/** Why the list came out empty — what `applyView`'s return value cannot say. */
export interface EmptyState {
  /** The payload itself held no sessions, so no filter can be responsible. */
  payloadEmpty: boolean;
  /** Rows in the *unfiltered* payload. */
  total: number;
  /** Facets that rejected at least one row, in FILTER_KEYS order. */
  culprits: FilterKey[];
}

/**
 * Explain an empty session list, from the same payload + view + clock
 * `applyView` saw — pass it the UNFILTERED sessions.
 *
 * An empty payload names no filter, however many are set: no rows is no
 * evidence, the same rule `pruneProjects` follows. Each facet is judged on its
 * own, not in sequence, so a filter that rejects nothing is never blamed for a
 * list another one emptied.
 */
export function describeEmpty(sessions: Session[], view: View, nowMs: number): EmptyState {
  if (!sessions.length) return { payloadEmpty: true, total: 0, culprits: [] };
  return {
    payloadEmpty: false,
    total: sessions.length,
    culprits: FILTER_KEYS.filter(k => sessions.some(s => !keeps(k, s, view, nowMs)))
  };
}

/** Whether any facet is hiding rows right now. Sort key/dir do not count. */
export function hasActiveFilters(view: View): boolean {
  return filterCount(view) > 0;
}

/**
 * How many of the three facets are set — the badge on the toolbar's filter
 * button. A facet counts once however many values it holds: two statuses are
 * one filter, not two.
 */
export function filterCount(view: View): number {
  return (view.projects.length ? 1 : 0) + (view.statuses.length ? 1 : 0) + (view.window !== 'all' ? 1 : 0);
}

/**
 * Reset the three filter facets, keeping the sort. Returns `view` itself when
 * nothing is active, so a caller can compare by reference — same convention as
 * `pruneProjects`.
 */
export function clearFilters(view: View): View {
  if (!hasActiveFilters(view)) return view;
  return { ...view, projects: [], statuses: [], window: 'all' };
}

/**
 * The launches that draw a phantom row of their own: every fresh launch, and a resume only once it has FAILED. A resume's id already names a real row — its
 * `launching` phantom would be a duplicate, so only its failure is worth a row of its own.
 */
export function phantomRows(launching: LaunchingSession[] | undefined): LaunchingSession[] {
  return (launching ?? []).filter(l => !l.resume || l.state === 'failed');
}

/**
 * Whether the board draws its empty state: still loading (`shown` null), or no session row and no phantom row to draw. Phantoms count, and no project filter or
 * account pick hides one: a fresh dashboard, or filters that exclude every real row, must still show the launch you just started.
 */
export function sessionsEmpty(shown: Session[] | null, phantoms: LaunchingSession[]): boolean {
  return shown === null || (!shown.length && !phantoms.length);
}

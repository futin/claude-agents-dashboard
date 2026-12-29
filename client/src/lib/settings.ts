/**
 * settings.ts — the per-device settings behind the Settings section.
 *
 * Everything here lives in `localStorage['dashboard.settings']` and never
 * reaches the server. That is the design, not laziness: a phone propped on the
 * desk wants 5 rows in a light theme and a slow poll; the laptop wants 20 rows,
 * the dark theme and 3 seconds. Sharing them would make one device wrong.
 *
 * The three scan knobs (maxSessions / lookbackHours / activeWindowMin) do reach
 * the server, but as query params on the poll it already makes — request input,
 * not stored state. See `server/api.ts` `scanOverrides`.
 *
 * ⚠️ Keep this object FLAT. `usePersistedState` shallow-merges a stored value
 * over the defaults (`{ ...fallback, ...parsed }`), which is one level deep — a
 * nested object written by an older release would never gain a newly-added
 * inner field's default.
 *
 * See `docs/subsystems/settings.md`.
 */

import {
  DEFAULT_LAYOUT, WIDE_ONLY_LAYOUTS, isLayout, layoutsFor, type Layout
} from './filterSort';
import type { NoneMissing, RoutineRunsFilter, RoutineRunsWindow } from '../../../shared/types';
import { SECTIONS, type Section } from './sections';
import { EFFORTS, MODELS } from './spawnOptions';

export const THEMES = [
  { id: 'daylight', label: 'Daylight', hint: 'the reference light board — warm grey, white cards, green ramp' },
  { id: 'midnight', label: 'Midnight Radar', hint: 'the original — deep navy scope room' },
  { id: 'graphite', label: 'Graphite', hint: 'neutral dark, no blue cast' },
  { id: 'amber', label: 'Amber CRT', hint: 'black glass and amber phosphor' },
  { id: 'nightshift', label: 'Nightshift', hint: 'deep green radar scope' }
] as const;

export type ThemeId = (typeof THEMES)[number]['id'];
export type Density = 'comfortable' | 'compact';
/** Which sub-view the Usage section opens on. */
export type UsageTab = 'forecast' | 'rates' | 'history';
/**
 * Where a Settings page's values are stored: `local` is this browser's storage,
 * `shared` is the server's file. The scope of the *settings on the page*, not
 * of `settingsTab` — which is per device like every other key here.
 */
export type SettingsScope = 'local' | 'shared';
/** Which page the Settings section shows: one per storage backend, nothing else. */
export type SettingsTab = SettingsScope;
/** Which sub-view the Management section opens on. */
export type ManagementTab = 'git' | 'projects';
/** Which sub-view the Routines section opens on. */
export type RoutinesTab = 'jobs' | 'runs';
/** The day windows the Routines stats band and Runs list read: the server's `ROUTINE_WINDOWS`. */
export type RoutineWindow = RoutineRunsWindow;
/**
 * The Runs page's filters; an empty string is "no filter". Three of `RoutineRunsFilter`'s fields (`shared/types.ts`), with the page's narrower outcome
 * picker: the server accepts every run state, the page offers only these two.
 */
export interface RoutineRunFilters extends Pick<RoutineRunsFilter, 'runner' | 'job'> {
  outcome: Extract<RoutineRunsFilter['outcome'], '' | 'failed' | 'lost'>;
}
/** Which section opens on load. `last` restores whatever you were on. */
export type Landing = Section | 'last';
/**
 * Which shape the sessions list opens in. `last` restores whatever the
 * switcher was left on — the exact shape `Landing` has, for the exact reason.
 *
 * NOT the same union as `Layout`: `Layout` is the switcher's own list, and a
 * sixth member there would be a sixth button on the toolbar. The sentinel is
 * only ever a *setting* value; `resolveLayout` below turns it back into a
 * drawable `Layout`.
 */
export type DefaultLayout = Layout | 'last';
/**
 * How wide the page runs. `fixed` keeps the reading measure the board was
 * drawn to (820px, 1280px for the two-column sections); `full` drops the cap
 * and lets every section span the window.
 */
export type ContentWidth = 'fixed' | 'full';

export interface Settings {
  theme: ThemeId;
  density: Density;
  /** Percent. Applied as a `zoom` factor on `.shell` (`styles.css`), never on <body>. */
  fontScale: number;
  /** Poll interval for the live views, in ms. */
  refreshMs: number;
  maxSessions: number;
  lookbackHours: number;
  activeWindowMin: number;
  landing: Landing;
  /**
   * Ask the server for whole messages instead of the capped ones. Off by
   * default — the drawer is a monitor. Truncation is server-side, so this has
   * to travel as `?full=1` on the chat request; the drawer can't undo a cut
   * that happened before the JSON was written.
   */
  chatFullText: boolean;
  /** Preselected in the launch panel's model picker. '' = leave it on "default" (the `claude` CLI's own choice). */
  spawnDefaultModel: SpawnDefaultModel;
  /** Same as `spawnDefaultModel`, for the effort picker. */
  spawnDefaultEffort: SpawnDefaultEffort;
  /**
   * The Git Sync button's model and effort, which it has no sheet to pick in (git-stats spec §9): their own pair rather than New sessions', so a sync
   * can run cheaper than a hand launch. '' = send no flag, as above. Its permission mode and remote control come from the host (`syncRequest`).
   */
  syncModel: SpawnDefaultModel;
  syncEffort: SpawnDefaultEffort;
  /**
   * Show an OS banner + beep in this browser when a dashboard-spawned session
   * starts needing you. Per device on purpose: permission is granted per
   * browser, and the tab has to be open on Sessions for the poll to see it.
   */
  notifyBrowser: boolean;
  /**
   * Which Usage sub-tab is showing. Per device like everything else here: the
   * phone on the desk watches the forecast, the laptop checks token value.
   */
  usageTab: UsageTab;
  /** Which Settings page is showing. Mirrors `usageTab` in every respect. */
  settingsTab: SettingsTab;
  /** Which Management sub-view is showing. Mirrors `usageTab` in every respect. */
  managementTab: ManagementTab;
  /** Which Routines sub-view is showing. Mirrors `usageTab` in every respect. */
  routinesTab: RoutinesTab;
  /** The Routines page's day window (stats band, Runs list). Per device, like the other view picks. */
  routineWindow: RoutineWindow;
  /** The Runs page's outcome, runner and job filters. Per device, kept across a reload like the window beside them. */
  routineRunFilters: RoutineRunFilters;
  /**
   * Which of the five shapes the sessions list opens in, or `last` to reopen
   * whichever one the switcher was left on. A concrete shape pins every load
   * to it, so trying Triage out for a minute costs nothing; `last` is the
   * opposite bargain and the default, mirroring `landing` above.
   *
   * The switcher writes `dashboard.layout` either way — so flipping this back
   * to `last` resumes from the shape you were actually using, not from a value
   * frozen when you last pinned one. Resolution: `resolveLayout`.
   */
  defaultLayout: DefaultLayout;
  /**
   * Page width. `fixed` is the drawn measure; `full` removes the cap from every
   * section. Applied as `data-width` on <html> (like theme and density), so it
   * is one CSS block and no component re-renders when it changes.
   */
  contentWidth: ContentWidth;
}

export type SpawnDefaultModel = '' | (typeof MODELS)[number];
export type SpawnDefaultEffort = '' | (typeof EFFORTS)[number];

export const DEFAULT_SETTINGS: Settings = {
  theme: 'daylight',
  density: 'comfortable',
  fontScale: 100,
  refreshMs: 3000,
  maxSessions: 5,
  lookbackHours: 48,
  activeWindowMin: 5,
  landing: 'last',
  chatFullText: false,
  spawnDefaultModel: '',
  spawnDefaultEffort: '',
  syncModel: '',
  syncEffort: '',
  notifyBrowser: false,
  usageTab: 'forecast',
  settingsTab: 'local',
  managementTab: 'git',
  routinesTab: 'jobs',
  routineWindow: 30,
  routineRunFilters: { outcome: '', runner: '', job: '' },
  defaultLayout: 'last',
  contentWidth: 'fixed'
};

/**
 * Allowed ranges. The upper bounds mirror the server's own caps in
 * `api.ts` `SCAN_CAPS` — a value the server would clamp anyway should never be
 * offered here, or the UI would show a number the rows don't reflect. Pinned to
 * `SCAN_CAPS` by `test/guards/client-server-caps.test.ts`.
 */
export const LIMITS = {
  fontScale: { min: 80, max: 130 },
  refreshMs: { min: 1000, max: 60_000 },
  maxSessions: { min: 1, max: 50 },
  lookbackHours: { min: 1, max: 168 },
  activeWindowMin: { min: 1, max: 120 }
} as const;

export const REFRESH_CHOICES = [1000, 2000, 3000, 5000, 10_000, 30_000];
export const FONT_SCALES = [90, 100, 110, 120];

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function pickOne<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/** Strict: a stored `"true"` from a hand-edit is not a boolean, so it falls back. */
function pickBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * What the "Opens on" picker offers, derived from the rail so the picker and
 * the validator below cannot drift apart — every section you can navigate to
 * is a section you can land on.
 */
export const LANDING_OPTIONS: { value: Landing; label: string }[] = [
  { value: 'last', label: 'Last used' },
  ...SECTIONS.map(s => ({ value: s.id as Landing, label: s.label }))
];

/**
 * What the "Default session view" picker offers at this width: `last` first,
 * then whichever of the switcher's shapes that width draws, in switcher order
 * — the same shape `LANDING_OPTIONS` has, and derived the same way so the
 * picker and the validator below cannot drift from the switcher.
 *
 * ⚠️ Built by *prepending* to the switcher's list rather than by growing it:
 * `LAYOUTS` is the toolbar's button list, and `last` is not a shape anything
 * can draw.
 */
export function layoutOptions(narrow: boolean): { value: DefaultLayout; label: string }[] {
  return [
    { value: 'last', label: 'Last used' },
    ...layoutsFor(narrow).map(l => ({ value: l.key as DefaultLayout, label: l.label }))
  ];
}

/**
 * The sub-views of each tabbed section, in rail order with their rail labels: the one list `SideRail`'s tree, the Usage band title and `clampSettings`
 * all read. The first entry is the section's default and what a click on its rail row lands on. Each `NoneMissing` alias fails `pnpm typecheck` when a
 * list leaves out a member of its union.
 */
export const USAGE_TAB_OPTIONS = [
  { value: 'forecast', label: 'Forecast' },
  { value: 'rates', label: 'Token value' },
  { value: 'history', label: 'History' }
] as const satisfies readonly { value: UsageTab; label: string }[];
type UsageTabOptionsComplete = NoneMissing<Exclude<UsageTab, (typeof USAGE_TAB_OPTIONS)[number]['value']>>;

export const MANAGEMENT_TAB_OPTIONS = [
  { value: 'git', label: 'Git' },
  { value: 'projects', label: 'Projects' }
] as const satisfies readonly { value: ManagementTab; label: string }[];
type ManagementTabOptionsComplete = NoneMissing<Exclude<ManagementTab, (typeof MANAGEMENT_TAB_OPTIONS)[number]['value']>>;

export const ROUTINES_TAB_OPTIONS = [
  { value: 'jobs', label: 'Jobs' },
  { value: 'runs', label: 'Runs' }
] as const satisfies readonly { value: RoutinesTab; label: string }[];
type RoutinesTabOptionsComplete = NoneMissing<Exclude<RoutinesTab, (typeof ROUTINES_TAB_OPTIONS)[number]['value']>>;

export const SETTINGS_TAB_OPTIONS = [
  { value: 'local', label: 'Local' },
  { value: 'shared', label: 'Shared' }
] as const satisfies readonly { value: SettingsTab; label: string }[];
type SettingsTabOptionsComplete = NoneMissing<Exclude<SettingsTab, (typeof SETTINGS_TAB_OPTIONS)[number]['value']>>;

/** The full picker — the desktop one, and the set `clampSettings` accepts. */
export const LAYOUT_OPTIONS: { value: DefaultLayout; label: string }[] = layoutOptions(false);

/**
 * The setting a narrow browser may hold, rewriting `list`/`split` to the board.
 *
 * Unlike the switcher's own coercion (`drawableLayout`, which only changes what
 * is drawn), this one is meant to be *written* back: the picker on a phone does
 * not offer those two, and a select showing a value it cannot offer is a
 * control that lies. The cost is stated plainly — a phone visit moves the
 * setting for every device, because this setting is per-device anyway.
 */
export function layoutForWidth(defaultLayout: DefaultLayout, narrow: boolean): DefaultLayout {
  return narrow && isLayout(defaultLayout) && WIDE_ONLY_LAYOUTS.includes(defaultLayout)
    ? DEFAULT_LAYOUT
    : defaultLayout;
}

const THEME_IDS = THEMES.map(t => t.id);
const LANDINGS: Landing[] = LANDING_OPTIONS.map(o => o.value);
const SPAWN_MODELS: SpawnDefaultModel[] = ['', ...MODELS];
const SPAWN_EFFORTS: SpawnDefaultEffort[] = ['', ...EFFORTS];
/** Derived from the rail's sub-tab lists, so the offered set and the accepted set cannot drift. */
const USAGE_TABS: UsageTab[] = USAGE_TAB_OPTIONS.map(o => o.value);
const SETTINGS_TABS: SettingsTab[] = SETTINGS_TAB_OPTIONS.map(o => o.value);
const MANAGEMENT_TABS: ManagementTab[] = MANAGEMENT_TAB_OPTIONS.map(o => o.value);
const ROUTINES_TABS: RoutinesTab[] = ROUTINES_TAB_OPTIONS.map(o => o.value);
const RUN_OUTCOMES: RoutineRunFilters['outcome'][] = ['', 'failed', 'lost'];
const RUN_RUNNERS: RoutineRunFilters['runner'][] = ['', 'claude', 'shell'];

/** Each field falls back to `''` on its own. `job` stays any string: a filter on a job deleted since still reads "no runs that match". */
function pickRunFilters(value: unknown): RoutineRunFilters {
  const v = (value && typeof value === 'object' ? value : {}) as Partial<Record<keyof RoutineRunFilters, unknown>>;
  return {
    outcome: pickOne(v.outcome, RUN_OUTCOMES, ''),
    runner: pickOne(v.runner, RUN_RUNNERS, ''),
    job: typeof v.job === 'string' ? v.job : ''
  };
}
export const ROUTINE_WINDOWS: readonly RoutineWindow[] = [7, 30, 90];
/** Derived from the picker, so the offered set and the accepted set cannot drift. */
const LAYOUT_IDS: DefaultLayout[] = LAYOUT_OPTIONS.map(o => o.value);
const CONTENT_WIDTHS: ContentWidth[] = ['fixed', 'full'];

/**
 * Coerce anything (a stored blob from an older release, a hand-edited
 * localStorage value) into usable settings. Pure — every field falls back
 * independently, so one bad key can't discard the rest.
 */
export function clampSettings(raw: unknown): Settings {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<Settings>;
  // Keys and values saved before Schedules became Routines.
  const legacy = s as { schedulesTab?: unknown; scheduleWindow?: unknown };
  return {
    theme: pickOne(s.theme, THEME_IDS, DEFAULT_SETTINGS.theme),
    density: pickOne(s.density, ['comfortable', 'compact'] as const, DEFAULT_SETTINGS.density),
    fontScale: clampNumber(s.fontScale, DEFAULT_SETTINGS.fontScale, LIMITS.fontScale.min, LIMITS.fontScale.max),
    refreshMs: clampNumber(s.refreshMs, DEFAULT_SETTINGS.refreshMs, LIMITS.refreshMs.min, LIMITS.refreshMs.max),
    maxSessions: clampNumber(s.maxSessions, DEFAULT_SETTINGS.maxSessions, LIMITS.maxSessions.min, LIMITS.maxSessions.max),
    lookbackHours: clampNumber(s.lookbackHours, DEFAULT_SETTINGS.lookbackHours, LIMITS.lookbackHours.min, LIMITS.lookbackHours.max),
    activeWindowMin: clampNumber(s.activeWindowMin, DEFAULT_SETTINGS.activeWindowMin, LIMITS.activeWindowMin.min, LIMITS.activeWindowMin.max),
    landing: pickOne((s.landing as string) === 'schedules' ? 'routines' : s.landing, LANDINGS, DEFAULT_SETTINGS.landing),
    chatFullText: pickBool(s.chatFullText, DEFAULT_SETTINGS.chatFullText),
    spawnDefaultModel: pickOne(s.spawnDefaultModel, SPAWN_MODELS, DEFAULT_SETTINGS.spawnDefaultModel),
    spawnDefaultEffort: pickOne(s.spawnDefaultEffort, SPAWN_EFFORTS, DEFAULT_SETTINGS.spawnDefaultEffort),
    syncModel: pickOne(s.syncModel, SPAWN_MODELS, DEFAULT_SETTINGS.syncModel),
    syncEffort: pickOne(s.syncEffort, SPAWN_EFFORTS, DEFAULT_SETTINGS.syncEffort),
    notifyBrowser: pickBool(s.notifyBrowser, DEFAULT_SETTINGS.notifyBrowser),
    usageTab: pickOne(s.usageTab, USAGE_TABS, DEFAULT_SETTINGS.usageTab),
    settingsTab: pickOne(s.settingsTab, SETTINGS_TABS, DEFAULT_SETTINGS.settingsTab),
    // The sub-view was called `pinned` before it became Projects; a device that stored the old id keeps its place. A stored `schedules` (the sub-view
    // that became its own section) is not one of the tabs any more, so it falls back to Projects like any unknown id.
    managementTab: pickOne((s.managementTab as string) === 'pinned' ? 'projects' : s.managementTab, MANAGEMENT_TABS, DEFAULT_SETTINGS.managementTab),
    routinesTab: pickOne(s.routinesTab ?? legacy.schedulesTab, ROUTINES_TABS, DEFAULT_SETTINGS.routinesTab),
    // Strict like `pickBool`: a stored "7" from a hand-edit is not a window, so it reads as the default.
    routineWindow: ROUTINE_WINDOWS.find(w => w === (s.routineWindow ?? legacy.scheduleWindow)) ?? DEFAULT_SETTINGS.routineWindow,
    routineRunFilters: pickRunFilters(s.routineRunFilters),
    defaultLayout: pickOne(s.defaultLayout, LAYOUT_IDS, DEFAULT_SETTINGS.defaultLayout),
    contentWidth: pickOne(s.contentWidth, CONTENT_WIDTHS, DEFAULT_SETTINGS.contentWidth)
  };
}

/**
 * The shape the sessions list should open in, given the setting and whatever
 * the switcher last stored. Pure, so it is testable without a render.
 *
 * A concrete `defaultLayout` wins outright and `stored` is not even looked at
 * — it is still *written*, so flipping the setting back to `last` resumes from
 * the real last shape. `last` with nothing (or junk) stored lands on
 * `DEFAULT_LAYOUT`, the same fail-open `isSection` gives `landing`.
 */
export function resolveLayout(defaultLayout: DefaultLayout, stored: unknown): Layout {
  if (defaultLayout !== 'last') return defaultLayout;
  return isLayout(stored) ? stored : DEFAULT_LAYOUT;
}

/**
 * The scan knobs as the query string `GET /api/sessions` takes. `limit` replaces only the row count (Management's Git Sync poll asks for all);
 * `projects` adds one `project=` per name and `account` the one picked in the header, so the server fills the row limit from those alone.
 */
export function scanQuery(s: Settings, limit?: number, projects: readonly string[] = [], account: string | null = null): string {
  const project = projects.map(p => `&project=${encodeURIComponent(p)}`).join('');
  return `?limit=${limit ?? s.maxSessions}&lookback=${s.lookbackHours}&active=${s.activeWindowMin}${project}${account ? `&account=${encodeURIComponent(account)}` : ''}`;
}

/**
 * The query string `GET /api/sessions/:id/chat` takes. `cursor` is the paging
 * param the caller already has (`after=…` / `before=…`, empty for the tail);
 * this only adds the truncation flag on top, so every one of the drawer's three
 * request shapes stays consistent.
 *
 * Narrowed to the one field it reads, so the drawer's fetch callback depends on
 * that boolean alone — a theme change must not re-tail an open chat.
 */
export function chatQuery(s: Pick<Settings, 'chatFullText'>, cursor = ''): string {
  const parts = [cursor, s.chatFullText ? 'full=1' : ''].filter(Boolean);
  return parts.length ? '?' + parts.join('&') : '';
}

/** "3s" / "500ms" — for the footer's live-refresh note. */
export function formatInterval(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

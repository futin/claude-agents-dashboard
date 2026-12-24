import type { PinRow, PinsResponse, PinUnlistedReason, ProjectRef } from '../../../shared/types.js';
import { matchesPinFilter, shortenHome, splitPath } from './pins.js';

/**
 * The shapes Management › Projects can take, and the pure pieces its page reads: the pinned / offered split, the `~`-shortened parent dir and the copy strings.
 * Modelled on `gitLayouts.ts`, but with no narrow-window coercion: all three shapes are offered at every width and the CSS stacks the columns.
 *
 * The choice persists per device under `management.projectsLayout` (an OWNED_KEYS entry, so Reset sweeps it), default `tiles`; there is no Settings picker for it.
 */
export type ProjectsLayout = 'tiles' | 'columns' | 'lists';

export const PROJECTS_LAYOUTS: { key: ProjectsLayout; label: string }[] = [
  { key: 'tiles', label: 'Tiles' },
  { key: 'columns', label: 'Columns' },
  { key: 'lists', label: 'Lists' },
];

export const DEFAULT_PROJECTS_LAYOUT: ProjectsLayout = 'tiles';

export function isProjectsLayout(v: unknown): v is ProjectsLayout {
  return PROJECTS_LAYOUTS.some(l => l.key === v);
}

/**
 * Both groups the page draws, whole and filtered. `offers` is `recent` then `older`, in the server's order (each already newest-first); the `*Shown` lists
 * run the one query through the launch sheet's own `matchesPinFilter`, so the page and the sheet agree on what a match is. The unfiltered lists stay in the
 * result because the empty-state copy needs the total: no pins at all and no pin matching read differently.
 */
export function splitProjects(
  pins: PinsResponse,
  query: string,
): { pinned: PinRow[]; offers: ProjectRef[]; pinnedShown: PinRow[]; offersShown: ProjectRef[] } {
  const offers = [...pins.recent, ...pins.older];
  return {
    pinned: pins.pinned,
    offers,
    pinnedShown: pins.pinned.filter(r => matchesPinFilter(r, query)),
    offersShown: offers.filter(r => matchesPinFilter(r, query)),
  };
}

/**
 * The parent directory a row sets above its name: `~`-shortened, with the trailing slash (`/Users/u/Projects/x` under home `/Users/u` is `~/Projects/`), or the
 * absolute parent for a path outside home (`/opt/x/`). A path with no parent left after shortening (home itself, a bare name, `/x`) yields '' rather than a
 * lone `/`, so the row draws no dir prefix.
 */
export function projectDir(path: string, home: string): string {
  const dirs = splitPath(shortenHome(path, home)).dirs;
  const dir = dirs.join('');
  return dir === '/' ? '' : dir;
}

/** `server/lib/management.ts` `OLDER_PROJECTS_DAYS`: the horizon of projects offered for pinning; pinned by `test/guards/client-server-caps.test.ts`. */
export const OLDER_PROJECTS_DAYS = 30;

export const PROJECTS_BAND_SUB =
  `Every project with a session in the last ${OLDER_PROJECTS_DAYS} days. Pin one to keep it in the launch sheet whatever the lookback; pins are stored by the dashboard server, so they show up on every device.`;

/** The chip an unlisted pin wears where a listed one shows its age, and the sentence in its tooltip. */
export interface UnlistedChip { chip: string; tip: string }

/** The words for why a pin is on no list. Only `gone` may say the folder is gone; a reason that is absent or unknown (another server version) says none. */
export function unlistedChip(reason: PinUnlistedReason | undefined): UnlistedChip {
  switch (reason) {
    case 'gone': return { chip: 'Folder gone', tip: 'Folder no longer exists. Hidden from every list until unpinned.' };
    case 'worktree': return {
      chip: 'Not listed', tip: 'A git worktree, or a folder inside a worktrees folder. Hidden from the project lists; Git still shows it.',
    };
    case 'claude': return { chip: 'Not listed', tip: 'A folder Claude made for itself. Hidden from the project lists; Git still shows it.' };
    case 'no-transcript': return { chip: 'Not listed', tip: 'No session is left to tell where its folder is. Hidden from every list until unpinned.' };
    default: return { chip: 'Not listed', tip: 'Hidden from every list until unpinned.' };
  }
}

/** The pinned group's empty state; `total` is the unfiltered count, so a filter that matches nothing reads differently from no pins at all. */
export function noPinsText(total: number): string {
  return total === 0 ? 'No projects are pinned.' : 'No pinned project matches.';
}

/** The offered group's empty state; `total` is the unfiltered count. */
export function noOffersText(total: number): string {
  return total === 0 ? `Every project active in the last ${OLDER_PROJECTS_DAYS} days is already pinned.` : 'No project matches.';
}

/** The Lists layout's sub-lines under each group heading. */
export const LIST_SUB_OFFERS = `a session in the last ${OLDER_PROJECTS_DAYS} days, gone from the launch sheet once it ages out`;
export const LIST_SUB_PINNED = 'kept in the launch sheet whatever the lookback';

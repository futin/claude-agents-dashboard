/**
 * routineDrawer.ts — the Routines drawer's save and close gate, the page's write lock and which row an open drawer shows, apart from React so
 * `test/routines/routine-drawer.test.ts` can drive them. `JobDrawer` and `RoutinesView` call these and keep only the refs and effects.
 */
import type { RoutineJobRow, WriteAccess } from '../../../shared/types';
import { READ_ONLY_TEXT } from './writeRefusal';

export const NEEDS_TOKEN = 'Routine changes need the Answer token — set it under Settings › Local › Connection.';

/** The drawer `RoutinesView` holds open: a new job, or an edit of one by name. */
export type RoutineDrawerState = { mode: 'new' } | { mode: 'edit'; name: string; confirmDelete: boolean };

export interface DrawerGateInput {
  mode: 'new' | 'edit';
  readOnly: boolean;
  locked: boolean;
  saving: boolean;
  gone: boolean;
  /** The row's `mtimeMs` from the poll; null when there is no row. */
  rowMtimeMs: number | null;
  loaded: { text: string; mtimeMs: number } | null;
  text: string;
  nameErr: string | null;
  errorCount: number;
}

export interface DrawerGate {
  /** An edit whose file changed on disk since it was loaded: Save stays off until it is reloaded. */
  diskChanged: boolean;
  dirty: boolean;
  /** Escape, the backdrop and Back leave the drawer open: unsaved edits survive a stray key, tap or Back. */
  keepOpen: boolean;
  canSave: boolean;
  /** The job left the poll and the drawer has nothing to lose, so it closes; a dirty one stays for the edits to be copied out (#434). */
  closeWhenGone: boolean;
}

export function drawerGate(g: DrawerGateInput): DrawerGate {
  const diskChanged = g.mode === 'edit' && g.rowMtimeMs !== null && g.loaded !== null && g.rowMtimeMs !== g.loaded.mtimeMs;
  const dirty = g.mode === 'new' || (g.loaded !== null && g.text !== g.loaded.text);
  const keepOpen = dirty && !g.readOnly;
  const canSave = !g.readOnly && !g.locked && !g.saving && !diskChanged && !g.gone && g.nameErr === null && g.errorCount === 0
    && (g.mode === 'new' || (g.loaded !== null && dirty));
  return { diskChanged, dirty, keepOpen, canSave, closeWhenGone: g.gone && !keepOpen };
}

/** The page's write lock: a read-only remote or a missing Answer token locks every control; only the owner is told why. */
export function routineLock(s: { owner: boolean; writeAccess: WriteAccess | undefined; tokenRequired: boolean | undefined; token: string }): {
  readOnly: boolean; tokenMissing: boolean; locked: boolean; lockNote: string | null;
} {
  const readOnly = s.writeAccess === 'none';
  const tokenMissing = s.tokenRequired === true && s.token === '';
  const lockNote = s.owner ? (readOnly ? READ_ONLY_TEXT : tokenMissing ? NEEDS_TOKEN : null) : null;
  return { readOnly, tokenMissing, locked: readOnly || tokenMissing, lockNote };
}

/**
 * Which row an open drawer shows. A poll can lack an open drawer's job (renamed or deleted elsewhere): the drawer stays mounted on the last row it saw,
 * `gone`, and decides itself — closed when clean, kept open with Save off when it holds unsaved edits. `lastRow` is the caller's to keep for the next call.
 */
export function drawerRow(drawer: RoutineDrawerState | null, jobs: readonly RoutineJobRow[] | undefined, lastRow: RoutineJobRow | null): {
  editRow: RoutineJobRow | null; shownRow: RoutineJobRow | null; gone: boolean; lastRow: RoutineJobRow | null;
} {
  const editRow = drawer?.mode === 'edit' ? jobs?.find(j => j.name === drawer.name) ?? null : null;
  const last = editRow ?? lastRow;
  const shownRow = editRow ?? (drawer?.mode === 'edit' && last?.name === drawer.name ? last : null);
  return { editRow, shownRow, gone: drawer?.mode === 'edit' && editRow === null, lastRow: last };
}

/**
 * routineDrawer.ts — the Routines drawer's save and close gate, the page's write lock and which row an open drawer shows, apart from React so
 * `test/routines/routine-drawer.test.ts` can drive them. `JobDrawer` and `RoutinesView` call these and keep only the refs and effects.
 */
import type { RoutineJobRow, WriteAccess } from '../../../shared/types';
import { READ_ONLY_TEXT, needsTokenText } from './writeRefusal';

export const NEEDS_TOKEN = needsTokenText('Routine changes', 'need');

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
  /** `unfinishedText`'s sentence: what the form holds that the text does not, null for nothing. */
  unfinished: string | null;
}

export interface DrawerGate {
  /** An edit whose file changed on disk since it was loaded: Save stays off until it is reloaded. */
  diskChanged: boolean;
  dirty: boolean;
  /** Escape, the backdrop and Back leave the drawer open: unsaved edits and an unfinished field survive a stray key, tap or Back. */
  keepOpen: boolean;
  canSave: boolean;
  /** The job left the poll and the drawer has nothing to lose, so it closes; a dirty one stays for the edits to be copied out (#434). */
  closeWhenGone: boolean;
}

export function drawerGate(g: DrawerGateInput): DrawerGate {
  const diskChanged = g.mode === 'edit' && g.rowMtimeMs !== null && g.loaded !== null && g.rowMtimeMs !== g.loaded.mtimeMs;
  const dirty = g.mode === 'new' || (g.loaded !== null && g.text !== g.loaded.text);
  const keepOpen = (dirty || g.unfinished !== null) && !g.readOnly;
  const canSave = !g.readOnly && !g.locked && !g.saving && !diskChanged && !g.gone && g.nameErr === null && g.errorCount === 0 && g.unfinished === null
    && (g.mode === 'new' || (g.loaded !== null && dirty));
  return { diskChanged, dirty, keepOpen, canSave, closeWhenGone: g.gone && !keepOpen };
}

/**
 * What the form shows that Save would leave out, as the sentence above the buttons: a tool name typed but not added, and Weekly with no day picked, which
 * writes nothing. Null when the text holds everything.
 */
export function unfinishedText(toolName: string, weeklyWithoutDay: boolean): string | null {
  const said: string[] = [];
  if (toolName.trim() !== '') said.push(`Tools: "${toolName.trim()}" is typed but not added. Add it or clear it.`);
  if (weeklyWithoutDay) said.push('Schedule: pick a day for Weekly.');
  return said.length > 0 ? said.join(' ') : null;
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

/**
 * pinWrite.ts — what one pin write's reply means, apart from React so a node test can drive it. `usePins` holds the state; this decides what happens to it.
 */

import { NETWORK_TEXT, failedWriteText } from './postWrite';
import type { WriteResult } from './postWrite';
import { READ_ONLY_TEXT, TOKEN_SETTING } from './writeRefusal';
import type { PinsResponse, PinsSavedError } from '../../../shared/types';

export const TOKEN_TEXT = `The server refused the request — set the Answer token under ${TOKEN_SETTING}.`;
/** A 2xx is the server saying it took the write, so a reply without the list is `saved`, never a network failure. */
export const SAVED_NO_LIST_TEXT = 'Saved — reload to see the latest pins.';
/** The change stands and the rows show it, but the server could not write its settings file. */
export const NOT_ON_DISK_TEXT = "Couldn't be written to disk — this change holds until the server restarts.";
export { NETWORK_TEXT };

export type PinWriteOutcome =
  /** The change stands, and the reply is the fresh list. `text` is there only when the change is not on disk. */
  | { kind: 'fresh'; pins: PinsResponse; text?: string }
  /** The change stands, but the server could not rebuild the list: the rows must not go back to what they were. */
  | { kind: 'saved'; text: string }
  /** A 409. The text is `setPin`'s; `reorder` reloads the list instead of showing it. */
  | { kind: 'conflict'; text: string }
  /** Nothing is known to be stored. */
  | { kind: 'failed'; text: string };

/** A 403's note: the token prompt, or `READ_ONLY_TEXT` when no token could help. */
function refusalText(result: WriteResult): string {
  return result.refusal === 'read-only' ? READ_ONLY_TEXT : TOKEN_TEXT;
}

/** A failed write's note: the 403 text, else `failedWriteText`'s. */
function failureText(result: WriteResult): string {
  return failedWriteText(result) ?? refusalText(result);
}

/** The fresh payload a successful pin write answers with, or null when the reply is not one. */
function pinsOf(result: WriteResult): PinsResponse | null {
  const body = result.body as PinsResponse | undefined;
  return Array.isArray(body?.pinned) ? body : null;
}

export function pinWriteOutcome(result: WriteResult): PinWriteOutcome {
  const pins = result.ok ? pinsOf(result) : null;
  // Only false counts: an older server sends no field.
  if (pins) return pins.persisted === false ? { kind: 'fresh', pins, text: NOT_ON_DISK_TEXT } : { kind: 'fresh', pins };
  if (result.ok) return { kind: 'saved', text: SAVED_NO_LIST_TEXT };
  if (result.status === 0) return { kind: 'failed', text: NETWORK_TEXT };
  if (result.status === 409) return { kind: 'conflict', text: failureText(result) };
  if ((result.body as Partial<PinsSavedError> | undefined)?.saved === true) return { kind: 'saved', text: failureText(result) };
  return { kind: 'failed', text: failureText(result) };
}

/** What `usePins.setPin` resolves with. `stands` is whether the server holds the change, so a caller follows it through even when there is a `text` to show. */
export interface PinChange {
  stands: boolean;
  /** The note to show, null when there is none. */
  text: string | null;
}

export function pinChange(outcome: PinWriteOutcome): PinChange {
  return { stands: outcome.kind === 'fresh' || outcome.kind === 'saved', text: outcome.text ?? null };
}

export const RELOADED_TEXT = 'Pins changed in another tab — reloaded.';

/** `GET /api/pins` as `fetch` answers it; `usePins` passes `() => fetch('/api/pins')`. */
export type PinsReader = () => Promise<{ ok: boolean; json(): Promise<unknown> }>;

/**
 * What a reorder's reply leaves on screen. `pins` present is what the rows become; absent, the optimistic rows already hold the stored order and stay. `text`
 * is the note to show, null when the new order is on disk. A 409 means the stored set changed under this tab, so the pre-drag rows are stale too: it re-reads
 * the list, and only when that fails rolls back to `before` with the network note.
 */
export async function settleReorder(
  outcome: PinWriteOutcome,
  before: PinsResponse | null,
  read: PinsReader
): Promise<{ pins?: PinsResponse | null; text: string | null }> {
  if (outcome.kind === 'fresh') return { pins: outcome.pins, text: outcome.text ?? null };
  if (outcome.kind === 'saved') return { text: outcome.text };
  if (outcome.kind === 'failed') return { pins: before, text: outcome.text };
  try {
    const fresh = await read();
    const body = fresh.ok ? await fresh.json() as PinsResponse | null : null;
    if (Array.isArray(body?.pinned)) return { pins: body, text: RELOADED_TEXT };
  } catch { /* fall through to the rollback */ }
  return { pins: before, text: NETWORK_TEXT };
}

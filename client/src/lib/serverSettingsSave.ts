/**
 * serverSettingsSave.ts — what one `POST /api/settings` leaves on the Settings page: why it was refused and for which keys, the settings to show and which
 * keys still read `saving…`. Apart from React so a test can pin every status; `useServerSettings` only applies the results.
 */
import type { ServerSettings } from '../../../shared/types';
import type { WriteResult } from './postWrite';
import { guardRefusalText } from './writeRefusal';

/** `null` for a 2xx or a 403; otherwise why the row snapped back. `status` 0 is a request that never got an answer. */
export function settingsSaveFailure(status: number): string | null {
  if ((status >= 200 && status < 300) || status === 403) return null;
  if (status === 0) return "Couldn't reach the server — the setting was not saved.";
  if (status === 400) return 'The server refused that value — the setting was not saved.';
  return `Couldn't save the setting (HTTP ${status}).`;
}

/** A save the server took but could not write to its settings file. */
export const SAVE_NOT_ON_DISK_TEXT = "Couldn't be written to disk — this holds until the server restarts.";

/**
 * What a card says about a save: why it did not land or, for `not-on-disk`, that it did but only until the server restarts. The write gate's two 403s have page
 * wording of their own (the token prompt, `READ_ONLY_TEXT`); `guard` is the request guard's 403 (a host or cross-site refusal, which no token fixes) in the
 * server's words, and `failed` is everything else.
 */
export type SaveRefusal = { kind: 'token' | 'read-only' | 'not-on-disk' } | { kind: 'guard' | 'failed'; text: string };

/** What a save's answer changes. `refusal` null means it landed and is on disk; `state` null leaves the shown settings as they were. */
export interface SettingsSaveOutcome {
  refusal: SaveRefusal | null;
  state: ServerSettings | null;
}

/** A 2xx shows what the server echoed, not what was sent — the server clamps, so its body is what the hooks will actually read. */
export function settingsSaveOutcome(result: WriteResult): SettingsSaveOutcome {
  if (result.ok) {
    const body = result.body as ServerSettings | undefined;
    return { refusal: body?.persisted === false ? { kind: 'not-on-disk' } : null, state: typeof body?.idleSecs === 'number' ? body : null };
  }
  if (result.refusal) return { refusal: { kind: result.refusal }, state: null };
  const guard = result.status === 403 ? guardRefusalText(result.body) : null;
  if (guard !== null) return { refusal: { kind: 'guard', text: guard }, state: null };
  return { refusal: { kind: 'failed', text: settingsSaveFailure(result.status) ?? `Couldn't save the setting (HTTP ${result.status}).` }, state: null };
}

/** The last refusal answered for each setting that still has one, by the key its save carried. */
export type HeldRefusals = Readonly<Record<string, SaveRefusal>>;

/**
 * The refusals held once a save of `keys` has answered. A refusal is held under its own keys only, so each card draws its own. A save that landed clears its
 * own keys, and a 403 held under any other: a 403 is about the network, the host or the token and not about one setting, so an accepted write puts it out of
 * date. A save that is not on disk landed too and clears the same, then holds its own line; one that is on disk stored the whole file, so it clears that line
 * under every key. A 400, a 500 or no answer says nothing about another setting, so it stays until its own key is saved. The Remote answers switch's refusal is
 * not held here (`useRemoteAnswer`).
 */
export function applyRefusal(held: HeldRefusals, keys: readonly string[], refusal: SaveRefusal | null): HeldRefusals {
  const landed = refusal === null || refusal.kind === 'not-on-disk';
  const stays = (r: SaveRefusal): boolean => !landed || r.kind === 'failed' || (r.kind === 'not-on-disk' && refusal !== null);
  const kept = Object.entries(held).filter(([key, r]) => !keys.includes(key) && stays(r));
  return Object.fromEntries(refusal === null ? kept : [...kept, ...keys.map(key => [key, refusal] as const)]);
}

/** Two refusals that read the same on the page, whichever write each came from. */
const sameLine = (a: SaveRefusal, b: SaveRefusal): boolean => ('text' in a ? 'text' in b && a.text === b.text : a.kind === b.kind);

/** What one card draws for its settings: each line once, and none that `drawn` already says in that card. A null is a key with nothing held for it. */
export function distinctRefusals(refusals: readonly (SaveRefusal | null)[], drawn: SaveRefusal | null = null): SaveRefusal[] {
  const out: SaveRefusal[] = [];
  for (const r of refusals) {
    if (r !== null && !(drawn && sameLine(r, drawn)) && !out.some(o => sameLine(o, r))) out.push(r);
  }
  return out;
}

/**
 * Whether a save's answer may replace the settings on screen. Each answer is the server's whole snapshot when it handled that save, so overlapping saves
 * are ordered by send order (`seq`, counted from 1): an answer older than the one already shown would put the control back to a value the server no
 * longer holds.
 */
export function acceptSnapshot(lastApplied: number, seq: number): boolean {
  return seq > lastApplied;
}

/**
 * The keys of every save still in flight are a multiset: a key is added per request and removed once per response. Held that way rather than as one key so
 * two overlapping saves of one setting (a fast double-toggle) can't have the first response clear the second's `saving…`.
 */
export function addSavingKeys(inFlight: readonly string[], keys: readonly string[]): string[] {
  return [...inFlight, ...keys];
}

/** Removes one occurrence of each key, so another save of the same key still in flight keeps its own. */
export function removeSavingKeys(inFlight: readonly string[], keys: readonly string[]): string[] {
  const next = [...inFlight];
  for (const key of keys) {
    const at = next.indexOf(key);
    if (at !== -1) next.splice(at, 1);
  }
  return next;
}

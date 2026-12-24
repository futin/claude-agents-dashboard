import { NETWORK_TEXT, replyError } from './postWrite';
import type { WriteResult } from './postWrite';
import { READ_ONLY_TEXT, refusalFlags } from './writeRefusal';
import type { SpawnResponse } from '../../../shared/types';

/**
 * Reads a `POST /api/spawn` 200 body into the {@link SpawnResponse} union, or null when it is neither branch.
 *
 * A desktop answer may carry no session id (a hand-over, or an older server's fresh launch) and is still a success: reading it as a missing id would show
 * `Launch failed` for a launch that worked. A body with a session id and no `surface` is an older server's headless answer, so it reads as `dashboard`.
 */
export function parseSpawnResponse(body: unknown): SpawnResponse | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  if (b.surface === 'desktop') {
    return typeof b.sessionId === 'string' && b.sessionId !== '' ? { surface: 'desktop', sessionId: b.sessionId } : { surface: 'desktop' };
  }
  if ((b.surface === 'dashboard' || b.surface === undefined) && typeof b.sessionId === 'string' && b.sessionId !== '') {
    return { surface: 'dashboard', sessionId: b.sessionId };
  }
  return null;
}

/** A 200 whose body cannot be read: the launch may have run, so this never says it failed. */
export const UNREADABLE_LAUNCH_REPLY = 'The launch reply could not be read — check Sessions before trying again.';

/** What one launch POST means to `useSpawn`. A flag key left out means "leave as is". */
export interface SpawnOutcome {
  response: SpawnResponse | null;
  error: string | null;
  /** The session may be running although no `response` came: the answer was lost or unreadable, or a status carried no text of the server's own (a proxy's). */
  mayHaveRun?: true;
  needsToken?: boolean;
  readOnly?: boolean;
}

/**
 * Reads a `POST /api/spawn` result into what `useSpawn.launch` applies.
 *
 * A 200 whose body cannot be read never says "failed": the server answers 200 only after the launch returned, so the session may well be running, and a person
 * told it failed retries and starts a second one.
 */
export function spawnOutcome(result: WriteResult): SpawnOutcome {
  if (result.status === 0) return { response: null, error: NETWORK_TEXT, mayHaveRun: true };
  if (result.refusal) {
    return { response: null, error: result.refusal === 'read-only' ? READ_ONLY_TEXT : null, ...refusalFlags(result.refusal) };
  }
  const flags = { needsToken: false, readOnly: false };
  if (result.ok) {
    const response = parseSpawnResponse(result.body);
    return response ? { response, error: null, ...flags } : { response, error: UNREADABLE_LAUNCH_REPLY, mayHaveRun: true, ...flags };
  }
  const error = replyError(result.body);
  return error !== undefined ? { response: null, error, ...flags } : { response: null, error: `Launch failed (${result.status}).`, mayHaveRun: true, ...flags };
}

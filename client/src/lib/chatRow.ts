import type { Session, SessionsResponse } from '../../../shared/types';

/**
 * What the Sessions chat drawer does about a `chatId` the poll may not carry (#421).
 *
 * The poll is project-filtered server-side, so a deep-linked or just-launched session in a filtered-out project never shows up in `data.sessions`;
 * the drawer then falls back to a row fetched from `GET /api/sessions/:id/row`, the way Routines opens its drawer. A session the poll did carry and then
 * dropped (the row cap, the lookback) needs no first fetch: SessionsView keeps its last live row as the fetched one, so the drawer never unmounts between.
 *
 * Without `status` this asks whether to fetch: `fetch` when a payload has arrived since `chatId` was armed (`fresh`), it lacks `chatId`, and no fetched
 * row for `chatId` is held; otherwise `none`. `fresh` is what keeps a launch armed: `onLaunched` sets `chatId` while the last payload still predates the
 * launch, so that payload's `launching` cannot list the id, and a `404` judged against it would disarm a launch whose transcript is simply not written
 * yet. The next payload lists it, and its `404` is `keep`. With `status` — a failed fetch's HTTP status, or `'error'` for a thrown one — it judges the answer: a `404` for an id not in
 * `data.launching` means the session does not exist, so `clear` disarms `chatId`; a `404` for a launch whose transcript is not on disk yet, and any
 * other failure, is `keep`, and the next payload retries. `named` says the server itself gave this id out a moment ago ({@link NAMED_CHAT_MS}): its
 * transcript may not be written yet, and no launch of this server's lists a session the desktop app started, so that `404` is `keep` too.
 */
export type ChatRowAction = 'none' | 'fetch' | 'keep' | 'clear';

/** How long an id the server gave out is waited for. Past it the session is taken for one that never began. */
export const NAMED_CHAT_MS = 2 * 60_000;

export function chatRowAction(input: {
  chatId: string | null;
  data: Pick<SessionsResponse, 'sessions' | 'launching'> | null;
  fetchedId: string | null;
  fresh: boolean;
  status?: number | 'error';
  named?: boolean;
}): ChatRowAction {
  const { chatId, data, fetchedId, fresh, status, named } = input;
  if (status !== undefined) {
    if (status !== 404) return 'keep';
    if (named) return 'keep';
    return (data?.launching ?? []).some(l => l.sessionId === chatId) ? 'keep' : 'clear';
  }
  if (!chatId || !data || !fresh) return 'none';
  if (data.sessions.some(s => s.id === chatId)) return 'none';
  return fetchedId === chatId ? 'none' : 'fetch';
}

/**
 * The drawer's session: the live poll row when the poll carries `chatId`, so status and context keep updating, else the fetched (or last live) row when it is for
 * `chatId` — kept live by its own re-fetch (`liveFallbackId`, `useLiveSessionRow`) — else none. A fetched row is never shown under another id.
 */
export function chatDrawerSession(
  chatId: string | null,
  data: Pick<SessionsResponse, 'sessions'> | null,
  fetched: Session | null
): Session | null {
  if (!chatId || !data) return null;
  return data.sessions.find(s => s.id === chatId) ?? (fetched?.id === chatId ? fetched : null);
}

/**
 * The id whose fetched row the Sessions drawer is showing, so `useLiveSessionRow` re-fetches it: `chatId` when the poll lacks it and the fetched row is
 * for it — exactly when `chatDrawerSession` falls back to that row — else null, and nothing polls.
 */
export function liveFallbackId(
  chatId: string | null,
  data: Pick<SessionsResponse, 'sessions'> | null,
  fetched: Session | null
): string | null {
  if (!chatId || !data || fetched?.id !== chatId) return null;
  return data.sessions.some(s => s.id === chatId) ? null : chatId;
}

/**
 * A re-fetched `GET /api/sessions/:id/row` answer for a drawer no sessions poll feeds — the one Routines opens, and Sessions' fallback row: applied only when it is a row for `openId`
 * and the drawer still shows `openId`, so a late answer never swaps the session under it. A failed or malformed tick keeps the last row.
 */
export function nextSessionRow(prev: Session | null, openId: string, ok: boolean, body: unknown): Session | null {
  if (!ok || prev?.id !== openId || body === null || typeof body !== 'object' || (body as Partial<Session>).id !== openId) return prev;
  return body as Session;
}

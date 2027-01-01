import { useCallback, useEffect, useRef, useState } from 'react';

import { useSettings } from './useSettings';
import { createChatPaging, trimDue } from '../lib/chatPaging';
import { pollFetch } from '../lib/pollSeq';
import { chatQuery } from '../lib/settings';
import { documentVisibility, startVisiblePoll } from '../lib/visiblePoll';
import type { ChatMessage, SessionChat } from '../../../shared/types';

export interface ChatState {
  /** Oldest-first, growing at the bottom (live tail) and top (load older). */
  messages: ChatMessage[];
  /** History exists above `messages[0]`. */
  hasMore: boolean;
  /** First page hasn't landed yet. */
  loading: boolean;
  loadingOlder: boolean;
  error: boolean;
  /** {@link SessionChat.links} of every page loaded, merged. */
  links: Readonly<Record<string, string>>;
  /** Resolves true when a page was prepended, false when nothing was asked or the page was dropped. */
  loadOlder: () => Promise<boolean>;
}

/**
 * Fetch `/api/sessions/:id/chat` — the newest page once, then only the bytes
 * appended since, every 3s. Paging is by byte offset (see `lib/chat.ts`):
 * `cursor` walks forward for the tail, `headOffset` backwards for older pages.
 * Both live in `createChatPaging`, outside React state, so the poll always sees
 * the latest without re-arming. Ticks stop while the tab is hidden (`lib/visiblePoll.ts`), and an append that would pass `CHAT_KEEP_MAX` while
 * `followingTail()` says the reader is at the tail re-tails instead (`trimDue`).
 */
export function useSessionChat(id: string, opts: { followingTail?: () => boolean } = {}): ChatState {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState(false);
  const [links, setLinks] = useState<Readonly<Record<string, string>>>({});

  /** Byte offsets plus the one-poll-at-a-time and per-tail epoch rules — see `lib/chatPaging.ts`. */
  const [paging] = useState(createChatPaging);
  const { settings: { refreshMs, chatFullText } } = useSettings();
  // A ref, so a new getter each render does not restart the poll.
  const followingTail = useRef(opts.followingTail);
  followingTail.current = opts.followingTail;
  /** `messages.length` as the last state update left it, readable from the poll without a stale closure. */
  const count = useRef(0);

  /** `cursor` is the paging param; `chatQuery` bolts the truncation flag on. */
  const get = useCallback(async (cursor: string): Promise<SessionChat | null> => {
    try {
      const query = chatQuery({ chatFullText }, cursor);
      const res = await pollFetch(`/api/sessions/${encodeURIComponent(id)}/chat${query}`);
      if (!res.ok) return null; // a JSON error body parses fine but is no page
      return (await res.json()) as SessionChat;
    } catch {
      return null; // keep the last snapshot; the next tick retries
    }
  }, [id, chatFullText]);

  /** A re-tail replaces the messages but not the map: an id once resolved stays true. */
  const keepLinks = useCallback((page: SessionChat) => {
    if (page.links) setLinks(cur => ({ ...cur, ...page.links }));
  }, []);

  useEffect(() => {
    let live = true;
    count.current = 0;
    setMessages([]);
    setHasMore(false);
    setLoading(true);
    setError(false);
    setLinks({});

    async function tail(): Promise<void> {
      const epoch = paging.retail();
      // Every re-tail — a reset poll's too — strands a "load older" in flight as stale, and only this can clear its spinner.
      setLoadingOlder(false);
      const page = await get('');
      if (!live) return;
      const end = paging.endTail(epoch, page);
      if (end === 'stale') return;
      setLoading(false);
      if (end === 'failed') {
        setError(true);
        return;
      }
      count.current = page!.messages.length;
      keepLinks(page!);
      setMessages(page!.messages);
      setHasMore(page!.hasMore);
      setError(false);
    }

    async function poll(): Promise<void> {
      const ticket = paging.beginPoll();
      if (!ticket) return;
      const page = await get('after=' + ticket.after);
      if (!live) return;
      const next = paging.endPoll(ticket, page);
      // Transcript truncated/rotated — our cursor means nothing now.
      if (next === 'reset') void tail();
      else if (next === 'append' && page!.messages.length) {
        // Over the cap at the tail: the newest page replaces the array instead. `tail` leaves `loading` alone, so the old list stays up until it lands.
        if (trimDue(count.current + page!.messages.length, followingTail.current?.() ?? false)) void tail();
        else {
          count.current += page!.messages.length;
          keepLinks(page!);
          setMessages(cur => cur.concat(page!.messages));
        }
      }
    }

    void tail();
    // A retry leaves `loading` alone, so the error text stays up until one lands, with no flash of "Loading chat…".
    const stop = startVisiblePoll({
      ...documentVisibility(), poll: () => void (paging.retryDue() ? tail() : poll()), intervalMs: refreshMs, pollOnStart: false
    });
    return () => {
      live = false;
      stop();
    };
    // Retuning the rate — or flipping the truncation toggle, which re-keys
    // `get` — re-tails the drawer. Harmless, and it's what you want after
    // toggling: the page has to be refetched to gain the text the server cut.
  }, [get, refreshMs, paging, keepLinks]);

  const loadOlder = useCallback(async (): Promise<boolean> => {
    const ticket = paging.beginOlder();
    if (!ticket) return false;
    setLoadingOlder(true);
    const page = await get('before=' + ticket.before);
    const next = paging.endOlder(ticket, page);
    // A stale page belongs to a transcript this drawer has re-tailed away from; its spinner was already cleared by the re-tail.
    if (next === 'stale') return false;
    setLoadingOlder(false);
    if (next !== 'prepend') return false;
    setHasMore(page!.hasMore);
    if (!page!.messages.length) return false;
    count.current += page!.messages.length;
    keepLinks(page!);
    setMessages(cur => page!.messages.concat(cur));
    return true;
  }, [get, paging, keepLinks]);

  return { messages, hasMore, loading, loadingOlder, error, links, loadOlder };
}

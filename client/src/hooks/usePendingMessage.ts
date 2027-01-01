import { useCallback, useEffect, useState } from 'react';

import { usePendingReply } from './usePendingReply';
import type { MessageAnswerRequest, PendingMessage } from '../../../shared/types';

/**
 * idle       — nothing sent for the current window
 * submitting — a POST is in flight
 * sent       — accepted; the model is continuing with the follow-up
 * gone       — the window closed without us: expired, released (you came back
 *              to the keyboard), or another tab got there first
 */
export type MessagePhase = 'idle' | 'submitting' | 'sent' | 'gone';

export interface PendingMessageState {
  pending: PendingMessage | null;
  /** The server has said whether a window is open. Until then a null `pending` means only that nothing is known. */
  answered: boolean;
  /**
   * When the window opened (`askedAt`) that a follow-up from here went to, from the moment it is sent; null when none went out or the last was not taken.
   * It outlives `pending`, so what the session wrote before that moment is known to be answered while the transcript does not show the reply yet.
   */
  repliedTo: string | null;
  phase: MessagePhase;
  /** Set when the server refused the token — the panel prompts for one. */
  needsToken: boolean;
  /** Set when the server says this network is read-only: no token can help, so the panel says so instead of prompting. */
  readOnly: boolean;
  /** Why the last send or dismiss failed when it was no token or read-only refusal; null when none. */
  refused: string | null;
  /** Continue the model with this follow-up. Text is required — see messages.ts. `onAccepted` runs once the server took it. */
  send: (text: string, onAccepted?: () => void) => Promise<void>;
  /** Release the hold: the session stops now instead of sitting out the window. */
  dismiss: () => Promise<void>;
  setToken: (t: string) => void;
}

/**
 * Poll `/api/sessions/:id/message` while the drawer is open and post a
 * follow-up back. Same shape as {@link usePendingPlan}; the window carries no
 * content of its own (the turn's last message is already in the transcript
 * above), so the panel is purely a composer.
 */
export function usePendingMessage(id: string): PendingMessageState {
  const reply = usePendingReply({
    id, pollPath: 'message', answerPath: 'message-answer', idOf: m => m.messageId, sentPhase: 'sent'
  });
  const { send: post, dismiss: drop } = reply;

  const [repliedTo, setRepliedTo] = useState<string | null>(null);
  useEffect(() => setRepliedTo(null), [id]);

  const send = useCallback(async (text: string, onAccepted?: () => void) => {
    // Set where the body is built, which happens only for a send that really starts. Not once it is accepted: a poll can see the window gone before that.
    let window: string | null = null;
    let taken = false;
    await post((m): MessageAnswerRequest => {
      window = m.askedAt;
      setRepliedTo(window);
      return { messageId: m.messageId, text };
    }, { text, onAccepted: () => { taken = true; onAccepted?.(); } });
    if (window !== null && !taken) setRepliedTo(cur => (cur === window ? null : cur));
  }, [post]);

  const dismiss = useCallback(() => drop((m): MessageAnswerRequest => ({ messageId: m.messageId, dismiss: true })), [drop]);

  const { pending, answered, phase, needsToken, readOnly, refused, setToken } = reply;
  return { pending, answered, repliedTo, phase, needsToken, readOnly, refused, send, dismiss, setToken };
}

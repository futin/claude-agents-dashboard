/**
 * composer.ts — the chat drawer composers' keyboard, shaped after the Desktop app's: Enter sends, Shift+Enter breaks the line, and Tab in an empty box
 * takes the suggested reply. Pure — `test/chat/composer.test.ts`.
 *
 * The suggestion is the session's own: the first next-step button of its last `wrap_up` call (`suggestion` on that tool line, `server/lib/chat.ts`).
 * Only Desktop sessions call wrap_up, so a `claude -p` session has one only through the server's text sources (`ChatMessage.suggestions`, picked by the
 * `suggestionSource` setting).
 */

import type { ChatMessage, SuggestionSource, WrapUpNextStep } from '../../../shared/types';

/**
 * A phone or tablet: a finger for the primary pointer — the same test styles.css's `@media (pointer:coarse)` makes. Its soft keyboard has no
 * Shift+Enter, so there Enter keeps breaking the line and the send button sends. A touchscreen laptop still reports a fine primary pointer, so it gets
 * the desktop keys.
 */
export const TOUCH_QUERY = '(pointer: coarse)';

/**
 * The suggestion of the turn the session is waiting on, or null. The walk stops at the first user message from the end: anything past it belongs to a turn
 * that was already answered. A wrap_up suggestion wins in every mode, `off` included — the setting governs only the two text sources. Otherwise only the
 * newest assistant message with text counts: an offer the model then worked past is not the closing one.
 */
export function latestSuggestion(messages: ChatMessage[], source: SuggestionSource): string | null {
  let text: string | null | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user') return text ?? null;
    for (let j = m.tools.length - 1; j >= 0; j--) {
      const s = m.tools[j].suggestion;
      if (s) return s;
    }
    if (text === undefined && m.text) text = source === 'off' ? null : m.suggestions?.[source] ?? null;
  }
  return text ?? null;
}

/**
 * The next-step box of the turn the session is waiting on — a Desktop wrap_up's question and reply buttons — or null. Same walk as `latestSuggestion`:
 * it stops at the first user message from the end, and the newest wrap_up carrying one wins.
 */
export function latestNextStep(messages: ChatMessage[]): WrapUpNextStep | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user') return null;
    for (let j = m.tools.length - 1; j >= 0; j--) {
      const s = m.tools[j].nextStep;
      if (s) return s;
    }
  }
  return null;
}

/**
 * Whether the newest next-step box was written before the reply window that opened at `repliedTo`, and so is answered by the follow-up that window took,
 * which the transcript may not show yet. A later turn's box is newer than the window. Both times are the server's own.
 */
export function answeredBox(messages: ChatMessage[], repliedTo: string | null): boolean {
  if (repliedTo === null) return false;
  const box = messages.filter(m => m.tools.some(t => t.nextStep)).at(-1);
  return Date.parse(box?.ts ?? '') <= Date.parse(repliedTo);
}

/**
 * The suggestion the panel actually shows, or null: what Tab and the chip may offer. A choice list replaces both the placeholder and the chip, so behind
 * one only a recommended first choice still says what Tab inserts; with none recommended (the box's first button is an app action) the suggestion is a text
 * source's, and nothing on screen names it.
 */
export function visibleSuggestion(suggestion: string | null, nextStep: WrapUpNextStep | null): string | null {
  return nextStep && nextStep.choices.length > 0 && !nextStep.recommended ? null : suggestion;
}

/** Settings › Shared › Reply suggestion: what each choice does, as the picked mock words it. */
export const SUGGESTION_SOURCE_HINT =
  "What Tab offers when a session ends on a question. Echo reads the question and works on every transcript at once. Marker asks the model to write its own reply and applies to sessions launched or resumed after the switch. Off offers nothing; a Desktop session's own suggestion still shows.";

/** The parts of a keydown the decision reads — a React or a DOM event both fit. */
export interface ComposerKeyEvent {
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  /** An IME is mid-composition: its Enter commits the candidate, it must never send. */
  isComposing: boolean;
}

export type ComposerKey = 'send' | 'accept' | null;

/**
 * What a keydown in a composer does. `send` and `accept` mean the caller prevents the default; null leaves the browser's own behaviour — a newline, a
 * focus move. `send` is the intent only: whether there is text to send is the caller's guard, the same one its send button has.
 */
export function composerKey(
  e: ComposerKeyEvent,
  ctx: { touch: boolean; empty: boolean; suggestion: string | null }
): ComposerKey {
  if (e.isComposing) return null;
  if (e.key === 'Enter') return e.shiftKey || e.altKey || ctx.touch ? null : 'send';
  if (e.key === 'Tab') {
    if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return null;
    return ctx.empty && ctx.suggestion ? 'accept' : null;
  }
  return null;
}

/** Whether a keydown is mid-IME-composition. `keyCode` 229 is Safari's IME keydown, which leaves `isComposing` false. */
export function imeComposing(isComposing: boolean, keyCode: number): boolean {
  return isComposing || keyCode === 229;
}

export type ComposerKeyAction = 'send' | 'accept' | 'swallow' | null;

/**
 * What the caller does with a classified key. null leaves the key to the browser; anything else is `preventDefault`ed first. `send` is acted on only
 * when `canSend` — the send button's own guard — and `accept` only with a suggestion; otherwise the key is swallowed, so Enter while the send button is
 * disabled inserts no newline.
 */
export function composerKeyAction(k: ComposerKey, opts: { suggestion: string | null; canSend: boolean }): ComposerKeyAction {
  if (!k) return null;
  if (k === 'accept') return opts.suggestion ? 'accept' : 'swallow';
  return opts.canSend ? 'send' : 'swallow';
}

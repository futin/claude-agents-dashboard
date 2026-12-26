import type { KeyboardEvent } from 'react';

import { TOUCH_QUERY, composerKey, composerKeyAction, imeComposing } from '../lib/composer';
import type { WrapUpNextStep } from '../../../shared/types';

/**
 * The keydown handler both chat drawer composers share (`MessagePanel`, `ResumePanel`): Enter sends through `onSend` when `canSend` — the same guard as
 * the send button — and Tab in an empty box takes `suggestion`. Event plumbing only: the rules are `composerKey` and `composerKeyAction`.
 */
export function composerKeyDown({ text, suggestion, canSend, onSend, onAccept }: {
  text: string;
  suggestion: string | null;
  canSend: boolean;
  onSend(): void;
  onAccept(text: string): void;
}) {
  return (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const k = composerKey(
      {
        key: e.key, shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey,
        isComposing: imeComposing(e.nativeEvent.isComposing, e.keyCode)
      },
      { touch: window.matchMedia(TOUCH_QUERY).matches, empty: text === '', suggestion }
    );
    const action = composerKeyAction(k, { suggestion, canSend });
    if (!action) return;
    e.preventDefault();
    if (action === 'accept' && suggestion) onAccept(suggestion);
    else if (action === 'send') onSend();
  };
}

/**
 * The suggested reply under an empty composer — the tap target a phone needs, since its keyboard has no Tab. The `kbd` hint hides on touch (styles.css).
 */
export function SuggestionChip({ suggestion, disabled, onAccept }: {
  suggestion: string;
  disabled?: boolean;
  onAccept(text: string): void;
}) {
  return (
    <button type="button" className="qp-suggest" disabled={disabled} onClick={() => onAccept(suggestion)}>
      <kbd>Tab</kbd>
      <span className="qp-suggest-text">{suggestion}</span>
    </button>
  );
}

/** The composer's placeholder while a next-step box shows: the composer is the custom-reply route, and this says so. */
export const OWN_REPLY_PLACEHOLDER = 'Or write your own reply';

/**
 * A Desktop session's next-step box above the composer (#794), drawn with `QuestionPanel`'s classes: its question, then one row per reply button, the
 * first marked Recommended when the box recommends it. A tap puts that reply in the composer to send or edit — the composer is the custom-reply route, so there is no Other row. A row
 * reads picked while the composer holds exactly its reply. A tap over text that is no row's reply hands it to `onAside` first: the pick replaces it, and
 * typed text is never erased (#889).
 */
export function NextStepChoices({ nextStep, text, disabled, onPick, onAside }: {
  nextStep: WrapUpNextStep;
  text: string;
  disabled?: boolean;
  onPick(reply: string): void;
  onAside(text: string): void;
}) {
  const typed = text.trim() !== '' && !nextStep.choices.some(c => c.reply === text);
  const pick = (reply: string) => {
    if (typed) onAside(text);
    onPick(reply);
  };
  return (
    <div className="qp-q">
      {nextStep.ask && <div className="qp-qtext">{nextStep.ask}</div>}
      {nextStep.choices.length > 0 && (
        <div className="qp-opts">
          {nextStep.choices.map((c, i) => {
            const on = text === c.reply;
            return (
              <button
                key={`${i}:${c.label}`}
                type="button"
                className={`qp-opt${on ? ' on' : ''}`}
                aria-pressed={on}
                disabled={disabled}
                onClick={() => pick(c.reply)}
              >
                <span className="qp-t">
                  <span className="qp-label">
                    {c.label}
                    {i === 0 && nextStep.recommended && <> <span className="qp-chip">Recommended</span></>}
                  </span>
                  {c.reply !== c.label && <span className="qp-desc">{c.reply}</span>}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

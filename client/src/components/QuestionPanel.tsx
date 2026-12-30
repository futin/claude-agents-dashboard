import { useEffect, useMemo, useRef, useState } from 'react';

import TokenPrompt from './TokenPrompt';
import { MinimisedPanel, PanelHead } from './PanelChrome';
import UnsentNote from './UnsentNote';
import { collapsedSummary } from '../lib/panelCollapse';
import { dropSent, keepUnsent, type UnsentText } from '../lib/pendingReply';
import { QUESTION_OTHER_CAP } from '../lib/textCaps';
import { READ_ONLY_TEXT } from '../lib/writeRefusal';
import type { PendingQuestion, QuestionAnswer } from '../../../shared/types';
import type { PendingQuestionState, QuestionPhase } from '../hooks/usePendingQuestion';

/** Sentinel for the free-text choice the terminal dialog always offers. */
export const OTHER = '\0other';

type Draft = Record<number, { picked: string[]; other: string }>;

function emptyDraft(pending: PendingQuestion): Draft {
  const draft: Draft = {};
  pending.questions.forEach((_, i) => { draft[i] = { picked: [], other: '' }; });
  return draft;
}

/** The value a question contributes, or [] when it isn't answered yet. */
function selectedFor(entry: { picked: string[]; other: string }): string[] {
  const other = entry.other.trim();
  return entry.picked.flatMap(p => (p === OTHER ? (other ? [other] : []) : [p]));
}

/** The typed answers `draft` would send: each picked "Other" with text in it, a blank line between two; '' when there is none. */
function typedAnswers(draft: Draft): string {
  return Object.values(draft).filter(entry => entry.picked.includes(OTHER) && entry.other.trim() !== '').map(entry => entry.other).join('\n\n');
}

/**
 * Whether the panel holds typed text that closing the drawer would lose: some question's "Other" box is non-blank, while Other is picked, while the
 * composer still shows. Picked options alone do not count — the Plan and Message panels count typed text too, and a pick is one tap to redo. Text kept
 * behind a deselected Other does not count either: its box is unmounted and `selectedFor` would not send it. `'submitting'` counts, because a failed
 * send leaves the text in the box.
 */
export function questionDraftHeld(pending: PendingQuestion | null, phase: QuestionPhase, draft: Draft): boolean {
  if (!pending || phase === 'gone' || phase === 'submitted') return false;
  return typedAnswers(draft) !== '';
}

/**
 * The one mark an option row carries, in its right margin — and which one it is
 * says how the question gets answered: a pick-one question shows the keyboard
 * number its terminal dialog answers to, a pick-any question a box that is
 * empty until picked and ink-filled when it is. Never both, and never a second
 * box on the left: one row, one mark (`.claude/DESIGN.md` §8.6).
 *
 * The box carries no state of its own — `.on` on the row (or on the `Other`
 * block) is what fills it, so a row and its mark can never disagree.
 */
function OptionMark({ multiSelect, index }: { multiSelect: boolean; index: number }) {
  return multiSelect
    ? <span className="qp-check" aria-hidden="true">✓</span>
    : <span className="qp-key" aria-hidden="true">{index + 1}</span>;
}

/**
 * The action bar for a question a session is waiting on: tap an option (or tick
 * several, for multiSelect), optionally type your own answer, and send it into
 * the live session. "Answer in the terminal" releases the hook instead, so the
 * normal dialog appears there within a second.
 *
 * Drawn as the terminal's own AskUserQuestion dialog: the question as the
 * heading, then one full-width row per option — a 15/500 label over a 13px
 * description — with `Other` carrying its free-text field inside the same
 * block, and the two actions right-aligned beneath. Rows rather than the chip
 * wrap this used to be, because that is the layout the reader already answers
 * at the keyboard; a phone gets a full-width target for free.
 *
 * Fed entirely by the pending store (structured options from the hook's stdin) —
 * never by re-parsing the transcript markdown the drawer already renders.
 *
 * A tap never sends: a phone would send by accident. The accepted answer never shows as a chat message, since the server drops `tool_result` blocks
 * (`server/lib/chat.ts`), so the sent banner stands in until the model's next turn arrives.
 */
export default function QuestionPanel({ state, onDraft }: {
  state: PendingQuestionState;
  /** Reports whether a typed "Other" answer would be lost, so the chat drawer's stray exits (Escape, scrim, Back) leave it open (#519). */
  onDraft?: (held: boolean) => void;
}) {
  const { pending, phase, sentLabels, needsToken, readOnly, refused, submit, dismiss, setToken } = state;
  const [draft, setDraft] = useState<Draft>({});
  /** Other answers typed for a question that went away before they were sent. */
  const [unsent, setUnsent] = useState<readonly UnsentText[]>([]);
  const [minimised, setMinimised] = useState(false);

  // A new question (or a fresh drawer) starts from a clean slate — expanded
  // included, so a fresh ask is never hidden behind a stub you left collapsed.
  const questionId = pending?.questionId ?? null;
  useEffect(() => { setMinimised(false); }, [questionId]);

  // Text left when its question goes away moves to the note. An accepted send has already emptied the boxes.
  const gone = phase === 'gone';
  const typedFor = useRef(questionId);
  useEffect(() => {
    const from = typedFor.current;
    typedFor.current = questionId;
    setUnsent(cur => keepUnsent(cur, from, typedAnswers(draft)));
    setDraft(pending ? emptyDraft(pending) : {});
  }, [questionId, gone]); // eslint-disable-line react-hooks/exhaustive-deps

  const answers = useMemo<QuestionAnswer[]>(() => {
    if (!pending) return [];
    return pending.questions.map((_, i) => ({
      index: i,
      selected: selectedFor(draft[i] ?? { picked: [], other: '' })
    }));
  }, [pending, draft]);

  // Above the early returns below, or the hook order changes between renders.
  const held = questionDraftHeld(pending, phase, draft) || unsent.length > 0;
  useEffect(() => { onDraft?.(held); return () => onDraft?.(false); }, [held, onDraft]);

  const send = () => void submit(answers, () => {
    setDraft(cur => (cur === draft ? {} : cur));
    setUnsent(cur => dropSent(cur, questionId, typedAnswers(draft)));
  });
  const note = unsent.length > 0 && <UnsentNote texts={unsent.map(u => u.text)} onDiscard={() => setUnsent([])} />;

  if (gone) {
    return (
      <>
        {note}
        <div className="qpanel gone">
          <span className="qp-note">That question was answered in the terminal, or it expired.</span>
        </div>
      </>
    );
  }

  // Checked before `pending`: the poll can take up to 3s to notice the question
  // is gone, and until then the options must not be re-offered (a second send
  // would just 404).
  if (phase === 'submitted') {
    return (
      <>
        {note}
        <div className="qpanel sent">
          <span className="qp-note">
            ✓ Answered{sentLabels.length ? ` — ${sentLabels.join(' · ')}` : ''} · sent to the session
          </span>
        </div>
      </>
    );
  }

  if (!pending) return <>{note}</>;

  if (minimised) {
    return (
      <>
        {note}
        <MinimisedPanel
          badge="waiting on you"
          summary={collapsedSummary({ kind: 'question', questions: pending.questions.length })}
          onExpand={() => setMinimised(false)}
        />
      </>
    );
  }

  const busy = phase === 'submitting';
  const complete = answers.every(a => a.selected.length > 0);

  function toggle(index: number, value: string, multi: boolean): void {
    setDraft(cur => {
      const entry = cur[index] ?? { picked: [], other: '' };
      const has = entry.picked.includes(value);
      const picked = multi
        ? (has ? entry.picked.filter(p => p !== value) : entry.picked.concat(value))
        : (has ? [] : [value]);
      return { ...cur, [index]: { ...entry, picked } };
    });
  }

  function setOther(index: number, other: string): void {
    setDraft(cur => ({ ...cur, [index]: { ...(cur[index] ?? { picked: [], other: '' }), other } }));
  }

  const panel = (
    <div className="qpanel ask">
      <PanelHead
        badge="waiting on you"
        hint={pending.headless ? 'answer here' : 'answer here, or in the terminal'}
        onMinimise={() => setMinimised(true)}
      />

      {pending.questions.map((q, i) => {
        const entry = draft[i] ?? { picked: [], other: '' };
        const otherOpen = entry.picked.includes(OTHER);
        return (
          <div className="qp-q" key={i}>
            <div className="qp-qtext">
              {q.header && <span className="qp-chip">{q.header}</span>}
              {q.question}
              {q.multiSelect && <span className="qp-multi">pick any</span>}
            </div>
            <div className="qp-opts">
              {q.options.map((o, n) => (
                <button
                  key={o.label}
                  type="button"
                  className={`qp-opt${entry.picked.includes(o.label) ? ' on' : ''}`}
                  aria-pressed={entry.picked.includes(o.label)}
                  disabled={busy}
                  onClick={() => toggle(i, o.label, q.multiSelect)}
                >
                  <span className="qp-t">
                    <span className="qp-label">{o.label}</span>
                    {o.description && <span className="qp-desc">{o.description}</span>}
                  </span>
                  <OptionMark multiSelect={q.multiSelect} index={n} />
                </button>
              ))}
              {/* `Other` and its field are ONE block, the way the dialog draws
                  them, and the block wears the picked state — so it reads
                  identically to any other picked row rather than as a row with
                  a stray input hanging off the bottom of the list. */}
              <div className={`qp-otherbox${otherOpen ? ' on' : ''}`}>
                <button
                  type="button"
                  className="qp-opt other"
                  aria-pressed={otherOpen}
                  disabled={busy}
                  onClick={() => toggle(i, OTHER, q.multiSelect)}
                >
                  <span className="qp-t">
                    <span className="qp-label">Other</span>
                  </span>
                  <OptionMark multiSelect={q.multiSelect} index={q.options.length} />
                </button>
                {otherOpen && (
                  <input
                    className="qp-other"
                    type="text"
                    maxLength={QUESTION_OTHER_CAP}
                    autoFocus
                    placeholder="Type your own answer here"
                    value={entry.other}
                    disabled={busy}
                    onChange={e => setOther(i, e.target.value)}
                  />
                )}
              </div>
            </div>
          </div>
        );
      })}

      {readOnly && <div className="qp-token"><span className="qp-note">{READ_ONLY_TEXT}</span></div>}
      {refused && <div className="qp-token"><span className="qp-note qp-refused">{refused}</span></div>}
      {needsToken && <TokenPrompt onSave={setToken} />}

      {/* the dialog's footer: the hand-off first, then the send as the only ink
          button, hard right — and disabled until every question is answered */}
      <div className="qp-actions right">
        <button type="button" className="qp-term" disabled={busy} onClick={() => void dismiss()}>
          {pending.headless ? 'skip question' : 'answer in the terminal'}
        </button>
        <button type="button" className="qp-send" disabled={busy || !complete} onClick={send}>
          {busy ? 'sending…' : 'send answer'}
        </button>
      </div>
    </div>
  );
  return <>{note}{panel}</>;
}

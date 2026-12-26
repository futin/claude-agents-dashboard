import { useEffect, useId, useMemo, useRef, useState } from 'react';

import TokenPrompt from './TokenPrompt';
import { Markdown } from './Markdown';
import { parseInline, type Inline } from '../lib/markdown';
import { MinimisedPanel, PanelHead } from './PanelChrome';
import { collapsedSummary } from '../lib/panelCollapse';
import { dropSent, keepUnsent, replyDraftHeld, type UnsentText } from '../lib/pendingReply';
import { PLAN_FEEDBACK_CAP, PLAN_TEXT_CAP } from '../lib/textCaps';
import { READ_ONLY_TEXT } from '../lib/writeRefusal';
import type { PendingPlanState } from '../hooks/usePendingPlan';
import { fenceScan } from '../../../shared/markdown-fence';
import Chevron from './Chevron';
import UnsentNote from './UnsentNote';

/** Same shape `lib/markdown.ts` accepts for an ATX heading, so the two agree. */
const HEADING_RE = /^(#{1,6})\s+(.*)$/;

/** The words of an inline tree, with its markup spent rather than printed. */
function inlineText(nodes: Inline[]): string {
  return nodes.map(n => (n.t === 'text' || n.t === 'code' ? n.v : inlineText(n.kids))).join('');
}

/**
 * The header prints the title as plain text, so a heading carrying inline
 * markdown would show its own syntax: `## Redesign the **board**` reading as
 * `Redesign the **board**`. Take the words and spend the marks.
 *
 * Derived from **`parseInline` itself**, not from a second set of patterns
 * here: the title then says exactly what the body renders, by construction,
 * and the two cannot drift. That matters most where `markdown.ts` deliberately
 * does NOT render something — `__init__` and `snake_case` keep their
 * underscores, `2 * 3 * 4` its asterisks — because a hand-rolled strip would
 * quietly make the title say less than the heading did.
 */
function plainTitle(text: string): string {
  const plain = inlineText(parseInline(text)).trim();
  // Markers with nothing between them (`****`) parse as literal text, since
  // there is no run to emphasise. A heading made of nothing else has no words
  // to show, so it is not a title — the same rule as a bare `#`.
  return plain.replace(/[*_`~]/g, '').trim() === '' ? '' : plain;
}

/**
 * The plan's title is the plan's **own first heading**, and the body is the
 * plan with that heading taken out — never a second label typed here, which
 * would drift from it, and never the heading printed twice.
 *
 * Falls back to a generic kicker only for a plan that has no heading at all;
 * there is nothing to drift from in that case.
 */
export function splitPlan(md: string): { title: string; body: string } {
  const lines = md.split('\n');
  const scan = fenceScan();
  for (let i = 0; i < lines.length; i++) {
    if (scan(lines[i]) !== 'text') continue;
    const h = HEADING_RE.exec(lines[i]);
    const title = h ? plainTitle(h[2]) : '';
    // A heading that is nothing but markup (`## ****`) has no words to show, so
    // it is not a title — same rule as a bare `#`.
    if (!title) continue;
    const rest = lines.slice(0, i).concat(lines.slice(i + 1)).join('\n');
    return { title, body: rest.replace(/^\n+/, '') };
  }
  return { title: 'proposed plan', body: md };
}

/**
 * The action bar for a plan a session is waiting on. Type what to change and
 * send it back; the model revises and proposes again. "Decide on the card"
 * releases the hook instead, so the plan card appears in the terminal within a
 * second.
 *
 * ⚠️ No approve button, and unlike `PermissionBanner` this is not a policy
 * choice we made: the CLI drops a hook `allow` for tools that declare
 * `requiresUserInteraction()`, and `ExitPlanMode` is one — its card *is* the
 * approval surface. An approve button here would be a lie.
 *
 * ⚠️ And no `show plan` button either. It was shaped like an option row, so it
 * read as an answer — and once the panel floats over the transcript it hid the
 * only copy of the plan the reader could reach. The plan is the panel's
 * subject, so it is a titled block that always shows its opening lines, clipped
 * under a fade, and the whole clipped box is the control that opens it
 * (`.claude/DESIGN.md` §8.6). Expanded it takes no cap of its own: the panel
 * grows with it up to the top of the transcript area, and the panel — not the
 * plan — is what scrolls from there.
 *
 * Fed by the plan store (the markdown from the hook's stdin), so it works even
 * before the `tool_use` record reaches the transcript the drawer renders.
 */
export default function PlanPanel({ state, onDraft }: {
  state: PendingPlanState;
  /** Told whether this panel holds unsent text, and `false` on unmount: ChatDrawer's stray exits stay shut while it does. */
  onDraft?: (held: boolean) => void;
}) {
  const { pending, phase, needsToken, readOnly, refused, reject, dismiss, setToken } = state;
  const [feedback, setFeedback] = useState('');
  /** Feedback typed for a plan that went away before it was sent. */
  const [unsent, setUnsent] = useState<readonly UnsentText[]>([]);
  const [open, setOpen] = useState(false);
  const [minimised, setMinimised] = useState(false);
  const draft = replyDraftHeld(pending, phase, feedback) || unsent.length > 0;
  useEffect(() => { onDraft?.(draft); return () => onDraft?.(false); }, [draft, onDraft]);
  const planBoxId = useId();
  const { title, body } = useMemo(() => splitPlan(pending?.plan ?? ''), [pending?.plan]);

  // A revised plan (or a fresh drawer) starts from a clean slate — expanded
  // included, so a re-proposed plan is never hidden behind an old stub.
  const planId = pending?.planId ?? null;
  useEffect(() => {
    setOpen(false);
    setMinimised(false);
  }, [planId]);

  // Text left when its plan goes away moves to the note. An accepted send has already emptied the box.
  const gone = phase === 'gone';
  const typedFor = useRef(planId);
  useEffect(() => {
    const from = typedFor.current;
    typedFor.current = planId;
    setUnsent(cur => keepUnsent(cur, from, feedback));
    setFeedback('');
  }, [planId, gone]); // eslint-disable-line react-hooks/exhaustive-deps

  const send = () => void reject(feedback, () => {
    // The answer can come in once the next plan is on screen, and that plan's box may hold the same words.
    if (typedFor.current === planId) setFeedback(cur => (cur === feedback ? '' : cur));
    setUnsent(cur => dropSent(cur, planId, feedback));
  });
  const note = unsent.length > 0 && <UnsentNote texts={unsent.map(u => u.text)} onDiscard={() => setUnsent([])} />;

  if (gone) {
    return (
      <>
        {note}
        <div className="qpanel gone">
          <span className="qp-note">That plan was decided in the terminal, or it expired.</span>
        </div>
      </>
    );
  }

  // Checked before `pending`: the poll can take up to 3s to notice the wait is
  // over, and until then the form must not re-offer a send that would just 404.
  if (phase === 'sent') {
    return (
      <>
        {note}
        <div className="qpanel sent">
          <span className="qp-note">✓ Sent back for revision · the session is re-planning</span>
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
          badge="plan proposed"
          summary={collapsedSummary({ kind: 'plan' })}
          tone="plan"
          onExpand={() => setMinimised(false)}
        />
      </>
    );
  }

  const busy = phase === 'submitting';

  const panel = (
    <div className="qpanel plan">
      <PanelHead
        badge="plan proposed"
        hint="approve on the card · revise from here"
        onMinimise={() => setMinimised(true)}
      />

      <div className="qp-planblock">
        <div className="qp-planhead">
          <span className="qp-kick">plan</span>
          {/* the plan's own first heading — never a second label to drift from it */}
          <span className="qp-plantitle" title={title}>{title}</span>
          <button
            type="button"
            className="qp-fold"
            aria-expanded={open}
            aria-controls={planBoxId}
            onClick={() => setOpen(o => !o)}
          >
            {open ? 'collapse' : pending.truncated ? 'read more' : 'read all'}
            <span className="cv" aria-hidden="true"><Chevron dir={open ? 'up' : 'down'} /></span>
          </button>
        </div>
        {/* A div rather than a <button>: a plan's markdown carries links, and an
            <a> inside a <button> is both invalid and unreachable. The click
            guards let a link, and a drag-select inside an open plan, win over
            the fold — collapsing the thing you were mid-sentence in is the one
            way "the whole box is the control" turns hostile. */}
        <div
          id={planBoxId}
          className={`qp-plan${open ? '' : ' clip'}`}
          role="button"
          tabIndex={0}
          aria-expanded={open}
          aria-label={open ? 'Collapse the plan' : pending.truncated ? 'Read the plan' : 'Read the whole plan'}
          onClick={e => {
            if ((e.target as HTMLElement).closest('a')) return;
            if (window.getSelection()?.toString()) return;
            setOpen(o => !o);
          }}
          onKeyDown={e => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            // The same link guard the click handler carries, for the same
            // reason: Enter on a focused link inside the plan must follow the
            // link, not preventDefault it and fold the box under the reader.
            if ((e.target as HTMLElement).closest('a')) return;
            e.preventDefault();
            setOpen(o => !o);
          }}
        >
          <div className="cmsg-text">
            <Markdown text={body} />
          </div>
        </div>
        {pending.truncated && (
          <span className="qp-note">
            {`This plan is cut at ${PLAN_TEXT_CAP.toLocaleString('en-US')} characters. The rest is on the plan card in the terminal.`}
          </span>
        )}
      </div>

      {readOnly && <div className="qp-token"><span className="qp-note">{READ_ONLY_TEXT}</span></div>}
      {refused && <div className="qp-token"><span className="qp-note qp-refused">{refused}</span></div>}
      {needsToken && <TokenPrompt onSave={setToken} />}

      <textarea
        className="qp-feedback"
        maxLength={PLAN_FEEDBACK_CAP}
        rows={3}
        placeholder="What should change? (sent to the model verbatim)"
        value={feedback}
        disabled={busy}
        onChange={e => setFeedback(e.target.value)}
      />

      <div className="qp-actions">
        <button
          type="button"
          className="qp-send"
          disabled={busy || !feedback.trim()}
          onClick={send}
        >
          {busy ? 'sending…' : 'send back for revision'}
        </button>
        <button type="button" className="qp-term" disabled={busy} onClick={() => void dismiss()}>
          decide on the card
        </button>
      </div>
    </div>
  );
  return <>{note}{panel}</>;
}

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import Chevron from './Chevron';
import { Markdown, SessionLinks } from './Markdown';
import { PermissionBanner } from './PermissionBanner';
import QuestionPanel from './QuestionPanel';
import PlanPanel from './PlanPanel';
import MessagePanel from './MessagePanel';
import { ContinueOn } from './ContinueOn';
import { ExpiredNextStep } from './ExpiredNextStep';
import ResumePanel from './ResumePanel';
import TaskPanel from './TaskPanel';
import TakeRow from './TakeRow';
import UnsentNote from './UnsentNote';
import { TasksCard } from './TasksCard';
import { PrCard } from './PrCard';
import { SessionStopControl } from './sessions/SessionStopControl';
import { useContinueOffer } from '../hooks/useContinueOffer';
import { useDictation } from '../hooks/useDictation';
import { useGone } from '../hooks/useGone';
import { useOverlayExit } from '../hooks/useOverlayExit';
import { useSessionChat } from '../hooks/useSessionChat';
import type { SessionOpening } from '../hooks/useSessionOpening';
import { useSessionSpend } from '../hooks/useSessionSpend';
import { usePendingQuestion } from '../hooks/usePendingQuestion';
import { usePendingPlan } from '../hooks/usePendingPlan';
import { usePullRequest } from '../hooks/usePullRequest';
import { usePendingMessage } from '../hooks/usePendingMessage';
import { useTaskProposals } from '../hooks/useTaskProposals';
import { useSpawn } from '../hooks/useSpawn';
import { usePersistedState } from '../hooks/usePersistedState';
import { useSettings } from '../hooks/useSettings';
import { useShowComposer } from '../hooks/useShowComposer';
import { CHAT_FILTERS, filterMessages, isChatFilter, type ChatFilter } from '../lib/chatFilter';
import { fmtTok, fmtWindow } from '../lib/format';
import { projectName } from '../lib/projectName';
import { spendCard } from '../lib/sessionSpend';
import {
  goneFolderText, goneNote, handOverNote, handOverState, resumeEligible, stillRunningNote, STILL_RUNNING_DETAIL, STILL_RUNNING_HINT, turnOver
} from '../lib/resume';
import { heldBodyUuid } from '../lib/heldBody';
import { replyDraftHeld } from '../lib/pendingReply';
import { appendTranscript } from '../lib/dictation';
import { MESSAGE_TEXT_CAP } from '../lib/textCaps';
import { answeredBox, latestNextStep, latestSuggestion } from '../lib/composer';
import { formatInterval } from '../lib/settings';
import { folderPill, surfacePill } from '../lib/surface';
import { ctxWarn } from '../lib/contextWarn';
import { isAgentTool } from '../lib/agentTool';
import { copyText } from '../lib/clipboard';
import { doItHereText } from '../lib/taskProposals';
import { followsAfterScroll, scrollAnchor } from '../lib/chatScroll';
import type { ChatMessage, Session, SuggestionSource } from '../../../shared/types';

/** Summary hint for tools whose full body renders as a block (`ChatToolCall.body`). */
const TOOL_HINT: Record<string, string> = {
  ExitPlanMode: 'proposed a plan',
  AskUserQuestion: 'asked a question',
  mcp__ccd_turn__wrap_up: 'suggested next steps'
};

function timeOf(ts: string | null): string {
  if (!ts) return '';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * `folded` names the tool whose body a pinned panel is showing right now (`lib/heldBody.ts`): that body renders closed, summary still clickable, and
 * reopens as history once the hold ends.
 */
function Message({ m, folded }: { m: ChatMessage; folded?: string }) {
  return (
    <div className={`cmsg ${m.role}`}>
      <div className="cmsg-head">
        <span className="cmsg-role">{m.role === 'user' ? 'you' : 'claude'}</span>
        <span className="cmsg-ts">{timeOf(m.ts)}</span>
      </div>
      {m.text && (
        <div className="cmsg-text">
          <Markdown text={m.text} />
          {m.textTruncated && <span className="cmsg-cut">… truncated</span>}
        </div>
      )}
      {m.tools.map((t, i) =>
        t.body ? (
          <details open={t.name !== folded} className="cmsg-plan" key={i}>
            <summary>
              <Chevron className="cmsg-chev" />
              <span className="tool">{t.name}</span>
              {' ' + (TOOL_HINT[t.name] ?? '')}
            </summary>
            <div className="cmsg-text">
              <Markdown text={t.body} />
              {t.bodyTruncated && <span className="cmsg-cut">… truncated</span>}
            </div>
          </details>
        ) : (
          <div className="cmsg-tool" key={i}>
            <span className={`tool${isAgentTool(t.name) ? ' task' : ''}`}>{t.name}</span>
            {t.detail ? ' ' + t.detail : ''}
          </div>
        )
      )}
    </div>
  );
}

/** The session id, shortened, as its own copy button: one tap puts the full id on the clipboard for `claude --resume` or another prompt. */
function SessionIdCopy({ id }: { id: string }) {
  const [note, setNote] = useState<'copied' | 'copy failed' | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    const ok = await copyText(id);
    clearTimeout(timer.current);
    setNote(ok ? 'copied' : 'copy failed');
    timer.current = setTimeout(() => setNote(null), 1500);
  };
  return (
    <button type="button" className="sid" aria-label={`Copy session id ${id}`} onClick={copy}>
      {note ?? `${id.slice(0, 8)}…`}
    </button>
  );
}

/**
 * A centred modal showing a session's chat history: the newest page on open,
 * live-tailed every 3s, "load older" walking backwards through the transcript.
 *
 * Layout is the sidecar of `.claude/DESIGN.md` §8.6 — a 290px left column
 * carrying the session's facts (context gauge, project, branch, model, effort, session id, surface,
 * messages loaded, current tool), with the All / Text / You filter down in the
 * foot beside the count it changes. The modal floats over the
 * scrim with air on every side, so the scrim is a real exit at every width
 * (below `md`, 768px, it goes full-screen, where a 1080px modal with margins
 * cannot fit and the scrim is gone again — back and ✕ are the exits there).
 *
 * Scroll behaviour: an append only auto-scrolls when the reader was already at
 * the bottom (so reading history isn't yanked away); a prepend restores the
 * previous position by the height the new page added. Only the reader moving
 * the position stops the following: a scroll event that lands after the box shrank under
 * an unmoved reader keeps them on the tail (`followsAfterScroll`, #695).
 *
 * A pinned wait panel FLOATS over the transcript rather than pushing it: the
 * body and `.chat-pinned` are siblings in `.chat-stack`, and the pinned layer
 * is absolutely positioned against its bottom edge. The transcript's height is
 * therefore identical with and without a panel — a question arriving mid-read
 * never reflows the sentence being read. What DOES change is the spacer at
 * the transcript's end: `--pinned-h` tracks the layer's live height so the newest
 * turn can always be scrolled out from under a composer, which is otherwise
 * tall enough to swallow it whole.
 */
export default function ChatDrawer({ session, onClose, spawnAvailable, desktopAvailable, suggestionSource, onOpenSession, opening = null }: {
  session: Session; onClose: () => void;
  /** From the health poll SessionsView owns — gates the resume composer. */
  spawnAvailable?: boolean;
  /** Same poll — gates the "Open in desktop app" control. */
  desktopAvailable?: boolean;
  /** Same poll (`HealthResponse.suggestionSource`) — which text source feeds Tab; absent on an older server ⇒ echo. */
  suggestionSource?: SuggestionSource;
  /**
   * Shows another session's chat in this one's place, at once or when its conversation is there: a linked session, or a copy continued on another account.
   * `mayLeave` is asked again at that later moment. Only Sessions can.
   */
  onOpenSession?: (id: string, mayLeave: () => boolean) => void;
  /** The session `onOpenSession` still waits for, or gave up on. */
  opening?: SessionOpening | null;
}) {
  const atBottom = useRef(true);
  // The cap re-tails only a reader following the tail (`trimDue`, lib/chatPaging.ts).
  const { messages, hasMore, loading, loadingOlder, error, links, loadOlder } = useSessionChat(session.id, { followingTail: () => atBottom.current });
  const spend = useSessionSpend(session.id);
  const spendView = spend && spendCard(spend);
  const question = usePendingQuestion(session.id);
  const plan = usePendingPlan(session.id);
  const pullRequest = usePullRequest(session.id);
  const message = usePendingMessage(session.id);
  // Only the desktop app gives a session the tool that proposes a task, and its sessions read `local`.
  const tasks = useTaskProposals(session.id, session.surface === 'local');
  const holds = { question: !!question.pending, plan: !!plan.pending, message: !!message.pending };
  const showStillRunning = stillRunningNote(session, holds);
  const handOver = handOverState(session, holds, desktopAvailable);
  const handOverSpawn = useSpawn();
  const [handedOver, setHandedOver] = useState(false);
  // Gated here, not in `resumeEligible`: a successful hand-over is this drawer's own state, and the row only turns `desktopOwned` once the app writes its
  // registry record (seconds later). Until then the resume composer would be a second writer one tap away.
  const canResume = resumeEligible(session, holds, spawnAvailable) && !handedOver;
  // The app is taking the session, so the row does not say whose it is yet.
  const offer = useContinueOffer(session, spawnAvailable && !handedOver, holds);
  async function onHandOver() {
    setHandedOver(false);
    // `prompt` stays a required string in SpawnRequest; the server ignores it on a hand-over.
    const result = await handOverSpawn.launch({ resume: session.id, surface: 'desktop', prompt: '' });
    if (result?.surface === 'desktop') setHandedOver(true);
  }
  const handOverLine = handOverNote({
    handOver, handOverFailed: !!session.handOverFailed, needsToken: handOverSpawn.needsToken, error: handOverSpawn.error, handedOver,
  });
  const [filter, setFilter] = usePersistedState<ChatFilter>('dashboard.chatFilter', 'all');
  const { settings: { refreshMs } } = useSettings();
  const mode = isChatFilter(filter) ? filter : 'all'; // guard a stale stored value
  const shown = useMemo(() => filterMessages(messages, mode), [messages, mode]);
  const heldAsk = useMemo(() => heldBodyUuid(messages, 'AskUserQuestion', !!question.pending), [messages, question.pending]);
  const heldPlan = useMemo(() => heldBodyUuid(messages, 'ExitPlanMode', !!plan.pending), [messages, plan.pending]);
  // Off the unfiltered page: the text filter must not hide the turn the suggestion belongs to.
  const suggestion = useMemo(() => latestSuggestion(messages, suggestionSource ?? 'echo'), [messages, suggestionSource]);
  const nextStep = useMemo(() => latestNextStep(messages), [messages]);
  // A desktop session's box outlives its reply window. The window is asked for by `holds`, not by `composerShown`: a minimised one is still open.
  // Not before the poll has said that none is open, and not over a box a follow-up from here has answered: the window goes before the chat shows the reply.
  const unanswerable = session.surface === 'local' && turnOver(session) && message.answered && !holds.question && !holds.plan && !holds.message
    && !answeredBox(messages, message.repliedTo) ? nextStep : null;
  // A pinned panel draws the waiting box (MessagePanel while held, ResumePanel once the turn is over, ExpiredNextStep on a desktop session), so the
  // timeline's copy folds under it.
  const heldWrap = useMemo(
    () => heldBodyUuid(messages, 'mcp__ccd_turn__wrap_up', !!nextStep && (!!message.pending || canResume || !!unanswerable)),
    [messages, nextStep, message.pending, canResume, unanswerable]
  );
  const surfaceInfo = surfacePill(session);
  const folderInfo = folderPill(session);
  // same 70% threshold the row uses — one context reading, two places.
  const ctxPct = session.contextPct || 0;
  const warn = ctxWarn(session);

  const bodyRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef<HTMLDivElement>(null);
  /** The last scroll position the drawer wrote or saw — a scroll event that moved off it, away from the tail, is the reader's. */
  const lastTop = useRef(0);
  /** scrollHeight captured just before an older page is requested. */
  const preHeight = useRef(0);
  /** A "load older" is out: only then does a new first message read as a prepend — otherwise a re-tail replaced the list (`scrollAnchor`). */
  const prependPending = useRef(false);
  /** First message's uuid last render — a change means a prepend landed. */
  const firstId = useRef<string | null>(null);
  /** Filter at last render — a change re-anchors instead of looking like a prepend. */
  const prevMode = useRef(mode);

  // Every exit but ✕ asks this, through `holdsText` below: a half-typed reply, follow-up, plan revision or "Other" answer, and a take still being dictated,
  // survive a stray key, tap or Back.
  // Only a panel knows whether its box is on screen, so each reports its own draft and one panel clearing its flag never releases another's.
  const drafts = useRef({ resume: false, message: false, plan: false, question: false, aside: false });
  const keepOpen = useRef(false);
  const onDraft = useMemo(() => {
    const report = (k: keyof typeof drafts.current) => (held: boolean) => {
      drafts.current[k] = held;
      keepOpen.current = Object.values(drafts.current).some(Boolean);
    };
    return { resume: report('resume'), message: report('message'), plan: report('plan'), question: report('question'), aside: report('aside') };
  }, []);
  // One follow-up for the reply window and the resume box: a window that ends takes its panel away, never the text (#889).
  const [followUp, setFollowUp] = useState('');
  // Its take too: minimising the window, or its end, takes the mic off the screen and must not take what was said (#1013).
  // The resume box stops at `PROMPT_CAP`, the same number today: lower that alone and a take overfills it.
  const dictation = useDictation(t => setFollowUp(cur => appendTranscript(cur, t, MESSAGE_TEXT_CAP)));
  const [composers, setComposers] = useState({ message: false, resume: false });
  const onComposer = useMemo(() => {
    const report = (k: 'message' | 'resume') => (shown: boolean) => setComposers(cur => (cur[k] === shown ? cur : { ...cur, [k]: shown }));
    return { message: report('message'), resume: report('resume') };
  }, []);
  const composerShown = composers.message || composers.resume;
  const { clearError: clearTakeError } = dictation;
  // An error the composer showed has been read. One that comes with no composer on screen is still to be, so it waits in the row for discard.
  useLayoutEffect(() => { if (!composerShown) clearTakeError(); }, [composerShown, clearTakeError]);
  /** Follow-ups a next-step tap replaced in the box. Kept here for the same reason. */
  const [asides, setAsides] = useState<readonly string[]>([]);
  const onAside = (text: string) => setAsides(cur => [...cur, text]);
  useEffect(() => { onDraft.aside(asides.length > 0); }, [asides, onDraft]);
  const showComposer = useShowComposer(() => pinnedRef.current?.querySelector<HTMLTextAreaElement>('.qpanel.msg .qp-feedback, .qpanel.resume .qp-feedback'));
  const onDoHere = (title: string) => {
    // As a next-step tap does: a text nobody typed is replaced, a typed one is set aside.
    const typed = followUp.trim() !== '' && !nextStep?.choices.some(c => c.reply === followUp) && !tasks.proposals.some(p => doItHereText(p.title) === followUp);
    if (typed) onAside(followUp);
    setFollowUp(doItHereText(title));
    showComposer();
  };
  // A window that ended on a terminal session, a hand-over to the desktop app or a session at work leaves no box for the follow-up, so a note shows it (#945).
  const strandedFollowUp = followUp.trim() !== '' && !canResume && !replyDraftHeld(message.pending, message.phase, followUp);
  // The follow-up counts on its own: a panel reports it only while its box shows, and the note above is there when none does.
  const followUpNow = useRef(followUp);
  followUpNow.current = followUp;
  const takeNow = useRef(dictation.live);
  takeNow.current = dictation.live;
  const holdsText = (): boolean => keepOpen.current || takeNow.current || followUpNow.current.trim() !== '';
  const strayExit = useOverlayExit(onClose, holdsText);
  // Another session's chat unmounts this one, and a copy is started with a fixed line, not with what waits here (#889). Asked when the start is answered, so
  // text typed meanwhile counts.
  // A start can also be answered after this chat was closed: by then another one may be open, with its own text, and this drawer knows nothing of it.
  const gone = useGone();
  const mayLeave = (): boolean => !gone() && !holdsText();
  const openCopy = onOpenSession && ((id: string): boolean => {
    if (!mayLeave()) return false;
    onOpenSession(id, mayLeave);
    return true;
  });
  const sessionLinks = { idOf: (localId: string) => links[localId] ?? null, open: (id: string) => openCopy?.(id) ?? false, opening };

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const first = shown.length ? shown[0].uuid : null;
    const anchor = scrollAnchor({
      modeChanged: prevMode.current !== mode, prevFirst: firstId.current, first,
      atBottom: atBottom.current, scrollHeight: el.scrollHeight, preHeight: preHeight.current, prependPending: prependPending.current
    });
    prevMode.current = mode;
    firstId.current = first;
    if (anchor.kind === 'shift') prependPending.current = false;
    if (anchor.kind === 'tail') {
      if (anchor.rearm) atBottom.current = true;
      el.scrollTop = el.scrollHeight;
    } else if (anchor.kind === 'shift') el.scrollTop += anchor.by;
    // Read back: the browser clamps the write.
    lastTop.current = el.scrollTop;
  }, [shown, mode]);

  // A prepend the filter hides never changes the first shown message, so no render consumes the flag; once the page has landed (`loadingOlder` off in
  // the same commit), it is cleared here, after the layout effect above had its chance to read it.
  useEffect(() => { if (!loadingOlder) prependPending.current = false; }, [messages, loadingOlder]);

  // The pinned layer covers the transcript's bottom edge, so the transcript's
  // end spacer grows by exactly its height — a panel appearing, a textarea growing a line
  // or the panel going away all land here. offsetHeight, not
  // getBoundingClientRect: `.shell{zoom}` multiplies the rect but not the
  // layout box, and what we write back is a style px (bug-30 territory).
  useLayoutEffect(() => {
    const pinned = pinnedRef.current;
    const body = bodyRef.current;
    if (!pinned || !body) return;
    const measure = () => {
      body.style.setProperty('--pinned-h', pinned.offsetHeight + 'px');
      // The pad grew under the reader; keep the tail where they were reading it.
      if (atBottom.current) {
        body.scrollTop = body.scrollHeight;
        lastTop.current = body.scrollTop;
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(pinned);
    // The transcript itself shrinks when a card lands in the phone's band above it (the PR card answers after the first page); no scroll event fires, so
    // without this the tail slips under the foot.
    ro.observe(body);
    return () => ro.disconnect();
  }, []);

  function onScroll() {
    const el = bodyRef.current;
    if (!el) return;
    // Who moved it matters: our own tail write's event can land after the band above grew, reading 65px short with nobody having scrolled (#695).
    atBottom.current = followsAfterScroll({
      following: atBottom.current, scrollTop: el.scrollTop, lastTop: lastTop.current,
      scrollHeight: el.scrollHeight, clientHeight: el.clientHeight
    });
    lastTop.current = el.scrollTop;
  }

  function onOlder() {
    const el = bodyRef.current;
    preHeight.current = el ? el.scrollHeight : 0;
    prependPending.current = true;
    // A page dropped, stale or empty never renders, so the flag must not wait for one: the next re-tail would read as a prepend.
    void loadOlder().then(prepended => { if (!prepended) prependPending.current = false; });
  }

  return (
    <div className="chat-back" onClick={strayExit}>
      <aside className="chat" onClick={e => e.stopPropagation()} role="dialog" aria-label="Session chat history">
        {/* The head keeps the session's name, the project pill and the close
            control. Everything else it used to carry — branch, model, surface,
            the live context reading — moved into the sidecar below, where it
            has room to be read rather than ellipsised. */}
        <div className="chat-head">
          <span className="chat-title">{session.sessionName || session.project}</span>
          {session.sessionName && <span className="proj-pill">{projectName(session)}</span>}
          <span className="spacer" />
          {folderInfo && <span className={`ag-pill surface ${folderInfo.cls}`} title={folderInfo.title}>{folderInfo.label}</span>}
          {handOver !== 'hidden' && (
            <div className="chat-desktop-wrap">
              <button
                type="button"
                className="chat-desktop"
                disabled={handOver !== 'offer' || handOverSpawn.pending}
                onClick={onHandOver}
              >Open in desktop app</button>
              {handOverLine && <span className="chat-desktop-note" role="status">{handOverLine}</span>}
            </div>
          )}
          <button className="chat-x" onClick={onClose} aria-label="Close">✕</button>
        </div>

        <div className="chat-split">
          <div className="chat-side">
            {/* live context, straight off the same 3s poll that feeds the row —
                no extra read. A drawer opened from a tapped push never showed
                the list, so this is the only place that reader sees how full
                the session is. Same 70% amber threshold the row uses. */}
            <div className="kv">
              <div className="k">Context</div>
              <div className="v">
                <span className={`metric${warn ? ' warn' : ''}`}>{ctxPct}%</span>
                <span className="u">
                  <span className="tok" title={`${session.tokens.toLocaleString()} of ${session.contextWindow.toLocaleString()} context tokens`}>
                    {fmtTok(session.tokens)} / {fmtWindow(session.contextWindow)}
                  </span>
                </span>
              </div>
              <div className="track">
                <div className={`fill${warn ? ' warn' : ''}`} style={{ width: `${Math.min(ctxPct, 100)}%` }} />
              </div>
            </div>

            {spendView && (
              <div className="kv">
                <div className="k">Tokens spent</div>
                <div className="v">
                  <span className="metric" role="img" aria-label={spendView.ariaLabel}>{spendView.total}</span>
                </div>
                {spendView.split && <div className="cap">{spendView.split}</div>}
              </div>
            )}

            {/* In the sidecar, not the head: on a phone the thumb goes to ✕, and a stop beside it gets hit by accident even behind the confirm step.
                Renders nothing for a session this dashboard did not spawn (no `stopState`). */}
            <SessionStopControl sessionId={session.id} stopState={session.stopState} showBadge />

            <TasksCard tasks={session.tasks} plan={session.taskPlan} />
            <PrCard pr={pullRequest} />

            {/* Three of these are phone-hidden (`.f.wide`): Project repeats the
                head's pill, Messages and Now are already on screen — the count
                in the foot, the live tool in the transcript's last turn. They
                stay in the DOM for the desktop column, which has the room. */}
            <div className="chat-facts">
              <div className="f wide"><span>Project</span><b title={session.projectPath || projectName(session)}>{projectName(session)}</b></div>
              {/* the value ellipsises in a 290px column, so keep the full ref reachable */}
              {session.gitBranch && (
                <div className="f"><span>Branch</span><b title={session.gitBranch}>{session.gitBranch}</b></div>
              )}
              <div className="f"><span>Model</span><b>{session.model}</b></div>
              {session.effort && <div className="f"><span>Effort</span><b>{session.effort}</b></div>}
              {/* keyed by id: a drawer reused for another session remounts it, dropping a pending `copied` and its timer */}
              <div className="f"><span>Session</span><SessionIdCopy key={session.id} id={session.id} /></div>
              {/* repeated from the row on purpose: a drawer opened straight from
                  a tapped push (`?session=<id>`) never showed the list, so this
                  is the first place the reader learns the session lives only
                  here. */}
              {surfaceInfo && (
                // The surface's own tooltip says how to continue the session, which a gone folder rules out.
                <div className="f"><span>Surface</span><b title={(folderInfo ?? surfaceInfo).title}>{surfaceInfo.label}</b></div>
              )}
              <div className="f wide"><span>Messages</span><b>{messages.length} loaded</b></div>
              <div className="f wide">
                <span>Now</span>
                <b title={session.activity ? `${session.activity.tool}${session.activity.detail ? ' ' + session.activity.detail : ''}` : undefined}>
                  {session.activity ? session.activity.tool : '—'}
                </b>
              </div>
            </div>
          </div>

          <div className="chat-col">
            <SessionLinks.Provider value={sessionLinks}>
              <div className="chat-stack">
                <div className="chat-body" ref={bodyRef} onScroll={onScroll}>
                  {hasMore && (
                    <button className="chat-older" onClick={onOlder} disabled={loadingOlder}>
                      {loadingOlder ? 'loading…' : 'load older'}
                    </button>
                  )}
                  {loading ? (
                    <div className="chat-empty">Loading chat…</div>
                  ) : error ? (
                    <div className="chat-empty">Couldn’t read this session’s transcript.</div>
                  ) : messages.length === 0 ? (
                    <div className="chat-empty">No messages in this transcript yet.</div>
                  ) : shown.length === 0 ? (
                    <div className="chat-empty">
                      Nothing matches this filter in the {messages.length} messages loaded
                      {hasMore ? ' — load older, or switch back to “all”.' : '.'}
                    </div>
                  ) : (
                    shown.map(m => (
                      <Message
                        key={m.uuid}
                        m={m}
                        folded={m.uuid === heldAsk ? 'AskUserQuestion' : m.uuid === heldPlan ? 'ExitPlanMode' : m.uuid === heldWrap ? 'mcp__ccd_turn__wrap_up' : undefined}
                      />
                    ))
                  )}
                </div>

                {/* One absolutely-positioned layer for every pinned thing, rather
                    than five: the panels keep stacking in normal flow inside it
                    (MessagePanel's "gone" note stands over ResumePanel, the way on
                    once a reply window closes), and the layer — not each panel — is what
                    caps at the stack's height and scrolls from there. */}
                <div className="chat-pinned" ref={pinnedRef}>
                  {/* Terminal permission dialog — a sign, not a control (it can only be
                      answered there). Sits above the question panel; the two can't both
                      be live, since a permission prompt blocks the session. */}
                  {session.permissionWait && <PermissionBanner session={session} />}

                  {/* The one full rendering of a held question: its tool_use lands in the
                      transcript ~1s into the hold, and that copy renders folded until the
                      hold ends (heldAsk). Pinned so it stays reachable while scrolling. */}
                  <QuestionPanel state={question} onDraft={onDraft.question} />

                  {/* Same deal for a proposed plan. The two stores are one-entry-per-
                      session and a session can only be parked on one thing at a time, so
                      in practice only one of these ever renders. */}
                  <PlanPanel state={plan} onDraft={onDraft.plan} />

                  <TaskPanel
                    state={tasks} crowded={holds.question || holds.plan || holds.message}
                    onDoHere={composerShown ? onDoHere : null} composerBusy={message.phase === 'submitting'}
                  />

                  {asides.length > 0 && <UnsentNote texts={asides} onDiscard={() => setAsides([])} />}
                  {strandedFollowUp && <UnsentNote texts={[followUp]} onDiscard={() => setFollowUp('')} />}
                  {!composerShown && (dictation.phase !== 'idle' || dictation.error) && <TakeRow dictation={dictation} />}

                  {/* And for a turn-end reply window. One-entry-per-session per store and
                      a session parks on one thing at a time, so at most one of the three
                      panels renders. */}
                  <MessagePanel
                    state={message} text={followUp} setText={setFollowUp} onAside={onAside} suggestion={suggestion} nextStep={nextStep}
                    dictation={dictation} onComposer={onComposer.message} onDraft={onDraft.message}
                  />

                  {/* The opposite case: a dashboard session whose turn is OVER — window
                      expired, released, or capped out. Sends `resume` through the spawn
                      path; the same transcript (same id) continues, so this drawer
                      live-tails the answer. Can render under MessagePanel's "gone" note,
                      which is the natural hand-off. */}
                  {canResume && (
                    <ResumePanel
                      session={session} text={followUp} setText={setFollowUp} onAside={onAside} suggestion={suggestion} nextStep={nextStep}
                      continueOn={offer} dictation={dictation} onComposer={onComposer.resume} onDraft={onDraft.resume}
                    />
                  )}

                  {unanswerable && <ExpiredNextStep nextStep={unanswerable} />}

                  {offer?.copy && (
                    <div className="qpanel resume">
                      <div className="qp-head">
                        <span className="qp-badge">session ended</span>
                        <span className="qp-hint">a copy takes the conversation with it, this session stays as it is</span>
                      </div>
                      {/* `false` always: this chat stays until the copy's row is there, and for good when the wait ends first, so it says where the copy is. */}
                      <ContinueOn s={session} offer={offer} onOpenChat={id => { openCopy?.(id); return false; }} />
                    </div>
                  )}

                  {/* A dashboard session whose process is alive but not this server's to stop (`processLive`): the composer would only meet a 409,
                      so say why it is missing. The composer returns on the first poll after the process exits. */}
                  {showStillRunning && (
                    <div className="qpanel resume">
                      <div className="qp-head">
                        <span className="qp-badge">still running</span>
                        <span className="qp-hint">{STILL_RUNNING_HINT}</span>
                      </div>
                      <div className="qp-note">{STILL_RUNNING_DETAIL}</div>
                    </div>
                  )}

                  {/* The folder is gone, so every resume from here is refused. Said before anything is typed; the composer returns if the folder does. */}
                  {folderInfo && session.folderGone && goneNote(session, holds) && (
                    <div className="qpanel resume no-folder">
                      <div className="qp-head">
                        <span className="qp-badge">{folderInfo.label}</span>
                        <span className="qp-hint">this session can’t be resumed here</span>
                      </div>
                      <div className="qp-note">
                        Its folder <b>{goneFolderText(session.folderGone.path)}</b> can’t be found. You can still read the conversation.
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </SessionLinks.Provider>

            {/* The filter narrows the transcript, so it sits with the count it
                changes rather than in the facts column — control and readout on
                one line, and no chrome row spent on it. Still the board's
                segmented switch (the same `.seg` the sessions toolbar uses),
                sized down to foot scale. */}
            <div className="chat-foot">
              <span className="chat-live"><i /> live · refreshing every {formatInterval(refreshMs)}</span>
              <span className="chat-count">
                {mode === 'all' ? `${messages.length} shown` : `${shown.length} of ${messages.length} shown`}
              </span>
              <div className="seg" role="group" aria-label="Message filter">
                {CHAT_FILTERS.map(f => (
                  <button
                    key={f.key}
                    className={mode === f.key ? 'on' : ''}
                    title={f.title}
                    aria-pressed={mode === f.key}
                    onClick={() => setFilter(f.key)}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </aside>
    </div>
  );
}

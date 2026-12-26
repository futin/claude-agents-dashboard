/**
 * pending.ts — the pending-question store behind remote answers.
 *
 * A session's `AskUserQuestion` PreToolUse hook POSTs to `/api/questions/wait`,
 * which registers the question here and holds the HTTP response open. The
 * browser reads the entry, the user picks, and the answer resolves the held
 * response — the hook then allows the tool call with the picks filled in, which
 * the session records as the user's own answer.
 *
 * Everything is in memory: nothing here ever touches disk, so a restart just
 * drops every wait (the hooks fall back to the terminal dialog).
 *
 * Design notes:
 *  - No HTTP types. The handler injects `resolve`, which is what makes the whole
 *    state machine unit-testable (see test/chat/pending.test.ts).
 *  - One entry per session — the CLI only ever has one question open at a time.
 *    A second `register` supersedes the first rather than erroring, which
 *    self-heals a re-asked question.
 *  - Every terminal transition deletes the entry and fires `resolve` at most
 *    once. The expiry timer is the guaranteed reaper: an answer arriving after
 *    it finds nothing and 404s, which is the stale-answer guard.
 *
 * See `docs/subsystems/remote-answer.md`.
 */

import { randomUUID } from 'node:crypto';

import { noteTerminalHandoff } from './permissions.js';
import { createWaitStore, cutText, type WaitEntry } from './wait-store.js';
import type {
  AnswerRequest, PendingOption, PendingQuestion, PendingQuestionItem,
  QuestionAnswer, WaitResult
} from '../../shared/types.js';

/** The CLI shows at most 4 questions per call, each with at most 4 options. */
export const MAX_QUESTIONS = 4;
export const MAX_OPTIONS = 4;
/** Length caps — a hostile/runaway tool input must not pin memory. */
export const QUESTION_CAP = 2000;
export const LABEL_CAP = 200;
export const DESCRIPTION_CAP = 500;
/** Cap on one free-text ("Other") answer. */
export const SELECTED_CAP = 500;

/** Wait window bounds. Default 10min: long enough to reach a phone. */
export const DEFAULT_TIMEOUT_MS = 600_000;
export const MIN_TIMEOUT_MS = 5_000;
export const MAX_TIMEOUT_MS = 1_800_000;

/** How a submitted answer was judged. */
export type AnswerOutcome = 'ok' | 'not-found' | 'mismatch' | 'malformed';

interface Entry extends WaitEntry<WaitResult> {
  questionId: string;
  questions: PendingQuestionItem[];
  askedAt: string;
  /** A `claude -p` this server started. No dialog exists, so this panel is the question's only channel, at the desk too. */
  headless: boolean;
}

const store = createWaitStore<Entry, WaitResult>({
  superseded: { status: 'superseded' },
  // Released rather than dismissed purely to record who triggered it — see {@link sweepIdle}.
  released: { status: 'released' },
  releasable: entry => !entry.headless,
  // Anything but `answered` means the terminal dialog takes over, and that
  // dialog reports itself as a permission event a few seconds later. Record the
  // handoff so it does not buzz a phone about a prompt the user chose to walk
  // over and answer — see `noteTerminalHandoff`.
  onSettle: (entry, result) => {
    if (result.status !== 'answered' && !entry.headless) noteTerminalHandoff(entry.sessionId);
    if (result.status === 'timeout' && entry.headless) unanswered.add(entry.sessionId);
  }
});

/**
 * Headless sessions whose last question ended with nobody there. Their next one is not held ({@link unheldResult}): a launch nobody watches would
 * otherwise pay the whole answer window for every question it asks, not once. {@link noteUserActive} takes a session out again.
 */
const unanswered = new Set<string>();

/** A label or header at its cap, with no mark when it was cut: a label goes back to the model as the answer, so it must not gain a character. */
function str(v: unknown, cap: number): string {
  return typeof v === 'string' ? cutText(v, cap).text : '';
}

/** Text that is only read — a question, an option's description — at its cap, the last character `…` when it was cut. */
function prose(v: unknown, cap: number): string {
  if (typeof v !== 'string') return '';
  return cutText(v, cap).cut ? `${cutText(v, cap - 1).text}…` : v;
}

/** Clamp a hook-supplied wait window into the supported range. */
export function clampTimeout(ms: unknown): number {
  const n = Number(ms);
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(n)));
}

/**
 * Coerce an `AskUserQuestion` tool input into panel-ready questions. Tolerant in
 * the same spirit as `parseChatRecord`: anything malformed is dropped rather than
 * thrown, and an empty result tells the caller to reject the registration — which
 * makes the hook fall back to the terminal dialog.
 */
export function sanitizeQuestions(toolInput: unknown): PendingQuestionItem[] {
  const input = toolInput as { questions?: unknown } | null;
  if (!input || typeof input !== 'object' || !Array.isArray(input.questions)) return [];

  const out: PendingQuestionItem[] = [];
  for (const raw of input.questions) {
    if (out.length >= MAX_QUESTIONS) break;
    if (!raw || typeof raw !== 'object') continue;
    const q = raw as Record<string, unknown>;
    const question = prose(q.question, QUESTION_CAP);
    if (!question) continue;

    const options: PendingOption[] = [];
    if (Array.isArray(q.options)) {
      for (const rawOpt of q.options) {
        if (options.length >= MAX_OPTIONS) break;
        if (!rawOpt || typeof rawOpt !== 'object') continue;
        const o = rawOpt as Record<string, unknown>;
        const label = str(o.label, LABEL_CAP);
        if (!label) continue;
        const description = prose(o.description, DESCRIPTION_CAP);
        options.push(description ? { label, description } : { label });
      }
    }

    out.push({ header: str(q.header, LABEL_CAP), question, multiSelect: q.multiSelect === true, options });
  }
  return out;
}

/**
 * Validate a submitted answer against the questions it claims to answer. Every
 * question must be answered exactly once, and a single-select question takes
 * exactly one value. A question takes at most its own option count plus one: the
 * `+ 1` is the free-text "Other" the panel adds beside every option list, and since
 * `normalizeQuestions` caps options at MAX_OPTIONS the bound stays small.
 *
 * Values are deliberately NOT checked against the option labels: the terminal
 * dialog always offers a free-text "Other", and the panel mirrors that.
 */
export function validateAnswer(questions: PendingQuestionItem[], answers: unknown): AnswerOutcome {
  if (!Array.isArray(answers) || answers.length !== questions.length) return 'malformed';

  const seen = new Set<number>();
  for (const raw of answers) {
    if (!raw || typeof raw !== 'object') return 'malformed';
    const a = raw as Record<string, unknown>;
    const index = a.index;
    if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= questions.length) return 'malformed';
    if (seen.has(index as number)) return 'malformed';
    seen.add(index as number);

    const selected = a.selected;
    if (!Array.isArray(selected) || selected.length === 0 || selected.length > questions[index as number].options.length + 1) return 'malformed';
    if (!selected.every(s => typeof s === 'string' && s.trim() !== '' && s.length <= SELECTED_CAP)) return 'malformed';
    if (!questions[index as number].multiSelect && selected.length !== 1) return 'malformed';
  }
  return 'ok';
}

/**
 * The hook's fallback, for picks it cannot pair with the tool input's questions: prose handed to the model as `permissionDecisionReason`. It has to do
 * two jobs: state the choice, and stop the model from re-asking (a denied
 * AskUserQuestion is otherwise an invitation to try again).
 */
export function composeReason(questions: PendingQuestionItem[], answers: QuestionAnswer[]): string {
  const byIndex = new Map(answers.map(a => [a.index, a.selected]));
  const lines = questions.map((q, i) => {
    const label = q.header || q.question;
    return `${label}: ${(byIndex.get(i) ?? []).join(', ')}`;
  });
  if (lines.length === 1) {
    return `The user answered via the dashboard (not the terminal dialog) — ${lines[0]}. `
      + 'Treat this as the user\'s selection and continue; do not ask again.';
  }
  return 'The user answered via the dashboard (not the terminal dialog). Their selections:\n'
    + lines.map(l => `- ${l}`).join('\n')
    + '\nTreat these as the user\'s answers and continue; do not ask again.';
}

/** What a session with no dialog hears when its question ends without a pick. It must not read as a refusal of the work, nor as consent to it. */
function unansweredReason(status: WaitResult['status'], held = true): string {
  // git-sync's SKILL.md matches the opening words of both ends; test/guards/unanswered-prose.test.ts pins them.
  const how = status === 'dismissed' ? 'The user skipped this question on the dashboard without picking an option.'
    : held ? 'Nobody answered this question on the dashboard in time.'
      : 'Nobody answered this question on the dashboard: it was not held, because an earlier question of this session already waited in vain.';
  return `${how} No option was chosen and nothing was approved. Do not ask it again now: do the work that does not depend on it, then end your turn and say `
    + 'what still needs a decision.';
}

/**
 * Register a question and take ownership of the caller's held response.
 * Returns the `questionId` the browser must echo when answering.
 *
 * `timeoutMs` is taken as given — the handler clamps hook-supplied values with
 * {@link clampTimeout} before calling, which keeps the store usable with the
 * millisecond timeouts the tests need.
 *
 * An existing entry for the session is superseded — its waiter is released with
 * `superseded` and falls back to the terminal dialog.
 *
 * `headless` marks a session this server started, which has no such dialog: the wait then ends only by an answer, a skip or the deadline, and any end but
 * an answer carries {@link WaitResult.unansweredReason}.
 */
export function register(
  sessionId: string,
  questions: PendingQuestionItem[],
  timeoutMs: number,
  resolve: (r: WaitResult) => void,
  headless = false
): string {
  const questionId = randomUUID();
  const entry: Entry = {
    questionId,
    sessionId,
    questions,
    askedAt: new Date().toISOString(),
    timer: setTimeout(
      () => store.settle(entry, { status: 'timeout' }),
      Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_TIMEOUT_MS
    ),
    headless,
    resolve: headless ? r => resolve(r.status === 'answered' ? r : { ...r, unansweredReason: unansweredReason(r.status) }) : resolve
  };
  store.add(entry);
  return questionId;
}

/**
 * What to answer a headless session's new question with instead of holding it, or null to hold it. Only for a session whose earlier question found nobody,
 * until {@link noteUserActive}.
 */
export function unheldResult(sessionId: string): WaitResult | null {
  return unanswered.has(sessionId) ? { status: 'timeout', unansweredReason: unansweredReason('timeout', false) } : null;
}

/** The user replied to the session or resumed it: someone is there, so its next question is held again. */
export function noteUserActive(sessionId: string): void {
  unanswered.delete(sessionId);
}

/** The question a session is waiting on, or null. */
export function getPending(sessionId: string): PendingQuestion | null {
  const entry = store.get(sessionId);
  if (!entry) return null;
  return { questionId: entry.questionId, askedAt: entry.askedAt, questions: entry.questions, ...(entry.headless ? { headless: true as const } : {}) };
}

/**
 * Every session with a wait held right now. Read by the session scan so a held
 * question shows on the row itself — the transcript can't tell us at registration (the hook
 * registers during PreToolUse, before the tool_use record is written; the record lands ~1s
 * into the hold, which is why the chat drawer folds its timeline copy — `client/src/lib/heldBody.ts`).
 * A fresh Set: callers never get a handle on the store's keys.
 */
export function pendingSessionIds(): Set<string> {
  return store.sessionIds();
}

/**
 * Answer (or dismiss) a session's pending question. Synchronous by design:
 * Node is single-threaded, so two tabs submitting at once means the first wins
 * outright and the second sees `not-found`, with no locking.
 */
export function answer(sessionId: string, body: unknown): AnswerOutcome {
  const entry = store.get(sessionId);
  if (!entry) return 'not-found';

  const req = body as AnswerRequest | null;
  if (!req || typeof req !== 'object' || typeof req.questionId !== 'string') return 'malformed';
  if (req.questionId !== entry.questionId) return 'mismatch';

  if (req.dismiss === true) {
    store.settle(entry, { status: 'dismissed' });
    return 'ok';
  }

  const verdict = validateAnswer(entry.questions, req.answers);
  if (verdict !== 'ok') return verdict;

  const answers = (req.answers as QuestionAnswer[]).map(a => ({ index: a.index, selected: a.selected }));
  store.settle(entry, { status: 'answered', reason: composeReason(entry.questions, answers), answers });
  return 'ok';
}

/**
 * Drop a wait whose peer is gone (the hook's socket closed — session
 * interrupted, hook killed). No `resolve`: there is nobody left to answer to.
 * A stale `questionId` is a no-op, so a late close can't evict a newer entry.
 * A headless one counts as unanswered: an answer window set above the hook's own timeout ends this way every time, never by the deadline.
 */
export function cancel(sessionId: string, questionId: string): void {
  const entry = store.get(sessionId);
  if (entry?.headless && entry.questionId === questionId) unanswered.add(sessionId);
  store.cancel(sessionId, entry => entry.questionId === questionId);
}

/**
 * Hand every waiting question back to its terminal dialog. Used when the toggle
 * is switched off: "stop accepting remote answers" should release the waits it
 * already owns, not leave them parked until their deadlines.
 * Returns how many were released.
 */
export function dismissAll(): number {
  const waiting = store.values();
  for (const entry of waiting) store.settle(entry, { status: 'dismissed' });
  return waiting.length;
}

/**
 * Release every held question whose session has moved on without us — i.e. the
 * question was answered on the card in the terminal.
 *
 * ⚠️ This is not belt-and-braces for the `res.on('close')` cleanup, it is the
 * only signal for that case. The question card renders *concurrently* with this
 * hook, and when the card wins the CLI does not kill the hook: it discards the
 * hook's output and moves on, leaving `curl` connected. So no socket closes, no
 * verdict arrives, and without this sweep the entry lives out its full deadline
 * — the dashboard keeps offering picks the model will never see, and an answer
 * POSTed in that window settles into an orphaned response.
 *
 * `movedOn` is injected rather than read here: the store owns no disk access,
 * and the caller already parses the transcript every scan tick. It is handed
 * each entry's session id and `askedAt` in ms; the transcript growing past that
 * mark is the same "believed only until the transcript moves on" test that
 * `scan.ts` applies to a terminal permission dialog.
 *
 * Settles as `dismissed`, which is correct in both worlds: an orphaned hook
 * ignores it, and a hook still listening falls through to its card.
 */
export function sweepDecided(
  movedOn: (sessionId: string, askedAtMs: number) => boolean
): number {
  let released = 0;
  for (const entry of store.values()) {
    // No terminal, so no card that could have won: a transcript that grew is the session's other work.
    if (entry.headless) continue;
    if (!movedOn(entry.sessionId, Date.parse(entry.askedAt))) continue;
    store.settle(entry, { status: 'dismissed' });
    released++;
  }
  return released;
}

/** Test seam: drop every entry without resolving. */
export function resetStore(): void {
  store.reset();
  unanswered.clear();
}

/* ------------------------------------------------- idle auto-release */

/**
 * Hand every held question back to its terminal dialog if the user is back at
 * the keyboard. Returns how many.
 *
 * Walking away is what sent the question to the phone, so walking back should
 * bring it home — without this the entry sat out its full `answerSecs` window
 * (10 minutes by default) and the only way out was tapping "answer in the
 * terminal" on the panel. `sweepDecided` does not cover it: that fires on the
 * transcript growing, and typing at the keyboard does not grow the transcript.
 *
 * Settles as `released` rather than `dismissed` purely to record who triggered
 * it; the hook exits 0 on both, which is what makes the terminal dialog appear.
 *
 * The fail directions (unreadable idle, `idleSecs === 0`) live in
 * {@link backAtDesk}, shared with `plans.ts` and `messages.ts`.
 *
 * A headless entry is exempt, as in `messages.ts`: the session has no dialog to
 * hand the question to, so being back at the keyboard changes nothing for it.
 *
 * The same release runs every 5 s from the one reaper `wait-store.ts` keeps for all three stores, which asks {@link backAtDesk} once per tick, not once per store.
 */
export function sweepIdle(): Promise<number> {
  return store.sweepIdle();
}


/**
 * taskProposals.ts — the rules behind the chat drawer's suggested tasks, apart from React: which answers count, what a start or a hide did, which task is
 * open, and the panel's wording. `hooks/useTaskProposals.ts` holds the state, `components/TaskPanel.tsx` draws it.
 */
import { NETWORK_TEXT, failedWriteText, replyError, type WriteResult } from './postWrite';
import { UNREADABLE_LAUNCH_REPLY } from './spawnResponse';
import type { ProposalConflict, ProposalStartResponse, SessionProposals, TaskProposal } from '../../../shared/types';

export const HIDE_TOOLTIP = 'Hides it in this dashboard only. The desktop app keeps its card.';

/** What "do it here" puts in the composer. */
export const doItHereText = (title: string): string => `Do it here: ${title}`;

/** The list after a poll's answer; a failed read, or an answer for another session, keeps the one on screen. */
export function acceptProposals(openId: string, body: unknown, prev: TaskProposal[]): TaskProposal[] {
  if (body === null || typeof body !== 'object') return prev;
  const { id, proposals, error } = body as Partial<SessionProposals>;
  return error || id !== openId || !Array.isArray(proposals) ? prev : proposals;
}

/** The task the panel shows in full: the picked one while it is open, else the newest open one (the server lists the newest first). */
export function currentTask(list: readonly TaskProposal[], picked: string | null): TaskProposal | null {
  const open = list.filter(p => p.state === 'open');
  return open.find(p => p.taskId === picked) ?? open[0] ?? null;
}

/** The folder line around the project's name, which is drawn in bold; null when no folder is on record. */
export function folderParts(p: Pick<TaskProposal, 'project' | 'folder' | 'newWorktree'>): { lead: string; project: string; tail: string } | null {
  if (!p.project) return null;
  if (p.newWorktree) return { lead: 'in a new worktree of ', project: p.project, tail: '' };
  return { lead: 'in ', project: p.project, tail: p.folder ? ` · ${p.folder}` : '' };
}

/** The two writes, as their routes end. */
export type TaskWrite = 'start' | 'hide';

/** What a start or a hide came to. */
export type TaskWriteEnd =
  | { kind: 'started'; startedIn: 'dashboard' | 'app'; sessionId: string | null }
  | { kind: 'hidden' }
  /** `text` is null for a token or read-only refusal, which the panel draws itself. `reread`: the list on screen may be out of date. */
  | { kind: 'refused'; text: string | null; reread: boolean };

/** The start a 409 names; null for any other refusal, an account's 409 included. */
function startedElsewhere(result: WriteResult): TaskWriteEnd | null {
  if (result.status !== 409 || result.body === null || typeof result.body !== 'object') return null;
  const { startedIn, sessionId } = result.body as Partial<ProposalConflict>;
  if (startedIn !== 'dashboard' && startedIn !== 'app') return null;
  return { kind: 'started', startedIn, sessionId: typeof sessionId === 'string' ? sessionId : null };
}

/**
 * Reads a start's answer. Without one of the server's own the session may well be running, so the text never says that the start failed: a person told so
 * starts it again.
 */
function startEnd(result: WriteResult): TaskWriteEnd {
  if (result.ok) {
    const sessionId = (result.body as Partial<ProposalStartResponse> | null | undefined)?.sessionId;
    return typeof sessionId === 'string' && sessionId !== ''
      ? { kind: 'started', startedIn: 'dashboard', sessionId }
      : { kind: 'refused', text: UNREADABLE_LAUNCH_REPLY, reread: true };
  }
  const elsewhere = startedElsewhere(result);
  if (elsewhere) return elsewhere;
  if (result.refusal) return { kind: 'refused', text: null, reread: false };
  const own = replyError(result.body);
  if (own) return { kind: 'refused', text: own, reread: result.status === 409 };
  const lost = result.status === 0 ? NETWORK_TEXT : `The answer was lost (${result.status}).`;
  return { kind: 'refused', text: `${lost} It may be running — check Sessions before trying again.`, reread: true };
}

function hideEnd(result: WriteResult): TaskWriteEnd {
  if (result.ok) return { kind: 'hidden' };
  return startedElsewhere(result) ?? { kind: 'refused', text: failedWriteText(result), reread: result.status === 409 || result.status === 0 };
}

/** What the answer to a write came to, with the words for a failed one. */
export const taskWriteEnd = (what: TaskWrite, result: WriteResult): TaskWriteEnd => (what === 'start' ? startEnd(result) : hideEnd(result));

/** The list as the write left it, until the next read says the same. */
export function afterWrite(list: TaskProposal[], taskId: string, end: TaskWriteEnd): TaskProposal[] {
  if (end.kind === 'refused') return list;
  if (end.kind === 'hidden') return list.filter(p => p.taskId !== taskId);
  const { startedIn, sessionId } = end;
  return list.map(p => (p.taskId === taskId ? { ...p, state: 'started', startedIn, sessionId, startError: null, blocked: null } : p));
}

/**
 * task-launch.ts — what a start of a proposed task sends to `claude`, and what the panel says about it beforehand. Pure.
 *
 * Every value here comes from the transcript of the session that proposed the task (`proposals.ts`), never from a request.
 */

import path from 'node:path';

import type { FoldedProposal } from './proposals.js';
import type { FolderAnswer } from './session-folder.js';
import { NAME_CAP } from './spawn.js';
import type { TaskFolder } from './task-folder.js';

/** Longest text a start sends, in characters, inclusive. Over the launch form's `PROMPT_CAP`, because a session writes longer briefs than a person. */
export const TASK_PROMPT_CAP = 16_000;

/** Longest slug in a worktree name, before its four random characters. */
const SLUG_CAP = 32;

export const TASK_DID_NOT_START = 'The session did not start.';
export const TASK_STORE_UNREADABLE = 'The dashboard can’t read its list of started tasks. Start it in the desktop app.';

/** The brief goes first because a slash command counts only at the start of a prompt. */
export function taskPrompt(prompt: string, background: string): string {
  return background.trim() === '' ? prompt : `${prompt}\n\nBackground (from the session that proposed this one):\n${background}`;
}

/** The prompt as the panel shows it. Cut between characters: half an emoji is no text. */
export function shownBrief(text: string): string {
  return text.length <= TASK_PROMPT_CAP ? text : text.slice(0, TASK_PROMPT_CAP).replace(/[\ud800-\udbff]$/, '');
}

/** The title inside `NAME_RE` (`spawn.ts`), or undefined when nothing of it is. */
export function taskSessionName(title: string): string | undefined {
  const spaced = title.replace(/[^A-Za-z0-9._-]+/g, run => (/^ +$/.test(run) ? run : ' '));
  return spaced.replace(/^[^A-Za-z0-9]+/, '').slice(0, NAME_CAP).trim() || undefined;
}

/** `rand` gives the four characters that keep two worktrees of one title apart. */
export function taskWorktreeName(title: string, rand: () => string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').slice(0, SLUG_CAP).replace(/-$/, '');
  return `${slug || 'task'}-${rand()}`;
}

/** Whether the task gets a worktree of its own. Left out, the app's default holds: as the proposing session had it. */
export function opensWorktree(useWorktree: boolean | null, inWorktree: boolean): boolean {
  return useWorktree ?? inWorktree;
}

/** What this server can do right now, as a list needs it. */
export interface StartMeans { remoteAnswer: boolean; canSpawn: boolean; storeRead: boolean }

/** Why this task can never start from here, whatever the server's state, or null. */
export function taskOwnBlock(p: FoldedProposal): string | null {
  if (p.elsewhere === 'fork') return 'This task needs the whole conversation. Start it in the desktop app.';
  if (p.elsewhere === 'place') return 'This task runs somewhere else. Start it in the desktop app.';
  if (taskPrompt(p.prompt, p.background).length > TASK_PROMPT_CAP) return 'This task’s text is over 16,000 characters. Start it in the desktop app.';
  if (p.cwd === null || !path.isAbsolute(p.cwd)) return 'This task’s folder is unknown. Start it in the desktop app.';
  return null;
}

export function blockedReason(p: FoldedProposal, means: StartMeans): string | null {
  const own = taskOwnBlock(p);
  if (own) return own;
  if (!means.remoteAnswer) return 'Remote answers are off, so nothing can be started here.';
  if (!means.canSpawn) return 'This dashboard can’t start sessions. Start it in the desktop app.';
  return means.storeRead ? null : TASK_STORE_UNREADABLE;
}

/** Why a start is refused for its folder, or null while it stands. */
export function folderRefusal(answer: FolderAnswer): { status: number; error: string } | null {
  if (answer === 'gone') return { status: 400, error: 'The folder this task was proposed in can’t be found.' };
  if (answer === 'silent') return { status: 503, error: 'The folder this task was proposed in did not answer. Try again in a moment.' };
  return null;
}

/** Said when the commit a new worktree starts from may surprise: `claude --worktree` takes no branch, and starts from `origin`'s default one where it can. */
export function baseNote(sourceBranch: string | null, newWorktree: boolean, from: Pick<TaskFolder, 'linked' | 'hasOrigin'>): string | null {
  if (!newWorktree) return null;
  if (sourceBranch !== null) return `asked to start from \`${sourceBranch}\`, which the dashboard can’t choose`;
  return from.linked && from.hasOrigin ? 'starts from the default branch, not from this session’s branch' : null;
}

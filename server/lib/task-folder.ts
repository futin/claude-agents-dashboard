/**
 * task-folder.ts — where a proposed task starts: the root of the checkout that holds the folder its session was in, since a `cd` can leave the shell in a
 * subfolder. Also what the chat drawer's panel calls that place.
 *
 * Read from disk, never by running `git`, and only ever asynchronously: the folder can lie on a drive that no longer answers (`drive-queue.ts`). A list asks
 * through the poll's queue and goes on without what it has not heard; a start waits longer and outside it, as a resume does (`session-folder.ts`), so that a
 * dead drive some other session ran on does not refuse this one.
 */

import fs from 'node:fs';
import path from 'node:path';

import { putNewest } from './bounded-map.js';
import { inTime, pollQueue } from './drive-queue.js';
import { isUnder } from './paths.js';
import { readFault } from './read-fault.js';
import { ASK_MS, askFolder, type FolderAnswer } from './session-folder.js';
import { gitdirIn, readDotGitAsync, repoOf } from './worktree-repo.js';

export interface TaskFolder {
  answer: FolderAnswer;
  /** The checkout's root, or the folder itself when no checkout holds it. */
  root: string;
  /** The repository's name. */
  project: string;
  /** The checkout's path inside the main one, or its last segment when it lies elsewhere; null for the main checkout. */
  folder: string | null;
  /** In a linked worktree. */
  linked: boolean;
  /** That worktree's repository has a ref of `origin`. Never asked, so false, for a main checkout. */
  hasOrigin: boolean;
}

/** A worktree's root, as the first match, and its repo, as the group, in a path at or below it: the two places `repoNameFor` knows by shape. */
const WORKTREE_IN_RE = /^(.*?)\/(?:\.claude\/worktrees|\.worktrees)\/[^/]+/;

const plain = (root: string, answer: FolderAnswer): TaskFolder =>
  ({ answer, root, project: path.basename(root) || root, folder: null, linked: false, hasOrigin: false });

/** What the path alone says, for a folder that is gone or did not answer. */
function byShape(cwd: string, answer: FolderAnswer): TaskFolder {
  const m = WORKTREE_IN_RE.exec(cwd);
  if (!m || !m[1]) return plain(cwd, answer);
  return { ...plain(m[1], answer), root: m[0], folder: path.relative(m[1], m[0]), linked: true };
}

/** Null for a file or folder that is not there. Every other failure goes on, so that it is not taken for that. */
function absent(e: unknown): null {
  if (readFault(e) === 'missing') return null;
  throw e;
}

async function originIn(common: string): Promise<boolean> {
  const packed = await fs.promises.readFile(path.join(common, 'packed-refs'), 'utf8').catch(absent);
  if (packed !== null && / refs\/remotes\/origin\//.test(packed)) return true;
  // Files only: git leaves a ref's empty folders behind when it packs the ref.
  const loose = await fs.promises.readdir(path.join(common, 'refs', 'remotes', 'origin'), { recursive: true, withFileTypes: true }).catch(absent);
  return loose !== null && loose.some(e => e.isFile());
}

async function checkoutOf(cwd: string): Promise<TaskFolder> {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const dotGit = await readDotGitAsync(path.join(dir, '.git')).then(text => ({ text }), absent);
    if (dotGit) {
      const gitdir = gitdirIn(dir, dotGit.text);
      if (!gitdir) return plain(dir, 'stands');
      const common = path.dirname(path.dirname(gitdir));
      const main = path.basename(common) === '.git' ? path.dirname(common) : common;
      const folder = isUnder(dir, main) ? path.relative(main, dir) : path.basename(dir);
      return { answer: 'stands', root: dir, project: repoOf(gitdir) ?? path.basename(dir), folder, linked: true, hasOrigin: await originIn(common) };
    }
    if (path.dirname(dir) === dir) return plain(cwd, 'stands');
  }
}

/** Null when the drive gave no answer: a read that failed, or that ended without the folder only after `waitMs`, as on a drive going away. */
async function look(cwd: string, waitMs: number): Promise<TaskFolder | null> {
  const started = performance.now();
  try {
    if ((await fs.promises.stat(cwd)).isDirectory()) return await checkoutOf(cwd);
  } catch (e) {
    if (readFault(e) === 'failed' || performance.now() - started > waitMs) return null;
  }
  return byShape(cwd, 'gone');
}

const FOLDERS_MAX = 4096;
/** By cwd. A folder that is gone is kept too: a start asks afresh, and what it hears replaces this. */
const known = new Map<string, TaskFolder>();

/** The folders of a list, each asked once. One not heard yet is named by its path for now, and a later list finds the answer when it has come. */
export async function taskFolders(cwds: Iterable<string>): Promise<(cwd: string) => TaskFolder> {
  const cold = [...new Set(cwds)].filter(cwd => !known.has(cwd));
  if (cold.length) {
    await pollQueue.settle(Promise.all(cold.map(cwd => pollQueue.ask(`task:${cwd}`, async () => {
      const found = await look(cwd, pollQueue.waitMs);
      if (found) putNewest(known, cwd, found, FOLDERS_MAX);
    }))));
  }
  return cwd => known.get(cwd) ?? byShape(cwd, 'silent');
}

/** Looks a start has out, so that asking again shares one a dead drive still holds. */
const asking = new Map<string, Promise<TaskFolder | null>>();

/** The folder of one start, as it is now. */
export async function askTaskFolder(cwd: string): Promise<TaskFolder> {
  const answer = await askFolder(cwd);
  if (answer !== 'stands') return byShape(cwd, answer);
  let run = asking.get(cwd);
  if (!run) {
    run = look(cwd, ASK_MS).finally(() => asking.delete(cwd));
    asking.set(cwd, run);
  }
  const found = await inTime(run, ASK_MS) ? await run : null;
  if (!found) return byShape(cwd, 'silent');
  putNewest(known, cwd, found, FOLDERS_MAX);
  return found;
}

/** Test seam: forget every folder. */
export function resetTaskFolders(): void {
  known.clear();
  asking.clear();
}

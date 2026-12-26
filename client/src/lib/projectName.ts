import type { Session } from '../../../shared/types';

/**
 * The name a session's project goes by: the main checkout's (`repo`) for a session in a linked worktree, else the folder it was launched in. The one place
 * that rule is written; `test/guards/project-label.test.ts` fails on a bare `.project` in the files that draw or order sessions. The title of a session
 * without a name is the exception: it stays the folder, which tells two worktree sessions of one repo apart.
 */
export function projectName(s: Pick<Session, 'project' | 'repo'>): string {
  return s.repo ?? s.project;
}

/** resume-modes.ts — which effort and permission mode a resumed headless session launches with: what the request named, else what its transcript last ran. */

import { EFFORTS, resumePermission } from './spawn.js';
import type { SpawnInput } from './spawn.js';
import { lastSessionEffort, lastSessionPermissionMode } from './transcript.js';
import type { PermissionMode } from '../../shared/types.js';

/** What the request asked for, after `parseSpawnRequest`. */
export interface ResumeModesRequest {
  effort?: SpawnInput['effort'];
  /** Did the request body name a mode? Parse fills in {@link permissionMode} either way, so that field alone cannot say. */
  permissionModeNamed: boolean;
  permissionMode: PermissionMode;
  /** The server's ceiling, `SPAWN_MAX_PERMISSION`. */
  ceiling: unknown;
}

/**
 * Effort: `claude -p --resume` with no `--effort` runs at the CLI's own default (medium on 2.1.295 and 2.1.303, read off this machine's transcripts
 * 2026-10-25), not the effort the session ran at, so a follow-up from the resume composer used to drop a high-effort session to medium mid-task.
 *
 * Permission mode: with none named, parse makes it `auto`, so a plan or acceptEdits session came back from a follow-up with more permissions than it was
 * launched with (#674), and a `default` or `dontAsk` one too (#764). {@link resumePermission} keeps a ladder mode, clamped to today's ceiling, and resumes
 * those two at `plan`.
 */
export function resumeLaunchModes(file: string, req: ResumeModesRequest): Pick<SpawnInput, 'effort' | 'permissionMode'> {
  const recorded = req.effort ? null : lastSessionEffort(file);
  return {
    effort: recorded && (EFFORTS as readonly string[]).includes(recorded) ? recorded : req.effort,
    permissionMode: resumePermission(req.permissionModeNamed ? null : lastSessionPermissionMode(file), req.ceiling, req.permissionMode)
  };
}

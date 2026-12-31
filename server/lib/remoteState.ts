/**
 * remoteState.ts — the runtime on/off switch for remote answers.
 *
 * Three gates decide whether a question waits for a remote answer, each with a
 * distinct job:
 *
 *   1. `REMOTE_ANSWER` (env)  — is the feature available at all? A hard kill
 *                               switch; when false the toggle can't turn it on.
 *   2. this toggle (UI)       — am I accepting remote answers right now?
 *   3. keyboard idle (hook)   — am I actually away from the desk? Checked by
 *                               `ask-remote-hook.sh`, so a question at your desk
 *                               goes straight to the terminal dialog, unless this
 *                               server started the session: it has no dialog.
 *
 * The toggle is persisted because `tsx watch` restarts the server on every edit
 * and a switch you flipped before walking away must survive that. The write fails
 * open: an unwritable path keeps the in-memory value and reports `persisted: false`
 * so the UI can say so.
 *
 * See `docs/subsystems/remote-answer.md`.
 */

import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from './atomic-write.js';
import type { Config } from './config.js';
import { dashboardStateDir } from './paths.js';
import { readFault } from './read-fault.js';
import type { RemoteAnswerState } from '../../shared/types.js';

/** Gitignored, at the repo root (or under `DASHBOARD_STATE_DIR`) — never inside `~/.claude` (read-only under Docker). */
export const STATE_FILE = '.remote-answer.json';

let cached: boolean | null = null;
let persisted = true;

/** Where the toggle file lives: {@link dashboardStateDir}, whatever directory the server was started from. */
export function remoteStatePath(): string {
  return path.join(dashboardStateDir(), STATE_FILE);
}

/** The stored toggle, null when there's nothing usable on disk, undefined when the file could not be read. */
function readStored(): boolean | null | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(remoteStatePath(), 'utf8'));
    return raw && typeof raw === 'object' && typeof raw.enabled === 'boolean' ? raw.enabled : null;
  } catch (e) {
    return readFault(e) === 'failed' ? undefined : null; // absent / malformed — fall back to the env default
  }
}

/**
 * Current state. `available` is the env gate, `enabled` the toggle — the hook is
 * told `remoteAnswer: available && enabled`, which is the only thing it acts on.
 * While the file cannot be read the toggle answers the env default, and the next call reads again.
 */
export function getState(config: Config): RemoteAnswerState {
  if (cached === null) {
    const stored = readStored();
    if (stored !== undefined) cached = stored ?? config.remoteAnswer;
  }
  const enabled = cached ?? config.remoteAnswer;
  return {
    available: config.remoteAnswer,
    enabled,
    remoteAnswer: config.remoteAnswer && enabled,
    persisted
  };
}

/** Flip the toggle. Rejected (null) when the env gate is off. */
export function setEnabled(config: Config, enabled: boolean): RemoteAnswerState | null {
  if (!config.remoteAnswer) return null;
  cached = enabled;
  try {
    writeFileAtomic(remoteStatePath(), JSON.stringify({ enabled }) + '\n');
    persisted = true;
  } catch {
    persisted = false; // read-only fs / container — the toggle still works this run
  }
  return getState(config);
}

/** Test seam: forget the cached value so the next read re-resolves it. */
export function resetState(): void {
  cached = null;
  persisted = true;
}

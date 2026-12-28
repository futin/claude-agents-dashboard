/**
 * launch-account.ts — which login folder a launch runs in, and the launch log's side of the child that follows. A reply stays on the account its session is
 * on, a new session takes the default, and a request that names an account gets that one or a refusal: running somewhere else would spend the wrong
 * account's limit without a word (`docs/subsystems/accounts.md` §Starting and continuing).
 */

import type { ChildProcess } from 'node:child_process';

import { folderAccountUuid, type LoginFolder } from './account-folders.js';
import { canRecordLaunches, cancelLaunch, launchesOf, recordLaunch, type LaunchRecord } from './account-launches.js';
import { ensureLinks } from './account-links.js';
import { accountContext, currentAccount, machineAccounts } from './account-of.js';
import type { KnownAccounts } from './account-store.js';
import { accountEvidence, projectsRoot, type TranscriptRef } from './scan.js';
import { readTranscript, type ParsedTranscript } from './transcript.js';
import { resolveTranscript } from './transcript-listing.js';

/**
 * `folder: null` is a launch no account can be named for: the child then gets the environment it always got. `switched` marks a resume the user moved off the
 * account the session ran on before, the only kind `claude` may be told to accept.
 */
export type LaunchAccount = { folder: LoginFolder | null; switched?: boolean } | { refuse: { status: number; error: string } };

function parsedTranscript(sessionId: string): { ref: TranscriptRef; parsed: ParsedTranscript } | null {
  const ref = resolveTranscript(projectsRoot(), sessionId);
  const parsed = ref ? readTranscript(ref.file) : null;
  return ref && parsed ? { ref, parsed } : null;
}

function sessionAccount(sessionId: string, known: KnownAccounts): string | null {
  const t = parsedTranscript(sessionId);
  const ctx = accountContext({ known });
  return t && ctx ? currentAccount(ctx, accountEvidence(t.ref, t.parsed)) : null;
}

/**
 * Whether the user has agreed that the session's history goes through the login of `uuid`: by naming that account now, or before, which the launch they did it
 * with keeps in the log. The log alone is no consent, since every launch is in it, and the transcript cannot tell, since it goes on naming its first owner.
 */
function userSwitched(sessionId: string, uuid: string, named: boolean): boolean {
  const launches = launchesOf(sessionId);
  const newest = launches.at(-1);
  if (newest?.switched && newest.accountUuid === uuid) return true;
  return named && [parsedTranscript(sessionId)?.parsed.owner ?? null, ...launches.map(l => l.accountUuid)].some(a => a !== uuid);
}

/** The account a request runs on, checked against the disk as it is now. Synchronous, so the answer still holds when the caller launches in the same step. */
export function launchAccount(req: { account?: string; resumeId?: string }): LaunchAccount {
  const refuse = (error: string): LaunchAccount => ({ refuse: { status: 409, error } });
  const known = machineAccounts();
  // Nobody is signed in on this machine, though the desktop app may name accounts: `claude` runs on whatever it finds (an API key, the container's token).
  if (req.account === undefined && known.accounts.every(a => !a.folder)) return { folder: null };

  if (req.account === undefined && req.resumeId === undefined && known.defaultLost) {
    return refuse('the default account cannot be read from ~/.claude/dashboard/accounts.json: pick an account, or repair the file');
  }

  // With one account there is nothing to tell apart, and a transcript that names a former one must not block a reply. Without a default the one account is
  // asked for all the same: its login is not the one plain `claude` finds.
  const several = known.accounts.length > 1;
  const now = req.resumeId !== undefined && (several || known.defaultUuid === null) ? sessionAccount(req.resumeId, known) : null;
  // Beside removed accounts, one left counts as one: a session no known account claims has nowhere else to go on. One of a removed account does, by name.
  const onSession = known.accounts.filter(a => !a.removed).length > 1 || known.accounts.some(a => a.accountUuid === now);
  const uuid = req.account ?? (req.resumeId !== undefined && onSession ? now : known.defaultUuid);
  // No default chosen and no login in `~/.claude`: plain `claude` runs on something no account names (an API key, Bedrock), as it did before.
  if (uuid === null && known.defaultUuid === null) return { folder: null };
  const account = known.accounts.find(a => a.accountUuid === uuid);
  if (!account) return refuse('unknown account');
  const { folder } = account;
  if (!folder) return refuse('account is not signed in');
  // The listing remembers identities by file stat; whose limit gets spent is worth reading the file.
  if (folderAccountUuid(folder.dir) !== account.accountUuid) return refuse('account folder holds another account');
  const switched = req.resumeId !== undefined && several && userSwitched(req.resumeId, account.accountUuid, req.account !== undefined);
  if (!ensureLinks(folder.dir).sharesProjects) return refuse('account does not share its sessions');
  // Unrecorded, the session would go on reading as the account it was on, or as the main one's when it is new. Only what already reads right needs no record,
  // and what reads as nobody's while there is one account to run on.
  const readsRight = folder.main && (req.resumeId === undefined || !several || now === account.accountUuid || (req.account === undefined && !onSession));
  if (!readsRight && !canRecordLaunches()) return refuse('launches cannot be recorded');
  return { folder, switched };
}

/** Whether the session's transcript has anything from after `atMs`. */
function wroteSince(sessionId: string, atMs: number): boolean {
  const ref = resolveTranscript(projectsRoot(), sessionId);
  return ref !== undefined && ref.mtimeMs > atMs;
}

/**
 * Write the launch down once `child` really started, and take it back when it failed before writing anything. A nonzero exit alone does not mean that:
 * `claude -p` exits so on a usage limit too, after a turn that did run on this account.
 */
export function recordWhenStarted(child: ChildProcess, launch: LaunchRecord): void {
  const { sessionId, atMs } = launch;
  let recorded = false;
  child.on('spawn', () => {
    recorded = recordLaunch(launch);
    if (!recorded) console.warn('[dashboard] a launch could not be written to account-launches.jsonl');
  });
  child.on('exit', code => {
    if (recorded && code !== 0 && !wroteSince(sessionId, atMs)) cancelLaunch(sessionId, atMs);
  });
}

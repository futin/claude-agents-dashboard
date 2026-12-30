/**
 * account-of.ts — which account a transcript record, and so a session, belongs to. No single file says it: a transcript names an owner only once, a session
 * can move between accounts, and a copy brings its original's records along. The order the sources are asked in is `docs/subsystems/accounts.md` §Which account
 * a session belongs to. Accounts a source cannot name come back null ("Unknown"), never as a guess: usage would be charged to the wrong one.
 */

import { launchesOf, type LaunchRecord } from './account-launches.js';
import { takenOverBy } from './account-state.js';
import { knownAccounts, type KnownAccounts } from './account-store.js';
import { desktopAccountUuids, desktopStoreIds } from './archived.js';
import { findTranscript, projectsRoot, type AccountEvidence } from './scan.js';
import { readTranscript } from './transcript.js';
import { sharedListing } from './transcript-listing.js';

export interface AccountContext {
  /** Dashboard launches of a session, oldest first. */
  launches(id: string): readonly LaunchRecord[];
  desktopAccount(id: string): string | null;
  /** The account the transcript of `id` names itself, undefined when it was not found or not read; asked only for the original of a copy. */
  ownerOf(id: string): string | null | undefined;
  /**
   * The first account that had a login here, not whoever is signed in to `~/.claude` now; null when there never was a main login to have run the rest. One
   * that came from the desktop app alone is passed over: a terminal session cannot have run on it.
   */
  firstUuid: string | null;
  /** When this machine learned of a second account; null while there is one. Anything older can only be the first account's. */
  secondAddedAtMs: number | null;
}

export interface RecordEvidence {
  sessionId: string;
  atMs: number;
  /** Written by the desktop app. */
  desktop: boolean;
  owner: string | null;
}

/** Every account of this machine, the desktop app's included: what every reader of the account list asks, so they all see the same numbers. */
export function machineAccounts(): KnownAccounts {
  return knownAccounts({ desktopUuids: desktopAccountUuids() });
}

/** The sources, read once for a batch of sessions; null when no account is known. `desktopAccounts` saves a caller that swept the store another sweep. */
export function accountContext(opts: { desktopAccounts?: ReadonlyMap<string, string>; known?: KnownAccounts } = {}): AccountContext | null {
  const known = opts.known ?? machineAccounts();
  if (known.accounts.length === 0) return null;
  const desktop = opts.desktopAccounts ?? desktopStoreIds().accounts;
  const byNumber = [...known.accounts].sort((a, b) => a.number - b.number);
  const first = byNumber.find(a => !a.desktopOnly);
  return {
    launches: id => launchesOf(id),
    desktopAccount: id => desktop.get(id) ?? null,
    ownerOf: id => {
      const root = projectsRoot();
      const ref = findTranscript(root, id, sharedListing(root));
      if (!ref) return undefined; // gone, or its folder could not be listed: neither says that it names nobody
      const read = readTranscript(ref.file);
      return read?.owner ?? (read && !read.partial ? null : undefined);
    },
    firstUuid: known.mainUuid !== null || takenOverBy() !== null ? first?.accountUuid ?? null : null,
    secondAddedAtMs: byNumber[1]?.addedAtMs ?? null
  };
}

/** The account one record was written on, or null when nothing on this machine says. */
export function accountAt(ctx: AccountContext, rec: RecordEvidence): string | null {
  const visited = new Set<string>();
  let { sessionId, owner } = rec;
  for (;;) {
    if (visited.has(sessionId)) return null; // copies that name each other: there is no original to ask
    visited.add(sessionId);
    const launches = ctx.launches(sessionId);
    const copy = launches[0];
    // Older than the copy itself, so it came along from the original.
    if (copy?.copyOf && rec.atMs < copy.atMs) {
      sessionId = copy.copyOf;
      owner = ctx.ownerOf(sessionId) ?? null;
      continue;
    }
    // A session handed to the app runs on the app's login from there on, which neither the launch nor the first owner knows of.
    if (!(rec.desktop && launches.length > 0 && launches[0]!.atMs <= rec.atMs)) {
      const launch = launches.filter(l => l.atMs <= rec.atMs).at(-1);
      if (launch) return launch.accountUuid;
      if (owner) return owner;
    }
    const app = ctx.desktopAccount(sessionId);
    if (app) return app;
    return ctx.secondAddedAtMs === null || rec.atMs < ctx.secondAddedAtMs ? ctx.firstUuid : null;
  }
}

/** The account a session is on now. A launch newer than the last record decides alone: its first turn has not written anything yet. */
export function currentAccount(ctx: AccountContext, s: AccountEvidence): string | null {
  const newest = ctx.launches(s.sessionId).at(-1);
  if (newest && (s.lastRecordMs === null || newest.atMs > s.lastRecordMs)) return newest.accountUuid;
  return accountAt(ctx, { sessionId: s.sessionId, atMs: s.lastRecordMs ?? 0, desktop: s.desktop, owner: s.owner });
}

/** {@link currentAccount} as the scan takes it; undefined with fewer than two accounts, where no row says which one it is on. */
export function rowAccounts(desktopAccounts?: ReadonlyMap<string, string>): ((s: AccountEvidence) => string | null) | undefined {
  const known = machineAccounts();
  if (known.accounts.length < 2) return undefined;
  const ctx = accountContext({ desktopAccounts, known });
  return ctx ? s => currentAccount(ctx, s) : undefined;
}

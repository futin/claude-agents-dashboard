/**
 * git-bin.ts — the one git binary both git runners launch: `git-stats.ts`'s `makeGitRunner` and `git-fetch.ts`'s `makeFetchRunner` (and so
 * `git-quick.ts`'s calls, which go through the latter). Imports `child-run.ts` and nothing else of ours: git-stats imports git-fetch, so the resolver cannot live in either
 * without an import cycle (`test/guards/import-cycles.test.ts`).
 */

import fs from 'node:fs';
import path from 'node:path';

import { ChildTimeoutError, runChildOk } from './child-run.js';

/**
 * Added over `process.env` for every call. `GIT_OPTIONAL_LOCKS=0` keeps `git status` from taking `index.lock` while the user runs git in the same repo;
 * `LC_ALL=C` keeps the output we parse in one language. `git-stats.ts` re-exports it for its runner.
 */
export const GIT_ENV = { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } as const;

/** The `git --exec-path` probe's own timeout — the same 5s `git-stats.ts`'s `GIT_TIMEOUT_MS` gives a Git-view call. */
const PROBE_TIMEOUT_MS = 5000;

/**
 * The git binary `--exec-path` names, or `git` when there is none. On macOS `/usr/bin/git` is an xcrun shim that looks the real binary up on every call:
 * ~46ms per `git remote` against ~15ms for the binary itself, and 1050ms against 345ms for 88 at once (2026-11-10), which is one `GET /api/git-stats` of
 * 11 pins. Elsewhere `<exec-path>/git` is the same binary `git` already is, so nothing changes. `probe` answers `git --exec-path`'s stdout.
 * Never rejects: every failure falls back to `git`, which is what lets {@link gitBin}'s callers await it without a catch.
 */
export async function resolveGitBin(probe: () => Promise<string>, isExecutable: (file: string) => boolean): Promise<string> {
  try {
    const dir = (await probe()).trim();
    if (!dir) return 'git';
    const candidate = path.join(dir, 'git');
    return isExecutable(candidate) ? candidate : 'git';
  } catch {
    return 'git';
  }
}

/**
 * {@link resolveGitBin}, asked once. A probe that timed out answers `git` to those who waited for it and is then forgotten: a machine that was slow once must
 * not pay the shim on every call for as long as the process runs.
 */
export function memoGitBin(probe: () => Promise<string>, isExecutable: (file: string) => boolean): () => Promise<string> {
  let resolved: Promise<string> | null = null;
  return () => resolved ??= resolveGitBin(() => probe().catch((e: unknown) => {
    if (e instanceof ChildTimeoutError) resolved = null;
    throw e;
  }), isExecutable);
}

/** The git binary to launch, from the real `git --exec-path`. */
export const gitBin = memoGitBin(
  () => runChildOk('git', ['--exec-path'], { env: { ...process.env, ...GIT_ENV }, timeoutMs: PROBE_TIMEOUT_MS }),
  file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; } },
);

/**
 * account-launches.ts — `~/.claude/dashboard/account-launches.jsonl`: one line per session the dashboard started, continued or copied on an account. A
 * continued session's transcript keeps naming its first account, so this log is the only thing on disk that knows a session moved, and it is what a badge
 * and a later reply go by, also after a restart (`docs/subsystems/accounts.md`). Append-only and never trimmed: a line is about 150 bytes.
 */

import fs from 'node:fs';
import path from 'node:path';

import { accountDataDir } from './account-folders.js';
import { writableHere } from './account-store.js';
import { readFault, readRefused } from './read-fault.js';

export interface LaunchRecord {
  sessionId: string;
  accountUuid: string;
  /** Just before the process started, so every record it writes is later. */
  atMs: number;
  /** The session this one was copied from. */
  copyOf?: string;
  /** The user moved the session here from another account, or this is a reply to one they moved: Claude may be told to accept the switch. */
  switched?: true;
}

const NONE: readonly LaunchRecord[] = [];

/** The parsed log, kept while the file's size and mtime stand still: it is asked once per session on every poll. */
let cache: { key: string; bySession: Map<string, LaunchRecord[]> } | null = null;
let reads = 0;

/** Test seam: how often the file has been read. */
export function launchLogReads(): number {
  return reads;
}

function logFile(homeDir?: string): string {
  return path.join(accountDataDir(homeDir), 'account-launches.jsonl');
}

function parseLog(text: string): Map<string, LaunchRecord[]> {
  const out = new Map<string, LaunchRecord[]>();
  for (const line of text.split('\n')) {
    let rec: Partial<LaunchRecord> & { failed?: unknown } | null;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || typeof rec.sessionId !== 'string' || typeof rec.atMs !== 'number') continue;
    const { sessionId, atMs, accountUuid, copyOf, switched } = rec;
    const list = out.get(sessionId) ?? [];
    if (rec.failed === true) {
      out.set(sessionId, list.filter(r => r.atMs !== atMs));
    } else if (typeof accountUuid === 'string') {
      list.push({ sessionId, accountUuid, atMs, ...(typeof copyOf === 'string' ? { copyOf } : {}), ...(switched === true ? { switched } : {}) });
      out.set(sessionId, list);
    }
  }
  for (const list of out.values()) list.sort((a, b) => a.atMs - b.atMs);
  return out;
}

/** The log by session. Throws when there is none or it cannot be read. */
function readLog(homeDir?: string): Map<string, LaunchRecord[]> {
  const file = logFile(homeDir);
  const st = fs.statSync(file);
  const key = `${file}:${st.ino}:${st.size}:${st.mtimeMs}`;
  if (cache?.key !== key) {
    reads++;
    cache = { key, bySession: parseLog(fs.readFileSync(file, 'utf8')) };
  }
  return cache.bySession;
}

/** {@link launchesOf}, with undefined for a log that could not be read: the session may then have been launched on any account (#949). */
export function readLaunches(sessionId: string, homeDir?: string): readonly LaunchRecord[] | undefined {
  try {
    return readLog(homeDir).get(sessionId) ?? NONE;
  } catch (e) {
    return readFault(e) === 'failed' ? undefined : NONE; // NONE: no log yet
  }
}

/** The launches of one session, oldest first; empty for a session the dashboard never started, and while the log cannot be read. */
export function launchesOf(sessionId: string, homeDir?: string): readonly LaunchRecord[] {
  return readLaunches(sessionId, homeDir) ?? NONE;
}

/**
 * Whether the log could not be read now and may be at the next call, so that whoever keeps something by it should wait. False for one refused for want of
 * permission: that does not pass by itself, so the other sources have to do ({@link readRefused}).
 */
export function launchesPending(homeDir?: string): boolean {
  try {
    readLog(homeDir);
    return false;
  } catch (e) {
    return readFault(e) === 'failed' && !readRefused(e);
  }
}

/** Whether the log ends inside a line, as a crash mid-write leaves it: the next record then needs a line of its own. */
function endsMidLine(file: string): boolean {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return false; }
  try {
    const { size } = fs.fstatSync(fd);
    const last = Buffer.alloc(1);
    return size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  } finally {
    fs.closeSync(fd);
  }
}

function append(line: object, homeDir?: string): boolean {
  const file = logFile(homeDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${endsMidLine(file) ? '\n' : ''}${JSON.stringify(line)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** Write one launch down. False when the log cannot be written; never throws. */
export function recordLaunch(rec: LaunchRecord, homeDir?: string): boolean {
  return append(rec, homeDir);
}

/** Take back the launch of `sessionId` at `atMs`: its process ended before it wrote anything, so the session never moved. */
export function cancelLaunch(sessionId: string, atMs: number, homeDir?: string): void {
  append({ sessionId, atMs, failed: true }, homeDir);
}

/** Whether a launch could be written down. Asked before one on any but the main account, and before a reply on the main one to a session that reads as another's. */
export function canRecordLaunches(homeDir?: string): boolean {
  return writableHere(logFile(homeDir));
}

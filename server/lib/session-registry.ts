/**
 * session-registry.ts — whether a session's own `claude` process is alive, for `SessionDetail.parentLive` (#588 D3).
 *
 * The process probe's argv read (`ProcProbe.liveSessionIds`) only knows ids passed as `--session-id`/`--resume`/`-r`, so a plain `claude` started in a terminal
 * would read dead. Claude Code also writes a registry, `sessions/<pid>.json` in the config folder it runs on (`{ pid, sessionId, cwd, kind, status, … }`); an entry whose `pid`
 * is a live `claude` pid proves its `sessionId` live. A disk read — no new outbound kind. The directory also holds `<pid>.<hash>.key` files, which are
 * never opened.
 */

import fs from 'node:fs';
import path from 'node:path';

import { signedInFolders } from './account-folders.js';
import { claudeHome } from './paths.js';
import type { ProcProbe } from './scan.js';

/**
 * sessionId → pids, from every parsable `*.json` entry carrying a string `sessionId` and a numeric `pid`, over the registries of every signed-in
 * folder, two on one account included. null when the main one cannot be read, ENOENT included: a Claude Code build that writes no registry cannot prove a
 * session absent. Another account's folder without one has only never run a session.
 */
export function readSessionRegistry(homeDir?: string): Map<string, string[]> | null {
  const folders = signedInFolders(homeDir);
  const main = folders.find(f => f.main)?.dir ?? claudeHome(homeDir);
  const out = new Map<string, string[]>();
  if (!addRegistry(out, main)) return null;
  for (const { dir } of folders) if (dir !== main) addRegistry(out, dir);
  return out;
}

/** {@link readSessionRegistry} of one login folder; empty when it cannot be read. */
export function folderSessions(dir: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  addRegistry(out, dir);
  return out;
}

/** Add one folder's entries to `out`; false when its `sessions/` cannot be read. */
function addRegistry(out: Map<string, string[]>, folder: string): boolean {
  const dir = path.join(folder, 'sessions');
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return false; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let rec: any;
    try { rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    if (!rec || typeof rec.sessionId !== 'string' || typeof rec.pid !== 'number' || !Number.isFinite(rec.pid)) continue;
    const pid = String(rec.pid);
    const pids = out.get(rec.sessionId);
    if (!pids) out.set(rec.sessionId, [pid]);
    else if (!pids.includes(pid)) pids.push(pid);
  }
  return true;
}

/**
 * `true` when the argv read names `id` or a registry pid for `id` is a live `claude` pid; `false` only when every source answered and none matched;
 * otherwise `null`. Pure.
 */
export function parentLiveOf(id: string, probe: ProcProbe | null, registry: Map<string, string[]> | null): boolean | null {
  if (probe?.liveSessionIds?.has(id)) return true;
  const pids = registry?.get(id);
  if (pids && probe?.claudePids && pids.some(p => probe.claudePids!.has(p))) return true;
  if (!probe || !probe.liveSessionIds || !probe.claudePids || !registry) return null;
  return false;
}

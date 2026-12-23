/**
 * Two fixture logins over a real server: a fake usage endpoint that answers by token and a token source keyed by login folder. Nothing here reads the real
 * Keychain, starts `claude` or leaves this machine.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { clearAccountCache } from '../server/lib/account.js';
import { accountUsage, resetAccountUsage } from '../server/lib/account-usage.js';
import type { AutoRenewOptions } from '../server/lib/token-refresh.js';
import { resetUsageCache, setUsageCycleDeps, type TokenState, type UsageCycleDeps } from '../server/lib/usage.js';
import { resetRecorder } from '../server/lib/usage-history.js';
import { resetLedgerRecorder } from '../server/lib/usage-ledger.js';
import { resetPaceStore } from '../server/lib/usage-pace.js';
import { withServer, type Harness } from './api-harness.js';

export const A = 'aaaaaaaa-1111-4111-8111-111111111111';
export const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const ENV = 'SHOW_USAGE=true\nSKIP_PROC_SCAN=true\n';

export type Answer = { fiveHour: number; sevenDay: number; resetsAt?: string | null; weekResetsAt?: string | null } | 'hang' | number;

export interface Bed {
  h: Harness;
  folderB: string;
  /** What the endpoint says to `tok-a`, `tok-b` and `tok-plain`. */
  answers: Record<string, Answer>;
  /** What each folder's token source says, by account; `plain` is the source of a machine with no account. */
  tokens: Record<string, TokenState>;
  renewals: AutoRenewOptions[];
  signOut(name: string): void;
}

export async function until(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (ok()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error(`never happened: ${what}`);
}

export async function bed(fn: (b: Bed) => Promise<void>, opts: { accounts?: 0 | 1 | 2 | 'b'; env?: string; deps?: Partial<UsageCycleDeps> } = {}): Promise<void> {
  const prevDir = process.env.CLAUDE_CONFIG_DIR;
  const prevBase = process.env.CLAUDE_USAGE_BASE_URL;
  delete process.env.CLAUDE_CONFIG_DIR;
  const answers: Bed['answers'] = {
    'tok-a': { fiveHour: 10, sevenDay: 42 }, 'tok-b': { fiveHour: 1, sevenDay: 0 }, 'tok-plain': { fiveHour: 7, sevenDay: 8 }
  };
  const server = http.createServer((req, res) => {
    const a = answers[String(req.headers.authorization).replace('Bearer ', '')];
    if (a === 'hang') return;
    if (a === undefined || typeof a === 'number') return void res.writeHead(a ?? 500).end('{}');
    res.writeHead(200).end(JSON.stringify({
      five_hour: { utilization: a.fiveHour, resets_at: a.resetsAt ?? null }, seven_day: { utilization: a.sevenDay, resets_at: a.weekResetsAt ?? null }
    }));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  process.env.CLAUDE_USAGE_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await withServer(opts.env ?? ENV, async h => {
      const signIn = (name: string, uuid: string, fullName: string): string => {
        const dir = path.join(h.home, name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(name === '.claude' ? path.join(h.home, '.claude.json') : path.join(dir, '.claude.json'),
          JSON.stringify({ oauthAccount: { accountUuid: uuid, fullName, emailAddress: `${fullName}@example.com` } }));
        return dir;
      };
      const count = opts.accounts ?? 2;
      if (count === 1 || count === 2) signIn('.claude', A, 'Ann');
      const folderB = path.join(h.home, '.claude-b');
      if (count === 2 || count === 'b') signIn('.claude-b', B, 'Ben');
      const tokens: Bed['tokens'] = {
        [A]: { state: 'ok', token: 'tok-a' }, [B]: { state: 'ok', token: 'tok-b' }, plain: { state: 'ok', token: 'tok-plain' }
      };
      const renewals: AutoRenewOptions[] = [];
      resetUsageCache();
      resetAccountUsage();
      resetPaceStore();
      resetRecorder();
      resetLedgerRecorder();
      clearAccountCache();
      setUsageCycleDeps({
        readToken: async folder => tokens[folder?.accountUuid ?? 'plain']!,
        autoRenew: async o => { renewals.push(o); },
        ...opts.deps
      });
      const signOut = (name: string): void => fs.rmSync(name === '.claude' ? path.join(h.home, '.claude.json') : path.join(h.home, name, '.claude.json'));
      await fn({ h, folderB, answers, tokens, renewals, signOut });
    });
  } finally {
    setUsageCycleDeps(null);
    resetUsageCache();
    resetAccountUsage();
    resetPaceStore();
    resetRecorder();
    resetLedgerRecorder();
    clearAccountCache();
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    if (prevDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevDir;
    if (prevBase === undefined) delete process.env.CLAUDE_USAGE_BASE_URL; else process.env.CLAUDE_USAGE_BASE_URL = prevBase;
  }
}

export const read = (uuid: string): [number | null | undefined, number | null | undefined] => {
  const u = accountUsage(uuid).usage;
  return [u?.fiveHour.utilization, u?.sevenDay.utilization];
};
export const settled = (...uuids: string[]): Promise<void> => until('a first reading', () => uuids.every(u => accountUsage(u).status !== 'unavailable'));

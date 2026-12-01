/**
 * Every pin-row and desktop-store reader waits for the startup warms instead of doing their pass inline on the event loop (#662): with a warm held in
 * flight, each route stays unanswered until it is released, and the request itself then classifies no desktop record and parses no project dir's newest
 * transcript. Driven through the real route table.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { testAsync, userRecord, withServer } from '../api-harness.js';
import type { Harness, Reply } from '../api-harness.js';
import {
  appSessionsRoot, archivedSessionIds, desktopClassifications, holdDesktopWarm, resetArchivedCache
} from '../../server/lib/archived.js';
import { encodeProjectDir, holdCwdWarm, resetProjectCwdsCache, warmProjectCwds } from '../../server/lib/management.js';
import { overrideOpenFolder } from '../../server/lib/open-folder.js';
import { overrideClaudeRoots } from '../../server/lib/paths.js';
import { resetSettings } from '../../server/lib/settings.js';
import { transcriptMemoStats } from '../../server/lib/transcript.js';
import { resetListingCache } from '../../server/lib/transcript-listing.js';

const ENV = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\nCLAUDE_BIN=/bin/echo\n';
/** How long a held route must stay unanswered: an ungated handler answers a local request in a few ms. */
const HELD_MS = 150;
const SESSION_ID = '11111111-1111-4111-8111-111111111111';

/** A project cwd under `$HOME/projs/<name>`, with one fresh transcript. */
function plantProject(h: Harness, name: string): { dirName: string; cwd: string; id: string } {
  const cwd = path.join(h.home, 'projs', name);
  fs.mkdirSync(cwd, { recursive: true });
  const dirName = encodeProjectDir(cwd);
  const dir = path.join(h.home, '.claude', 'projects', dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION_ID}.jsonl`), JSON.stringify(userRecord(`${name}-u1`, 'hi', cwd)) + '\n');
  return { dirName, cwd, id: SESSION_ID };
}

/** Three desktop-store records under the harness HOME. Returns their paths. */
function plantStore(h: Harness): string[] {
  const dir = path.join(appSessionsRoot(h.home), 'install-1', 'account-1');
  fs.mkdirSync(dir, { recursive: true });
  return [0, 1, 2].map(i => {
    const f = path.join(dir, `local_w${i}.json`);
    fs.writeFileSync(f, JSON.stringify({ sessionId: `local_w${i}`, cliSessionId: `w${i}`, isArchived: i === 0 }));
    return f;
  });
}

interface Route { name: string; path: (p: { dirName: string; id: string; file: string }) => string; method?: string; body?: (p: { dirName: string }) => unknown; status: number }

const job = ['---', 'cron: "0 9 * * *"', 'run: claude', 'enabled: true', 'foreach: pinned', '---', '/git-sync', ''].join('\n');

/** The readers #662 converted, each with the status it answers once released. */
const ROUTES: Route[] = [
  { name: 'GET /api/configs', path: () => '/api/configs', status: 200 },
  { name: 'GET /api/configs/project', path: p => `/api/configs/project?dir=${encodeURIComponent(p.dirName)}`, status: 200 },
  { name: 'GET /api/configs/file', path: p => `/api/configs/file?path=${encodeURIComponent(p.file)}`, status: 200 },
  { name: 'GET /api/sessions/:id/row', path: p => `/api/sessions/${p.id}/row`, status: 200 },
  { name: 'POST /api/spawn (resume)', path: () => '/api/spawn', method: 'POST', body: () => ({ prompt: 'go', resume: '44444444-4444-4444-8444-444444444444' }), status: 400 },
  { name: 'POST /api/pins', path: () => '/api/pins', method: 'POST', body: p => ({ dirName: p.dirName, pinned: true }), status: 200 },
  { name: 'POST /api/git-quick', path: () => '/api/git-quick', method: 'POST', body: () => ({ dirName: '-not-pinned', op: 'pull' }), status: 404 },
  { name: 'POST /api/open-folder', path: () => '/api/open-folder', method: 'POST', body: () => ({ path: '/not/a/pin' }), status: 403 },
  { name: 'POST /api/routines/validate', path: () => '/api/routines/validate', method: 'POST', body: () => ({ name: 'nightly', text: job }), status: 200 },
  { name: 'GET /api/codegraph', path: () => '/api/codegraph', status: 200 },
];

/** Whether `reply` settles within `ms`. */
async function settlesWithin(reply: Promise<Reply>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout;
  const late = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); });
  return Promise.race([reply.then(() => true as const), late]).finally(() => clearTimeout(timer));
}

async function withFixture(fn: (h: Harness, p: { dirName: string; id: string; file: string; records: string[] }) => Promise<void>): Promise<void> {
  overrideClaudeRoots([]);
  // open-folder answers 501 off macOS before it reads pins, so CI's Linux runner never reached the await; pin the gate and stub `open` instead.
  overrideOpenFolder({ platform: 'darwin', run: async () => {} });
  try {
    await withServer(ENV, async h => {
      resetSettings();
      resetArchivedCache();
      resetProjectCwdsCache();
      resetListingCache();
      const { dirName, id } = plantProject(h, 'proj');
      const file = path.join(h.home, '.claude', 'CLAUDE.md');
      fs.writeFileSync(file, '# memory\n');
      const records = plantStore(h);
      try { await fn(h, { dirName, id, file, records }); } finally {
        resetSettings();
        resetArchivedCache();
        resetProjectCwdsCache();
        resetListingCache();
      }
    });
  } finally {
    overrideClaudeRoots(null);
    overrideOpenFolder({ platform: null, run: null });
  }
}

function send(h: Harness, route: Route, p: { dirName: string; id: string; file: string }): Promise<Reply> {
  const body = route.body ? JSON.stringify(route.body(p)) : undefined;
  return h.req(route.path(p), route.method ? { method: route.method, body } : {});
}

export async function run(): Promise<number> {
  console.log('\n=== pin and desktop-store readers await the warms (#662) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  for (const route of ROUTES) {
    check(await testAsync(`${route.name}: waits for a held desktop-store warm and classifies 0 records itself`, async () => {
      await withFixture(async (h, p) => {
        const release = holdDesktopWarm();
        let reply: Promise<Reply>;
        try {
          reply = send(h, route, p);
          assert.equal(await settlesWithin(reply, HELD_MS), false, 'answered while the desktop warm was still in flight');
          // Play the warm: classify the store the way it would, then release it.
          archivedSessionIds();
        } finally { release(); }
        const before = desktopClassifications();
        const r = await reply;
        assert.equal(r.status, route.status);
        assert.equal(desktopClassifications(), before, 'the request path classified desktop records itself');
      });
    }));
  }

  for (const route of ROUTES.filter(r => r.name !== 'GET /api/sessions/:id/row')) {
    check(await testAsync(`${route.name}: waits for a held cwd warm and parses no project transcript itself`, async () => {
      await withFixture(async (h, p) => {
        await warmProjectCwds({ root: path.join(h.home, '.claude', 'projects') });
        archivedSessionIds();
        const release = holdCwdWarm();
        let reply: Promise<Reply>;
        let before: number;
        try {
          reply = send(h, route, p);
          assert.equal(await settlesWithin(reply, HELD_MS), false, 'answered while the cwd warm was still in flight');
          before = transcriptMemoStats().scans;
        } finally { release(); }
        const r = await reply;
        assert.equal(r.status, route.status);
        assert.equal(transcriptMemoStats().scans, before, 'the request path parsed a project transcript itself');
      });
    }));
  }

  check(await testAsync('the by-name resolver sweeps no desktop store (configs/project); the pin-row list does (configs) — its mirror', async () => {
    await withFixture(async (h, p) => {
      archivedSessionIds();
      // Move one record's mtime, so a sweep would have to re-classify it.
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(p.records[1]!, later, later);
      const before = desktopClassifications();
      assert.equal((await h.req(`/api/configs/project?dir=${encodeURIComponent(p.dirName)}`)).status, 200);
      assert.equal(desktopClassifications(), before, 'resolveProject swept the desktop store');
      assert.equal((await h.req('/api/configs')).status, 200);
      assert.equal(desktopClassifications(), before + 1, 'the recent-projects list must still read the archive set');
    });
  }));

  console.log(`\npin warms: ${ok}/${total} passed`);
  return total - ok;
}

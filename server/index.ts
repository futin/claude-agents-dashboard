#!/usr/bin/env node
/**
 * index.ts — HTTP entry for the Claude Agents Dashboard.
 *
 * Routes:
 *   GET  /api/sessions          → JSON session snapshot (see api.ts)
 *   GET  /api/sessions/:id      → one session's subagent activity
 *   GET  /api/sessions/:id/chat → a page of that session's chat history
 *   GET/POST /api/settings      → the non-per-device settings (see lib/settings.ts)
 *   GET/POST /api/pins          → pinned projects, listed past LOOKBACK_HOURS (see api.ts)
 *   POST /api/pins/order        → the whole pin list in a new order (see api.ts)
 *   POST /api/open-folder       → open a pinned project's folder in Finder (macOS; see api.ts)
 *   GET/POST /api/routines     → the routine ledger / a new job (see api.ts, lib/routine-*.ts)
 *   GET  /api/routines/runs    → folded runs of a window plus stats
 *   POST /api/routines/{validate,reconcile,reveal} → check a file as typed / reconcile the OS / open the folder
 *   GET/PUT/PATCH/DELETE /api/routines/:name → one job's file; POST …/:name/run and …/:name/stop
 *   GET  /api/sessions/:id/row  → one Session row for any transcript, no lookback
 *   GET  /api/sessions/:id/proposals → the tasks a session proposed (see lib/proposals.ts); POST …/:taskId/start and …/:taskId/hide
 *   GET  /api/git-stats         → local git state of each pinned project (see lib/git-stats.ts)
 *   POST /api/git-fetch         → fetch every pinned repo's origin now (see lib/git-fetch.ts)
 *   POST /api/git-quick         → fast-forward pull or push of one pinned repo, no session (see lib/git-quick.ts)
 *   GET  /api/accounts          → every account with its limits (see lib/account-*.ts)
 *   POST /api/accounts/:uuid    → name, badge, colour; also …/:uuid/remove, …/default, …/sign-in and …/sign-in/cancel
 *   GET  /api/usage/{profile,rates,history} → the Usage pages, of ?account=<uuid> or the default account
 *   GET  /api/usage/accounts  → tokens of the last 7 days by account
 *   GET  /api/releases          → the dashboard's own releases from its local tags (see lib/releases.ts)
 *   GET  /api/dismiss           → a tapped desk push lands here; the page closes itself
 *   GET  /api/hub/widgets       → Lookout hub catalog (see lib/hub-widgets.ts)
 *   GET  /api/hub/widgets/:id   → one widget's data (?account= on usage and sessions); /:id/params/account/options lists the accounts
 *   POST /api/hub/widgets/...   → action paths; the write gate, then 404 — no actions are declared
 *   everything else             → static files from client/dist (production build)
 *
 * In development you visit the Vite dev server (default :5174), which proxies
 * /api here; this server only needs to answer the API. In production, run
 * `pnpm build` then `pnpm start` — this server serves the built client too.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';

import { linkLoginFolders } from './lib/account-links.js';
import { putNewest } from './lib/bounded-map.js';
import { allowedHostsWarning, claudeCommand, loadConfig } from './lib/config.js';
import type { Config } from './lib/config.js';
import {
  serveSessions, serveSessionDetail, serveSessionChat, serveSessionSpend, serveSpendBatch,
  serveConfigsIndex, serveConfigsProject, serveConfigsFile,
  serveAnalytics, serveHealth, serveDismiss, serveQuestionWait, serveSessionQuestion, serveSessionAnswer,
  serveRemoteAnswerToggle, servePermissionNotify,
  servePlanWait, serveSessionPlan, serveSessionPlanAnswer, serveSessionPr, serveSessionProposals, serveProposalStart, serveProposalHide,
  serveMessageWait, serveSessionMessage, serveSessionMessageAnswer,
  serveAccounts, serveAccountPatch, serveAccountDefault, serveAccountSignIn, serveAccountSignInCancel, serveAccountRemove,
  serveSettingsRead, serveSettingsWrite, servePinsRead, servePinsWrite, servePinsOrder, serveGitStats, serveGitFetch, serveGitQuick,
  serveNotifyEvent, serveNotifyTest,
  serveTranscribe, serveSpawn, serveSpawnStop, serveSessionStop, serveUsageProfile, serveUsageRates, serveUsageHistory, serveAccountTokens, usageAccountParam,
  serveAccount, serveReleases, serveHub, serveOpenFolder,
  serveRoutines, serveRoutineRuns, serveRoutineRead, serveRoutineWrite, serveRoutineCreate, serveRoutineDelete,
  serveRoutinePatch,
  serveRoutineReconcile, serveRoutineRun, serveRoutineStop, serveRoutineReveal, serveRoutineValidate, serveSessionRow
} from './api.js';
import { startRoutines, stopRoutines } from './lib/routine-boot.js';
import { createDashboardHub } from './lib/hub-widgets.js';
import { startGitFetchTimer } from './lib/git-fetch.js';
import { warmDesktopStore } from './lib/archived.js';
import { warmProjectCwds } from './lib/management.js';
import { warmDefaultSessionTasks } from './lib/scan-snapshot.js';
import { probeSpawn } from './lib/spawn.js';
import { hookStopSignals } from './lib/stop-signals.js';
import { probeTranscribe } from './lib/transcribe.js';
import { crossSiteWrite, FRAME_HEADERS, hostAllowed } from './lib/request-guard.js';
import type { RequestGuardError } from '../shared/types.js';
import { armUsageAlerts } from './lib/usage-alerts.js';
import { servedUsageDir, startAccountRecording } from './lib/account-usage.js';
import { setUsageAutoRefresh } from './lib/usage.js';

const config = loadConfig();
// Arm automatic OAuth-token renewal. Gated on showUsage too: with usage off
// nothing ever reads the token, so there is nothing to renew.
setUsageAutoRefresh(config.showUsage && config.usageAutoRefresh, claudeCommand(config));
const isProd = process.env.NODE_ENV === 'production';
const clientDist = path.join(process.cwd(), 'client', 'dist');

/**
 * A rejected promise nobody awaited must not end a dashboard that a dozen
 * sessions are being watched through.
 *
 * A request's own failure does not come here: `createRequestListener` hands every handler's promise to `answerFailure`, which answers the client. This is
 * the floor for the promises no request owns — a warm or a probe started below, a timer's work, an async callback that runs after its handler has returned. On
 * Node's default `unhandledRejection: throw`, one of them would take the whole process down. It deliberately only **logs**: an unhandled rejection is a bug
 * to fix, not a reason to stop serving. Same log prefix as `api.ts`'s own catch blocks, so it lands in one grep.
 *
 * Not an `uncaughtException` handler: swallowing genuine synchronous throws process-wide would keep a possibly-broken process alive, which is a different
 * and worse trade.
 */
process.on('unhandledRejection', (reason: unknown) => {
  console.error('[dashboard] unhandled rejection:', reason instanceof Error ? reason.stack || reason.message : reason);
});

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

/**
 * Resolve a request path to a file inside `root`, or to the SPA fallback.
 *
 * Two things here are load-bearing and easy to undo by accident:
 *
 * 1. The containment test compares against `root + path.sep`, not bare `root`.
 *    `path.join(root, '../dist-secret/x')` collapses the `..` itself and yields
 *    `<parent>/dist-secret/x`, which *is* a legitimate string prefix of
 *    `<parent>/dist` — so a bare `startsWith` reads a sibling directory whose
 *    name merely begins with `dist` as "inside the dist root" and serves it.
 *    A `client/dist-old` or `client/dist.bak` left behind by a build is all it
 *    takes, and this listener binds every interface, in dev as well as prod.
 * 2. Decoding goes through `decodePath`, never `decodeURIComponent` directly.
 *    A raw call throws `URIError` on `%ZZ`, a 500 for what is only a path
 *    nothing has — the failure `decodePath` exists to prevent. Undecoded is
 *    not an option either: without decoding, an asset named `my app.css` is
 *    looked up as the literal `my%20app.css`.
 *
 * Split out of `serveStatic` so both halves are testable without a socket.
 */
export function resolveStaticPath(urlPath: string, root: string = clientDist): string {
  const fallback = path.join(root, 'index.html');
  const decoded = decodePath(urlPath.split('?')[0].replace(/^\/+/, ''));
  if (decoded === null) return fallback;
  const filePath = path.join(root, decoded || 'index.html');
  // The root itself is in-bounds; the isFile check below rejects it as a directory.
  if (filePath !== root && !filePath.startsWith(root + path.sep)) return fallback;
  return filePath;
}

/** The types worth packing; pictures and fonts are packed already. */
const GZIP_TYPES = new Set(['.html', '.js', '.css', '.json', '.svg']);

/** Whether an `Accept-Encoding` value takes gzip: named, or under `*`, and not at `q=0`. A named entry outranks `*`. */
function acceptsGzip(accept: string | string[] | undefined): boolean {
  const q = new Map<string, number>();
  for (const entry of String(accept ?? '').toLowerCase().split(',')) {
    const [name, ...params] = entry.split(';').map(s => s.trim());
    const weight = params.find(p => p.startsWith('q='));
    q.set(name, weight === undefined ? 1 : Number(weight.slice(2)));
  }
  return (q.get('gzip') ?? q.get('*') ?? 0) > 0;
}

/** Whether an `If-None-Match` value holds `etag`, compared weakly. Ours holds no comma, so the list splits on them. */
function holdsEtag(ifNoneMatch: string | undefined, etag: string): boolean {
  const opaque = (tag: string): string => tag.trim().replace(/^W\//, '');
  return (ifNoneMatch ?? '').split(',').some(tag => tag.trim() === '*' || opaque(tag) === opaque(etag));
}

/** How many packed files are held: a few builds' worth, since a rebuild under a running server gives every changed asset a new name. */
const PACKED_MAX = 128;
/** Each packed file's latest bytes, or the packing under way, by path: packing them again on every load would be waste. */
const packed = new Map<string, { size: number; mtimeMs: number; body: Promise<Buffer> }>();

/** `file` gzipped, packed once per size and mtime. Rejects when the file cannot be read or packed, and then holds nothing. */
function gzipped(file: string, st: fs.Stats): Promise<Buffer> {
  const held = packed.get(file);
  if (held && held.size === st.size && held.mtimeMs === st.mtimeMs) {
    putNewest(packed, file, held, PACKED_MAX);
    return held.body;
  }
  const body = fs.promises.readFile(file).then(buf => new Promise<Buffer>((resolve, reject) => {
    zlib.gzip(buf, (e, out) => { if (e) reject(e); else resolve(out); });
  }));
  const entry = { size: st.size, mtimeMs: st.mtimeMs, body };
  putNewest(packed, file, entry, PACKED_MAX);
  body.catch(() => { if (packed.get(file) === entry) packed.delete(file); });
  return body;
}

/** The stat of a regular file, or null for anything this server cannot serve: nothing there, a directory, EACCES, ENOTDIR, ELOOP. */
function statFile(file: string): fs.Stats | null {
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    return st?.isFile() ? st : null;
  } catch {
    return null;
  }
}

/**
 * Serve a file from client/dist, falling back to index.html (SPA-style).
 *
 * One stat per file, never an `existsSync` then a `statSync`: a `pnpm build` under a running `pnpm start` deletes assets between the two. A file that
 * vanishes after the stat is the read's error, answered 404 below.
 *
 * What the browser may keep follows the file that is served, never the URL asked for. Names under `assets/` carry a content hash, so those are kept for good;
 * a missing asset gets the page, and must not be kept under the asset's name. Everything else is asked for again each time, and the ETag makes that a 304.
 */
export async function serveStatic(
  urlPath: string, res: http.ServerResponse, root: string = clientDist, headers: http.IncomingHttpHeaders = {}
): Promise<void> {
  let filePath = resolveStaticPath(urlPath, root);
  let st = statFile(filePath);
  if (!st) {
    filePath = path.join(root, 'index.html');
    st = statFile(filePath);
  }
  if (!st) return noBuild(res);

  const ext = path.extname(filePath);
  const packs = GZIP_TYPES.has(ext);
  const etag = `W/"${st.size.toString(16)}-${st.mtimeMs.toString(16)}"`;
  const caching = {
    'Cache-Control': filePath.startsWith(path.join(root, 'assets') + path.sep) ? 'public, max-age=31536000, immutable' : 'no-cache',
    'ETag': etag,
    ...(packs ? { 'Vary': 'Accept-Encoding' } : {})
  };
  if (holdsEtag(headers['if-none-match'], etag)) {
    res.writeHead(304, caching);
    res.end();
    return;
  }

  const zipped = packs && acceptsGzip(headers['accept-encoding']) ? await gzipped(filePath, st).catch(() => null) : null;
  const body = zipped ?? await fs.promises.readFile(filePath).catch(() => null);
  if (!body) return noBuild(res);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream', ...caching, ...(zipped ? { 'Content-Encoding': 'gzip' } : {})
  });
  res.end(body);
}

/** No file to serve, not even the page. */
function noBuild(res: http.ServerResponse): void {
  res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
  res.end('Not found. Run `pnpm build` first, or use `pnpm dev`.');
}

/** The write endpoints are POST-only; everything else here is method-agnostic, bar `/api/routines/:name`, which names its own `allow`. */
function methodNotAllowed(res: http.ServerResponse, allow = 'POST'): void {
  res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': allow, 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: 'method not allowed' }));
}

/**
 * `decodeURIComponent` throws a `URIError` on malformed percent-encoding (e.g. a lone `%ZZ`), before any handler and before even `refuseWrite`. That is the
 * client's mistake, so every site that pulls an id out of the URL below goes through this and answers 400, instead of calling `decodeURIComponent`
 * directly and leaving the throw to `answerFailure`, which would report a server fault. Before that floor, one such request ended the process.
 */
export function decodePath(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** `new URL` on the raw request target, or null where it would throw (see the listener). */
export function parseRequestUrl(raw: string | undefined): URL | null {
  try {
    return new URL(raw || '/', 'http://local');
  } catch {
    return null;
  }
}

/** An /api path no route claims, or one asked for something that is not there. */
function notFound(res: http.ServerResponse, error = 'not found'): void {
  res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error }));
}

/** A URL segment that failed to decode (see `decodePath`). */
function badRequest(res: http.ServerResponse): void {
  res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: 'bad path encoding' }));
}

/** A request refused by `lib/request-guard.ts`. */
function refuse(res: http.ServerResponse, error: RequestGuardError): void {
  res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error }));
}

/**
 * Answer for a handler that threw, before its first await or after it, so that no request is left waiting. A handler keeps its own `try` where it has a
 * better answer than this one. The error's text stays in the log, because it can hold a path; the query string is not logged. An answer already begun
 * cannot become a 500, so its connection is cut and the client sees a broken answer, not half a one. Never throws.
 *
 * Not covered: a throw in a callback that runs after the handler has returned, such as a `close` listener.
 */
export function answerFailure(req: http.IncomingMessage, res: http.ServerResponse, e: unknown): void {
  try {
    console.error(`[dashboard] ${req.method} ${(req.url || '/').split('?')[0]} failed:`, e instanceof Error ? e.stack || e.message : e);
    if (res.writableEnded) return;
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'internal error' }));
  } catch {
    res.destroy();
  }
}

/**
 * The route table, as a request listener bound to one {@link Config}.
 *
 * A factory rather than a bare listener so the routes can be driven over a real
 * socket with a throwaway config — `test/api-*.test.ts` exercise the handlers
 * *through* this table, which is the only way its shape — every id-scoped
 * `/api/sessions/:id/*` route anchored, an `/api` path no route claims a 404 —
 * is covered by anything. The production server binds the module-level config, unchanged.
 */
export function createRequestListener(config: Config): http.RequestListener {
  const hub = createDashboardHub(config);
  // A request the hub declined goes through the table once more, marked, and takes the routes below exactly as it would have.
  const declined = new WeakSet<http.IncomingMessage>();
  // Every handler's promise is returned, never dropped with `void`: that is how the floor below learns that one failed (test/guards/request-floor.test.ts).
  const route = (req: http.IncomingMessage, res: http.ServerResponse): void | Promise<void> => {
    // First, so the refusals below carry them too; a handler's own `writeHead` adds to these and never drops them.
    for (const [name, value] of Object.entries(FRAME_HEADERS)) res.setHeader(name, value);
    // Rebinding and CSRF refusals come before routing, so no handler — hub included — can be reached around them (lib/request-guard.ts).
    if (!hostAllowed(req.headers.host, config.allowedHosts)) {
      return refuse(res, 'host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)');
    }
    if (crossSiteWrite(req.method, req.headers)) return refuse(res, 'cross-site request refused');
    // Configs routes take query params — parse once. A target starting `//` parses as an authority and can throw here (`//`, `//%zz`, `//[`): the
    // client's mistake, like an id `decodePath` refuses, so it gets the same 400 and not the floor's 500.
    const u = parseRequestUrl(req.url);
    if (!u) return badRequest(res);
    if (u.pathname.startsWith('/api/hub/') && !declined.has(req)) {
      return serveHub(config, hub, u, req, res).then(
        served => { if (!served) { declined.add(req); return route(req, res); } },
        (e: unknown) => {
          console.error('[dashboard] hub failed:', e instanceof Error ? e.message : String(e));
          res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
        }
      );
    }
    if (u.pathname === '/api/configs/file') {
      return serveConfigsFile(config, u.searchParams.get('path') || '', res);
    }
    if (u.pathname === '/api/configs/project') {
      return serveConfigsProject(config, u.searchParams.get('dir') || '', res);
    }
    if (u.pathname === '/api/configs') {
      return serveConfigsIndex(config, res);
    }
    if (u.pathname === '/api/analytics') {
      return serveAnalytics(config, res);
    }
    if (u.pathname === '/api/health') {
      return serveHealth(config, res, req);
    }
    // Where a tapped desk notification lands, to be dismissed (see api.ts).
    if (u.pathname === '/api/dismiss') {
      return serveDismiss(res);
    }
    // Read on GET, write on POST — the write is guarded like the others below.
    // Only holds settings a separate process must agree on (see lib/settings.ts);
    // the rest of the Settings page is per-device localStorage.
    if (u.pathname === '/api/settings') {
      if (req.method === 'POST') return serveSettingsWrite(config, req, res);
      return serveSettingsRead(config, res);
    }
    // Same read/write split and token guard as /api/settings; the pins are a key
    // of the same store with a route of their own (#161).
    if (u.pathname === '/api/pins') {
      if (req.method === 'POST') return servePinsWrite(config, req, res);
      return servePinsRead(config, res);
    }
    if (u.pathname === '/api/pins/order') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return servePinsOrder(config, req, res);
    }
    if (u.pathname === '/api/open-folder') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveOpenFolder(config, req, res);
    }
    // Routines. The fixed paths come before the `:name` regex, so `runs`, `validate`, `reconcile` and `reveal` are never read as a job name
    // (the validator reserves them too). Every write is gated inside its handler; `/validate` is read-only and is not.
    if (u.pathname === '/api/routines') {
      if (req.method === 'POST') return serveRoutineCreate(config, req, res);
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, POST');
      return serveRoutines(config, res);
    }
    if (u.pathname === '/api/routines/runs') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET');
      return serveRoutineRuns(config, u.searchParams, res);
    }
    if (u.pathname === '/api/routines/validate') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveRoutineValidate(config, req, res);
    }
    if (u.pathname === '/api/routines/reconcile') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveRoutineReconcile(config, req, res);
    }
    if (u.pathname === '/api/routines/reveal') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveRoutineReveal(config, req, res);
    }
    const routineAction = u.pathname.match(/^\/api\/routines\/([^/]+)\/(run|stop)$/);
    if (routineAction) {
      if (req.method !== 'POST') return methodNotAllowed(res);
      const name = decodePath(routineAction[1]);
      if (name === null) return badRequest(res);
      return routineAction[2] === 'run' ? serveRoutineRun(config, name, req, res) : serveRoutineStop(config, name, req, res);
    }
    const routineJob = u.pathname.match(/^\/api\/routines\/([^/]+)$/);
    if (routineJob) {
      const name = decodePath(routineJob[1]);
      if (name === null) return badRequest(res);
      if (req.method === 'GET' || req.method === 'HEAD') return serveRoutineRead(config, name, req, res);
      if (req.method === 'PUT') return serveRoutineWrite(config, name, req, res);
      if (req.method === 'PATCH') return serveRoutinePatch(config, name, req, res);
      if (req.method === 'DELETE') return serveRoutineDelete(config, name, req, res);
      return methodNotAllowed(res, 'GET, PUT, PATCH, DELETE');
    }
    // Read-only git state of the pinned repos; the pins are the only input.
    if (u.pathname === '/api/git-stats') {
      return serveGitStats(config, u.searchParams, res);
    }
    // The one route that makes git reach the network, so POST-only and behind the write gate inside the handler.
    if (u.pathname === '/api/git-fetch') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveGitFetch(config, req, res);
    }
    // Pull or Push one pinned repo without a session: POST-only and behind the write gate inside the handler, like git-fetch.
    if (u.pathname === '/api/git-quick') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveGitQuick(config, req, res);
    }
    // Who the default account is + its two rate windows, on one small body the
    // header account chip polls on its own 30s clock from every section.
    if (u.pathname === '/api/account') {
      return serveAccount(config, res);
    }
    // Every account, and the writes on them. The fixed words come before `:uuid`, which would take them for an account.
    if (u.pathname === '/api/accounts') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET');
      return serveAccounts(config, res);
    }
    if (u.pathname === '/api/accounts/default') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveAccountDefault(config, req, res);
    }
    if (u.pathname === '/api/accounts/sign-in') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveAccountSignIn(config, req, res);
    }
    if (u.pathname === '/api/accounts/sign-in/cancel') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveAccountSignInCancel(config, req, res);
    }
    const accountRemove = u.pathname.match(/^\/api\/accounts\/([^/]+)\/remove$/);
    if (accountRemove) {
      if (req.method !== 'POST') return methodNotAllowed(res);
      const uuid = decodePath(accountRemove[1]);
      if (uuid === null) return badRequest(res);
      return serveAccountRemove(config, uuid, req, res);
    }
    const accountEdit = u.pathname.match(/^\/api\/accounts\/([^/]+)$/);
    if (accountEdit) {
      if (req.method !== 'POST') return methodNotAllowed(res);
      const uuid = decodePath(accountEdit[1]);
      if (uuid === null) return badRequest(res);
      return serveAccountPatch(config, uuid, req, res);
    }
    // The version chip and What's new drawer: fetched on load and on each open, memoised on HEAD + the tag refs.
    if (u.pathname === '/api/releases') {
      return serveReleases(res);
    }
    // The tokens of the last 7 days, split by account. Read-only, unpolled.
    if (u.pathname === '/api/usage/accounts') {
      return serveAccountTokens(config, res);
    }
    // The Usage pages, all read-only and unpolled: of the account in `?account=`, or of the default one.
    if (u.pathname === '/api/usage/profile' || u.pathname === '/api/usage/rates' || u.pathname === '/api/usage/history') {
      const asked = usageAccountParam(u.searchParams);
      if (!asked.ok) return notFound(res, 'unknown account');
      // The duty-cycle profile behind the weekly forecast, never carrying raw samples (see docs/subsystems/usage-rates.md).
      if (u.pathname === '/api/usage/profile') return serveUsageProfile(config, res, asked.account);
      // What a percent of the 5h window costs in tokens, per model, and whether that rate has drifted. Empty-honest.
      if (u.pathname === '/api/usage/rates') return serveUsageRates(config, res, servedUsageDir(asked.account));
      // Recorded 5h and weekly utilization over the last N days, with recording gaps. Served with recording off too.
      return serveUsageHistory(config, res, u.searchParams, servedUsageDir(asked.account));
    }
    // The other write endpoints in the app, beside `/api/git-fetch` above (see docs/subsystems/remote-answer.md).
    // `wait` holds its response open for minutes — that is by design.
    if (u.pathname === '/api/questions/wait') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveQuestionWait(config, req, res);
    }
    if (u.pathname === '/api/plans/wait') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return servePlanWait(config, req, res);
    }
    if (u.pathname === '/api/messages/wait') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveMessageWait(config, req, res);
    }
    if (u.pathname === '/api/remote-answer') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveRemoteAnswerToggle(config, req, res);
    }
    // Fire-and-forget flag from the PermissionRequest hook: a session is showing a
    // permission dialog (see docs/subsystems/permission-notify.md). Display-only.
    if (u.pathname === '/api/permissions/notify') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return servePermissionNotify(config, req, res);
    }
    // Push trigger for the Stop hook — the other three session events notify from the
    // endpoint they were already POSTing to (see docs/subsystems/push-notify.md).
    if (u.pathname === '/api/notify/event') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveNotifyEvent(config, req, res);
    }
    if (u.pathname === '/api/notify/test') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveNotifyTest(config, req, res);
    }
    // Dictation: a recorded clip in, text out (see docs/subsystems/dictation.md).
    if (u.pathname === '/api/transcribe') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveTranscribe(config, req, res);
    }
    // Spawn a new headless session (see server/lib/spawn.ts). The id-scoped stop
    // route is anchored (`$`), like every id-scoped route below.
    const spawnStop = u.pathname.match(/^\/api\/spawn\/([^/]+)\/stop$/);
    if (spawnStop) {
      if (req.method !== 'POST') return methodNotAllowed(res);
      const id = decodePath(spawnStop[1]);
      if (id === null) return badRequest(res);
      return serveSpawnStop(config, id, req, res);
    }
    if (u.pathname === '/api/spawn') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return serveSpawn(config, req, res);
    }
    // A routine run's `session →`: any transcript, whatever its age.
    const row = u.pathname.match(/^\/api\/sessions\/([^/]+)\/row$/);
    if (row) {
      const id = decodePath(row[1]);
      if (id === null) return badRequest(res);
      return serveSessionRow(config, id, res);
    }
    const question = u.pathname.match(/^\/api\/sessions\/([^/]+)\/question$/);
    if (question) {
      const id = decodePath(question[1]);
      if (id === null) return badRequest(res);
      return serveSessionQuestion(id, res);
    }
    const answer = u.pathname.match(/^\/api\/sessions\/([^/]+)\/answer$/);
    if (answer) {
      if (req.method !== 'POST') return methodNotAllowed(res);
      const id = decodePath(answer[1]);
      if (id === null) return badRequest(res);
      return serveSessionAnswer(config, id, req, res);
    }
    const plan = u.pathname.match(/^\/api\/sessions\/([^/]+)\/plan$/);
    if (plan) {
      const id = decodePath(plan[1]);
      if (id === null) return badRequest(res);
      return serveSessionPlan(id, res);
    }
    const pr = u.pathname.match(/^\/api\/sessions\/([^/]+)\/pr$/);
    if (pr) {
      const id = decodePath(pr[1]);
      if (id === null) return badRequest(res);
      return serveSessionPr(id, res);
    }
    const proposals = u.pathname.match(/^\/api\/sessions\/([^/]+)\/proposals$/);
    if (proposals) {
      const id = decodePath(proposals[1]);
      if (id === null) return badRequest(res);
      return serveSessionProposals(config, id, res);
    }
    const proposalAction = u.pathname.match(/^\/api\/sessions\/([^/]+)\/proposals\/([^/]+)\/(start|hide)$/);
    if (proposalAction) {
      if (req.method !== 'POST') return methodNotAllowed(res);
      const id = decodePath(proposalAction[1]);
      const taskId = decodePath(proposalAction[2]);
      if (id === null || taskId === null) return badRequest(res);
      return proposalAction[3] === 'start' ? serveProposalStart(config, id, taskId, req, res) : serveProposalHide(config, id, taskId, req, res);
    }
    const planAnswer = u.pathname.match(/^\/api\/sessions\/([^/]+)\/plan-answer$/);
    if (planAnswer) {
      if (req.method !== 'POST') return methodNotAllowed(res);
      const id = decodePath(planAnswer[1]);
      if (id === null) return badRequest(res);
      return serveSessionPlanAnswer(config, id, req, res);
    }
    // Stop a session this dashboard spawned (server/lib/spawn.ts).
    const stop = u.pathname.match(/^\/api\/sessions\/([^/]+)\/stop$/);
    if (stop) {
      if (req.method !== 'POST') return methodNotAllowed(res);
      const id = decodePath(stop[1]);
      if (id === null) return badRequest(res);
      return serveSessionStop(config, id, req, res);
    }
    const message = u.pathname.match(/^\/api\/sessions\/([^/]+)\/message$/);
    if (message) {
      const id = decodePath(message[1]);
      if (id === null) return badRequest(res);
      return serveSessionMessage(id, res);
    }
    const messageAnswer = u.pathname.match(/^\/api\/sessions\/([^/]+)\/message-answer$/);
    if (messageAnswer) {
      if (req.method !== 'POST') return methodNotAllowed(res);
      const id = decodePath(messageAnswer[1]);
      if (id === null) return badRequest(res);
      return serveSessionMessageAnswer(config, id, req, res);
    }
    const chat = req.url && req.url.match(/^\/api\/sessions\/([^/?]+)\/chat(?:[?#]|$)/);
    if (chat) {
      const id = decodePath(chat[1]);
      if (id === null) return badRequest(res);
      return serveSessionChat(id, u.searchParams, res);
    }
    const spend = req.url && req.url.match(/^\/api\/sessions\/([^/?]+)\/spend(?:[?#]|$)/);
    if (spend) {
      const id = decodePath(spend[1]);
      if (id === null) return badRequest(res);
      return serveSessionSpend(id, res);
    }
    // Anchored on the pathname: an unknown `/api/sessions/:id/<sub>`, under any
    // method, falls to the 404 below instead of answering 200 with detail.
    const detail = u.pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (detail) {
      const id = decodePath(detail[1]);
      if (id === null) return badRequest(res);
      return serveSessionDetail(config, id, res);
    }
    if (u.pathname === '/api/spend') return serveSpendBatch(u.searchParams, res);
    if (u.pathname === '/api/sessions') {
      // Query params carry the Settings page's per-device scan knobs (limit /
      // lookback / active), read from the search params, never the path.
      return serveSessions(config, res, u.searchParams);
    }
    // No route matched: an /api path is a 404, never the SPA shell — a 200 index.html reads as success to a write under version skew.
    if (u.pathname === '/api' || u.pathname.startsWith('/api/')) return notFound(res);
    return serveStatic(req.url || '/', res, clientDist, req.headers);
  };
  // The one floor under all of them. The async wrapper makes a handler's synchronous throw a rejection too.
  return (req, res) => { (async () => route(req, res))().catch((e: unknown) => answerFailure(req, res, e)); };
}

const server = http.createServer(createRequestListener(config));

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(config.port, () => {
    const url = `http://localhost:${config.port}`;
    console.log(`\n  ⚡ Claude Sessions dashboard → ${url}`);
    console.log(`     top ${config.maxSessions} · active < ${config.activeWindowMin}m · lookback ${config.lookbackHours}h`);
    const hostsWarning = allowedHostsWarning(config.allowedHosts);
    if (hostsWarning) console.log(`     ⚠ ${hostsWarning}`);
    if (!isProd) console.log('     (dev: API only — open the Vite dev server instead)\n');
    else console.log('');

    // Only auto-open when this server is the page (production build present).
    if (isProd) {
      try {
        const p = process.platform;
        const child =
          p === 'darwin' ? spawn('open', [url], { stdio: 'ignore' })
          : p === 'win32' ? spawn('cmd', ['/c', 'start', url], { stdio: 'ignore' })
          : spawn('xdg-open', [url], { stdio: 'ignore' });
        child.on('error', () => { /* no browser to open (e.g. headless/container) — best-effort */ });
      } catch { /* best-effort */ }
    }

    // Usage-history recording (opt-in, and re-read on every tick). Rehydrates
    // the 5h pace ring from disk, then samples on our own interval — the
    // /api/sessions poll only fires while a browser is open, which would make
    // the recorded history describe when the dashboard was watched rather than
    // when work happened. See docs/subsystems/usage-rates.md.
    if (config.showUsage) {
      startAccountRecording();
      // The 5-hour limit alerts ride the recorder's ticks; arming hands them this config so they never call `loadConfig()` again.
      armUsageAlerts(config);
    }

    // The git-fetch timer idles unless the Git view is open and an interval is set (both re-read each tick), so it starts unconditionally.
    startGitFetchTimer(config);

    // Off the request path: without it the first /api/sessions poll after a restart classifies the whole desktop store synchronously (#559).
    void warmDesktopStore().catch(() => {});
    // Other logins share this one's setup through links; each launch checks its own folder again.
    linkLoginFolders();
    // Same, for the cwd cache: without it the first /api/pins or /api/git-stats after a restart parses every project dir's newest transcript inline (#619).
    void warmProjectCwds().catch(() => {});
    // And the task folds of the default rows: without it the first poll folds each candidate's whole transcript in its own turn (#721).
    void warmDefaultSessionTasks(config);
    // Both CLI probes are async children now (#721); started here, the first /api/health normally finds them settled. Neither rejects.
    void probeSpawn(config);
    void probeTranscribe(config);

    // Opt-in (`ROUTINES_OWNER`); a server that loses the owner claim, or never makes it, only reads (routines spec §Owning server). After the two warms
    // above, so its boot pins snapshot waits on them instead of running both passes inline (#662).
    startRoutines(config);
  });

  // The reconcile watchers must stop before the process does; everything else hooks `exit`.
  hookStopSignals(stopRoutines);
}

export { server, config };

/**
 * session-analytics.ts — server-less CLI for the whole-session token/tool post-mortem.
 * Prints a SessionAnalysis as JSON to stdout so the `/kaizen` skill can read
 * exact numbers without assuming the dashboard server is running.
 *
 *   tsx scripts/session-analytics.ts <session-id>            resolve id under ~/.claude/projects
 *   tsx scripts/session-analytics.ts /abs/path/to/x.jsonl    analyze a transcript directly
 *   tsx scripts/session-analytics.ts --latest                newest transcript for the current cwd
 *
 * Id resolution calls serveSessionDetail's own resolver (api.ts → `resolveTranscript`, transcript-listing.ts): the id is matched against enumerated
 * transcripts, never joined into a path — so a hostile id can't escape the projects root — and a worktree session split across two `.jsonl` files
 * resolves to the half the API serves, its newest, not whichever `readdir` yielded first.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeSession } from '../server/lib/analyze.js';
import { projectsRoot } from '../server/lib/scan.js';
import type { TranscriptRef } from '../server/lib/scan.js';
import { normCwd } from '../server/lib/paths.js';
import { resolveTranscript } from '../server/lib/transcript-listing.js';
import { resolveLatest } from './lib/latest-session.js';

/** Same guard as api.ts ID_RE, duplicated so the CLI doesn't import the HTTP layer. */
const ID_RE = /^[A-Za-z0-9._-]+$/;

/** The transcript a session id names, resolved exactly as `serveSessionDetail` resolves it. */
export function resolveSessionId(id: string, root: string = projectsRoot()): TranscriptRef | undefined {
  return resolveTranscript(root, id);
}

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

function main(): void {
  const arg = process.argv[2];
  if (!arg) {
    die('usage: tsx scripts/session-analytics.ts <session-id | /abs/path.jsonl | --latest>');
  }

  let file: string;
  let id: string | undefined;

  if (arg === '--latest') {
    // Newest transcript whose recorded cwd equals this process's cwd, decided from head reads (scripts/lib/latest-session.ts).
    const { match } = resolveLatest({ root: projectsRoot(), cwd: process.cwd() });
    if (!match) die(`no transcript found for cwd ${normCwd(process.cwd())}`);
    file = match.file;
    id = match.id;
    console.error(`[session-analytics] --latest resolved to session ${id}`);
  } else if (arg.startsWith('/')) {
    if (arg.includes('..') || !arg.endsWith('.jsonl')) die('path must be an absolute .jsonl file');
    file = arg;
  } else {
    if (!ID_RE.test(arg)) die('invalid session id');
    const ref = resolveSessionId(arg);
    if (!ref) die(`session not found: ${arg}`);
    file = ref.file;
    id = ref.id;
  }

  const analysis = analyzeSession(file, id);
  if (!analysis) die(`could not read transcript: ${file}`);
  process.stdout.write(JSON.stringify(analysis, null, 2) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) main();

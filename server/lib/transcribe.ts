/**
 * transcribe.ts — local speech-to-text for the reply composer.
 *
 * Browser audio in, plain text out: ffmpeg normalises whatever the recorder
 * produced into the 16kHz mono WAV whisper.cpp insists on, then `whisper-cli`
 * transcribes it. Everything here that can be pure is pure, so the suite never
 * spawns a real engine — see docs/subsystems/dictation.md.
 */

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Config } from './config.js';

/** Recorder mime → temp-file extension. The allowlist bounds what we accept. */
const MIME_EXT: Record<string, string> = {
  'audio/mp4': 'm4a',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/wave': 'wav',
  'audio/x-wav': 'wav',
  'audio/mpeg': 'mp3'
};

/** The extension for a Content-Type, or null when it is not one we accept. */
export function extForMime(mime: string): string | null {
  const base = String(mime || '').split(';')[0].trim().toLowerCase();
  return MIME_EXT[base] ?? null;
}

export function buildFfmpegArgs(inPath: string, outPath: string): string[] {
  return ['-hide_banner', '-loglevel', 'error', '-y', '-i', inPath, '-ar', '16000', '-ac', '1', outPath];
}

export function buildWhisperArgs(model: string, wavPath: string): string[] {
  return ['-m', model, '-f', wavPath, '-nt'];
}

/** `[00:00:01.000 --> 00:00:02.000]` line prefixes, stripped defensively. */
const TS_RE = /^\[\d{2}:\d{2}:\d{2}\.\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}\.\d{3}\]\s*/;
/** whisper's own "nothing here" markers, in the shapes it prints them. */
const BLANK_RE = /^[([](?:blank_audio|silence|inaudible)[)\]]$/i;

/**
 * whisper stdout → one line of text. `-nt` should already suppress timestamps,
 * but stripping them here means a build that ignores the flag still yields
 * clean text rather than bracketed noise in the composer.
 */
export function parseOutput(stdout: string): string {
  return String(stdout || '')
    .split('\n')
    .map(line => line.replace(TS_RE, '').trim())
    .filter(line => line !== '' && !BLANK_RE.test(line))
    .join(' ')
    .trim();
}

/** How long the availability probe's `-h` may run. It bounds only how long the first `/api/health` waits, never the answer, and never blocks the loop. */
const PROBE_TIMEOUT_MS = 2_000;
/** A failed probe is re-run on the first call at least this long after it, so a slow cold start cannot hide the mic until restart. */
const PROBE_RETRY_MS = 60_000;

/** `null` = not probed yet; `true` is final; a failure records when it was probed, for the backoff. */
let probed: true | { at: number } | null = null;
/** The probe running now, shared by every caller that arrives while it runs. */
let inflight: Promise<boolean> | null = null;
/** The last failure reason logged, so the once-a-minute retry does not repeat the same line. */
let lastReason: string | null = null;
let probeTimeoutMs = PROBE_TIMEOUT_MS;
let now: () => number = Date.now;

/** Drop the cached probe and the last logged reason. Tests only. */
export function resetProbe(): void {
  probed = null;
  inflight = null;
  lastReason = null;
}

/** Test seam: a shorter `-h` ceiling, so the timeout path runs in milliseconds. `null` restores {@link PROBE_TIMEOUT_MS}. */
export function setProbeTimeoutMs(ms: number | null): void {
  probeTimeoutMs = ms ?? PROBE_TIMEOUT_MS;
}

/** Test seam: the clock the retry backoff reads, so a test need not sleep 60 s. `null` restores `Date.now`. */
export function setProbeClock(fn: (() => number) | null): void {
  now = fn ?? Date.now;
}

type ProbeResult = { ok: true; timedOut: boolean } | { ok: false; reason: string };

async function computeProbe(config: Config): Promise<ProbeResult> {
  if (!config.whisperModel) return { ok: false, reason: 'WHISPER_MODEL unset' };
  try {
    if (!fs.statSync(config.whisperModel).isFile()) return { ok: false, reason: `model file missing: ${config.whisperModel}` };
  } catch {
    return { ok: false, reason: `model file missing: ${config.whisperModel}` };
  }
  // The question is "is the binary there and executable", not "does this build agree about -h", so the exit status is ignored. A missing or
  // non-executable binary fails at once (ENOENT, EACCES, as an `error` event); a timeout means it was exec'd and ran, just slowly — a cold start, so
  // present. An async child (#721), so a slow cold start holds the request that asked, never the event loop.
  const failed = (e: unknown): ProbeResult =>
    ({ ok: false, reason: `binary spawn failed: ${config.whisperBin} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})` });
  return new Promise(resolve => {
    let child: ChildProcess;
    try {
      child = spawn(config.whisperBin, ['-h'], { stdio: 'ignore' });
    } catch (e) {
      resolve(failed(e));
      return;
    }
    let settled = false;
    const done = (r: ProbeResult): void => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done({ ok: true, timedOut: true }); }, probeTimeoutMs);
    child.once('error', e => done(failed(e)));
    child.once('exit', () => done({ ok: true, timedOut: false }));
  });
}

/**
 * Is dictation available? Success is cached for the process lifetime — the engine does not go away — so the normal case spawns once per server run.
 * A failure is retried on the first call at least {@link PROBE_RETRY_MS} after the last probe, so an engine that was slow or missing at startup comes
 * back without a restart, and a server with no engine spawns at most one probe a minute, and only while something calls `/api/health`
 * (`useRemoteAnswer` polls it every 15 s while its tab is visible; `useTranscribeAvailable` fetches it on mount). A failure logs its reason once per
 * distinct reason. Callers that arrive while a probe runs share it. The server kicks it at startup, so the first `/api/health` normally finds it settled.
 */
export function probeTranscribe(config: Config): Promise<boolean> {
  if (probed === true) return Promise.resolve(true);
  if (probed !== null && now() - probed.at < PROBE_RETRY_MS) return Promise.resolve(false);
  if (inflight) return inflight;
  const run = computeProbe(config).then(result => {
    if (result.ok) {
      if (result.timedOut) console.warn(`whisper probe timed out after ${probeTimeoutMs / 1000}s; treating the binary as present`);
      probed = true;
      return true;
    }
    if (result.reason !== lastReason) {
      console.warn(`dictation unavailable: ${result.reason}`);
      lastReason = result.reason;
    }
    probed = { at: now() };
    return false;
  }).finally(() => { if (inflight === run) inflight = null; });
  inflight = run;
  return run;
}

/** Per-spawn wall-clock ceiling. A 120s clip transcribes in seconds. */
const SPAWN_TIMEOUT_MS = 30_000;

let spawnTimeoutMs = SPAWN_TIMEOUT_MS;

/** Test seam: a shorter ceiling, so the timeout path runs in milliseconds rather than 30s. `null` restores {@link SPAWN_TIMEOUT_MS}. */
export function setSpawnTimeoutMs(ms: number | null): void {
  spawnTimeoutMs = ms ?? SPAWN_TIMEOUT_MS;
}

export type TranscribeFail = 'transcode' | 'engine' | 'timeout' | 'busy' | 'aborted';
export type TranscribeOutcome =
  | { ok: true; text: string }
  | { ok: false; reason: TranscribeFail };

interface SpawnOutcome { code: number | null; stdout: string; timedOut: boolean }

/** Run a binary to completion, capturing stdout; `signal` SIGKILLs it, like the timeout does. Never rejects. */
function run(bin: string, args: string[], signal?: AbortSignal): Promise<SpawnOutcome> {
  return new Promise(resolve => {
    let stdout = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve({ code: null, stdout: '', timedOut: false });
    }
    const kill = (): void => { child.kill('SIGKILL'); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, spawnTimeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    const done = (out: SpawnOutcome): void => { clearTimeout(timer); signal?.removeEventListener('abort', kill); resolve(out); };
    child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
    child.on('error', () => { done({ code: null, stdout: '', timedOut }); });
    child.on('close', code => { done({ code, stdout, timedOut }); });
  });
}

/**
 * One transcription at a time. Whisper saturates cores, and this endpoint is
 * reachable by anything holding the token — unbounded fan-out would turn it
 * into a CPU amplifier. A single-user app needs no cleverer limiter than this.
 */
let inFlight = false;

/**
 * Cheap peek at the flag above, so `serveTranscribe` can refuse a second
 * caller before it buffers any audio — not just before it spawns a process.
 * Not authoritative: `inFlight` only flips true once `transcribe` itself
 * starts, well after the request's body has already been buffered, so any
 * number of callers arriving in that window can still read `false` and each
 * buffer before one of them sets it — the `inFlight` check inside `transcribe`
 * below is what actually enforces single-flight.
 */
export function isTranscribing(): boolean {
  return inFlight;
}

/**
 * Browser audio → text. Writes the clip to a private temp directory, normalises
 * it with ffmpeg, transcribes the WAV, and removes the directory on every path.
 * Failures are typed, never raw stderr: that would leak absolute paths. `signal` is the caller going away: it kills whichever engine is running and frees
 * the slot at once, rather than holding every other dictation at `busy` until both spawns run out their timeouts.
 */
export async function transcribe(
  config: Config, bytes: Buffer, ext: string, signal?: AbortSignal
): Promise<TranscribeOutcome> {
  if (inFlight) return { ok: false, reason: 'busy' };
  if (signal?.aborted) return { ok: false, reason: 'aborted' };
  inFlight = true;
  let dir = '';
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-dictate-'));
    const inPath = path.join(dir, `clip.${ext}`);
    const wavPath = path.join(dir, 'clip.wav');
    fs.writeFileSync(inPath, bytes);

    const ff = await run(config.ffmpegBin, buildFfmpegArgs(inPath, wavPath), signal);
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    if (ff.timedOut) return { ok: false, reason: 'timeout' };
    if (ff.code !== 0) return { ok: false, reason: 'transcode' };

    const wh = await run(config.whisperBin, buildWhisperArgs(config.whisperModel, wavPath), signal);
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    if (wh.timedOut) return { ok: false, reason: 'timeout' };
    if (wh.code !== 0) return { ok: false, reason: 'engine' };

    // '' is a legitimate result: you tapped the mic and said nothing. The
    // caller answers 200 with empty text; only a broken engine is an error.
    return { ok: true, text: parseOutput(wh.stdout) };
  } catch {
    return { ok: false, reason: 'engine' };
  } finally {
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ } }
    inFlight = false;
  }
}

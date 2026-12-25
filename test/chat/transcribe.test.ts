import assert from 'node:assert';
import fs from 'node:fs';
import http, { type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../../server/lib/config.js';
import {
  buildFfmpegArgs, buildWhisperArgs, extForMime, isTranscribing, parseOutput, probeTranscribe, resetProbe,
  setProbeClock, setProbeTimeoutMs, setSpawnTimeoutMs, transcribe
} from '../../server/lib/transcribe.js';
import { resetState } from '../../server/lib/remoteState.js';
import { readBinaryBody, serveTranscribe } from '../../server/api.js';
import { readTranscribeAvailable, resetTranscribeCache } from '../../client/src/hooks/useTranscribeAvailable.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Write a throwaway .env and load config from it. */
function withEnvFile(body: string, fn: (cfg: ReturnType<typeof loadConfig>) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-tr-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, body);
  try { fn(loadConfig({ envPath })); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** {@link withEnvFile} for an async `fn`: the .env outlives it. */
async function withEnvFileAsync(body: string, fn: (cfg: ReturnType<typeof loadConfig>) => Promise<unknown>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-tr-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, body);
  try { await fn(loadConfig({ envPath })); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** {@link quietWarn} for an async `fn`: console.warn stays captured until it settles. */
async function quietWarnAsync(fn: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const prev = console.warn;
  console.warn = (...args: unknown[]): void => { lines.push(args.map(String).join(' ')); };
  try { await fn(); } finally { console.warn = prev; }
  return lines;
}

/** Run `fn` with `console.warn` captured instead of printed, and hand back each line it wrote. */
function quietWarn(fn: () => void): string[] {
  const lines: string[] = [];
  const prev = console.warn;
  console.warn = (...args: unknown[]): void => { lines.push(args.map(String).join(' ')); };
  try { fn(); } finally { console.warn = prev; }
  return lines;
}

/** Stub `globalThis.fetch` with a `/api/health` that answers `transcribe`, counting calls; `restore` puts the real one back and clears the hook's cache. */
function stubHealthFetch(transcribe: boolean): { n: number; restore: () => void } {
  const prev = globalThis.fetch;
  const calls = { n: 0, restore: (): void => { globalThis.fetch = prev; resetTranscribeCache(); } };
  resetTranscribeCache();
  globalThis.fetch = (async () => { calls.n++; return new Response(JSON.stringify({ transcribe }), { status: 200 }); }) as typeof fetch;
  return calls;
}

/** A throwaway executable that exits 0 and prints nothing. */
function stubBin(dir: string, name: string, body = '#!/bin/bash\nexit 0\n'): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, body);
  fs.chmodSync(p, 0o755);
  return p;
}

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/**
 * Run an endpoint test in isolation: tmpdir cwd + a fresh remote-state cache,
 * so `getState()` can't see (or write) the repo's real gitignored
 * .remote-answer.json, and a stale in-process `cached` left by an earlier
 * test/suite can't leak in either. Mirrors `test/notify/notify.test.ts`'s `inTmpCwd`.
 */
async function inTmpCwd(fn: () => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ep-cwd-'));
  const prev = process.cwd();
  const prevStateDir = process.env.DASHBOARD_STATE_DIR;
  try {
    process.chdir(dir);
    process.env.DASHBOARD_STATE_DIR = dir;
    resetState();
    await fn();
  } finally {
    process.chdir(prev);
    if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir;
    resetState();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * POST a body to a one-shot server wrapping `serveTranscribe`, return the
 * reply. `contentLength`, when given, overrides the header Node would
 * otherwise compute from `body` — how the Content-Length-pre-check test sends
 * a declared size the actual body doesn't match.
 *
 * `settle` guarantees `srv.close()` runs exactly once on every path (success,
 * a request/response/server error) and that the promise itself only ever
 * settles once — a bare `http.request` has no default `'error'` listener, so
 * without this a socket-level failure becomes an unhandled throw that kills
 * the whole `pnpm test` process instead of failing just this one case.
 */
function post(
  cfg: ReturnType<typeof loadConfig>, contentType: string, body: Buffer, token?: string, contentLength?: number
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => void serveTranscribe(cfg, req, res));
    let done = false;
    const settle = (fn: () => void): void => {
      if (done) return;
      done = true;
      srv.close();
      fn();
    };
    srv.on('error', e => settle(() => reject(e)));
    srv.listen(0, () => {
      const port = (srv.address() as { port: number }).port;
      const headers: Record<string, string> = { 'Content-Type': contentType };
      // A token case plays a LAN peer: from loopback the gate would pass without one.
      if (token) { headers.Authorization = `Bearer ${token}`; headers['X-Forwarded-For'] = '192.168.1.5'; }
      if (contentLength !== undefined) headers['Content-Length'] = String(contentLength);
      const req = http.request({ port, method: 'POST', path: '/api/transcribe', headers }, res => {
        let raw = '';
        res.on('data', c => { raw += c; });
        res.on('end', () => {
          const json = (() => { try { return JSON.parse(raw); } catch { return null; } })();
          settle(() => resolve({ status: res.statusCode || 0, json }));
        });
        res.on('error', e => settle(() => reject(e)));
      });
      req.on('error', e => settle(() => reject(e)));
      req.end(body);
    });
  });
}

/**
 * Run `serveTranscribe` behind a one-shot server, let `drive` talk to it however it needs to (chunked, or hanging up mid-body), and return the reply the
 * ROUTE wrote — captured at `res.end`, on the server side. The client cannot be trusted to see it: a 413 destroys the socket once it flushes, and an aborted
 * upload has no client left to read anything, yet the status and error the route chose are exactly what these cases pin.
 */
function routeReply(
  cfg: ReturnType<typeof loadConfig>, drive: (port: number) => void
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => settle(() => reject(new Error('the route wrote no reply within 5s'))), 5000);
    const srv = http.createServer((req, res) => {
      const end = res.end.bind(res) as (...a: unknown[]) => ServerResponse;
      res.end = ((chunk?: unknown, ...rest: unknown[]) => {
        const json = (() => { try { return JSON.parse(String(chunk)); } catch { return null; } })();
        settle(() => resolve({ status: res.statusCode, json }));
        return end(chunk, ...rest);
      }) as typeof res.end;
      void serveTranscribe(cfg, req, res);
    });
    function settle(fn: () => void): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      srv.closeAllConnections();
      srv.close();
      fn();
    }
    srv.on('error', e => settle(() => reject(e)));
    srv.listen(0, () => drive((srv.address() as { port: number }).port));
  });
}

/** Configure a stubbed engine, so the route gets past its 404 probe to the body read, and hand `fn` the config. */
async function withEngine(fn: (cfg: ReturnType<typeof loadConfig>) => Promise<void>): Promise<void> {
  resetProbe();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ep-body-'));
  try {
    const model = path.join(dir, 'ggml.bin');
    fs.writeFileSync(model, 'x');
    const bin = stubBin(dir, 'wh-stub');
    let err: unknown;
    await inTmpCwd(async () => {
      await new Promise<void>(done => {
        withEnvFile(`WHISPER_MODEL=${model}\nWHISPER_BIN=${bin}\n`, cfg => { void fn(cfg).catch(e => { err = e; }).finally(done); });
      });
    });
    if (err) throw err;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

export async function run(): Promise<number> {
  console.log('\n=== transcribe.ts ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  check(test('config defaults leave the feature off', () => {
    withEnvFile('', cfg => {
      assert.equal(cfg.whisperModel, '');
      assert.equal(cfg.whisperBin, 'whisper-cli');
      assert.equal(cfg.ffmpegBin, 'ffmpeg');
    });
  }));

  check(test('config reads all three keys from .env', () => {
    withEnvFile('WHISPER_MODEL=/m/base.bin\nWHISPER_BIN=/opt/w\nFFMPEG_BIN=/opt/ff\n', cfg => {
      assert.equal(cfg.whisperModel, '/m/base.bin');
      assert.equal(cfg.whisperBin, '/opt/w');
      assert.equal(cfg.ffmpegBin, '/opt/ff');
    });
  }));

  check(test('extForMime maps the recorder types, codecs suffix and all', () => {
    assert.equal(extForMime('audio/mp4'), 'm4a');
    assert.equal(extForMime('audio/webm;codecs=opus'), 'webm');
    assert.equal(extForMime('AUDIO/WAV'), 'wav');
    assert.equal(extForMime('audio/ogg'), 'ogg');
    assert.equal(extForMime('audio/mpeg'), 'mp3');
  }));

  check(test('extForMime rejects anything unlisted', () => {
    assert.equal(extForMime('video/mp4'), null);
    assert.equal(extForMime('application/json'), null);
    assert.equal(extForMime(''), null);
  }));

  check(test('buildFfmpegArgs downmixes to 16kHz mono, overwriting', () => {
    assert.deepEqual(buildFfmpegArgs('/t/in.m4a', '/t/out.wav'), [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', '/t/in.m4a', '-ar', '16000', '-ac', '1', '/t/out.wav'
    ]);
  }));

  check(test('buildWhisperArgs asks for untimestamped text', () => {
    assert.deepEqual(buildWhisperArgs('/m/base.bin', '/t/out.wav'),
      ['-m', '/m/base.bin', '-f', '/t/out.wav', '-nt']);
  }));

  check(test('parseOutput strips timestamps and joins lines', () => {
    const raw = '[00:00:00.000 --> 00:00:02.400]   Hello there\n'
              + '[00:00:02.400 --> 00:00:04.000]   second line\n';
    assert.equal(parseOutput(raw), 'Hello there second line');
  }));

  check(test('parseOutput treats blank-audio markers as no speech', () => {
    assert.equal(parseOutput('[BLANK_AUDIO]\n'), '');
    assert.equal(parseOutput('  \n\n'), '');
    assert.equal(parseOutput('(silence)'), '');
  }));

  check(await testAsync('probe is false with no model configured', async () => {
    resetProbe();
    await withEnvFileAsync('', async cfg => assert.equal(await probeTranscribe(cfg), false));
  }));

  check(await testAsync('probe is false when the model file is missing', async () => {
    resetProbe();
    await withEnvFileAsync('WHISPER_MODEL=/nope/missing.bin\n', async cfg =>
      assert.equal(await probeTranscribe(cfg), false));
  }));

  check(await testAsync('probe is true with a real model file and a runnable binary', async () => {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-probe-'));
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const bin = stubBin(dir, 'whisper-stub');
      await withEnvFileAsync(`WHISPER_MODEL=${model}\nWHISPER_BIN=${bin}\n`, async cfg =>
        assert.equal(await probeTranscribe(cfg), true));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }));

  check(await testAsync('probe is false when the binary does not exist', async () => {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-probe2-'));
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      await withEnvFileAsync(`WHISPER_MODEL=${model}\nWHISPER_BIN=${path.join(dir, 'nothing-here')}\n`, async cfg =>
        assert.equal(await probeTranscribe(cfg), false));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }));

  check(await testAsync('probe keeps a cached false for 60 s, even after the config changes', async () => {
    resetProbe();
    let t = 1_000_000;
    setProbeClock(() => t);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-probe3-'));
    try {
      await quietWarnAsync(async () => await withEnvFileAsync('', async cfg => assert.equal(await probeTranscribe(cfg), false)));
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const bin = stubBin(dir, 'whisper-stub');
      t += 59_999;
      // Same process, no resetProbe(), inside the backoff: the cached `false` must still win.
      await withEnvFileAsync(`WHISPER_MODEL=${model}\nWHISPER_BIN=${bin}\n`, async cfg =>
        assert.equal(await probeTranscribe(cfg), false));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); setProbeClock(null); resetProbe(); }
  }));

  check(await testAsync('probe re-probes after 60 s and returns true once the engine is there', async () => {
    resetProbe();
    let t = 1_000_000;
    setProbeClock(() => t);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-probe4-'));
    try {
      await quietWarnAsync(async () => await withEnvFileAsync('', async cfg => assert.equal(await probeTranscribe(cfg), false)));
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const bin = stubBin(dir, 'whisper-stub');
      t += 60_000;
      await withEnvFileAsync(`WHISPER_MODEL=${model}\nWHISPER_BIN=${bin}\n`, async cfg =>
        assert.equal(await probeTranscribe(cfg), true));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); setProbeClock(null); resetProbe(); }
  }));

  check(await testAsync('probe never re-probes a true result', async () => {
    resetProbe();
    let t = 1_000_000;
    setProbeClock(() => t);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-probe5-'));
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const bin = stubBin(dir, 'whisper-stub');
      await withEnvFileAsync(`WHISPER_MODEL=${model}\nWHISPER_BIN=${bin}\n`, async cfg =>
        assert.equal(await probeTranscribe(cfg), true));
      t += 120_000;
      const warned = await quietWarnAsync(async () => await withEnvFileAsync('', async cfg => assert.equal(await probeTranscribe(cfg), true)));
      assert.deepEqual(warned, []);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); setProbeClock(null); resetProbe(); }
  }));

  check(await testAsync('probe timeout counts as present, and says so once', async () => {
    resetProbe();
    setProbeTimeoutMs(100);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-probe6-'));
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      // A binary that exec'd and ran, just slowly: the cold start #692 saw.
      const bin = stubBin(dir, 'whisper-slow', '#!/bin/bash\nexec sleep 5\n');
      const warned = await quietWarnAsync(async () => await withEnvFileAsync(`WHISPER_MODEL=${model}\nWHISPER_BIN=${bin}\n`, async cfg =>
        assert.equal(await probeTranscribe(cfg), true)));
      assert.equal(warned.length, 1);
      assert.match(warned[0], /whisper probe timed out after 0\.1s; treating the binary as present/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); setProbeTimeoutMs(null); resetProbe(); }
  }));

  check(await testAsync('probe runs off the event loop, and callers that arrive while it runs share one child (#721)', async () => {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-probe8-'));
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const counter = path.join(dir, 'count');
      const bin = stubBin(dir, 'whisper-slowish', `#!/bin/bash\necho x >> "${counter}"\nsleep 0.5\nexit 0\n`);
      await withEnvFileAsync(`WHISPER_MODEL=${model}\nWHISPER_BIN=${bin}\n`, async cfg => {
        const order: string[] = [];
        const a = probeTranscribe(cfg).then(v => { order.push('probe'); return v; });
        const b = probeTranscribe(cfg);
        setImmediate(() => order.push('immediate'));
        assert.deepEqual(await Promise.all([a, b]), [true, true]);
        assert.deepEqual(order, ['immediate', 'probe']);
      });
      assert.equal(fs.readFileSync(counter, 'utf8').split('\n').filter(Boolean).length, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); resetProbe(); }
  }));

  check(await testAsync('probe logs a failure reason once per distinct reason', async () => {
    resetProbe();
    let t = 1_000_000;
    setProbeClock(() => t);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-probe7-'));
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const missing = path.join(dir, 'nothing-here');
      const warned = await quietWarnAsync(async () => {
        for (let i = 0; i < 3; i++) {
          await withEnvFileAsync(`WHISPER_MODEL=${model}\nWHISPER_BIN=${missing}\n`, async cfg => assert.equal(await probeTranscribe(cfg), false));
          t += 60_000;
        }
        await withEnvFileAsync('', async cfg => assert.equal(await probeTranscribe(cfg), false));
        t += 60_000;
        await withEnvFileAsync(`WHISPER_MODEL=${path.join(dir, 'gone.bin')}\n`, async cfg => assert.equal(await probeTranscribe(cfg), false));
      });
      assert.equal(warned.length, 3, warned.join('\n'));
      assert.match(warned[0], /ENOENT/);
      assert.match(warned[1], /WHISPER_MODEL unset/);
      assert.match(warned[2], /gone\.bin/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); setProbeClock(null); resetProbe(); }
  }));

  check(await testAsync('client read fetches again after a false answer', async () => {
    const calls = stubHealthFetch(false);
    try {
      assert.equal(await readTranscribeAvailable(), false);
      assert.equal(await readTranscribeAvailable(), false);
      assert.equal(calls.n, 2);
    } finally { calls.restore(); }
  }));

  check(await testAsync('client read memoises a true answer', async () => {
    const calls = stubHealthFetch(true);
    try {
      assert.equal(await readTranscribeAvailable(), true);
      assert.equal(await readTranscribeAvailable(), true);
      assert.equal(calls.n, 1);
    } finally { calls.restore(); }
  }));

  check(await testAsync('transcribe returns parsed text from the stubbed engine', async () => {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-run-'));
    let err: unknown;
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      // ffmpeg stub: create the output file (always the last argument).
      const ff = stubBin(dir, 'ff-stub', '#!/bin/bash\nout="${@: -1}"\n: > "$out"\nexit 0\n');
      const wh = stubBin(dir, 'wh-stub',
        '#!/bin/bash\necho "[00:00:00.000 --> 00:00:01.500]   spoken words"\nexit 0\n');
      await new Promise<void>(done => {
        withEnvFile(`WHISPER_MODEL=${model}\nWHISPER_BIN=${wh}\nFFMPEG_BIN=${ff}\n`, cfg => {
          transcribe(cfg, Buffer.from('fake-audio'), 'm4a')
            .then(out => { assert.deepEqual(out, { ok: true, text: 'spoken words' }); })
            .catch(e => { err = e; })
            .finally(done);
        });
      });
      if (err) throw err;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }));

  check(await testAsync('a failing ffmpeg reports transcode, not engine', async () => {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-run2-'));
    let err: unknown;
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const ff = stubBin(dir, 'ff-bad', '#!/bin/bash\nexit 1\n');
      const wh = stubBin(dir, 'wh-stub', '#!/bin/bash\necho hi\n');
      await new Promise<void>(done => {
        withEnvFile(`WHISPER_MODEL=${model}\nWHISPER_BIN=${wh}\nFFMPEG_BIN=${ff}\n`, cfg => {
          transcribe(cfg, Buffer.from('fake'), 'm4a')
            .then(out => { assert.deepEqual(out, { ok: false, reason: 'transcode' }); })
            .catch(e => { err = e; })
            .finally(done);
        });
      });
      if (err) throw err;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }));

  check(await testAsync('a second concurrent call is refused as busy', async () => {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-run3-'));
    let err: unknown;
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const ff = stubBin(dir, 'ff-slow', '#!/bin/bash\nsleep 0.4\nout="${@: -1}"\n: > "$out"\n');
      const wh = stubBin(dir, 'wh-stub', '#!/bin/bash\necho "first"\n');
      await new Promise<void>(done => {
        withEnvFile(`WHISPER_MODEL=${model}\nWHISPER_BIN=${wh}\nFFMPEG_BIN=${ff}\n`, cfg => {
          const a = transcribe(cfg, Buffer.from('fake'), 'm4a');
          const b = transcribe(cfg, Buffer.from('fake'), 'm4a');
          Promise.all([a, b])
            .then(([first, second]) => {
              assert.deepEqual(second, { ok: false, reason: 'busy' });
              assert.equal(first.ok, true);
            })
            .catch(e => { err = e; })
            .finally(done);
        });
      });
      if (err) throw err;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }));

  // `exec`, so the SIGKILL lands on the sleep itself (see HANGING_WHISPER below).
  const HANGING_ENGINE = '#!/bin/bash\n[ "$1" = "-h" ] && exit 0\nexec sleep 30\n';

  check(await testAsync('aborting mid-transcription kills the engine, answers aborted and frees the slot before the spawn timeout', async () => {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-run-abort-'));
    let err: unknown;
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const ff = stubBin(dir, 'ff-stub', '#!/bin/bash\nout="${@: -1}"\n: > "$out"\n');
      const wh = stubBin(dir, 'wh-hang', HANGING_ENGINE);
      await new Promise<void>(done => {
        withEnvFile(`WHISPER_MODEL=${model}\nWHISPER_BIN=${wh}\nFFMPEG_BIN=${ff}\n`, cfg => {
          const ac = new AbortController();
          const started = Date.now();
          const out = transcribe(cfg, Buffer.from('fake'), 'm4a', ac.signal);
          setTimeout(() => ac.abort(), 300);
          out
            .then(r => {
              assert.deepEqual(r, { ok: false, reason: 'aborted' });
              assert.equal(isTranscribing(), false);
              assert.ok(Date.now() - started < 5_000, 'freed by the abort, not by the 30s ceiling');
            })
            .catch(e => { err = e; })
            .finally(done);
        });
      });
      if (err) throw err;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }));

  check(await testAsync('a signal already aborted spawns nothing and answers aborted', async () => {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-run-preabort-'));
    let err: unknown;
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const ran = path.join(dir, 'ran');
      const ff = stubBin(dir, 'ff-mark', `#!/bin/bash\n: > "${ran}"\nout="\${@: -1}"\n: > "$out"\n`);
      const wh = stubBin(dir, 'wh-stub', '#!/bin/bash\necho "text"\n');
      await new Promise<void>(done => {
        withEnvFile(`WHISPER_MODEL=${model}\nWHISPER_BIN=${wh}\nFFMPEG_BIN=${ff}\n`, cfg => {
          transcribe(cfg, Buffer.from('fake'), 'm4a', AbortSignal.abort())
            .then(r => {
              assert.deepEqual(r, { ok: false, reason: 'aborted' });
              assert.equal(fs.existsSync(ran), false, 'ffmpeg never ran');
              assert.equal(isTranscribing(), false);
            })
            .catch(e => { err = e; })
            .finally(done);
        });
      });
      if (err) throw err;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }));

  check(await testAsync('a client that hangs up mid-transcription frees the slot without waiting for the engine', async () => {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ep-hangup-'));
    let err: unknown;
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const ff = stubBin(dir, 'ff-stub', '#!/bin/bash\nout="${@: -1}"\n: > "$out"\n');
      const wh = stubBin(dir, 'wh-hang', HANGING_ENGINE);
      await inTmpCwd(async () => {
        await new Promise<void>(done => {
          withEnvFile(`WHISPER_MODEL=${model}\nWHISPER_BIN=${wh}\nFFMPEG_BIN=${ff}\n`, cfg => {
            const srv = http.createServer((req, res) => void serveTranscribe(cfg, req, res));
            const finish = (e?: unknown): void => { if (e) err = e; srv.closeAllConnections(); srv.close(); done(); };
            srv.listen(0, () => {
              const port = (srv.address() as { port: number }).port;
              const req = http.request({ port, method: 'POST', path: '/api/transcribe', headers: { 'Content-Type': 'audio/mp4' } });
              req.on('error', () => { /* this side hangs up on purpose */ });
              req.end(Buffer.from('fake-audio'));
              const poll = async (want: boolean, ms: number): Promise<void> => {
                const deadline = Date.now() + ms;
                while (isTranscribing() !== want) {
                  if (Date.now() > deadline) throw new Error(`isTranscribing() never became ${want} within ${ms}ms`);
                  await new Promise(r => setTimeout(r, 10));
                }
              };
              poll(true, 3000)
                .then(() => { req.destroy(); return poll(false, 3000); })
                .then(() => finish(), finish);
            });
          });
        });
      });
      if (err) throw err;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }));

  check(await testAsync('the temp directory is removed afterwards', async () => {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-run4-'));
    const before = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('cad-dictate-')).length;
    let err: unknown;
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const ff = stubBin(dir, 'ff-stub', '#!/bin/bash\nout="${@: -1}"\n: > "$out"\n');
      const wh = stubBin(dir, 'wh-stub', '#!/bin/bash\necho "words"\n');
      await new Promise<void>(done => {
        withEnvFile(`WHISPER_MODEL=${model}\nWHISPER_BIN=${wh}\nFFMPEG_BIN=${ff}\n`, cfg => {
          transcribe(cfg, Buffer.from('fake'), 'm4a')
            .then(() => {
              const after = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('cad-dictate-')).length;
              assert.equal(after, before);
            })
            .catch(e => { err = e; })
            .finally(done);
        });
      });
      if (err) throw err;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }));

  check(await testAsync('404 when no engine is configured', async () => {
    resetProbe();
    let err: unknown;
    await inTmpCwd(async () => {
      await new Promise<void>(done => {
        withEnvFile('', cfg => {
          void post(cfg, 'audio/mp4', Buffer.from('x'))
            .then(r => { assert.equal(r.status, 404); })
            .catch(e => { err = e; })
            .finally(done);
        });
      });
    });
    if (err) throw err;
  }));

  check(await testAsync('403 when the token is wrong', async () => {
    resetProbe();
    let err: unknown;
    await inTmpCwd(async () => {
      await new Promise<void>(done => {
        withEnvFile('ANSWER_TOKEN=secret\n', cfg => {
          void post(cfg, 'audio/mp4', Buffer.from('x'), 'wrong')
            .then(r => { assert.equal(r.status, 403); })
            .catch(e => { err = e; })
            .finally(done);
        });
      });
    });
    if (err) throw err;
  }));

  // `getState()` overlays the gitignored .remote-answer.json in the CWD on top
  // of the env gate, and caches the result for the process — `inTmpCwd` gives
  // this test (and its three siblings above/below) a cwd with no such file and
  // a freshly reset cache, so none of them depend on what the repo's real
  // toggle currently reads or on what an earlier suite left `cached` as.
  check(await testAsync('404 when remote answers are disabled', async () => {
    resetProbe();
    let err: unknown;
    await inTmpCwd(async () => {
      await new Promise<void>(done => {
        withEnvFile('REMOTE_ANSWER=false\n', cfg => {
          void post(cfg, 'audio/mp4', Buffer.from('x'))
            .then(r => { assert.equal(r.status, 404); })
            .catch(e => { err = e; })
            .finally(done);
        });
      });
    });
    if (err) throw err;
  }));

  check(await testAsync('400 names the unsupported content type', async () => {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ep-'));
    let err: unknown;
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const bin = stubBin(dir, 'wh-stub');
      await inTmpCwd(async () => {
        await new Promise<void>(done => {
          withEnvFile(`WHISPER_MODEL=${model}\nWHISPER_BIN=${bin}\n`, cfg => {
            void post(cfg, 'video/mp4', Buffer.from('x'))
              .then(r => {
                assert.equal(r.status, 400);
                assert.match(String(r.json?.error), /video\/mp4/);
              })
              .catch(e => { err = e; })
              .finally(done);
          });
        });
      });
      if (err) throw err;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }));

  check(await testAsync('a declared Content-Length over the cap is refused without reading the body', async () => {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ep2-'));
    let err: unknown;
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const bin = stubBin(dir, 'wh-stub');
      await inTmpCwd(async () => {
        await new Promise<void>(done => {
          withEnvFile(`WHISPER_MODEL=${model}\nWHISPER_BIN=${bin}\n`, cfg => {
            // Declares far more than the 8MB AUDIO_CAP while the actual body
            // is one byte. If the pre-check didn't fire, the server would wait
            // on bytes that never arrive (or report 'aborted' once the client
            // closes) — 413 here proves it rejected on the header alone.
            void post(cfg, 'audio/mp4', Buffer.from('x'), undefined, 8 * 1024 * 1024 + 1)
              .then(r => { assert.equal(r.status, 413); })
              .catch(e => { err = e; })
              .finally(done);
          });
        });
      });
      if (err) throw err;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }));

  check(await testAsync('a full request/response round trip returns the parsed transcript', async () => {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ep3-'));
    let err: unknown;
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const ff = stubBin(dir, 'ff-stub', '#!/bin/bash\nout="${@: -1}"\n: > "$out"\nexit 0\n');
      const wh = stubBin(dir, 'wh-stub',
        '#!/bin/bash\necho "[00:00:00.000 --> 00:00:01.000]   hello dictation"\nexit 0\n');
      await inTmpCwd(async () => {
        await new Promise<void>(done => {
          withEnvFile(`WHISPER_MODEL=${model}\nWHISPER_BIN=${wh}\nFFMPEG_BIN=${ff}\n`, cfg => {
            void post(cfg, 'audio/mp4', Buffer.from('fake-audio'))
              .then(r => {
                assert.equal(r.status, 200);
                assert.deepEqual(r.json, { text: 'hello dictation' });
              })
              .catch(e => { err = e; })
              .finally(done);
          });
        });
      });
      if (err) throw err;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }));

  /**
   * POST `body` through the route with a stubbed engine pair and return the reply. `whisper` is the whisper stub's script; ffmpeg always succeeds,
   * writing the WAV it was asked for.
   */
  async function postWithEngine(whisper: string, body: Buffer): Promise<{ status: number; json: any }> {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ep-eng-'));
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const ff = stubBin(dir, 'ff-stub', '#!/bin/bash\nout="${@: -1}"\n: > "$out"\nexit 0\n');
      const wh = stubBin(dir, 'wh-stub', whisper);
      let reply: { status: number; json: any } | undefined;
      let err: unknown;
      await inTmpCwd(async () => {
        await new Promise<void>(done => {
          withEnvFile(`WHISPER_MODEL=${model}\nWHISPER_BIN=${wh}\nFFMPEG_BIN=${ff}\n`, cfg => {
            void post(cfg, 'audio/mp4', body).then(r => { reply = r; }).catch(e => { err = e; }).finally(done);
          });
        });
      });
      if (err) throw err;
      return reply!;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // Answers the availability probe's `-h` at once — a stub that hung there too would make the route 404 before it ever transcribed. Otherwise `exec`, so
  // the process the timer SIGKILLs is the sleep itself, and nothing outlives the case.
  const HANGING_WHISPER = '#!/bin/bash\n[ "$1" = "-h" ] && exit 0\nexec sleep 30\n';

  check(await testAsync('an engine that hangs past the spawn timeout answers 504 timeout', async () => {
    setSpawnTimeoutMs(200);
    try {
      const started = Date.now();
      const r = await postWithEngine(HANGING_WHISPER, Buffer.from('fake-audio'));
      assert.equal(r.status, 504);
      assert.deepEqual(r.json, { error: 'timeout' });
      assert.ok(Date.now() - started < 10_000, 'the short ceiling, not the 30s default');
    } finally { setSpawnTimeoutMs(null); }
  }));

  check(await testAsync('an engine whose own child keeps stdout open past the kill answers 504 all the same', async () => {
    setSpawnTimeoutMs(200);
    try {
      const started = Date.now();
      const r = await postWithEngine('#!/bin/bash\n[ "$1" = "-h" ] && exit 0\nsleep 6\necho late\n', Buffer.from('fake-audio'));
      assert.equal(r.status, 504);
      assert.ok(Date.now() - started < 4000, `took ${Date.now() - started} ms`);
    } finally { setSpawnTimeoutMs(null); }
  }));

  check(await testAsync('whisper exiting non-zero answers 500 engine', async () => {
    const r = await postWithEngine('#!/bin/bash\necho partial\nexit 3\n', Buffer.from('fake-audio'));
    assert.equal(r.status, 500);
    assert.deepEqual(r.json, { error: 'engine' });
  }));

  check(await testAsync('an empty body answers 400 before any engine runs', async () => {
    // A whisper stub that would hang proves nothing ran: had it, this would be a 504 thirty seconds from now.
    const r = await postWithEngine(HANGING_WHISPER, Buffer.alloc(0));
    assert.equal(r.status, 400);
    assert.deepEqual(r.json, { error: 'empty body' });
  }));

  // Two things can now answer 429 (see the single-flight fix in serveTranscribe):
  // the cheap `isTranscribing()` peek before the body is read, and the existing
  // `busy` mapping after `transcribe()` itself loses the `inFlight` race. Driving
  // the second deterministically over real HTTP would mean landing two requests
  // inside the same tick, which this test can't control — so instead it proves
  // the first: poll `isTranscribing()` until the first clip is already inside
  // `transcribe()`, *then* fire the second, guaranteeing its early check is the
  // one that answers.
  check(await testAsync('a caller arriving mid-transcription gets 429 before its body is read', async () => {
    resetProbe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ep4-'));
    let err: unknown;
    try {
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, 'x');
      const ff = stubBin(dir, 'ff-slow', '#!/bin/bash\nsleep 0.4\nout="${@: -1}"\n: > "$out"\n');
      const wh = stubBin(dir, 'wh-stub', '#!/bin/bash\necho "first"\n');
      await inTmpCwd(async () => {
        await new Promise<void>(done => {
          withEnvFile(`WHISPER_MODEL=${model}\nWHISPER_BIN=${wh}\nFFMPEG_BIN=${ff}\n`, cfg => {
            const first = post(cfg, 'audio/mp4', Buffer.from('first-clip'));
            const waitUntilBusy = async (): Promise<void> => {
              const deadline = Date.now() + 2000;
              while (!isTranscribing()) {
                if (Date.now() > deadline) throw new Error('never became busy');
                await new Promise(r => setTimeout(r, 5));
              }
            };
            waitUntilBusy()
              .then(() => post(cfg, 'audio/mp4', Buffer.from('second-clip')))
              .then(second => {
                assert.equal(second.status, 429);
                assert.equal(second.json?.error, 'busy');
                return first;
              })
              .then(f => { assert.equal(f.status, 200); })
              .catch(e => { err = e; })
              .finally(done);
          });
        });
      });
      if (err) throw err;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }));

  // The byte-counted half of the cap (#568): the Content-Length pre-check above only sees an honest header, so a chunked upload — no Content-Length at all —
  // reaches the cap only by counting bytes as they arrive.
  check(await testAsync('a chunked upload over the cap is refused 413 "clip too large" once the byte count passes it', async () => {
    await withEngine(async cfg => {
      const r = await routeReply(cfg, port => {
        const req = http.request({ port, method: 'POST', path: '/api/transcribe', headers: { 'Content-Type': 'audio/mp4' } });
        req.on('error', () => { /* the 413 tears the socket down mid-upload */ });
        const chunk = Buffer.alloc(1024 * 1024, 1);
        for (let i = 0; i < 9; i++) req.write(chunk);
        req.end();
      });
      assert.deepEqual(r, { status: 413, json: { error: 'clip too large' } });
    });
  }));

  check(await testAsync('an upload the client abandons mid-body is answered 400 "upload aborted"', async () => {
    await withEngine(async cfg => {
      const r = await routeReply(cfg, port => {
        const req = http.request({ port, method: 'POST', path: '/api/transcribe', headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '4096' } });
        req.on('error', () => { /* we hung up on purpose */ });
        req.write(Buffer.alloc(16, 1));
        // Let the 16 bytes and the headers land, so the route is inside the body read when the socket goes.
        setTimeout(() => req.destroy(), 100);
      });
      assert.deepEqual(r, { status: 400, json: { error: 'upload aborted' } });
    });
  }));

  check(await testAsync('readBinaryBody reports overflow distinctly from abort', async () => {
    const srv = http.createServer((req, res) => {
      void readBinaryBody(req, 8).then(out => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out.ok ? { ok: true, n: out.bytes.length } : out));
      });
    });
    let err: unknown;
    await new Promise<void>(done => {
      srv.listen(0, () => {
        const port = (srv.address() as { port: number }).port;
        const req = http.request({ port, method: 'POST', path: '/' }, res => {
          let raw = '';
          res.on('data', c => { raw += c; });
          res.on('end', () => {
            srv.close();
            // try/finally, not .then/.catch: this leg has no promise chain of
            // its own, but the same rule applies — a failed assert here must
            // still resolve `done` (or the suite hangs), not swallow it.
            try { assert.deepEqual(JSON.parse(raw), { ok: false, reason: 'overflow' }); }
            catch (e) { err = e; }
            finally { done(); }
          });
        });
        req.end(Buffer.alloc(64, 1));
      });
    });
    if (err) throw err;
  }));

  console.log(`\n  ${ok}/${total} passed`);
  return total - ok;
}

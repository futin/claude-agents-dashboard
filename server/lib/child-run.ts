/**
 * child-run.ts — run one program to its end, within a limit that holds (#862).
 *
 * `execFile`'s own `timeout`, and any runner that waits for the child's `close`, is not a limit: it sends one signal and then waits for the child to go. A child
 * that ignores SIGTERM, or a grandchild that keeps the pipes open, holds the caller for ever. {@link runChild} settles from its own timer instead, so the
 * longest wait is `timeoutMs + graceMs`. After a stalled event loop `execFile`'s own `timeout` can also report success with empty output (#168).
 *
 * Every bounded async child of the server goes through here; `test/guards/exec-timeout.test.ts` lists the files that start one themselves, each with its reason.
 */
import { spawn, type ChildProcess } from 'node:child_process';

/** `execFile`'s own default, which every caller had before it moved here. */
const DEFAULT_MAX_BUFFER = 1024 * 1024;
const DEFAULT_GRACE_MS = 250;

/**
 * Turns the event loop gets to read a finished child before it is given up on. One poll reads the exit and what is left in the pipes; `close` follows a turn or
 * two later. Counted in turns and not in milliseconds, because the case it is for is a loop with no time left.
 */
const LAST_TURNS = 10;

export interface ChildRunOptions {
  timeoutMs: number;
  /** How long the child may take to end once it was told to. Default 250 ms. */
  graceMs?: number;
  /** What `timeoutMs` sends. SIGTERM is for a program with something to clean up (git's lock files, `claude`); it wants a `graceMs` that is long enough. */
  signal?: 'SIGKILL' | 'SIGTERM';
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** The most bytes either stream may print. Default 1 MB. */
  maxBuffer?: number;
  /** Written to stdin, which is then closed; `''` only closes it. Left out, stdin stays open and empty, as `execFile` has it. */
  input?: string;
  /** Throw stderr away unread, so that it counts towards no limit. */
  discardStderr?: boolean;
  /** Ends the child with SIGKILL and settles at once. */
  abort?: AbortSignal;
}

export interface ChildRunResult {
  /** The exit code; null when the child did not start, was killed or was given up on. */
  code: number | null;
  signal: NodeJS.Signals | null;
  /** What was read, which is not all of it when `code` is null. */
  stdout: string;
  stderr: string;
  /** The limit ended the child, or the call gave up on it. Never true beside a `code`: a child that finishes by itself during the grace is a normal result. */
  timedOut: boolean;
  /** It did not start, printed more than `maxBuffer`, or was aborted. A non-zero exit is not an error. */
  error: Error | null;
}

/** Runs `cmd` with `args`, no shell. Never rejects. */
export function runChild(cmd: string, args: string[], opts: ChildRunOptions): Promise<ChildRunResult> {
  return new Promise(resolve => {
    const { timeoutMs, graceMs = DEFAULT_GRACE_MS, signal = 'SIGKILL', maxBuffer = DEFAULT_MAX_BUFFER, abort } = opts;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (r: Partial<ChildRunResult>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abort?.removeEventListener('abort', onAbort);
      resolve({ code: null, signal: null, timedOut: false, error: null, ...r, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    };
    const abortError = (): Error => new Error(`${cmd} was aborted`);

    let child: ChildProcess;
    /** Stops waiting for the child, whatever became of it: nothing of it may hold this process or the caller any longer. */
    const giveUp = (r: Partial<ChildRunResult>): void => {
      child.kill('SIGKILL');
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
      child.unref();
      settle(r);
    };
    const onAbort = (): void => giveUp({ error: abortError() });

    if (abort?.aborted) { settle({ error: abortError() }); return; }
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', opts.discardStderr ? 'ignore' : 'pipe'] });
    } catch (e) {
      settle({ error: e as Error });
      return;
    }

    let expired = false;
    // The grace can run out in the same turn as the limit when the loop was blocked twice, before anything of a child that finished long ago was read. So the
    // loop gets its turns first; for a child that is really stuck they cost a millisecond or so.
    const lastTurns = (left: number): void => {
      if (settled) return;
      if (left === 0) giveUp({ timedOut: true });
      else setImmediate(lastTurns, left - 1);
    };
    timer = setTimeout(() => {
      expired = true;
      child.kill(signal);
      timer = setTimeout(lastTurns, graceMs, LAST_TURNS);
    }, timeoutMs);
    abort?.addEventListener('abort', onAbort, { once: true });

    const collect = (stream: NodeJS.ReadableStream | null, into: Buffer[], name: string): void => {
      let bytes = 0;
      stream?.on('data', (chunk: Buffer) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes <= maxBuffer) { into.push(chunk); return; }
        into.push(chunk.subarray(0, chunk.length - (bytes - maxBuffer)));
        giveUp({ error: Object.assign(new RangeError(`${name} maxBuffer length exceeded`), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }) });
      });
    };
    collect(child.stdout, stdout, 'stdout');
    collect(child.stderr, stderr, 'stderr');

    // Also emitted for a signal that could not be sent; only a child without a pid never started, and only that one gets no `close`.
    child.on('error', e => { if (child.pid === undefined) settle({ error: e }); });
    child.on('close', (code, sig) => settle({ code, signal: sig, timedOut: expired && code === null }));

    // stdin is a stream with an 'error' of its own: a child that exits before it reads its input fails the write with an async EPIPE, and unheard that ends the
    // server. The exit still decides the result.
    child.stdin?.on('error', e => { stderr.push(Buffer.from(e.message)); });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

/** What {@link runChildOk} rejects with when the limit ended the call. */
export class ChildTimeoutError extends Error {
  readonly code = 'ETIMEDOUT';
  constructor(cmd: string, timeoutMs: number) {
    super(`${cmd} timed out after ${timeoutMs} ms`);
  }
}

/** {@link runChild} for a caller to whom only exit 0 is an answer: its stdout, or a rejection that says why there is none. */
export async function runChildOk(cmd: string, args: string[], opts: ChildRunOptions): Promise<string> {
  const r = await runChild(cmd, args, opts);
  if (r.code === 0) return r.stdout;
  if (r.error) throw r.error;
  if (r.timedOut) throw new ChildTimeoutError(cmd, opts.timeoutMs);
  throw Object.assign(new Error(`Command failed: ${[cmd, ...args].join(' ')}\n${r.stderr}`), { code: r.code, signal: r.signal });
}

import fs from 'node:fs';

interface WatchOptions {
  /** 0-based index of the watched `readSync` that throws instead of reading; none when absent. */
  failAt?: number;
  /** Called with each watched read's byte count, as it happens. */
  onRead?: (bytes: number) => void;
}

/**
 * Wraps the default `node:fs` export, which is the object `jsonl-tail.ts` reads through, until `restore` runs: counts the bytes `fs.readSync` returned for
 * fds opened on a path `watch` accepts, and those opens (an fd is attributed to a path
 * at `openSync`), and with `failAt` makes that watched `readSync` throw instead.
 */
function installWatch(watch: (p: string) => boolean, opts: WatchOptions): { stats: { bytes: number; opens: number }; restore: () => void } {
  const origOpen = fs.openSync, origRead = fs.readSync, origClose = fs.closeSync;
  const watched = new Set<number>();
  const stats = { bytes: 0, opens: 0 };
  let reads = 0;
  const f = fs as any;
  f.openSync = (...args: any[]) => {
    const fd = (origOpen as any)(...args);
    if (watch(String(args[0]))) { watched.add(fd); stats.opens++; }
    return fd;
  };
  f.readSync = (...args: any[]) => {
    if (watched.has(args[0]) && reads++ === opts.failAt) throw new Error('injected read failure');
    const n = (origRead as any)(...args);
    if (watched.has(args[0])) { stats.bytes += n; opts.onRead?.(n); }
    return n;
  };
  f.closeSync = (fd: number) => { watched.delete(fd); return origClose(fd); };
  return { stats, restore: () => { f.openSync = origOpen; f.readSync = origRead; f.closeSync = origClose; } };
}

function withWatchedReads<T>(fn: () => T, watch: (p: string) => boolean, opts: WatchOptions): { result: T; bytes: number } {
  const w = installWatch(watch, opts);
  try { const result = fn(); return { result, bytes: w.stats.bytes }; }
  finally { w.restore(); }
}

async function withWatchedReadsAsync<T>(
  fn: () => Promise<T>, watch: (p: string) => boolean, opts: WatchOptions
): Promise<{ result: T; bytes: number; opens: number }> {
  const w = installWatch(watch, opts);
  try { const result = await fn(); return { result, ...w.stats }; }
  finally { w.restore(); }
}

/** Bytes `fs.readSync` returned for paths `watch` accepts while `fn` ran. */
export function bytesRead<T>(fn: () => T, watch: (p: string) => boolean): { result: T; bytes: number } {
  return withWatchedReads(fn, watch, {});
}

/** Runs `fn` with the first `fs.readSync` on a path `watch` accepts throwing; what `fn` throws propagates. */
export function withReadFaultOnce<T>(fn: () => T, watch: (p: string) => boolean): T {
  return withWatchedReads(fn, watch, { failAt: 0 }).result;
}

/**
 * {@link bytesRead} over everything `fn`'s promise does until it settles, and how often it opened such a path; `onRead` sees each watched read as it
 * happens.
 */
export function bytesReadAsync<T>(
  fn: () => Promise<T>, watch: (p: string) => boolean, onRead?: (bytes: number) => void
): Promise<{ result: T; bytes: number; opens: number }> {
  return withWatchedReadsAsync(fn, watch, { onRead });
}

/** Runs `fn` until its promise settles, with the watched `fs.readSync` number `failAt` (0-based) throwing; what `fn` rejects with propagates. */
export async function withReadFaultAsync<T>(fn: () => Promise<T>, watch: (p: string) => boolean, failAt: number): Promise<T> {
  return (await withWatchedReadsAsync(fn, watch, { failAt })).result;
}

/**
 * The paths `watch` accepts that `fn` handed to `fs.readFileSync` until its promise settled, in order; `onFile` sees each as it happens. Whole-file reads
 * do not go through `fs.openSync`, so {@link bytesReadAsync} cannot see them.
 */
export async function filesReadAsync<T>(
  fn: () => Promise<T>, watch: (p: string) => boolean, onFile?: (p: string) => void
): Promise<{ result: T; files: string[] }> {
  const orig = fs.readFileSync;
  const files: string[] = [];
  (fs as any).readFileSync = (...args: any[]) => {
    const p = String(args[0]);
    if (watch(p)) { files.push(p); onFile?.(p); }
    return (orig as any)(...args);
  };
  try { return { result: await fn(), files }; }
  finally { (fs as any).readFileSync = orig; }
}

/** The error of a file that is gone by the time it is opened. */
export function enoent(p: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`ENOENT: no such file or directory, open '${p}'`), { code: 'ENOENT', errno: -2, syscall: 'open', path: p });
}

/** The error a real `open` or `read` ends with when the process has no file descriptor left. */
export function emfile(p: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`EMFILE: too many open files, open '${p}'`), { code: 'EMFILE', errno: -24, syscall: 'open', path: p });
}

function failSync(name: 'readdirSync' | 'statSync', watch: (p: string) => boolean, from: number): { failures: () => number; restore: () => void } {
  const sync = fs as any, orig = sync[name];
  let seen = 0, failures = 0;
  sync[name] = (...args: any[]) => {
    if (watch(String(args[0])) && seen++ >= from) { failures++; throw emfile(String(args[0])); }
    return orig(...args);
  };
  return { failures: () => failures, restore: () => { sync[name] = orig; } };
}

/** Until `restore` runs, listing a folder `watch` accepts fails with `EMFILE`. `from` lets that many listings through first. */
export const failListings = (watch: (p: string) => boolean, from = 0): ReturnType<typeof failSync> => failSync('readdirSync', watch, from);
/** {@link failListings} for `statSync`. */
export const failStats = (watch: (p: string) => boolean, from = 0): ReturnType<typeof failSync> => failSync('statSync', watch, from);

/**
 * Until `restore` runs, every read of a path `watch` accepts fails with `EMFILE`: `openSync`, `readFileSync` and the `open` and `readFile` of
 * `node:fs/promises`. `stat` still answers, as it does on a machine that has run out of descriptors. `from` lets that many reads through first, and `count`
 * lets every read through again after that many failures; `error` makes another error than `EMFILE`. `failures` counts the reads that failed, so a case can prove that it broke something.
 */
export function failReads(watch: (p: string) => boolean, from = 0, count = Infinity, error = emfile): { failures: () => number; restore: () => void } {
  const sync = fs as any, async = fs.promises as any;
  const orig = { openSync: sync.openSync, readFileSync: sync.readFileSync, open: async.open, readFile: async.readFile };
  let seen = 0, failures = 0;
  const broken = (p: unknown): boolean => {
    if (typeof p === 'number' || !watch(String(p)) || seen++ < from || failures >= count) return false;
    failures++;
    return true;
  };
  for (const name of ['openSync', 'readFileSync'] as const) {
    sync[name] = (...args: any[]) => { if (broken(args[0])) throw error(String(args[0])); return orig[name](...args); };
  }
  for (const name of ['open', 'readFile'] as const) {
    async[name] = async (...args: any[]) => { if (broken(args[0])) throw error(String(args[0])); return orig[name](...args); };
  }
  return {
    failures: () => failures,
    restore: () => { sync.openSync = orig.openSync; sync.readFileSync = orig.readFileSync; async.open = orig.open; async.readFile = orig.readFile; }
  };
}

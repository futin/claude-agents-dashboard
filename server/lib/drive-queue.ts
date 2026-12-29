/**
 * drive-queue.ts — reads of the user's own folders for a poll, on a drive that may not answer. A synchronous call on a network drive that is mounted but dead
 * does not return, and with it the whole server stops; an asynchronous one that hangs keeps a thread every other file read needs. So the poll asks ahead of its
 * synchronous scan, through one queue, and goes on without what it has not heard.
 */

/** How long a poll waits. A local disk answers in microseconds; past this the drive is not answering. */
const POLL_WAIT_MS = 500;

export interface DriveQueue {
  readonly waitMs: number;
  /** `read` once every read before it has ended; a second ask for a `key` still waiting shares the first. `read` must not reject. */
  ask<T>(key: string, read: () => Promise<T>): Promise<T>;
  /** Until `all` is done or the time is up; at once while a read is known to hang, so that later polls do not each wait out the time for it. */
  settle(all: Promise<unknown>): Promise<void>;
}

/** What {@link hear} answers for a read that failed only after its time: a drive going away, not a file that is missing. */
export const LATE = Symbol('late');

/** `read`'s answer, null when it failed, or {@link LATE}. */
export async function hear<T>(read: () => Promise<T>, ms: number): Promise<T | null | typeof LATE> {
  const started = performance.now();
  try { return await read(); } catch { return performance.now() - started > ms ? LATE : null; }
}

/** Whether `run` ended within `ms`. */
export async function inTime(run: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([run.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); })]);
  } finally { clearTimeout(timer); }
}

export function createDriveQueue(waitMs = POLL_WAIT_MS): DriveQueue {
  const asking = new Map<string, Promise<unknown>>();
  let last: Promise<unknown> = Promise.resolve();
  let stuck = false;
  return {
    waitMs,
    ask<T>(key: string, read: () => Promise<T>): Promise<T> {
      const running = asking.get(key);
      if (running) return running as Promise<T>;
      const run = last.then(read).finally(() => { stuck = false; asking.delete(key); });
      asking.set(key, run);
      last = run.catch(() => undefined);
      return run;
    },
    async settle(all) {
      if (!stuck && !await inTime(all, waitMs)) stuck = true;
    }
  };
}

/** The one queue of the sessions poll and the row route, so that a dead drive holds one thread however many of them ask. */
export const pollQueue = createDriveQueue();

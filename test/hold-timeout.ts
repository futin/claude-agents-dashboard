/**
 * hold-timeout.ts — makes a short timeout wait for the child it is meant to stop.
 *
 * macOS checks an executable the first time it runs, so a script a case has just written took 242 to 533 ms to reach its first line (2026-12-26, 20 starts;
 * 8 to 33 ms the second time). A limit of a few hundred ms then stops a script that has set no trap and written no pid, and the case fails, or passes,
 * without testing the stop. A longer limit only moves that race; here the limit cannot fire before the child says it is ready.
 */
import fs from 'node:fs';

/** A child that has not said it is ready by now never will; the limit then fires, and `firedAt` says why the case failed. */
const READY_LIMIT_MS = 20_000;

export interface HeldTimeout {
  /** `Date.now()` as the timeout fired. A case measures from here: from the start of the call, a slow start would hide a grace that is missing. */
  firedAt(): number;
  /** Always call it, in a `finally`: a timeout that was never set would otherwise leave the global replaced. */
  restore(): void;
}

/**
 * Holds the next `setTimeout` of exactly `ms`: it fires after `ms`, as set, if `ready()` holds by then, and otherwise at the first later multiple of `ms` at
 * which it does. Its handle is a real one, so the code under test can clear it. Every other timer is left alone.
 */
export function holdTimeout(ms: number, ready: () => boolean): HeldTimeout {
  const real = globalThis.setTimeout;
  let fired: number | null = null;
  let wasReady = false;
  const restore = (): void => { globalThis.setTimeout = real; };
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay !== ms) return real(fn, delay, ...args);
    restore();
    const giveUpAt = Date.now() + READY_LIMIT_MS;
    const timer = real(() => {
      wasReady = ready();
      if (!wasReady && Date.now() < giveUpAt) { timer.refresh(); return; }
      fired = Date.now();
      fn(...args);
    }, ms);
    return timer;
  }) as typeof setTimeout;
  return {
    firedAt: () => {
      if (fired === null) throw new Error(`the ${ms} ms timeout never fired`);
      if (!wasReady) throw new Error(`the child was not ready ${READY_LIMIT_MS} ms after its start`);
      return fired;
    },
    restore,
  };
}

/** The pid a script wrote to `file` with `echo $$ > file`, or 0 while the line is not complete. */
export function pidIn(file: string): number {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* not written yet */ }
  return text.endsWith('\n') ? Number(text.trim()) : 0;
}

export const pidGone = (pid: number): boolean => { try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; } };

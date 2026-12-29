/**
 * A network drive that is mounted but dead: every asynchronous stat below `root` hangs until {@link HungDrive.answer}, and every synchronous call there, which on
 * a real one would never return, is recorded in `touched` (and answered, so that a failing case can report it).
 */
import fs from 'node:fs';
import path from 'node:path';

export interface HungDrive {
  touched: string[];
  /** The drive answers from now on, what was held back included. */
  answer(): Promise<void>;
  restore(): void;
}

export function hangDrive(root: string): HungDrive {
  const below = (p: unknown): boolean => String(p) === root || String(p).startsWith(root + path.sep);
  const touched: string[] = [];
  const held: (() => void)[] = [];
  let dead = true;
  const sync = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  const names = ['statSync', 'lstatSync', 'existsSync', 'readFileSync', 'openSync', 'readdirSync', 'realpathSync'];
  const real = Object.fromEntries(names.map(n => [n, sync[n]]));
  for (const n of names) {
    sync[n] = Object.assign((...args: unknown[]) => {
      if (dead && below(args[0])) touched.push(`${n} ${String(args[0])}`);
      return real[n](...args);
    }, real[n]);
  }
  const promises = fs.promises as unknown as { stat: (...args: unknown[]) => Promise<unknown> };
  const stat = promises.stat;
  promises.stat = async (...args) => {
    if (dead && below(args[0])) await new Promise<void>(resolve => held.push(resolve));
    return stat(...args);
  };
  return {
    touched,
    async answer() {
      dead = false;
      for (const go of held.splice(0)) go();
      await new Promise(resolve => setTimeout(resolve, 20));
    },
    restore() { Object.assign(sync, real); promises.stat = stat; }
  };
}

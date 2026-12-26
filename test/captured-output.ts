/** A script's own function run inside the suite, with what it prints collected instead of shown (`tailnet.test.ts`, `sync-plugin.test.ts`). */

export interface Captured {
  /** What the function returned: the script's exit code. */
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run `fn` with this process's stdout and stderr collected, `console` included, and put both back whatever happens. A child started with inherited stdio
 * writes to the terminal, not here, so a stub CLI must print nothing.
 */
export async function captured(fn: () => number | Promise<number>): Promise<Captured> {
  const out = { stdout: '', stderr: '' };
  const real = { stdout: process.stdout.write, stderr: process.stderr.write };
  const into = (key: 'stdout' | 'stderr') =>
    ((chunk: string | Uint8Array): boolean => { out[key] += String(chunk); return true; }) as typeof process.stdout.write;
  process.stdout.write = into('stdout');
  process.stderr.write = into('stderr');
  try {
    return { code: await fn(), ...out };
  } finally {
    process.stdout.write = real.stdout;
    process.stderr.write = real.stderr;
  }
}

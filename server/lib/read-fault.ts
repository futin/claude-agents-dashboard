/**
 * read-fault.ts — what a caught read error says about the file, for every module that keeps what it read (#949).
 *
 * An absent file and useless content are answers: they stay true until the file changes, so they may be kept. A read that failed (`EMFILE`, `EACCES`, `EIO`)
 * says nothing about the file: the caller gets its usual fallback for that one call, and nothing is stored, or one bad moment is the answer until a restart.
 * A cache under a file's `stat` keeps useless content only: the stat has just found the file, so "absent" is then a race. `test/guards/failed-read-memo.test.ts`
 * holds the modules to it. No imports, because `account-folders.ts` takes it along into `plugin/lib/`.
 */

/** `missing`: there is no such file. `failed`: the read did not work this time. `unusable`: what is there is no use, be it rubbish or a folder. */
export type ReadFault = 'missing' | 'failed' | 'unusable';

/**
 * Whether a failed read was refused for want of permission. That lasts until somebody changes the permission, so whoever waits for a read to work must not wait
 * for this one. It is still `failed`: a permission can change without the file's mtime moving, so the answer is not kept.
 */
export function readRefused(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === 'EACCES' || code === 'EPERM';
}

export function readFault(e: unknown): ReadFault {
  const code = (e as { code?: unknown } | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
  // A folder where the file belongs (Docker makes one for a bind mount whose file is missing) stays there: that is an answer.
  if (code === 'EISDIR') return 'unusable';
  // A system error's code is `E` and capitals, or `Unknown system error -116` where Node has no name for it (`ESTALE` on a network folder); Node's own are
  // `ERR_…`, and a `SyntaxError` has none.
  return typeof code === 'string' && /^(E(?!RR_)[A-Z0-9]+$|Unknown system error )/.test(code) ? 'failed' : 'unusable';
}

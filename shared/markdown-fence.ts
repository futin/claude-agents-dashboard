/**
 * markdown-fence.ts — the one rule for where a fenced code block starts and ends (zero deps). Everything that reads Markdown line by line asks here: the
 * browser's renderer, the plan panel's title, plan task headings, `suggest` markers, kaizen's section size and the docs link guard. A `#` line or a marker
 * inside a fence is a sample, so a reader with its own idea of a fence takes the sample for the real thing, or skips the real thing after it (#865).
 *
 * The rule is the renderer's, so what a reader finds is what is on screen. It is CommonMark's but for one point: any indent will do, since a fence nested in
 * a list sits four or more spaces in and this parser keeps no list context.
 */

export interface Fence { ch: '`' | '~'; len: number }

/** What a line is to its text: outside any fence, the opening line, a line between, or the closing line. */
export type FenceLine = 'text' | 'open' | 'body' | 'close';

// A backtick opener's info string may hold no backtick, so "```--force``` is the flag" is a code span in a line of text. A tilde opener's may.
const OPEN_RE = /^\s*(```+(?![^`]*`)|~~~+)\s*([^\s`]*)/;
const CLOSE_RE = /^\s*(```+|~~~+)\s*$/;

/** The fence this line opens, with its language word (`''` for none), or null. Only for a line outside a fence. */
export function openFence(line: string): (Fence & { lang: string }) | null {
  const m = OPEN_RE.exec(line);
  return m && { ch: m[1][0] as Fence['ch'], len: m[1].length, lang: m[2] };
}

/** Whether `line` closes `open`: the same mark, at least as many, and nothing after it but whitespace. */
export function closesFence(line: string, open: Fence): boolean {
  const m = CLOSE_RE.exec(line);
  return m !== null && m[1][0] === open.ch && m[1].length >= open.len;
}

/** A reader for one text, called with each of its lines in order. An unclosed fence runs to the end. */
export function fenceScan(): (line: string) => FenceLine {
  let open: Fence | null = null;
  return line => {
    if (open) {
      if (!closesFence(line, open)) return 'body';
      open = null;
      return 'close';
    }
    open = openFence(line);
    return open ? 'open' : 'text';
  };
}

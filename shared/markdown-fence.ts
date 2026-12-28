/**
 * markdown-fence.ts — the one rule for where a fenced code block starts and ends (zero deps). Everything that reads Markdown line by line asks here: the
 * browser's renderer, the plan panel's title, plan task headings, `suggest` markers, kaizen's section size and the docs link guard. A `#` line or a marker
 * inside a fence is a sample, so a reader with its own idea of a fence takes the sample for the real thing, or skips the real thing after it (#865).
 *
 * The rule is the renderer's, so what a reader finds is what is on screen. It is CommonMark's but for one point: any indent will do, since a fence nested in
 * a list sits four or more spaces in and this parser keeps no list context.
 *
 * The one rule for an inline code span lives here too, for the same reason: `codeSpanEnd`, and `maskCodeSpans` for a reader that looks for something outside
 * code. A pattern can say neither "a run of exactly this length" nor "a run read whole", so each reader that paired backticks by itself got one wrong (#953).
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

/** The index just after the first backtick run at or after `from` that is exactly `length` long, or -1. */
function runEnd(text: string, from: number, length: number): number {
  for (let i = text.indexOf('`', from); i !== -1;) {
    let end = i + 1;
    while (text[end] === '`') end++;
    if (end - i === length) return end;
    i = text.indexOf('`', end);
  }
  return -1;
}

/** Where the code span opened by the backtick run that starts at `at` ends: just after the next run of exactly the same length, or -1 for none. */
export function codeSpanEnd(text: string, at: number): number {
  let open = at;
  while (text[open] === '`') open++;
  return runEnd(text, open, open - at);
}

/** `text` with every code span, its backticks included, filled with the one character `fill`; the length stays. A run without a closer is text as a whole. */
export function maskCodeSpans(text: string, fill: string): string {
  let out = '', done = 0;
  for (let i = text.indexOf('`'); i !== -1; i = text.indexOf('`', i)) {
    const end = codeSpanEnd(text, i);
    if (end === -1) {
      while (text[i] === '`') i++;
      continue;
    }
    out += text.slice(done, i) + fill.repeat(end - i);
    i = done = end;
  }
  return out + text.slice(done);
}

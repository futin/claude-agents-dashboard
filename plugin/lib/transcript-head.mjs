/**
 * transcript-head.ts — the facts in the first records of a transcript, read from its head and no further than the line that has them (#869, #1005).
 *
 * `/kaizen` (`--latest`, `--compare`, `--skill`) and `pnpm session-analytics --latest` read through here. It imports `node:` builtins only, so
 * `pnpm plugin:gen` generates it into `plugin/lib/transcript-head.mjs`. `test/guards/transcript-head.test.ts` fails on a second head reader, and on a
 * whole-session analysis made for its `cwd` alone. The server's own polls read a fixed window through a cache instead: `launchCwd`, transcript.ts.
 */
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
export const HEAD_CHUNK_BYTES = 64 * 1024;
/**
 * The file's lines from its head on, read HEAD_CHUNK_BYTES at a time and never past `capBytes`, so a caller that stops early leaves the rest unread. The
 * last line may have no newline, or be cut by the cap. Throws when the file cannot be read.
 */
export function* headLines(file, capBytes = Infinity) {
    const fd = fs.openSync(file, 'r');
    try {
        const decoder = new StringDecoder('utf8');
        const buf = Buffer.alloc(HEAD_CHUNK_BYTES);
        // The pieces of a line still open, joined only once its newline is found: a multi-MB line stays linear.
        let pos = 0, open = [];
        while (pos < capBytes) {
            const n = fs.readSync(fd, buf, 0, buf.length, pos);
            if (n <= 0)
                break;
            pos += n;
            const lines = decoder.write(buf.subarray(0, n)).split('\n');
            const rest = lines.pop();
            for (const line of lines) {
                yield open.length ? open.join('') + line : line;
                open = [];
            }
            open.push(rest);
        }
        yield open.join('') + decoder.end();
    }
    finally {
        fs.closeSync(fd);
    }
}
/**
 * First timestamp and first cwd of a transcript, each null when it has none, reading no further than the line that gives the second. No cap: a first
 * prompt with a big paste or a screenshot is one line of any length, and a session dropped for it would move the medians unseen (#869).
 */
export function sessionHead(file) {
    let ts = null, cwd = null;
    try {
        for (const line of headLines(file)) {
            let rec;
            try {
                rec = JSON.parse(line);
            }
            catch {
                continue;
            }
            if (!ts && typeof rec?.timestamp === 'string')
                ts = rec.timestamp;
            if (!cwd && typeof rec?.cwd === 'string')
                cwd = rec.cwd;
            if (ts && cwd)
                break;
        }
    }
    catch { /* unreadable: whatever was found so far */ }
    return { ts, cwd };
}
/**
 * The first non-empty string `cwd` of any record that parses, which is the `cwd` `analyzeSession` reports; null when there is none or the file cannot be
 * read. It stops at that line, whether or not the record has a timestamp. No cap, as in `sessionHead`.
 */
export function firstRecordedCwd(file) {
    try {
        for (const line of headLines(file)) {
            let rec;
            try {
                rec = JSON.parse(line);
            }
            catch {
                continue;
            }
            if (typeof rec?.cwd === 'string' && rec.cwd)
                return rec.cwd;
        }
    }
    catch { /* unreadable: no answer */ }
    return null;
}

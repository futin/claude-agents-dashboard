/**
 * Fails `pnpm test:coverage` when one repo file was loaded under two different transforms in the same run (#687).
 *
 * c8 merges every process's raw V8 coverage by URL, as byte offsets into the code V8 ran. tsx emits different code for one `.ts` file loaded as ESM and
 * as CommonJS — a child script written as `.ts` outside the repo has no `"type": "module"` above it, so tsx runs it, and every repo module it imports, as
 * CommonJS. Merging those offsets into the ESM ones silently corrupts the file's numbers: on 2026-12-02 one such child took `server/lib/settings.ts` from
 * 100% statements to 64.8% in the merged report, and 33 other server and shared files with it. A child script outside the repo is written as `.mts`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The slice of one `coverage-*.json` file NODE_V8_COVERAGE writes that this check reads. */
export interface V8CoverageFile {
  result: { url: string }[];
  'source-map-cache'?: Record<string, { lineLengths?: number[] }>;
}

/** One repo file that ran as more than one distinct code body: `sizes` are the code lengths seen, `raw` for a file run without a transform. */
export interface MixedTransform {
  file: string;
  sizes: (number | 'raw')[];
}

/** Every file under `root` (outside node_modules) whose code differs between the processes that loaded it, sorted by repo-relative path. */
export function mixedTransforms(processes: V8CoverageFile[], root: string): MixedTransform[] {
  const prefix = pathToFileURL(root).href.replace(/\/?$/, '/');
  const seen = new Map<string, Set<number | 'raw'>>();
  for (const proc of processes) {
    for (const { url } of proc.result) {
      if (!url.startsWith(prefix) || url.includes('/node_modules/')) continue;
      const lengths = proc['source-map-cache']?.[url]?.lineLengths;
      const size = lengths ? lengths.reduce((a, b) => a + b, 0) : 'raw';
      const file = decodeURIComponent(url.slice(prefix.length));
      if (!seen.has(file)) seen.set(file, new Set());
      seen.get(file)!.add(size);
    }
  }
  return [...seen].filter(([, s]) => s.size > 1).map(([file, s]) => ({ file, sizes: [...s] })).sort((a, b) => a.file.localeCompare(b.file));
}

/** Reads every `coverage-*.json` in `dir`. */
export function readCoverageDir(dir: string): V8CoverageFile[] {
  return fs.readdirSync(dir).filter(n => n.startsWith('coverage-') && n.endsWith('.json'))
    .map(n => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as V8CoverageFile);
}

function main(argv: string[]): number {
  const dir = argv[0] || process.env.NODE_V8_COVERAGE;
  if (!dir) { console.error('usage: coverage-transforms.ts <NODE_V8_COVERAGE dir>'); return 2; }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const mixed = mixedTransforms(readCoverageDir(dir), root);
  if (mixed.length === 0) { console.log('coverage-transforms: every file ran as one transform'); return 0; }
  console.error(`coverage-transforms: ${mixed.length} files ran under two transforms, so their merged coverage is wrong:`);
  for (const m of mixed) console.error(`  ${m.file} (${m.sizes.join(', ')})`);
  console.error('A child script written as .ts outside the repo runs as CommonJS — write it as .mts.');
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));

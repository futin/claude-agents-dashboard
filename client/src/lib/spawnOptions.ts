/**
 * spawnOptions.ts — the option lists `SpawnPanel`'s model/effort/permission-mode
 * selects render, plus the pure logic for which permission modes the host
 * will actually honor.
 *
 * `MODELS` / `EFFORTS` / `PERMISSION_MODES` mirror `server/lib/spawn.ts`'s
 * own exports of the same names, verbatim. Duplicated rather than imported:
 * that module is server-only — the FE/BE boundary is `shared/types.ts`
 * alone, and `SpawnRequest.model` / `.effort` are deliberately typed as plain
 * `string`, not a literal union, precisely so the server can accept or drop a
 * value independently of what any given client build knows about. Because
 * this is a plain duplication rather than a derived/generated copy, drift is
 * only caught by a test: `test/spawn/spawn-options.test.ts` asserts all three stay
 * byte-for-byte equal to the server's arrays, so a change on one side that
 * forgets the other fails a test instead of silently degrading the picker.
 */
import type { PermissionMode, SpawnRequest } from '../../../shared/types';

/** Mirrors server/lib/spawn.ts's MODELS. */
export const MODELS = ['opus', 'sonnet', 'haiku', 'fable'] as const;

/** Mirrors server/lib/spawn.ts's EFFORTS. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/**
 * Mirrors server/lib/spawn.ts's PERMISSION_MODES — lowest to highest on the
 * ladder. Array index order IS the ordering (the server's own comment states
 * the same invariant for its copy), which is what makes
 * `allowedPermissionModes` below a plain slice.
 */
export const PERMISSION_MODES: readonly PermissionMode[] = ['plan', 'acceptEdits', 'auto', 'bypassPermissions'];

/** Display copy for a permission mode — the values themselves are camelCase identifiers, not copy. */
export const PERMISSION_MODE_LABEL: Record<PermissionMode, string> = {
  plan: 'plan',
  acceptEdits: 'accept edits',
  auto: 'auto',
  bypassPermissions: 'bypass permissions'
};

/** Mirrors server/lib/spawn.ts's NAME_CAP. */
export const NAME_CAP = 60;

/** Mirrors server/lib/spawn.ts's NAME_RE: a name outside it is dropped by the server without a word. `test/git/git-sync-client.test.ts` pins the parity. */
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;

/**
 * Why the launch sheet refuses `name`, or `null` when it may be sent. The server drops a name outside NAME_RE or past NAME_CAP without a word, so the form
 * checks the trimmed name `buildSpawnRequest` sends; an empty name is fine, the field is optional.
 */
export function nameProblem(name: string): string | null {
  const t = name.trim();
  if (t === '' || (t.length <= NAME_CAP && NAME_RE.test(t))) return null;
  if (t.length > NAME_CAP) return `At most ${NAME_CAP} characters.`;
  return 'Letters, digits, spaces and . _ - only, starting with a letter or digit.';
}

/** Mirrors server/lib/spawn.ts's PROMPT_CAP; pinned by `test/spawn/spawn-options.test.ts`. Also the resume composer's cap: a resume POSTs `/api/spawn`. */
export const PROMPT_CAP = 4000;

/**
 * The permission modes the launch picker may offer: every mode at or below
 * `ceiling` on the ladder. Mirrors the server's own `clampPermission` /
 * `modeIndex` fallback exactly — an unrecognized or absent ceiling resolves
 * to `'auto'`, never to the top of the ladder, so a picker that doesn't yet
 * know the server's ceiling (the health poll hasn't answered yet, or an
 * older server that predates `HealthResponse.spawnMaxPermission`) fails
 * toward the safe default instead of toward offering a mode the server will
 * silently refuse to honor.
 *
 * The result is never empty and always ends on the (validated) ceiling
 * itself — callers needing "what should be pre-selected" can just take the
 * last element, or `'auto'` when it's in the list.
 */
export function allowedPermissionModes(ceiling: PermissionMode | undefined): PermissionMode[] {
  const requestedIdx = ceiling ? PERMISSION_MODES.indexOf(ceiling) : -1;
  const idx = requestedIdx === -1 ? PERMISSION_MODES.indexOf('auto') : requestedIdx;
  return PERMISSION_MODES.slice(0, idx + 1);
}

/**
 * The mode the form preselects: `'auto'` when the host allows it, else the ceiling itself (the last allowed mode), so a `'plan'` ceiling clamps toward the
 * ceiling rather than toward the top of the ladder.
 */
export function defaultPermissionMode(allowed: readonly PermissionMode[]): PermissionMode {
  return allowed.includes('auto') ? 'auto' : allowed[allowed.length - 1];
}

/** What the launch sheet holds when Launch is pressed. `desktop` is the picked surface; empty `model` / `effort` mean the CLI's own default. */
export interface SpawnForm {
  /** Left out while the machine knows one account. */
  account?: string;
  project: string;
  prompt: string;
  name: string;
  model: string;
  effort: string;
  permissionMode: PermissionMode;
  desktop: boolean;
  remoteControl: boolean;
  oneShot: boolean;
}

/**
 * The fresh-launch request the form sends. A desktop launch forces `remoteControl: false` and `oneShot: true` (`spawnDesktop`): remote control is moot once
 * the app holds the session, and the first turn must end for it to move. Name and prompt are trimmed; an empty name, model or effort is left out.
 */
export function buildSpawnRequest(f: SpawnForm): SpawnRequest {
  const req: SpawnRequest = { project: f.project, prompt: f.prompt.trim(), permissionMode: f.permissionMode, remoteControl: f.desktop ? false : f.remoteControl };
  if (f.account) req.account = f.account;
  if (f.desktop) req.surface = 'desktop';
  const name = f.name.trim();
  if (name) req.name = name;
  if (f.model) req.model = f.model;
  if (f.effort) req.effort = f.effort;
  if (f.desktop || f.oneShot) req.oneShot = true;
  return req;
}

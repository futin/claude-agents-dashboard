/**
 * management.ts — read-only scanner over Claude config on disk, powering
 * GET /api/configs*. Enumerates skills/agents/commands/rules/hooks/memory/
 * settings for the global scope (~/.claude, including every installed
 * plugin's subtree) and for individual project scopes (<cwd>/.claude), plus
 * the MCP servers each scope declares (the login folder's .claude.json, <cwd>/.mcp.json,
 * a plugin's .mcp.json and manifest) — env/header values redacted to key names here, commands,
 * args and urls scrubbed of secret-shaped values (#408) by `redact.ts`.
 *
 * Also owns the project lists and the pin rows every pinned-project reader shares ({@link listRecentProjects}, {@link listOlderProjects},
 * {@link listPinRows}): which projects are listed and which path a pin resolves to. `pin-rows.ts` is the entry point for the stored pins.
 *
 * Everything fails open: a missing directory, unreadable file, or malformed
 * JSON yields empty arrays/nulls — a scope is always a complete shape.
 *
 * Security: the file-content endpoint may only serve paths that appear in
 * the set built by `collectServablePaths` — exact membership over paths this
 * module itself enumerated, never prefix checks (~/.claude also holds
 * history/credentials; project roots hold .env).
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as yieldToLoop } from 'node:timers/promises';

import { parseFrontmatter } from '../../shared/frontmatter.js';
import { identityFile } from './account-folders.js';
import { archivedSessionIds, desktopStoreReady } from './archived.js';
import { pickInstallRecord } from './install-record.js';
import { claudeHome, defaultClaudeRoots, isClaudeOwned, isUnder } from './paths.js';
import { readFault } from './read-fault.js';
import { cutOpenSecretQuote, redactArgs, redactSettings, redactUrl, scrubSecretText } from './redact.js';
import { listTranscripts, projectsRoot } from './scan.js';
import type { TranscriptRef } from './scan.js';
import { sharedListing, warmListing } from './transcript-listing.js';
import { readCwds, readTranscript } from './transcript.js';
import { linkedWorktreeGitdir } from './worktree-repo.js';
import type { Config } from './config.js';
import type {
  ConfigItem, FileContent, HookInfo, McpServerInfo, PinRow, PluginInfo, ProjectRef, ScopeConfig, SettingsFileInfo, SkillFile
} from '../../shared/types.js';

/** Max bytes served per file by GET /api/configs/file. */
export const FILE_CONTENT_CAP = 256 * 1024;

/** A scope's settings files, both directly under its `.claude` dir. */
const SETTINGS_FILES = ['settings.json', 'settings.local.json'];

/** A description or any other display string of a row: scrubbed like the file behind it (#851); null when absent or empty. */
function scrubbed(v: unknown): string | null {
  return typeof v === 'string' && v ? scrubSecretText(v) : null;
}

/** Max files listed per skill dir (after sorting, so SKILL.md always survives). */
export const SKILL_FILES_CAP = 200;

export interface ProjectsOptions {
  root?: string;
  now?: number;
  homeDir?: string;
  /**
   * Transcript ids the desktop app has archived (`archived.ts`
   * `archivedSessionIds()`), injected by the handler. A project whose only
   * recent session was deleted in the app should stop reading as recently
   * active. Omitted/null ⇒ nothing is hidden.
   */
  archivedIds?: ReadonlySet<string> | null;
  /**
   * Pinned project dir names (`settings.ts` `getPinnedProjects()`), injected by
   * the handler (#161). A pinned dir stays listed whatever its age.
   */
  pinnedDirs?: ReadonlySet<string> | null;
  /**
   * Roots whose cwds are never offered for pinning — see {@link defaultClaudeRoots}. {@link listOlderProjects}: omitted ⇒ that default.
   * {@link listRecentProjects}: omitted ⇒ no filter, given ⇒ a cwd under one is dropped even when pinned; the API passes the default (`readyPinListOptions` / `pinResolveOptions`), so
   * a scratchpad or scratch workspace is never listed, spawnable or pinnable. A test seam as much as an option: every fixture cwd lives under `os.tmpdir()`.
   */
  claudeRoots?: readonly string[];
  /**
   * A listing of `root` the caller already took, used in place of `listTranscripts` — `pinsPayload` lists once for its three lists. Omitted ⇒ each
   * call lists `root` itself.
   */
  transcripts?: readonly TranscriptRef[];
}

/* ---------------------------------------------------------------- helpers */

async function readTextIfFile(p: string): Promise<string | null> {
  try {
    const stat = await fsp.stat(p);
    if (!stat.isFile()) return null;
    return await fsp.readFile(p, 'utf8');
  } catch {
    return null;
  }
}

async function readJsonIfFile(p: string): Promise<unknown | null> {
  const text = await readTextIfFile(p);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Max path segments of a listed skill file's rel — 'a/b/c/ok.md' is the deepest. */
const SKILL_WALK_DEPTH = 4;

/**
 * Every file in one skill dir, rel-keyed, SKILL.md first then rel-sorted.
 *
 * ⚠️ These paths join the servable set, so the walk enumerates only plain
 * files it can see itself: **symlinks are skipped** (one pointing at
 * `~/.claude/.credentials.json` or a project `.env` would otherwise become
 * servable), and so are dotfiles/dot-dirs (`.git/`, editor state). Depth and
 * count are capped so a skill that vendors `node_modules` can't blow up the
 * scan.
 */
async function readSkillFiles(skillDir: string): Promise<SkillFile[]> {
  const out: SkillFile[] = [];

  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      const rel = prefix === '' ? e.name : `${prefix}/${e.name}`;
      if (e.isDirectory()) {
        if (depth > 1) await walk(full, rel, depth - 1);
        continue;
      }
      if (!e.isFile()) continue;
      try {
        const stat = await fsp.lstat(full);
        if (!stat.isFile()) continue;
        out.push({ rel, size: stat.size });
      } catch { /* vanished mid-walk */ }
    }
  };

  await walk(skillDir, '', SKILL_WALK_DEPTH);
  out.sort((a, b) => {
    if (a.rel === 'SKILL.md') return -1;
    if (b.rel === 'SKILL.md') return 1;
    return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
  });
  return out.slice(0, SKILL_FILES_CAP);
}

/**
 * What one `readdir` entry is, for the two directory walkers below. A `Dirent` describes a symlink itself, never its target, so a link answers
 * `null` unless `followLinks` is set; then it answers from `stat` (through the link), and `null` again for a dangling one.
 */
async function entryKind(dir: string, e: fs.Dirent, followLinks: boolean): Promise<'dir' | 'file' | null> {
  if (!e.isSymbolicLink()) return e.isDirectory() ? 'dir' : e.isFile() ? 'file' : null;
  if (!followLinks) return null;
  try {
    const stat = await fsp.stat(path.join(dir, e.name));
    return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : null;
  } catch {
    return null;
  }
}

/**
 * Skill dirs: each subdir containing a SKILL.md. `files` is the whole skill
 * directory (see readSkillFiles), set only when there is more than SKILL.md —
 * a single-file skill stays exactly as it was. `followLinks` lists a skill dir
 * that is itself a symlink (see unlinkedUnder for who may pass it), under its lexical path, never its realpath: the servable set must hold
 * exactly the path the client asks for. A linked SKILL.md in a real skill dir is read in any case; {@link linkFilter} drops it from a project or a plugin.
 */
export async function readSkillsDir(dir: string, source: string, followLinks = false): Promise<ConfigItem[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const kinds = await Promise.all(entries.map(e => entryKind(dir, e, followLinks)));
  const items = await Promise.all(entries.filter((_, i) => kinds[i] === 'dir').map(async e => {
    const skillDir = path.join(dir, e.name);
    const file = path.join(skillDir, 'SKILL.md');
    const text = await readTextIfFile(file);
    if (text === null) return null;
    const fm = parseFrontmatter(text).data;
    const files = await readSkillFiles(skillDir);
    return {
      name: fm.name || e.name,
      description: scrubbed(fm.description),
      path: file,
      source,
      ...(files.length > 1 ? { files } : {})
    } as ConfigItem;
  }));
  return items.filter((i): i is ConfigItem => i !== null);
}

const TOML_DESC_RE = /^description\s*=\s*"([^"]*)"/m;

/**
 * Flat + one-level-nested `*.md` files (commands can be namespaced in
 * subdirs), plus `*.toml` (plugin command defs; name = stem, description
 * from a trivially greppable `description = "…"` line). `followLinks` lists
 * linked files and recurses into linked dirs (`depth` bounds a link cycle).
 */
export async function readMdDir(dir: string, source: string, depth = 2, followLinks = false): Promise<ConfigItem[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const items = await Promise.all(entries.map(async (e): Promise<ConfigItem[]> => {
    const full = path.join(dir, e.name);
    const kind = await entryKind(dir, e, followLinks);
    if (kind === 'dir') {
      return depth > 1 ? readMdDir(full, source, depth - 1, followLinks) : [];
    }
    if (kind !== 'file') return [];
    const stem = e.name.replace(/\.(md|toml)$/, '');
    if (e.name.endsWith('.md')) {
      const text = await readTextIfFile(full);
      if (text === null) return [];
      const fm = parseFrontmatter(text).data;
      return [{ name: fm.name || stem, description: scrubbed(fm.description), path: full, source }];
    }
    if (e.name.endsWith('.toml')) {
      const text = await readTextIfFile(full);
      if (text === null) return [];
      const m = text.match(TOML_DESC_RE);
      return [{ name: stem, description: scrubbed(m?.[1]), path: full, source }];
    }
    return [];
  }));
  return items.flat();
}

/**
 * Resolve a hook command to the script file it runs, when that script lives
 * inside one of the allowed roots. Tries the whole command, then its first
 * whitespace token, quotes stripped.
 */
function resolveScriptPath(command: string, allowedRoots: string[]): string | null {
  const subbed = command.trim();
  const candidates = [subbed, subbed.split(/\s+/)[0]]
    .map(c => c.replace(/^["']|["']$/g, ''))
    .filter(c => path.isAbsolute(c));
  for (const c of candidates) {
    const norm = path.normalize(c);
    const inRoot = allowedRoots.some(r => norm === r || norm.startsWith(r + path.sep));
    if (!inRoot) continue;
    try {
      if (fs.statSync(norm).isFile()) return norm;
    } catch { /* not a file — try next candidate */ }
  }
  return null;
}

/**
 * What one hook handler runs, by its `type` (the types and their fields: https://code.claude.com/docs/en/hooks), as {@link HookInfo} words it. Null for a
 * handler that gets no row: one with neither a type nor a command, or a `command` hook without its command line. A type this does not know, or a known one
 * whose own field is missing, still gets a row, with an empty `command`: a hook that is there must not look absent (#1011). A handler's `headers`, `input`,
 * `allowedEnvVars` and `args` are never read, so none reaches the payload; the "declared in" file shows them, redacted.
 */
function hookAction(h: Record<string, unknown>): Pick<HookInfo, 'type' | 'command'> | null {
  const text = (v: unknown): string => (typeof v === 'string' ? scrubSecretText(v) : '');
  const type = typeof h.type === 'string' && h.type ? h.type : 'command';
  switch (type) {
    case 'command': return typeof h.command === 'string' ? { type, command: text(h.command) } : null;
    case 'http': return { type, command: typeof h.url === 'string' ? redactUrl(h.url) : '' };
    case 'prompt':
    case 'agent': return { type, command: text(h.prompt) };
    case 'mcp_tool': return { type, command: [text(h.server), text(h.tool)].filter(Boolean).join('/') };
    default: return { type: text(type), command: '' };
  }
}

/**
 * Flatten a `hooks` config object ({ Event: [{ matcher?, hooks: [{type,
 * …}] }] }) into HookInfo rows, one per handler {@link hookAction} knows a row for. Handles both settings.json's `hooks`
 * key and what a plugin declares (pass `pluginRoot` to substitute
 * `${CLAUDE_PLUGIN_ROOT}` and allow scripts under the plugin).
 */
export function readHooksConfig(
  hooksObj: unknown,
  source: string,
  declaredIn: string,
  scriptRoots: string[],
  pluginRoot?: string
): HookInfo[] {
  if (!hooksObj || typeof hooksObj !== 'object') return [];
  const out: HookInfo[] = [];
  for (const [event, groups] of Object.entries(hooksObj as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!group || typeof group !== 'object') continue;
      const matcher = typeof (group as any).matcher === 'string' ? (group as any).matcher : null;
      const hooks = Array.isArray((group as any).hooks) ? (group as any).hooks : [];
      for (const h of hooks) {
        const action = isObject(h) ? hookAction(h) : null;
        if (action === null) continue;
        // The payload's command is scrubbed; the script path below resolves from the raw one.
        const raw: string | null = action.type === 'command' ? h.command : null;
        const resolved = raw !== null && pluginRoot ? raw.replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginRoot) : raw;
        out.push({
          event,
          matcher,
          ...action,
          source,
          declaredIn,
          scriptPath: resolved === null ? null : resolveScriptPath(resolved, scriptRoots)
        });
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------ mcp servers */

type JsonObject = Record<string, unknown>;

function isObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The `.claude.json` of the login folder this server reads: beside `~/.claude`, inside any other folder. */
function ownIdentityFile(homeDir?: string): string {
  return identityFile(claudeHome(homeDir), homeDir);
}

let claudeJsonMemo: { path: string; mtimeMs: number; size: number; json: JsonObject } | null = null;

/**
 * Parse {@link ownIdentityFile} at most once per (path, mtimeMs, size): the file is large and
 * `collectServablePaths` reads a scope per recent project on every build of the servable set. Missing,
 * unreadable or malformed → `{}`, never throws.
 */
async function readClaudeJson(homeDir?: string): Promise<JsonObject> {
  const p = ownIdentityFile(homeDir);
  try {
    const stat = await fsp.stat(p);
    if (!stat.isFile()) return {};
    const memo = claudeJsonMemo;
    if (memo && memo.path === p && memo.mtimeMs === stat.mtimeMs && memo.size === stat.size) return memo.json;
    let json: JsonObject = {};
    try {
      const parsed = JSON.parse(await fsp.readFile(p, 'utf8'));
      if (isObject(parsed)) json = parsed;
    } catch (e) {
      if (readFault(e) !== 'unusable') return {};
      /* malformed → {} */
    }
    claudeJsonMemo = { path: p, mtimeMs: stat.mtimeMs, size: stat.size, json };
    return json;
  } catch {
    return {};
  }
}

function sortedKeys(v: unknown): string[] {
  return isObject(v) ? Object.keys(v).sort() : [];
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * One `mcpServers` object → rows sorted by name. `env` and `headers` are reduced to their key names, so no
 * value of either can reach the payload; `command` goes through {@link scrubSecretText}, `args` through
 * {@link redactArgs} and `url` through {@link redactUrl}. A served settings file or plugin manifest has its own, {@link redactSettings}.
 */
export function normalizeMcpServers(raw: unknown, source: string, declaredIn: string, disabledNames: ReadonlySet<string>): McpServerInfo[] {
  if (!isObject(raw)) return [];
  const rows: McpServerInfo[] = [];
  for (const [name, entry] of Object.entries(raw)) {
    if (!isObject(entry)) continue;
    rows.push({
      name,
      source,
      transport: typeof entry.type === 'string' && entry.type ? entry.type : 'stdio',
      command: typeof entry.command === 'string' ? scrubSecretText(entry.command) : null,
      args: redactArgs(stringList(entry.args)),
      url: typeof entry.url === 'string' ? (entry.url ? redactUrl(entry.url) : entry.url) : null,
      envKeys: sortedKeys(entry.env),
      headerKeys: sortedKeys(entry.headers),
      declaredIn,
      disabled: disabledNames.has(name)
    });
  }
  return rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** A project's `.mcp.json`: its `mcpServers`, or [] when it is absent or malformed. A plugin's own file has a second form, {@link pluginServerMap}. */
async function readMcpJson(p: string, source: string, disabledNames: ReadonlySet<string>): Promise<McpServerInfo[]> {
  const json = await readJsonIfFile(p);
  return isObject(json) ? normalizeMcpServers(json.mcpServers, source, p, disabledNames) : [];
}

/* ---------------------------------------------------------------- plugins */

interface PluginScan {
  info: PluginInfo;
  skills: ConfigItem[];
  agents: ConfigItem[];
  commands: ConfigItem[];
  rules: ConfigItem[];
  hooks: HookInfo[];
  mcpServers: McpServerInfo[];
}

/** One map a plugin declares under `mcpServers` or `hooks`, and the file it stands in. */
interface PluginDeclaration {
  map: JsonObject;
  declaredIn: string;
}

/**
 * Every map a plugin declares for one manifest field, later ones last: its default file, then the manifest's `declared` value — a path, an inline map, or an
 * array of both. The one reader of these shapes, for `mcpServers` and `hooks` alike, so that a shape cannot be known for one and not for the other (#955).
 *
 * A path must end in `.json`, as Claude Code requires; {@link readServableFile} relies on it to redact a declared hooks file by key. It must also stay inside
 * installPath and be reached through no link. A file named twice counts once, at its last place. Anything else is skipped, a bundle or a URL included, and so
 * is a hooks file without a `hooks` key, which Claude Code refuses too. The manifest's `skills`, `agents` and `commands` are not read, an accepted limit.
 */
async function pluginDeclarations(
  plugin: { installPath: string; links: LinkFilter; manifestPath: string }, defaultFile: string, declared: unknown, mapOf: (json: JsonObject) => unknown
): Promise<PluginDeclaration[]> {
  const { installPath, links, manifestPath } = plugin;
  const found = new Map<unknown, PluginDeclaration>();
  for (const entry of [defaultFile, ...(Array.isArray(declared) ? declared : [declared])]) {
    if (isObject(entry)) found.set(entry, { map: entry, declaredIn: manifestPath });
    if (typeof entry !== 'string' || !entry.endsWith('.json')) continue;
    const file = path.resolve(installPath, entry);
    const rel = path.relative(installPath, file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const json = await links.inside(file) ? await readJsonIfFile(file) : null;
    const map = isObject(json) ? mapOf(json) : null;
    found.delete(file);
    if (isObject(map)) found.set(file, { map, declaredIn: file });
  }
  return [...found.values()];
}

/** The server map of a plugin's MCP file: `mcpServers` when the file has that key, else the file itself, less what does not look like a server. */
function pluginServerMap(json: JsonObject): unknown {
  if (Object.hasOwn(json, 'mcpServers')) return json.mcpServers;
  return Object.fromEntries(Object.entries(json).filter(([, e]) => isObject(e) && (typeof e.command === 'string' || typeof e.url === 'string')));
}

async function readPlugin(
  key: string,
  install: Pick<PluginInfo, 'installPath' | 'scope' | 'projectPath'>,
  version: string | null,
  enabled: boolean
): Promise<PluginScan> {
  const { installPath } = install;
  const at = key.lastIndexOf('@');
  const keyName = at > 0 ? key.slice(0, at) : key;
  const marketplace = at > 0 ? key.slice(at + 1) : '';
  const source = `plugin:${keyName}`;

  if (!installPath) {
    // Joined onto '', every path below would be relative and read the server's own working directory.
    const counts = { skills: 0, agents: 0, commands: 0, rules: 0, hooks: 0 };
    const info = { key, name: keyName, marketplace, version, description: null, ...install, enabled, manifestPath: null, counts };
    return { info, skills: [], agents: [], commands: [], rules: [], hooks: [], mcpServers: [] };
  }

  // A plugin is third-party code, so it is held to its own tree exactly as a project is (#851).
  const links = await linkFilter(installPath);
  const readInside = async (p: string) => (await links.inside(p) ? await readJsonIfFile(p) as Record<string, unknown> | null : null);
  const manifestPath = path.join(installPath, '.claude-plugin', 'plugin.json');
  const [manifest, skills, agents, commands, rules] = await Promise.all([
    readInside(manifestPath),
    links.items(readSkillsDir(path.join(installPath, 'skills'), source)),
    links.items(readMdDir(path.join(installPath, 'agents'), source, 1)),
    links.items(readMdDir(path.join(installPath, 'commands'), source)),
    links.items(readMdDir(path.join(installPath, 'rules'), source, 1))
  ]);

  const plugin = { installPath, links, manifestPath };
  const [hookMaps, serverMaps] = await Promise.all([
    pluginDeclarations(plugin, 'hooks/hooks.json', manifest?.hooks, json => json.hooks),
    pluginDeclarations(plugin, '.mcp.json', manifest?.mcpServers, pluginServerMap)
  ]);
  const hooks = await links.hooks(hookMaps.flatMap(d => readHooksConfig(d.map, source, d.declaredIn, [installPath], installPath)));
  const servers = serverMaps.flatMap(d => normalizeMcpServers(d.map, source, d.declaredIn, new Set()));
  // Claude Code merges the declarations by name, the later one winning; hooks never replace each other.
  const mcpServers = [...new Map(servers.map(m => [m.name, { ...m, disabled: !enabled }])).values()];

  return {
    info: {
      key,
      name: (manifest && typeof manifest.name === 'string' && manifest.name) || keyName,
      marketplace,
      version: (manifest && typeof manifest.version === 'string' && manifest.version) || version,
      description: scrubbed(manifest?.description),
      ...install,
      enabled,
      manifestPath: manifest ? manifestPath : null,
      counts: { skills: skills.length, agents: agents.length, commands: commands.length, rules: rules.length, hooks: hooks.length }
    },
    skills, agents, commands, rules, hooks, mcpServers
  };
}

async function readPlugins(home: string, enabledMap: Record<string, unknown>): Promise<PluginScan[]> {
  const reg = await readJsonIfFile(path.join(home, 'plugins', 'installed_plugins.json')) as Record<string, unknown> | null;
  const plugins = reg && typeof reg.plugins === 'object' && reg.plugins ? reg.plugins as Record<string, unknown> : {};
  return Promise.all(Object.entries(plugins).map(([key, entries]) => {
    const entry = pickInstallRecord(entries) ?? {};
    const stringOf = (v: unknown): string | null => (typeof v === 'string' ? v : null);
    const install = { installPath: stringOf(entry.installPath) ?? '', scope: stringOf(entry.scope), projectPath: stringOf(entry.projectPath) };
    return readPlugin(key, install, stringOf(entry.version), enabledMap[key] !== false);
  }));
}

/* ----------------------------------------------------------------- scopes */

function settingsInfo(dir: string, existing: Set<string>): SettingsFileInfo[] {
  return SETTINGS_FILES.map(label => {
    const p = path.join(dir, label);
    return { label, path: p, exists: existing.has(p) };
  });
}

async function memoryItems(paths: string[], source: string): Promise<ConfigItem[]> {
  const found = await Promise.all(paths.map(async p => {
    try {
      return (await fsp.stat(p)).isFile() ? p : null;
    } catch {
      return null;
    }
  }));
  return found.filter((p): p is string => p !== null)
    .map(p => ({ name: path.basename(p), description: null, path: p, source }));
}

async function settingsHooks(dir: string, source: string, scriptRoots: string[]): Promise<{ hooks: HookInfo[]; existing: Set<string> }> {
  const files = SETTINGS_FILES.map(l => path.join(dir, l));
  const parsed = await Promise.all(files.map(readJsonIfFile));
  const existing = new Set<string>();
  const hooks: HookInfo[] = [];
  parsed.forEach((json, i) => {
    if (json === null) return;
    existing.add(files[i]);
    hooks.push(...readHooksConfig((json as Record<string, unknown>).hooks, source, files[i], scriptRoots));
  });
  return { hooks, existing };
}

export async function readGlobalScope(homeDir?: string): Promise<ScopeConfig> {
  const home = claudeHome(homeDir);
  const hooksDir = path.join(home, 'hooks');

  const settingsJson = await readJsonIfFile(path.join(home, 'settings.json')) as Record<string, unknown> | null;
  const enabledMap = settingsJson && typeof settingsJson.enabledPlugins === 'object' && settingsJson.enabledPlugins
    ? settingsJson.enabledPlugins as Record<string, unknown> : {};

  const [skills, agents, commands, rules, memory, plugins, { hooks, existing }, claudeJson] = await Promise.all([
    // The user's own dirs follow links (a dotfiles setup); plugin and project trees never do — see unlinkedUnder.
    readSkillsDir(path.join(home, 'skills'), 'user', true),
    readMdDir(path.join(home, 'agents'), 'user', 1, true),
    readMdDir(path.join(home, 'commands'), 'user', 2, true),
    readMdDir(path.join(home, 'rules'), 'user', 1, true),
    memoryItems([path.join(home, 'CLAUDE.md')], 'user'),
    readPlugins(home, enabledMap),
    settingsHooks(home, 'user', [hooksDir]),
    readClaudeJson(homeDir)
  ]);
  // User servers are never marked disabled: the per-project toggles belong to a project view.
  const userMcp = normalizeMcpServers(claudeJson.mcpServers, 'user', ownIdentityFile(homeDir), new Set());

  return {
    scope: 'global',
    root: home,
    skills: skills.concat(plugins.flatMap(p => p.skills)),
    agents: agents.concat(plugins.flatMap(p => p.agents)),
    commands: commands.concat(plugins.flatMap(p => p.commands)),
    rules: rules.concat(plugins.flatMap(p => p.rules)),
    hooks: hooks.concat(plugins.flatMap(p => p.hooks)),
    memory,
    settings: settingsInfo(home, existing),
    plugins: plugins.map(p => p.info),
    mcpServers: userMcp.concat(plugins.flatMap(p => p.mcpServers))
  };
}

/**
 * A predicate true for paths under `root` reached through no symlink below it (#289): the path's realpath is exactly root's realpath joined with
 * its lexical rel. A project is somebody else's tree: a cloned repo can ship `CLAUDE.md -> ~/.ssh/id_rsa`, a `.claude` that links out, or
 * `CLAUDE.md -> .env`, a gitignored secret inside the repo itself, and whatever the project scanners emit becomes servable to LAN peers with no
 * token. So every link is refused, an in-repo `CLAUDE.md -> AGENTS.md` included; only links above root (macOS's `/var`) are allowed. The global
 * scope is never confined: ~/.claude is the user's own, and a dotfiles setup links it out on purpose. A path or root that does not resolve fails.
 * So the global user dirs (skills, agents, commands, rules) pass `followLinks` to their readers (#683), while plugin trees and project `.claude/`
 * dirs never do, and are filtered by this besides, through {@link linkFilter}: a plugin is somebody else's tree as well (#851). Links *inside* a skill dir
 * stay skipped in every scope (readSkillFiles).
 */
async function unlinkedUnder(root: string): Promise<(p: string) => Promise<boolean>> {
  let real: string | null = null;
  try { real = await fsp.realpath(root); } catch { /* nothing is under a root that does not resolve */ }
  return async p => {
    if (real === null || !isUnder(p, root)) return false;
    try { return await fsp.realpath(p) === path.join(real, path.relative(root, p)); } catch { return false; }
  };
}

interface LinkFilter {
  /** {@link unlinkedUnder} for one path. */
  inside(p: string): Promise<boolean>;
  /** The items reached through no link. */
  items(rows: ConfigItem[] | Promise<ConfigItem[]>): Promise<ConfigItem[]>;
  /** The hooks declared in a file reached through no link; one whose script is behind a link stays, with `scriptPath: null`. */
  hooks(rows: HookInfo[]): Promise<HookInfo[]>;
}

/**
 * What holds a project or a plugin to its own tree: everything read from under `root` goes through this before it can become servable. One helper for both,
 * because the plugin scope was left out while the project scope filtered inline (#851); `test/guards/config-secrets.test.ts` fails on a reader call
 * that skips it.
 */
async function linkFilter(root: string): Promise<LinkFilter> {
  const inside = await unlinkedUnder(root);
  const keep = async <T>(rows: T[], pathOf: (r: T) => string): Promise<T[]> => {
    const ok = await Promise.all(rows.map(r => inside(pathOf(r))));
    return rows.filter((_, i) => ok[i]);
  };
  return {
    inside,
    items: async rows => keep(await rows, r => r.path),
    hooks: async rows => Promise.all((await keep(rows, h => h.declaredIn)).map(async h =>
      h.scriptPath && !(await inside(h.scriptPath)) ? { ...h, scriptPath: null } : h))
  };
}

export async function readProjectScope(projectPath: string, dirName?: string, homeDir?: string): Promise<ScopeConfig> {
  const dir = path.join(projectPath, '.claude');
  // The file-based memory store lives outside the project tree, under the
  // transcript dir: ~/.claude/projects/<dirName>/memory/*.md. Scan it when the
  // encoded dirName is known (both callers pass it; the security path set and
  // the served scope stay in sync because both go through here).
  const memoryDir = dirName ? path.join(claudeHome(homeDir), 'projects', dirName, 'memory') : null;
  // Everything read from the project tree is held to it, links refused, before it can become servable (#289). The memory store is not: it is under ~/.claude.
  const links = await linkFilter(projectPath);
  const [skills, agents, commands, rules, claudeMd, memoryStore, { hooks, existing }, claudeJson] = await Promise.all([
    links.items(readSkillsDir(path.join(dir, 'skills'), 'project')),
    links.items(readMdDir(path.join(dir, 'agents'), 'project', 1)),
    links.items(readMdDir(path.join(dir, 'commands'), 'project')),
    links.items(readMdDir(path.join(dir, 'rules'), 'project', 1)),
    links.items(memoryItems([path.join(projectPath, 'CLAUDE.md'), path.join(dir, 'CLAUDE.md')], 'project')),
    memoryDir ? readMdDir(memoryDir, 'project', 1) : Promise.resolve([]),
    settingsHooks(dir, 'project', [dir]),
    readClaudeJson(homeDir)
  ]);
  const keptExisting = new Set<string>();
  for (const p of existing) if (await links.inside(p)) keptExisting.add(p);
  // `projects` is keyed by the exact project path string; its two disabled lists cover both sources.
  const projects = isObject(claudeJson.projects) ? claudeJson.projects : {};
  const entry = isObject(projects[projectPath]) ? projects[projectPath] as JsonObject : {};
  const disabledMcp = new Set([...stringList(entry.disabledMcpServers), ...stringList(entry.disabledMcpjsonServers)]);
  const localMcp = normalizeMcpServers(entry.mcpServers, 'local', ownIdentityFile(homeDir), disabledMcp);
  const mcpJson = path.join(projectPath, '.mcp.json');
  const projectMcp = await links.inside(mcpJson) ? await readMcpJson(mcpJson, 'project', disabledMcp) : [];
  return {
    scope: 'project',
    root: projectPath,
    skills,
    agents,
    commands,
    rules,
    hooks: await links.hooks(hooks),
    memory: claudeMd.concat(memoryStore),
    settings: settingsInfo(dir, keptExisting),
    plugins: [],
    mcpServers: localMcp.concat(projectMcp)
  };
}

/* --------------------------------------------------------------- projects */

/**
 * How Claude Code names a project dir under `~/.claude/projects`: every
 * character outside `[A-Za-z0-9]` becomes `-`. Lossy in that direction — many
 * paths encode to one dirName, and no decoder is possible — but exact in this
 * one, which is all {@link listRecentProjects} needs to ask "is this dir named
 * for that cwd?". Measured 2026-09-04 against every project dir on this machine: 75/75
 * matched one of their newest transcript's two cwds, 0 missed.
 */
export function encodeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/** How far back {@link listOlderProjects} reaches for projects to offer for pinning (#161). */
export const OLDER_PROJECTS_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** What the cwd cache needs of a transcript: its path and the stat that keys its entry. */
type StampedFile = { file: string; mtimeMs: number; size: number };
type Newest = Map<string, StampedFile>;

function lookbackMsOf(config: Partial<Config>): number {
  const lookbackHours = (config.lookbackHours ?? 0) > 0 ? (config.lookbackHours as number) : 48;
  return lookbackHours * 60 * 60 * 1000;
}

function projectsRootOf(options: ProjectsOptions): string {
  return options.root || path.join(claudeHome(options.homeDir), 'projects');
}

/** The caller's listing when it passed one, else a fresh one of {@link projectsRootOf}. */
function transcriptsOf(options: ProjectsOptions): readonly TranscriptRef[] {
  return options.transcripts ?? listTranscripts(projectsRootOf(options));
}

function nowOf(options: ProjectsOptions): number {
  return Number.isFinite(options.now) ? (options.now as number) : Date.now();
}

/** Newest transcript per project dir, over the transcripts `keep` admits. */
function newestPerDir(transcripts: readonly TranscriptRef[], keep: (t: { id: string; dirName: string; mtimeMs: number }) => boolean): Newest {
  const out: Newest = new Map();
  for (const t of transcripts) {
    if (!keep(t)) continue;
    const cur = out.get(t.dirName);
    if (!cur || t.mtimeMs > cur.mtimeMs) out.set(t.dirName, { file: t.file, mtimeMs: t.mtimeMs, size: t.size });
  }
  return out;
}

/** The two cwds {@link refsByCwd} reads off a transcript, or null when it could not be read. `partial` as in `ParsedTranscript`. */
type TranscriptCwds = { originCwd: string | null; cwd: string | null; partial?: true } | null;

/** Above this many files the cache is dropped whole: about one entry per project dir is the steady state, so this is only reached by churn. */
const CWD_CACHE_MAX = 4096;

/**
 * The cwds held per transcript, parsed once per (mtime, size). `refsByCwd` runs over every project dir's newest transcript, about 300 of them on this
 * machine (2026-11-10), synchronously and several times per `GET /api/pins` and `GET /api/git-stats`. Parsing them all took 1.5-2.4s and stalled every
 * other request behind it. An appended transcript changes both keys, so only the sessions that wrote since the last read are parsed again. The server
 * fills it at startup ({@link warmProjectCwds}), so the first read after a restart does not pay that pass either.
 */
const cwdCache = new Map<string, { mtimeMs: number; size: number; cwds: TranscriptCwds }>();

/** Keep `cwds` for `t` and return them; those of a read that failed are only returned. */
function rememberCwds(t: StampedFile, cwds: TranscriptCwds): TranscriptCwds {
  if (!cwds || cwds.partial) return cwds;
  if (cwdCache.size >= CWD_CACHE_MAX) cwdCache.clear();
  cwdCache.set(t.file, { mtimeMs: t.mtimeMs, size: t.size, cwds });
  return cwds;
}

/** One transcript's two cwds through the full parse, whose tail memo the sessions poll shares. */
function transcriptCwds(file: string): TranscriptCwds {
  const parsed = readTranscript(file);
  return parsed && { originCwd: parsed.originCwd, cwd: parsed.cwd, partial: parsed.partial };
}

/** Most transcripts of one folder {@link cwdWalk} asks for a cwd. */
const CWD_WALK_MAX = 10;

/**
 * The cwds a project folder is known by: its `newest` transcript's, or, when that one names none (a session that has only queued a prompt), those of the
 * folder's next newest that does. The cwd belongs to the folder, so any age and an archived transcript will do; at most {@link CWD_WALK_MAX} are asked.
 * Yields each file the cache does not hold and expects its cwds back, so the request path (`folderCwds`) and the startup warm (`warmFolderCwds`) take the
 * same walk, one reading inline and one off the event loop. `test/guards/transcript-windows.test.ts` pins that nothing reads a transcript's cwds around it.
 */
function* cwdWalk(dirName: string, newest: StampedFile, transcripts: readonly TranscriptRef[]): Generator<StampedFile, TranscriptCwds, TranscriptCwds> {
  const ask = function* (t: StampedFile): Generator<StampedFile, TranscriptCwds, TranscriptCwds> {
    const hit = cwdCache.get(t.file);
    const cwds = hit && hit.mtimeMs === t.mtimeMs && hit.size === t.size ? hit.cwds : rememberCwds(t, yield t);
    return cwds && (cwds.originCwd || cwds.cwd) ? cwds : null;
  };
  const named = yield* ask(newest);
  if (named) return named;
  const others = transcripts.filter(t => t.dirName === dirName && t.file !== newest.file).sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const t of others.slice(0, CWD_WALK_MAX - 1)) {
    const cwds = yield* ask(t);
    if (cwds) return cwds;
  }
  return null;
}

/** {@link cwdWalk}, reading each file inline. */
function folderCwds(dirName: string, newest: StampedFile, transcripts: readonly TranscriptRef[]): TranscriptCwds {
  const walk = cwdWalk(dirName, newest, transcripts);
  let step = walk.next();
  while (!step.done) step = walk.next(transcriptCwds(step.value.file));
  return step.value;
}

/** {@link cwdWalk}, reading each file through one asynchronous open. */
async function warmFolderCwds(dirName: string, newest: StampedFile, transcripts: readonly TranscriptRef[]): Promise<void> {
  const walk = cwdWalk(dirName, newest, transcripts);
  let step = walk.next();
  while (!step.done) step = walk.next(await readCwds(step.value.file));
}

/** The cwd warm now running, held so a second call and {@link projectCwdsReady} share it; cleared when it settles. */
let cwdWarm: Promise<void> | null = null;

/**
 * Read the cwds of every project dir's newest transcript into the cwd cache ({@link cwdWalk}), one asynchronous open each (`readCwds`), so the first `GET
 * /api/pins` after a restart finds the cache warm instead of parsing ~300 transcripts inline. No age and no archive filter: it warms the superset any reader's
 * filter picks from, bar a dir whose newest transcript is archived, which costs one parse on the first request (more only when the next newest names no cwd).
 * While one warm runs, every further call returns that same promise; once it settles, the next call starts a new pass. Never rejects: an absent root resolves
 * at once.
 */
export function warmProjectCwds(options: { root?: string } = {}): Promise<void> {
  if (cwdWarm) return cwdWarm;
  const run = parseNewestCwds(options.root || projectsRoot()).finally(() => {
    if (cwdWarm === run) cwdWarm = null;
  });
  cwdWarm = run;
  return run;
}

/** The running cwd warm's promise, else an already-resolved one. Never rejects. */
export function projectCwdsReady(): Promise<void> {
  return cwdWarm || Promise.resolve();
}

/**
 * Test seam: install a cwd warm that stays in flight until the returned function is called, so a test can prove a pin reader waits for
 * {@link projectCwdsReady} instead of parsing project dirs on the request path (#662).
 */
export function holdCwdWarm(): () => void {
  let release!: () => void;
  const held: Promise<void> = new Promise<void>(r => { release = r; }).finally(() => {
    if (cwdWarm === held) cwdWarm = null;
  });
  cwdWarm = held;
  return release;
}

/** Forget the cwd cache and any running warm (tests). */
export function resetProjectCwdsCache(): void {
  cwdCache.clear();
  cwdWarm = null;
}

async function parseNewestCwds(root: string): Promise<void> {
  try {
    await warmListing(root);
    const transcripts = sharedListing(root);
    for (const [dirName, t] of newestPerDir(transcripts, () => true)) {
      await warmFolderCwds(dirName, t, transcripts);
      await yieldToLoop();
    }
  } catch {
    // Best-effort: whatever is cached stays cached, and the request path parses the rest as it always has.
  }
}

/**
 * Resolve each dir to the cwd it is named for ({@link cwdWalk} over `transcripts`), deduped
 * by cwd (newest wins). Not yet filtered by {@link unlistedReason}.
 */
function refsByCwd(newest: Newest, transcripts: readonly TranscriptRef[]): Map<string, ProjectRef> {
  const byCwd = new Map<string, ProjectRef>();
  for (const [dirName, t] of newest) {
    const parsed = folderCwds(dirName, t, transcripts);
    if (!parsed) continue;
    // A session that chdir's into a worktree drifts away from the dir it is
    // filed under, and writes into the worktree's dir as well — so both dirs
    // hold a transcript reporting the repo as its launch cwd and the worktree as
    // its newest. Neither cwd is right for both dirs. What settles it is the dir
    // itself: publish the cwd it is *named* for, so the repo's dir yields the
    // repo (bug-14: the newest cwd hid it, and no other dir can name it) and the
    // worktree's own dir yields the worktree — a row the bug-21 filter below then
    // drops, since a linked worktree is not listed. Falls back to the launch cwd
    // the way `scan.ts` labels a session, then the newest, when the name matches
    // neither — fail open, never a guess.
    //
    // One entry per dir, never two: `dirName` is the key the rail draws rows
    // with, the value the spawn `<option>`s carry, and what `resolveProject`
    // maps to a single path. Two entries sharing it break all three.
    const cwd = [parsed.originCwd, parsed.cwd].find(c => !!c && encodeProjectDir(c) === dirName)
      || parsed.originCwd || parsed.cwd;
    if (!cwd) continue;
    const cur = byCwd.get(cwd);
    if (cur && cur.lastActiveMs >= t.mtimeMs) continue;
    byCwd.set(cwd, {
      dirName,
      name: path.basename(cwd) || cwd,
      path: cwd,
      lastActiveMs: t.mtimeMs
    });
  }
  return byCwd;
}

/**
 * The one transcript per project dir that {@link listRecentProjects} judges: the newest non-archived one inside the lookback, else, for a pinned dir, the
 * newest of all. {@link listPinRows} names an unlisted pin from the same one: two sessions of one dir can have different cwds (`my-app` and `my_app` encode
 * alike), and a row that took its path from another session than the list did would give the reason of one folder beside the path of the other.
 */
function judgedPerDir(config: Partial<Config>, options: ProjectsOptions, transcripts: readonly TranscriptRef[]): Newest {
  const now = nowOf(options);
  const lookbackMs = lookbackMsOf(config);
  const archived = options.archivedIds || null;
  const pinned = options.pinnedDirs || null;
  const newest = newestPerDir(transcripts, t => !(archived && archived.has(t.id)) && now - t.mtimeMs <= lookbackMs);
  if (pinned && pinned.size > 0) {
    const stale = newestPerDir(transcripts, t => pinned.has(t.dirName) && !newest.has(t.dirName));
    for (const [dirName, t] of stale) newest.set(dirName, t);
  }
  return newest;
}

/**
 * Recently-active projects for the Claude Configs side-menu: per project dir the
 * newest transcript within the lookback window, resolved to the cwd that dir is
 * named for; deduped by cwd (newest wins), minus dead paths and linked worktrees
 * ({@link unlistedReason}), newest-first.
 *
 * Plus every pinned dir (#161, `options.pinnedDirs`), at any age: one with
 * nothing inside the lookback contributes its newest transcript regardless, and
 * ignores the archived filter for that dir only. Such entries carry
 * `pinned: true`. Because `resolveProject`, `collectServablePaths` and the rail
 * all build from this list, a pin makes a project spawnable, makes its config
 * files servable by `GET /api/configs/file`, and lists it on the rail — all
 * three intended; the servable-path widening is the security-relevant one.
 */
export function listRecentProjects(config: Partial<Config>, options: ProjectsOptions = {}): ProjectRef[] {
  const pinned = options.pinnedDirs || null;
  const transcripts = transcriptsOf(options);
  const newest = judgedPerDir(config, options, transcripts);

  // bug-21: only now, once each dir has settled on its cwd, ask whether that cwd belongs on the rail at all.
  const claudeRoots = options.claudeRoots;
  return [...refsByCwd(newest, transcripts).values()]
    .filter(r => unlistedReason(r.path, claudeRoots) === null)
    .map(r => (pinned && pinned.has(r.dirName) ? { ...r, pinned: true as const } : r))
    .sort((a, b) => b.lastActiveMs - a.lastActiveMs);
}

/**
 * Projects offered for pinning (#161): dirs whose newest transcript is outside
 * the lookback but inside {@link OLDER_PROJECTS_DAYS}, resolved to cwds exactly
 * as {@link listRecentProjects} does, minus any already listed (recent or
 * pinned), any cwd {@link isClaudeOwned} — scratchpads, scratch workspaces,
 * `~/.claude` — and any other {@link unlistedReason} drops. Newest-first. The horizon limits only
 * what is offered; a pin already made stays listed at any age.
 */
export function listOlderProjects(config: Partial<Config>, options: ProjectsOptions = {}): ProjectRef[] {
  const now = nowOf(options);
  const horizonMs = OLDER_PROJECTS_DAYS * DAY_MS;
  const archived = options.archivedIds || null;
  const claudeRoots = options.claudeRoots ?? defaultClaudeRoots(options.homeDir);
  const transcripts = transcriptsOf(options);

  const newest = newestPerDir(transcripts, t => !(archived && archived.has(t.id)) && now - t.mtimeMs <= horizonMs);

  // One guard for "already listed", by cwd: it drops every recent and pinned dir, and an old dir
  // sharing a cwd with a listed one — a project is offered once or not at all.
  const listed = new Set(listRecentProjects(config, options).map(r => r.path));
  return [...refsByCwd(newest, transcripts).values()]
    .filter(r => !listed.has(r.path) && unlistedReason(r.path, claudeRoots) === null)
    .sort((a, b) => b.lastActiveMs - a.lastActiveMs);
}

/**
 * One {@link PinRow} per stored pin, in pin order (#161). A pin is `listed` when
 * {@link listRecentProjects} lists its cwd — under its own dirName, or under
 * another dir that won the cwd dedupe. Otherwise `unlisted` says why not, its cwd
 * still resolved from the transcript the list judged ({@link judgedPerDir}) when one is left, so Projects can name it.
 */
export function listPinRows(config: Partial<Config>, dirNames: readonly string[], options: ProjectsOptions = {}): PinRow[] {
  // One listing and one clock for both passes, so they judge the same transcripts.
  const transcripts = transcriptsOf(options);
  const opts: ProjectsOptions = { ...options, pinnedDirs: new Set(dirNames), transcripts, now: nowOf(options) };
  const recent = listRecentProjects(config, opts);
  const byDir = new Map(recent.map(r => [r.dirName, r]));
  const listedPaths = new Set(recent.map(r => r.path));
  const judged: Newest = dirNames.some(d => !byDir.has(d)) ? judgedPerDir(config, opts, transcripts) : new Map();

  return dirNames.map(dirName => {
    const hit = byDir.get(dirName);
    if (hit) return { dirName, name: hit.name, path: hit.path, lastActiveMs: hit.lastActiveMs, listed: true };
    const t = judged.get(dirName);
    const ref = t ? [...refsByCwd(new Map([[dirName, t]]), transcripts).values()][0] : undefined;
    if (!ref) return { dirName, name: dirName, path: null, lastActiveMs: null, listed: false, unlisted: 'no-transcript' };
    const row = { dirName, name: ref.name, path: ref.path, lastActiveMs: ref.lastActiveMs };
    if (listedPaths.has(ref.path)) return { ...row, listed: true };
    // The list above judged this same path and dropped it, so a null here is a folder that came back between the two checks: it was gone then.
    return { ...row, listed: false, unlisted: unlistedReason(ref.path, options.claudeRoots) ?? 'gone' };
  });
}

/**
 * Why a project's cwd is on no list, or null when it belongs there: the one rule behind both `PinRow.listed` and `PinRow.unlisted`, so the flag and the reason
 * cannot differ. Existence comes first, so a deleted worktree is `gone`. `claudeRoots` omitted skips the {@link isClaudeOwned} check.
 *
 * bug-21: drops a path that is not an existing
 * directory — an orchestrator run merges and prunes its worktrees, so most throwaway rows are dead paths, plus deleted
 * or moved repos — and a linked git worktree, whose `.git` is a file with a `gitdir:` pointing into a `worktrees/`
 * dir of some git dir, wherever the worktree itself sits. A worktree only duplicates the config of the branch it was
 * cut from, and the Sessions tab already shows its sessions live. Also dropped, by path alone: anything inside a dir named `worktrees` or
 * `.worktrees` (`.claude/worktrees/x`, an A/B harness's `ab/worktrees/v1/repo`), which catches a full clone parked there and a leftover dir whose `.git`
 * file is already gone; a dir that is itself named so is kept. Everything else is kept, failing open: a `.git`
 * dir, no `.git` at all, a submodule's `.git` file (`gitdir: ../.git/modules/sub`), or one that cannot be read or
 * has no `gitdir:` line (`linkedWorktreeGitdir`, worktree-repo.ts). Pure `fs`, no `git` subprocess.
 */
function unlistedReason(dir: string, claudeRoots?: readonly string[]): 'gone' | 'worktree' | 'claude' | null {
  try {
    if (!fs.statSync(dir).isDirectory()) return 'gone';
  } catch {
    return 'gone';
  }
  if (path.resolve(dir).split(path.sep).slice(0, -1).some(seg => seg === 'worktrees' || seg === '.worktrees')) return 'worktree';
  if (linkedWorktreeGitdir(dir) !== null) return 'worktree';
  return claudeRoots && isClaudeOwned(dir, claudeRoots) ? 'claude' : null;
}

/** Whether a cwd passes {@link unlistedReason}'s path rules, the Claude roots left out. */
export function isListedProjectPath(dir: string): boolean {
  return unlistedReason(dir) === null;
}

/**
 * The startup warms every pin reader leans on: the cwd cache each pin list parses into, and the desktop store the archived ids come from. Awaited, so a
 * read that lands during either warm answers late instead of doing the warm's whole pass inline on the event loop (#559, #619, #662). Never rejects.
 */
export async function pinWarmsReady(): Promise<void> {
  await Promise.all([projectCwdsReady(), desktopStoreReady()]);
}

/**
 * The options every pin-row reader builds its rows with — `GET /api/pins`, the routine pin snapshot, the Git view and its fetch — so a
 * pin reads the same `path` and `listed` in all of them. The Claude roots are the #447 rule: a pin under a scratchpad or `~/.claude` is never listed. One
 * function, because the four hand copies that preceded it each dropped `claudeRoots` and read such a pin as listed (#580). Private: a reader outside this
 * module reaches it only through {@link readyPinListOptions}, which waits for the warms first (#662, pinned by `test/guards/pin-options.test.ts`).
 */
function pinListOptions(pins: readonly string[]): ProjectsOptions {
  return {
    archivedIds: archivedSessionIds(),
    pinnedDirs: new Set(pins),
    claudeRoots: defaultClaudeRoots(),
    transcripts: sharedListing(projectsRoot()),
  };
}

/** {@link pinListOptions} once {@link pinWarmsReady} has resolved: the one way a pin-row reader builds its options. */
export async function readyPinListOptions(pins: readonly string[]): Promise<ProjectsOptions> {
  await pinWarmsReady();
  return pinListOptions(pins);
}

/**
 * The options the by-name resolvers — {@link resolveProject} and {@link servablePathsFor} — take: the pin-row options minus the archive filter, since a
 * project whose last session was archived in the desktop app can still be opened and spawned in, and a file already listed in an open panel must keep serving.
 * Builds `archivedIds: null` without sweeping the desktop store at all, rather than sweeping it and discarding the result (#662). Waits for the same warms.
 */
export async function pinResolveOptions(pins: readonly string[]): Promise<ProjectsOptions> {
  await pinWarmsReady();
  return {
    archivedIds: null,
    pinnedDirs: new Set(pins),
    claudeRoots: defaultClaudeRoots(),
    transcripts: sharedListing(projectsRoot()),
  };
}

/** Resolve a dirName to its recent (or pinned) ProjectRef by membership, or null. */
export function resolveProject(config: Partial<Config>, dirName: string, options: ProjectsOptions = {}): ProjectRef | null {
  return listRecentProjects(config, options).find(r => r.dirName === dirName) || null;
}

/** Every dirName {@link resolveProject} would resolve under the same `options`, from one listing: for a reader that asks about many. */
export function resolvableDirNames(config: Partial<Config>, options: ProjectsOptions = {}): Set<string> {
  return new Set(listRecentProjects(config, options).map(r => r.dirName));
}

/* --------------------------------------------------------------- security */

/**
 * Authoritative set of file paths GET /api/configs/file may serve: every
 * path this scanner itself enumerated across the global scope and all recent
 * project scopes. Exact membership only — secrets under the same roots
 * (~/.claude/.credentials.json, history.jsonl, project .env) are never
 * members because no scanner emits them. Settings files and plugin manifests
 * are members, and {@link readServableFile} redacts them, and plugin hooks files, on the way out; it scrubs every other body (#628).
 */
export async function collectServablePaths(config: Partial<Config>, options: ProjectsOptions = {}): Promise<Set<string>> {
  return servablePathsOf(listRecentProjects(config, options), options.homeDir);
}

/** {@link collectServablePaths} over a roster already listed, so {@link servablePathsFor} builds from exactly the roster its key names. */
async function servablePathsOf(projects: ProjectRef[], homeDir: string | undefined): Promise<Set<string>> {
  const scopes = await Promise.all([
    readGlobalScope(homeDir),
    ...projects.map(p => readProjectScope(p.path, p.dirName, homeDir))
  ]);

  const allowed = new Set<string>();
  for (const scope of scopes) {
    for (const item of [...scope.skills, ...scope.agents, ...scope.commands, ...scope.rules, ...scope.memory]) {
      allowed.add(item.path);
      // A skill's own directory: every file the scanner itself enumerated,
      // resolved off SKILL.md's dir — still exact set membership, never a prefix rule.
      for (const f of item.files ?? []) {
        allowed.add(path.join(path.dirname(item.path), ...f.rel.split('/')));
      }
    }
    for (const hook of scope.hooks) {
      // A manifest can name any .json file as its hooks file; a `.mcp.json` stays out all the same, as below.
      if (path.basename(hook.declaredIn) !== '.mcp.json') allowed.add(hook.declaredIn);
      if (hook.scriptPath) allowed.add(hook.scriptPath);
    }
    for (const s of scope.settings) {
      if (s.exists) allowed.add(s.path);
    }
    for (const plugin of scope.plugins) {
      if (plugin.manifestPath) allowed.add(plugin.manifestPath);
    }
    // scope.mcpServers adds nothing: every file that declares one (.claude.json, .mcp.json) holds the env values the payload redacts.
  }
  return allowed;
}

/**
 * True for a settings file of either scope: one directly in the login folder this server reads, whatever that folder is called (`CLAUDE_CONFIG_DIR`), or in
 * a project's `.claude`. A skill's own `settings.json` is not one.
 */
function isSettingsPath(p: string, homeDir?: string): boolean {
  if (!SETTINGS_FILES.includes(path.basename(p))) return false;
  const dir = path.dirname(p);
  return dir === claudeHome(homeDir) || path.basename(dir) === '.claude';
}

/** True for a plugin's `hooks/hooks.json`: its hook commands are scrubbed in the scope payload, so the served file must be too. */
function isPluginHooksPath(p: string): boolean {
  return path.basename(p) === 'hooks.json' && path.basename(path.dirname(p)) === 'hooks';
}

/**
 * True for a `.json` body with a `hooks` object at its root, the one form of a hooks file that a plugin manifest names, wherever it lies (#955): such a file
 * can hold `env` values beside its hooks. Text that does not parse counts when it names `hooks`, so the caller refuses it instead of serving it as text.
 */
function isHooksBody(text: string): boolean {
  try {
    const json: unknown = JSON.parse(text);
    return isObject(json) && isObject(json.hooks);
  } catch {
    return text.includes('"hooks"');
  }
}

/** True for a plugin's `.claude-plugin/plugin.json`, which can declare inline `mcpServers` (#408). */
function isPluginManifestPath(p: string): boolean {
  return path.basename(p) === 'plugin.json' && path.basename(path.dirname(p)) === '.claude-plugin';
}

/** How long {@link servablePathsFor} answers a member path from one build (#540). */
export const SERVABLE_TTL_MS = 10_000;

let servableMemo: { key: string; set: Set<string>; builtAt: number } | null = null;
let servableBuild: { key: string; promise: Promise<Set<string>> } | null = null;

/** Test seam: forget the memoized servable set and any build in flight. */
export function resetServablePathsMemo(): void {
  servableMemo = null;
  servableBuild = null;
}

/**
 * {@link collectServablePaths}, memoized for `GET /api/configs/file`: rebuilding on every click re-read every scope, ~110 ms with 3 recent projects and
 * 467 servable paths (measured 2026-11-24, #540).
 *
 * Keyed by the Claude home and the recent-project roster (each project's `path` and `dirName`, in order), listed per call — a pin, an unpin, a lookback
 * change or a project ageing out is a new key, so a set never answers for a roster it was not built from. Not keyed by directory mtimes: a file added
 * inside a skill's subdirectory moves no mtime the key could watch.
 *
 * A path **missing** from a cached set rebuilds it once and answers from the fresh set, so a file the scanner enumerates is servable on the very next
 * request — never a stale 403. The cost is that a non-member (a planted secret, a typo) rebuilds on every call, as every call did before. A cached set
 * answers a **member** for {@link SERVABLE_TTL_MS} from `builtAt`, so a stale grant covers only a path the scanner enumerated within the TTL under the same
 * roster, and {@link readServableFile} still stats and reads it — a deleted file is a 404. Membership stays exact; the memo changes when the set is built,
 * never what it holds. Concurrent builds for one key share one promise; a failed build is not cached.
 */
export async function servablePathsFor(
  p: string, config: Partial<Config>, options: ProjectsOptions = {}, nowMs: number = Date.now()
): Promise<Set<string>> {
  const projects = listRecentProjects(config, options);
  const key = JSON.stringify([claudeHome(options.homeDir), projects.map(r => [r.path, r.dirName])]);
  const memo = servableMemo;
  if (memo && memo.key === key && nowMs - memo.builtAt < SERVABLE_TTL_MS && memo.set.has(p)) return memo.set;
  if (servableBuild?.key === key) return servableBuild.promise;
  const build = { key, promise: servablePathsOf(projects, options.homeDir) };
  servableBuild = build;
  try {
    const set = await build.promise;
    servableMemo = { key, set, builtAt: nowMs };
    return set;
  } finally {
    if (servableBuild === build) servableBuild = null;
  }
}

/**
 * Serve one enumerated file. Null on any rejection (relative path, `..`
 * survivor, non-member, unreadable, a settings file, plugin manifest or plugin hooks file that does not parse) — the
 * API layer distinguishes 403 vs 404 by re-checking membership itself. Every body is scrubbed: settings-shaped JSON through {@link redactSettings},
 * everything else through {@link scrubSecretText} (#628). `homeDir` is the one `allowed` was built with, a test seam.
 *
 * Every peer gets the same redacted text, the owner included: `resolvePeer` reads a tunnel that sends no `X-Forwarded-For` as `local`, so an answer by peer
 * would rest the secret on that header. Redacting too much (`## Basic [redacted]` in prose) costs little, since no route writes the text back and the owner
 * can open the file in an editor; a narrower rule would hand a short secret (`password: hunter`) to a peer with no token.
 */
export async function readServableFile(p: string, allowed: Set<string>, cap = FILE_CONTENT_CAP, homeDir?: string): Promise<FileContent | null> {
  if (!path.isAbsolute(p) || path.normalize(p) !== p) return null;
  if (!allowed.has(p)) return null;
  try {
    const stat = await fsp.stat(p);
    if (!stat.isFile()) return null;
    if (isSettingsPath(p, homeDir) || isPluginManifestPath(p) || isPluginHooksPath(p) || (p.endsWith('.json') && isHooksBody(await fsp.readFile(p, 'utf8')))) {
      // Parsed whole and never edited as text: a duplicate or escaped `env` key would slip past a text edit, and a cap applied first would cut the JSON.
      const text = Buffer.from(JSON.stringify(redactSettings(JSON.parse(await fsp.readFile(p, 'utf8'))), null, 2));
      return { path: p, content: text.subarray(0, cap).toString('utf8'), size: stat.size, truncated: text.length > cap };
    }
    if (stat.size <= cap) {
      return { path: p, content: scrubSecretText(await fsp.readFile(p, 'utf8')), size: stat.size, truncated: false };
    }
    const fh = await fsp.open(p, 'r');
    try {
      const buf = Buffer.alloc(cap);
      const { bytesRead } = await fh.read(buf, 0, cap, 0);
      const head = buf.subarray(0, bytesRead).toString('utf8');
      // Cut back to the last whitespace: a credential the cap split would otherwise survive as a prefix too short to read as one.
      const cut = head.search(/\s\S*$/);
      return { path: p, content: scrubSecretText(cutOpenSecretQuote(cut === -1 ? head : head.slice(0, cut + 1))), size: stat.size, truncated: true };
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

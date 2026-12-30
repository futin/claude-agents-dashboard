# Claude Configs — read-only config browser

A **Claude Configs** section (top-level `SideRail` in `App.tsx`, persisted as
`dashboard.section`) shows all Claude config on the machine. Read-only v1 — nothing is
ever written.

**The scope is a rail destination, not a pane** (`.claude/DESIGN.md` §8.5): Global
(`~/.claude`) and every pinned project sit in the sidebar as Claude Configs'
sub-nav, the same tree Usage and Settings draw, and only while the section is open. The
page keeps the persisted state (`configs.scope`) and still resolves a stale value to
`global` during render — only the control moved. Its ↻ is the shared `.icon-refresh`
atom the [analytics](analytics.md) band uses — glyph only, since the scope path shares
that line. The **band** names it as
`Claude Configs · <scope>` with the scope's path in a *neutral* `.set-scope` pill (the green
fill means "every device" on Settings and would lie here), the ↻ on the same line, and
the one-line subtitle the full width beneath.

What is left is three levels, so the page is **three columns**:

- **Column 1 — type:** one row per kind (Skills, Agents, Commands, Rules, Hooks, Memory,
  Settings, Plugins, MCP servers) with its count as a pill. Only kinds with at least one entry appear,
  and the counts are the *filter's* counts. Which type is showing is persisted
  (`configs.type`) and resolved during render, so a filter that empties the picked type
  falls back to the first type still standing rather than drawing an empty card.
- **Column 2 — item, as a Settings card (§8.2):** the type is the category title, the
  subtitle counts what the filter left, then the filter box, then one row per item — name
  over its description, source badge on the right, a hairline between. Every item is tagged
  `user`, `project`, or `plugin:<name>` (an MCP server can also be `local`); installed plugins are fully expanded, so
  plugin-provided skills/hooks/agents/rules show up too. The filter matches an item's name
  and description, and for a skill its **file names** too, so searching a reference doc
  finds the skill that ships it. **Source sub-groups survive as collapsible labelled rows**
  between the items — flattening them away would lose the one split that tells a user's
  skill from a plugin's. Their padding is symmetric on purpose: plugin groups start
  collapsed, so in practice you get a run of headers, and a header that hugs the group
  below it then floats under the rule above.
- **Column 3 — file, drawn only when something is selected:** the item's metadata and file
  content (SKILL.md, hook script, settings.json, …). A **skill that ships more than
  SKILL.md** gets a file rail beside the viewer — the whole skill directory (references,
  scripts, agents, docs), any file of which opens in place. Single-file skills keep the
  plain path + viewer. Clicking the open item again closes the column. The open item is persisted (`configs.item`, its entry key), so a reload
  reopens the same file column; a stored key the scope no longer holds opens nothing, and a restored item does not scroll into view — only a pick does.

Columns 1 and 2 are **fixed** (190px / 420px): a column that is wide until you pick
something and narrow after jumps out from under the row you just clicked. Below `xl`
(1280px) the file column drops to a full-width row under the other two; below `md`
(768px) everything is one column, and picking an item scrolls the detail column into view (`ConfigsView.tsx`, through
`lib/revealPane.ts` on `useNarrow`'s tier, instantly under reduced motion): it opens below both
lists, far enough down that the pick would otherwise look like it did nothing. Every column sizes to its content and the page body is the only scroller — no pane
is pinned to the viewport, so a long file is read by scrolling the page. The scope has no
control in the band at any width: it is a nav destination, so it is the tree under
Claude Configs — on the desktop rail, and in the phone menu, which draws every tree open.

Two things the three-pane version had are **gone on purpose**: the type-group collapse
control (the type is a column now, not a collapsible header) and the
`select an item to inspect it` empty state (a third of the page spent saying nothing).

## Mechanism

- **Endpoints:** `GET /api/configs` (ManagementIndex: global ScopeConfig + recent
  ProjectRefs), `GET /api/configs/project?dir=<dirName>` (one project's ScopeConfig; its 400/404/500 carry an empty scope flagged `error`, which
  `projectScopeOf` keeps apart from a project with no config, so the item column says the load failed),
  `GET /api/configs/file?path=<abs>` (FileContent). Handlers in `api.ts`, scanner in
  `lib/management.ts`, frontmatter metadata via `shared/frontmatter.ts`.
  `shared/frontmatter.ts` is shared because both sides parse it: `lib/management.ts` here, and `configs/FileBlock.tsx` to strip the block off a body.
- **Scopes:** global = `~/.claude/{skills,agents,commands,rules,hooks,CLAUDE.md,settings*}`
  **plus every installed plugin's subtree** (`plugins/installed_plugins.json` →
  installPath → skills/agents/commands/rules/hooks), items tagged `plugin:<name>`.
  A plugin installed at several scopes is read from its `user` record, else the first one (`pickInstallRecord`, `lib/install-record.ts`, the one home of that
  choice). One with no `user` record stays in this list, because moving it would hide it from anyone who has not pinned that project; its badge names the
  scope instead (`v1.0 · project`), and its detail shows the project's path when the record has one (#1011).
  Project = `<cwd>/.claude/*` + root CLAUDE.md, items tagged `project`. **MCP servers**, in Claude Code's own scope names:
  global lists `user` (root `mcpServers` of the identity file, see below) then `plugin:<name>` (what the plugin declares,
  see the next bullet); a project lists `local` (`projects[<cwd>].mcpServers` of
  the same file) then `project` (`<cwd>/.mcp.json`). `disabled` only says what disk says: the plugin is disabled, or the name is
  in that project entry's `disabledMcpServers`/`disabledMcpjsonServers`. No dedupe across scopes or plugins. The group sits right after
  Plugins (first in a project), and its detail card renders from the payload — no FileBlock, see Invariants. Recent projects
  come from transcript cwds (same lookback as sessions, except pinned ones — below), deduped by cwd, newest-first.
  The two cwds are read once per transcript and kept in memory against its mtime and size (`cwdCache` in `management.ts`), so a list rebuild parses
  only the transcripts written since the last one; parsing all ~300 newest transcripts (2026-11-10) took 1.5–2.4s and stalled the server for every request.
  The server fills that cache at startup (`warmProjectCwds`: every dir's newest transcript at any age, its two cwds alone, one asynchronous open each,
  plus the older ones the walk below asks), and starts it, with the
  desktop-store warm (`warmDesktopStore`), before the routines boot. **Every** pin-row and desktop-store reader awaits both warms while either is in
  flight (`pinWarmsReady`, #662) instead of doing their pass inline on the event loop: the pin-row readers through `server/lib/pin-rows.ts` (over
  `readyPinListOptions`) — `GET /api/pins`, the pin writes and their `pins.json` snapshot, `GET /api/configs`, `GET /api/git-stats`, the git-fetch timer, the
  Sync menu, open-folder and routine validation — and the by-name resolvers (`GET /api/configs/project` and `/file`, spawn) through `pinResolveOptions`, which
  sweeps no desktop store at all (`resolveProject` never reads the archive set). `GET /api/sessions/:id/row` awaits the desktop warm alone. `pinListOptions`,
  the synchronous builder, is private to `management.ts`; `test/guards/pin-options.test.ts` fails on a call anywhere else. Accepted gap: a dir whose newest
  transcript is archived is warmed on that transcript, so the reader's next-newest costs one parse on the first request.
  The cwd belongs to the dir, not to its newest transcript: when that one names none (a session that has only queued a prompt), the dir's others are asked,
  newest first, at any age and archived or not, at most 10 files (`cwdWalk`, #854). Only the name comes from them; `lastActiveMs` stays the newest one's.
  Each dir publishes the cwd **it is named for**: of that transcript's launch and
  newest cwds, the one whose `encodeProjectDir` spelling equals the dirName. A session that
  chdir'd into a worktree drifts away from the dir it is filed under *and* writes into the
  worktree's dir too, so both dirs hold a transcript reporting the repo as launch cwd and the
  worktree as newest — neither cwd is right for both. Naming settles it: the repo's dir
  yields the repo (the newest cwd hid it, and no other dir can name it — bug-14) and the
  worktree's own dir yields the worktree, which the on-disk filter below then drops. Falls
  back to launch-then-newest when the name matches neither. One entry per dir, never two:
  `dirName` is the rail's React key, the spawn `<option>` value and `resolveProject`'s
  argument, so it has to stay unique.
  Only then is each cwd checked on disk (`unlistedReason`, bug-21): a path that is no
  longer a directory is dropped (an orchestrator run merges and prunes its worktrees, so most
  throwaway rows are dead paths; deleted or moved repos go too), and so is a linked git
  worktree — `.git` is a file whose `gitdir:` points into some git dir's `worktrees/`,
  wherever the worktree sits — and so is anything inside a dir named `worktrees` or `.worktrees`, by path alone, which
  catches a full clone an A/B harness parks under `…/worktrees/v1/` and a `.claude/worktrees/x` leftover whose `.git` file
  is already gone (a dir that is itself named `worktrees` is kept). Hidden outright, not folded under the parent repo: Sessions
  already shows a run's worktree sessions live, and a worktree's config only duplicates the
  branch it was cut from. A `.git` dir, no `.git`, a submodule's `.git` file, or one with no
  readable `gitdir:` line is kept — fail open. Pure `fs`, no `git` subprocess. Unconditional,
  so `resolveProject` and `collectServablePaths` lose those rows too: spawn into one answers
  `400 unknown project`, and nothing can hold a hidden worktree's file open in a panel.
  Sessions the desktop app archived are skipped — `api.ts` passes `archivedIds` into
  `listRecentProjects`, so a project whose only recent session was deleted in the app stops
  reading as recently active (see [session-scan](session-scan.md) §Archived-session filter). The
  servable-path set (`collectServablePaths`) is deliberately *not* narrowed that way: a file
  already listed in an open panel must keep serving.
- **What a plugin declares (#955):** `mcpServers` and `hooks` have the same accepted shapes, read by one function (`pluginDeclarations`): the default file
  (`.mcp.json`, `hooks/hooks.json`), then the manifest's field — a path that ends in `.json` and stays inside installPath, an inline map, or an array of both.
  An MCP file may be wrapped (`{"mcpServers": {…}}`) or flat (`{"gh": {…}}`, where only an entry with a `command` or `url` counts); a flat hooks file is
  refused, as Claude Code refuses it, and a project's own `.mcp.json` is read wrapped only. A server name declared twice in one plugin is one row, from the
  later declaration; hooks never replace each other. Not read: the manifest's `skills`, `agents` and `commands`, and a `.mcpb`/`.dxt` bundle or a URL
  named by `mcpServers`.
- **Hook types (#1011):** every handler Claude Code knows gets a row, in settings and in plugins, and `HookInfo.command` says what it runs:

  | `type` | `command` in the row | Label in the detail |
  |---|---|---|
  | `command`, or none and a `command` string | the command line | command |
  | `http` | the `url` | url |
  | `prompt`, `agent` | the `prompt` | prompt |
  | `mcp_tool` | `<server>/<tool>` | tool |
  | any other | empty | none, only the type |

  All of it is scrubbed server-side. A handler that lacks its own field keeps its row with an empty `command`, and the list shows the type instead; only a
  `command` hook without a command line, or a handler with neither a type nor a command, gets no row. `scriptPath` is resolved for a `command` hook alone. A
  handler's `headers`, `input`, `allowedEnvVars` and `args` are not in the payload; the "declared in" file shows them, redacted.
- **Pinned projects (#161):** the list is recent ∪ pinned. `api.ts` passes the stored pins
  (`settings.ts` `getPinnedProjects()`) into `listRecentProjects` as `pinnedDirs`, the same injection
  as `archivedIds`; a pinned dir with nothing inside the lookback contributes its newest transcript at
  any age, and every later step — naming, cwd dedupe, the bug-21 filter, the sort — runs unchanged.
  Pinned entries carry `ProjectRef.pinned: true`; unpinned ones carry no key at all. **A pin wins over
  archiving for listing only:** a pinned dir whose every transcript is archived still resolves its cwd
  from them, and those sessions stay archived everywhere else. **A dead pin** — its cwd gone, or now a
  linked worktree — fails the bug-21 filter like any other row, so it stays stored but hidden;
  `GET /api/pins` reports it `listed: false` with the reason in `unlisted` (`gone`, `worktree`, `claude`, `no-transcript`), and Management › Projects words that
  reason in a chip beside its Unpin.
  `resolveProject`, `collectServablePaths` and the rail all build from this one list, so a pin makes a
  project spawnable, lists it on the rail, and **widens the servable-path set** to its config files —
  all three intended, and the last is why `POST /api/pins` only accepts a dirName the server itself
  enumerated. **The rail lists pinned rows only** (`pinnedProjects` in `client/src/lib/configsEntries.ts`, applied in
  `ConfigsScopeProvider`): the index still carries every recent cwd, but a recent-only row is noise there, and pinning is the user's way to say which projects matter. A persisted scope that
  is not pinned resolves back to Global. The rail reads the index fetched once per load, so a pin made in Management shows there after ↻ or a
  reload. `listOlderProjects` is what is offered for pinning: dirs whose newest transcript is
  outside the lookback but inside `OLDER_PROJECTS_DAYS` (30), minus anything already listed, any cwd
  under a Claude root (`defaultClaudeRoots`: `os.tmpdir()` and its realpath, `/tmp`, `/private/tmp` —
  session scratchpads — plus `~/.claude`, the login folder the server reads, every other login folder (a `~/.claude-*` holding a `.claude.json`), and
  `Claude` and every other `Claude*` folder in `~/Library/Application Support`, the desktop app's scratch workspaces) and anything
  failing bug-21. Every API caller of `listRecentProjects` passes those roots too
  (`readyPinListOptions` in `management.ts`, which every pin-row reader builds its options with), so a Claude-root cwd is on no list at all — not the
  launch select, not the index, not
  `GET /api/pins` — and is neither spawnable nor pinnable; a pin stored under one before that rule reads `listed: false`
  under `pinned`, where it can be unpinned. Called directly, `listRecentProjects` filters roots only when given them. The 30 days cap only what is *offered*; a pin already made stays
  listed at any age.
  **The order is user-set:** a new pin appends, and Management › Projects' drag grip (or ↑/←/↓/→ on a focused grip) saves the whole list through
  `POST /api/pins/order`, which `setPinOrder` accepts only as an exact permutation of the stored pins — anything else is a 409, so a tab that missed a pin
  or an unpin elsewhere can neither drop nor resurrect one by reordering. A dead pin must be in the order like any other. There is no membership check
  against the enumerated projects, unlike pinning: a permutation of the stored list cannot add a dir, which is the property that check protects.
  A pin, unpin or reorder that could not be written to disk still answers 200 and stands until the restart; `PinsResponse.persisted` is then false, and the page
  that sent it follows the change through and shows a note (`pinWriteOutcome`, `lib/pinWrite.ts`, #1012). On Management › Projects the
  note goes with the next pin, unpin or reorder that reaches the disk.
- **The Management › Projects page** (`management/ProjectsView.tsx`) draws on the app ground under its own band, "Management · Projects", which carries the
  "every device" scope pill (the pins are server-stored) and says a pin keeps a project in the launch sheet however long ago its last session was. Under the
  band a toolbar holds a Tiles | Columns | Lists `.seg` switcher and one filter box (Enter pins the first offered match and clears the box), then two groups:
  **Pinned**, the stored pins each with an Unpin, and **Not pinned**, every other project of the last 30 days each with a Pin. Tiles stacks the two groups full
  width, a pin a paper tile and an offer a dashed one; Columns sets Not pinned left and Pinned right, one tile a row, so Pin carries a project straight across;
  Lists is the same two columns as `.set-group` cards of `.set-row`s. Columns and Lists go two-up from `lg` (1024px) and stack below it, all three shapes are
  offered at every width, and the Pin / Unpin key is 44px high on the phone and 32px from `md`. The pick is per device, `management.projectsLayout`
  ([view-persistence](view-persistence.md)). Grouping, the filter match, the `~`-shortened dir line and every string are pure functions in
  `client/src/lib/projectsView.ts` (`test/sessions/projects-view.test.ts`); the launch sheet's own `PinPicker` is a separate component and stays what the sheet
  uses. Every Pinned project, in all three layouts, leads with a `⠿` drag grip (`hooks/usePinReorder.ts`, its key, label and error-place rules in `lib/pins.ts`,
  #193): drag it, or press ↑/← (one place earlier) or ↓/→ (one place later) on it focused, and the whole order saves at once through `usePins.reorder`, flashing
  `Saved` beside the Pinned count — beside the card's title in Lists. The drag is a drop line: nothing moves until release, the source dims, a ghost follows the
  pointer, a bar from `dropMark` (`lib/pins.ts`) marks the gap it would land in, and the head reads `Moving <name> · n of N`. An unlisted pin shows a chip in
  place of its age, `Folder gone` only when the folder is (`PinRow.unlisted`, `unlistedChip`) and `Not listed` for a worktree, a folder of Claude's own or a pin
  with no session left; its tooltip holds the sentence, so every tile keeps one height. While the filter is non-blank the grips are hidden behind an empty cell
  of the same width, since a filtered list has gaps. A failed `GET /api/pins` (`usePins`' `failed`) shows "Couldn’t load the projects." with a Retry in place of
  the toolbar and the groups. Where a drop lands is `dropIndex` in `lib/pins.ts`: in one column (Columns, Lists, Tiles on the phone) the pointer passes an item
  at its vertical midpoint, as #191 had it; on a multi-column Tiles grid it goes by reading order — every row wholly above the pointer, plus the items in the
  pointer's row whose horizontal midpoint it has passed.
- **Skill directories:** `readSkillsDir` walks each skill dir at scan time and sets
  `ConfigItem.files` (`{rel, size}[]`, SKILL.md first then rel-sorted) — only when there
  is more than SKILL.md, so a single-file skill's payload is byte-identical to before. No
  file bodies are read during the scan; the rail fetches one on click through the same
  `/api/configs/file`. Caps: depth 4 rel-segments, 200 files per skill.
- **No polling:** config changes over days. Index fetched once per page load, whatever section is open, and on manual
  ↻; project scopes + file bodies fetched lazily on click and cached in ref-held Maps, both keyed by ↻'s `refreshKey`, so ↻ also refetches
  the file that is open (`FileBlock` reads the key from `useConfigsScope`); the old text stays on screen while the refetch is out, and so does the old
  project scope (`useProjectScope` returns the last one read for that dir), or the list and the open file would unmount on every ↻.
  **A failed ↻ keeps the last good state too.** The server answers a failed scan with a 200 placeholder flagged `error` (empty `projects`), so
  `acceptIndex` (`lib/configsEntries.ts`) keeps the previous index and only the band's `scan failed — showing last snapshot` changes — the rail's
  pinned tree and the selected scope stay. A failed refetch of the open file keeps its text, flagged `error`, and `FileBlock` shows
  `couldn't refresh — showing the last read` above it; `couldn't load this file` is only for a read with nothing to show. A component that mounts its own
  `useConfigsIndex` during a failing scan (SpawnPanel) has no last index to keep and shows its empty state.
  Switching to Claude Configs unmounts SessionsView → the 3s poll stops.
- **Client:** ConfigsView is a `React.lazy` default export (own chunk; sessions bundle
  unchanged). Entry normalization is pure (`lib/configsEntries.ts`, unit-tested).
  Stale persisted scope / type / dead selection resolve during render — no effects.
- **⚠️ One index fetch, two consumers.** The rail's scope tree needs `projects[]` from
  `GET /api/configs`, which the lazy chunk used to own. `hooks/useConfigsScope.tsx`
  hoists the scope state *and* that one fetch into a context above both `SideRail` and
  `main` (`App.tsx`), so the two share one fetch and the rail and the page can
  never disagree about the scope. Only `hooks/useConfigs.ts` — three fetch hooks, no
  components — moves into the main bundle with it; the configs chunk itself stays lazy.
  The index is read on every page load, whatever section is open, because the phone menu draws
  every section's tree from the first paint: the scope rows are there while Claude Configs is
  closed. The launch panel (`SpawnPanel.tsx`) reads the index on its own, when it opens and again
  after a pin: a page can stay open for days, and the shared copy is as old as the load.

## Invariants

- **⚠️ File-endpoint security (the one thing not to lose):** the endpoint serves ONLY
  paths present in `collectServablePaths()` — the exact set the scanner itself
  enumerated. **Never replace this with prefix/subtree checks**: `~/.claude` also holds
  `.credentials.json`/`history.jsonl`/`session-data/`, and project roots hold `.env` —
  exact set membership is what keeps those unservable. The route asks `servablePathsFor`, which memoizes that set per (Claude home, recent-project
  roster) for 10 s and rebuilds it whenever the requested path is missing, so a newly enumerated file is never a stale 403 and a non-member still
  costs a fresh build; the memo changes when the set is built, never what it holds — membership is still exact (#540). `dirName` is resolved against the
  enumerated recent-or-pinned project list, never joined into a path (same philosophy as
  `serveSessionDetail`). Content capped at 256 KB (`truncated` flag). The login folder's own identity file
  (`~/.claude.json` beside `~/.claude`, `<folder>/.claude.json` inside any other `CLAUDE_CONFIG_DIR`, #890; large, private) is
  read by `management.ts` for its two `mcpServers` locations and the project entry's `disabledMcpServers`/`disabledMcpjsonServers` and nothing else, parsed at
  most once per (path, mtime, size). `account.ts` and `account-folders.ts` read its `oauthAccount`, for who is signed in. It is **never servable** —
  nor is any `.mcp.json`, project or plugin, even one that a manifest names as its hooks file: each can hold `env` values, and `normalizeMcpServers`
  reduces `env`/`headers` to key names so no value reaches the payload, and passes `command` through `scrubSecretText`, `args` through `redactArgs` and `url`
  through `redactUrl` (#408, #851); every row's description is scrubbed too, so a list row shows the same text as the file behind it. (A plugin
  manifest with inline `mcpServers` stays servable as the Plugins row's file, through the same JSON redactor as a settings file, below.)
- **⚠️ Settings files and plugin manifests are served redacted, to every peer (#355, #408).** `settings.json` and `settings.local.json` directly under a `.claude`
  dir or the login folder the server reads, whatever `CLAUDE_CONFIG_DIR` calls it (#890), a plugin's `.claude-plugin/plugin.json`
  and a plugin's hooks files (`hooks/hooks.json`, and any other `.json` file its manifest declares hooks in, known by the `hooks` object at its root, #955),
  stay viewable, but `readServableFile` parses them whole and re-serializes through `redactSettings`: every `env`, `headers` and `apiKeyHelper` value, at any
  depth, becomes `[redacted]`, and an object under those keys keeps its key names; `args` and `url` are redacted as in a row, in an entry shaped like a server
  outside `mcpServers` too. **It fails closed:** JSON that does not parse answers null (HTTP 404), never the raw text (elsewhere, a `.json` file
  that does not parse is refused only when it names `hooks`), and it never edits the raw text by pattern, because a duplicate or escaped `env`
  key would slip past that. The cap applies to the redacted text, so `truncated` describes that text while `size` stays the byte size on disk.
  The answer does not vary by peer: `resolvePeer` reads a tunnel without `X-Forwarded-For` as `local`, so a per-peer answer would rest the
  secret on that header. The cost is that the owner too sees `[redacted]` here and opens the file in an editor to read a value. Under any other secret-named key
  (`"options": {"password": …}`) a string or number goes too, and so do those in a list and the direct ones of an object; an empty string, a boolean and null
  stay. An object inside that list, or an object or list inside that object, is decided by its own keys as if the secret name were not there: `hooks.SessionStart`
  keeps its commands, and `"credentials": {"github": {"value": "v"}}` keeps `v` (#851, a known gap below). Every other string (`permissions` entries,
  `pluginConfigs` values, hook and `statusLine` `command` strings) goes through `scrubSecretText`, and `mcpServers.*.args`/`url` through `redactArgs`/`redactUrl` —
  the same scrubbers the scope payload uses for MCP args/urls and `HookInfo.command`. Object keys are never altered.
- **⚠️ One scrubber, `server/lib/redact.ts` (#851).** The file route's leaks were fixed four times, each for the file kind or shape that was reported, so
  `test/guards/config-secrets.test.ts` now fails on a second scrubber pattern under `server/` and on a served body that skips this one. It redacts:
  - `Bearer`/`Basic` values, a private key block (without its `END` line, everything after it), and raw credentials: ≥ 32 chars with a letter and a digit, or
    a vendor prefix (`sk-`, `ghp_`, `glpat-`, `xoxb-`, `AKIA`, …) plus 10 or more;
  - every URL query value and URL userinfo, for any `scheme://`, so a `postgresql://user:pw@…` connection string too;
  - in a URL's path, each segment by the plain-text rules above and below, once percent-decoded, so `bot<id>:<token>` loses its token and `token=v` its value;
    and there a run of 20 or more letters and digits with one of each is a credential already, which covers a Slack webhook (#941). There is no list of webhook
    hosts: it would know only the providers somebody thought of.
  - Where a URL in text ends: at the closer of the quote or bracket right in front of its scheme, else at the next whitespace. A `)`, `'`, `"`, `<` or `>` before
    that belongs to the userinfo when an `@` follows it, and to the redacted value when something in the URL was redacted; behind a URL with nothing to
    redact, the text is read as plain text. A secret by the plain-text rules that starts in the text a URL takes with it goes to its own end, past the
    whitespace too (`curl https://h/x?a=1","password":"two words"`), and an `@` inside one makes no host of what follows it (#941).
  - the value beside a secret name. `isSecretName` alone decides, for free text, the cap cut, CLI flags and JSON keys: `key`, `token`, `secret`, `password`,
    `auth`, `session`, … anywhere in the name, and `pass` as a word of its own (`DB_PASS`, not `bypass`). `author` and its forms, `keyword(s)`, `keyboard`
    and `keybindings` do not count, or every plugin manifest would lose its `author`.
  - The shapes: `NAME=v`, `Header: v`, `--flag v`, `--flag=v`; a quoted value after `=`, `:`, `:=`, `=>` or a comparison, spaced or not, under a quoted or
    a bare name (`"password": "v"`, `API_TOKEN = "v"`, `{\"password\": \"v\"}`); the strings and words of a list (`"tokens": ["v"]`); the value behind a type
    annotation (`TOKEN: str = "v"`). An unquoted value must stand on its name's line, and after a spaced `=` it counts only where `name = v` starts the
    line (`~/.aws/credentials`): anywhere else that is code, and every `const key = …` would be blanked.
  - A list is read across lines only while it looks like one: a bare word past the first line of an unquoted key's list ends it, comments aside, so a stray
    `[` in prose does not swallow the text after it, and a `NAME=v` inside a list is read as any other.

  **Known gaps**, all heuristic: a secret with no secret-ish name, under 32 chars and outside a URL (`--k abc`); a YAML list item or block scalar under a
  secret name, an unquoted value on the line below its name included; the words after the first in an unquoted value (`password: correct horse`); what
  follows a URL inside a quoted value; in a URL's path, a secret with no digit, or with no run of 20 letters and digits (a `-` or `_` ends a run) and no
  secret name in its own segment (`/key/abc`), and a private topic or page name (`https://ntfy.sh/<topic>`); a URL written without its scheme, which is
  plain text here; the part of a URL's password behind a space, or behind the character that closes the quote or bracket right in front of the URL;
  an unquoted item past the first line of an unquoted key's list; and, in settings-shaped JSON, a value deeper than the
  direct ones of a secret-named key, when its own key is not secret (`"credentials": {"github": {"value": "v"}}`, `"tokens": [{"value": "v"}]`).
- **⚠️ Every other served body is text-scrubbed, to every peer (#628).** Hook scripts, skill-dir files, agents, commands, rules, `CLAUDE.md` and memory
  files go through the same `scrubSecretText` as a hook command, over the whole body, so a quoted value that spans lines (`KEY="-----BEGIN …"`) is one
  value. A body past the cap is cut back to its last whitespace before scrubbing, so a credential the cap splits cannot survive as a prefix too short to
  read as one, and further back to before a secret-named quoted value the cap left open (`DB_PASSWORD="correct horse `), whose missing closing quote
  would otherwise leave the scrubber to guess where the value ends. It is display-only — there is no write route back to these files — and errs toward redacting: prose beside a secret-ish word reads
  `## Basic [redacted]` or `session: [redacted]`, and an apostrophe after `token='` can redact text up to the next one. The owner opens the file in an
  editor for the real text; a narrower body rule would leak short secrets (`password: hunter`) to a tokenless peer. Its false negatives are
  the known gaps above. The scrubber reads a name only from the head of its run and resumes past each value it took, so a 256 KB body scrubs in linear time.
- **⚠️ The skill-dir walk feeds that set, so it enumerates only what it can see itself:**
  **symlinks and dotfiles/dot-dirs are skipped**. A symlink inside a skill dir pointing at
  `~/.claude/.credentials.json` or a project `.env` would otherwise turn into a servable
  member — the one way this feature could breach the invariant above. `readdir`'s
  `withFileTypes` dirents never report a symlink as a file, so the explicit
  `isSymbolicLink()` guard is belt-and-braces; a refactor to plain `readdir` + `stat`
  would silently follow links, which is exactly what the regression test pins.
- **⚠️ A project scope and a plugin are each confined to their own tree (#289, #851).** `readProjectScope` keeps a skill, agent, command, rule, `CLAUDE.md`, settings file,
  hook script or `.mcp.json` only when no symlink lies between the project root and it — its realpath is exactly the root's realpath plus its
  relative path (`unlinkedUnder`). A cloned repo is somebody else's tree: `CLAUDE.md -> ~/.ssh/id_rsa`, a symlinked `settings.json`, a `.claude` that
  links out, or `CLAUDE.md -> .env` (a gitignored secret inside the repo itself) would otherwise land in the servable set and be read by any LAN peer,
  no token. That is why it refuses every link rather than only links that leave the tree, at the cost of an in-repo `CLAUDE.md -> AGENTS.md` not being
  listed. A link above the root (macOS's `/var`) is fine. `readPlugin` holds a plugin to its `installPath` through the same `linkFilter`, disabled plugins
  included: a linked skill, agent, command or rule, or one under a linked folder, is dropped and not counted; a linked hooks file gives no hooks; a linked
  hook script keeps its row without a script path; a linked `plugin.json` counts as absent, so name and version come from the registry; and a linked
  `.mcp.json`, or a linked file the manifest names, gives no servers. An `installPath` that is itself a link is fine, and an entry without one reads nothing.
  `test/guards/config-secrets.test.ts` fails on a reader call in `management.ts` that skips the filter. The global scope and the memory store (both under `~/.claude`) are deliberately not
  confined — a dotfiles setup links `~/.claude/CLAUDE.md` out on purpose.
- **The global user dirs follow links; plugin and project trees never do (#683).** `readSkillsDir` and `readMdDir` take an opt-in `followLinks` that only
  `readGlobalScope` passes, for `~/.claude/{skills,agents,commands,rules}`: a skill dir, agent, command or command namespace that is a symlink (a dotfiles
  setup) is listed under its lexical path, never its realpath, so the servable set holds exactly the path the client asks for. A dangling link is skipped.
  A linked `SKILL.md` inside a real skill folder there is followed as well. Every other link *inside* a skill dir stays skipped in every scope, a followed
  global one included.

<!-- docs-sync:
  sources:
    - server/lib/management.ts
    - server/lib/redact.ts
    - shared/frontmatter.ts
    - server/api.ts
    - client/src/components/configs/
    - client/src/hooks/useConfigs.ts
    - client/src/hooks/useConfigsScope.tsx
    - client/src/lib/configsEntries.ts
    - client/src/components/management/ProjectsView.tsx
    - client/src/lib/projectsView.ts
    - client/src/lib/pins.ts
    - client/src/hooks/usePins.ts
    - client/src/hooks/usePinReorder.ts
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->

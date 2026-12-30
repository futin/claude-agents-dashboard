# HTTP server

The routes, the two write terms, the guards every request passes before a route, and how dev and prod serve the page. Each route's own contract (body,
status codes, clamps) is in the doc the table links. Part of the [architecture overview](../overview.md).

## HTTP surface

All routes live in `server/index.ts` (dispatch) and `server/api.ts` (handlers). Every POST that changes state runs the write gate — `POST /api/routines/validate`, which is read-only, is the one that does not, and the hub widget
action paths run it too though they answer 404; a **session write path** also needs the
remote-answer switch on, a **gate-only write** needs the gate alone ([who may write](remote-access.md#who-may-write) defines both):

| Route | Write class | Owner |
|---|---|---|
| `GET /api/sessions` | read | [sessions](sessions.md) |
| `GET /api/sessions/:id` | read | [session-detail](session-detail.md) |
| `GET /api/sessions/:id/spend` | read | [chat](chat.md) |
| `GET /api/spend?ids=a,b,…` | read | [chat](chat.md) |
| `GET /api/sessions/:id/chat` | read | [chat](chat.md) |
| `GET /api/sessions/:id/question` | read | [remote-answer](remote-answer.md) |
| `POST /api/sessions/:id/answer` | session write path — answer | [remote-answer](remote-answer.md) |
| `POST /api/questions/wait` | session write path — answer | [remote-answer](remote-answer.md) |
| `GET /api/sessions/:id/plan` | read | [remote-plan](remote-plan.md) |
| `GET /api/sessions/:id/pr` | read | [chat](chat.md) |
| `POST /api/sessions/:id/plan-answer` | session write path — plan | [remote-plan](remote-plan.md) |
| `POST /api/plans/wait` | session write path — plan | [remote-plan](remote-plan.md) |
| `GET /api/sessions/:id/message` | read | [remote-message](remote-message.md) |
| `POST /api/sessions/:id/message-answer` | session write path — message | [remote-message](remote-message.md) |
| `POST /api/messages/wait` | session write path — message | [remote-message](remote-message.md) |
| `POST /api/transcribe` | session write path — dictation (rides the switch, not counted) | [dictation](dictation.md) |
| `POST /api/spawn` | session write path — spawn | [spawn](spawn.md) |
| `POST /api/spawn/:id/stop` | session write path — spawn | [spawn-lifecycle](spawn-lifecycle.md) |
| `POST /api/sessions/:id/stop` | session write path — spawn | [spawn-lifecycle](spawn-lifecycle.md) |
| `POST /api/permissions/notify` | gate-only write | [permission-notify](permission-notify.md) |
| `POST /api/notify/event` | gate-only write | [push-notify](push-notify.md) |
| `POST /api/notify/test` | gate-only write | [push-notify](push-notify.md) |
| `POST /api/remote-answer` | gate-only write | [remote-answer](remote-answer.md) |
| `GET /api/dismiss` | read | [push-delivery](push-delivery.md) |
| `GET /api/health` | read | [remote-access](remote-access.md) |
| `GET /api/settings`, `POST /api/settings` | read; the POST gate-only | [settings](settings.md) |
| `GET /api/pins`, `POST /api/pins` | read; the POST gate-only | [configs](configs.md) |
| `POST /api/pins/order` | gate-only write | [configs](configs.md) |
| `POST /api/open-folder` | gate-only write | [git-view](git-view.md) |
| `GET /api/git-stats` | read | [git-stats](git-stats.md) |
| `POST /api/git-fetch` | gate-only write | [git-stats](git-stats.md#the-fetch) |
| `POST /api/git-quick` | gate-only write | [git-stats](git-stats.md#quick-pull-and-push--the-writer) |
| `GET /api/configs`, `/project`, `/file` | read | [configs](configs.md) |
| `GET /api/analytics` | read | [analytics](analytics.md) |
| `GET /api/hub/widgets`, `/:id`, `/:id/params/account/options` | read; `POST` action paths run the gate, then 404 | [hub-widgets](hub-widgets.md) |
| `GET /api/account` | read | [account-header](account-header.md) |
| `GET /api/accounts` | read | [accounts](accounts.md) |
| `POST /api/accounts/:uuid`, `/:uuid/remove`, `/default`, `/sign-in`, `/sign-in/cancel` | gate-only write | [accounts](accounts.md) |
| `GET /api/releases` | read | [releases](releases.md) |
| `GET /api/usage/accounts` | read | [accounts](accounts.md#the-usage-pages) |
| `GET /api/usage/profile[?account=…]` | read | [usage-tab](usage-tab.md) |
| `GET /api/usage/rates[?account=…]` | read | [usage-rates-card](usage-rates-card.md) |
| `GET /api/usage/history?days=N[&account=…]` | read | [usage-tab](usage-tab.md) |
| `GET /api/routines`, `/runs`, `/:name` | read | [routines](routines.md) |
| `POST /api/routines`, `PUT`, `PATCH`, `DELETE /api/routines/:name` | gate-only write | [routines](routines.md) |
| `POST /api/routines/validate` | read-only, outside the write gate | [routines](routines.md) |
| `POST /api/routines/reconcile`, `/reveal` | gate-only write | [routines](routines.md) |
| `POST /api/routines/:name/run`, `/stop` | gate-only write | [routine-runs](routine-runs.md) |
| `GET /api/sessions/:id/row` | read | [routines](routines.md) |
| anything else | static files from `client/dist` (production only) | the first ⚠️ below |

⚠️ The static catch-all resolves through `resolveStaticPath` in `index.ts`, which confines
the result to `client/dist` by comparing against the root **plus `path.sep`**. A bare
`startsWith(clientDist)` is a string-prefix test, so `../dist-old/x` — any sibling whose name
merely begins with `dist` — reads as inside the root and is served. It decodes through
`decodePath` for the same reason the `:id` routes do, which is also what makes the trailing
separator load-bearing rather than belt-and-braces: decoding is what turns `%2e%2e` into a
real `..`. This path is unauthenticated and answers on every interface, in dev as well as
prod — the "production only" in the table above is about what is *useful* there, not about
what the route will answer.

⚠️ Before any route — the hub included — the listener runs the two checks in `lib/request-guard.ts`: a `Host` that public DNS could have handed out
(DNS rebinding) and a cross-site state-changing request (CSRF) are both a 403. Loopback, IP literals and single-label names always pass; a public
tunnel's name needs `ALLOWED_HOSTS` ([configuration](../workflows/configuration.md)), which Vite's `allowedHosts` reads too. Both 403 bodies are the
`RequestGuardError` union in `shared/types.ts`; the client reads them through `guardRefusalText` and shows that text, never a token prompt, since no token
fixes either. Ahead of both checks the listener sets the module's `FRAME_HEADERS`, so every response, a refusal included, tells the browser never to show it in a frame
([remote-access](remote-access.md#browser-side-guards)).

⚠️ Every `/api` route in `index.ts` matches on the whole pathname: the `:id` detail route is `$`-anchored, so it cannot answer
`/api/sessions/:id/chat|spend|row|question|answer|plan|pr|plan-answer|stop|message|message-answer` or any other sub-path, and an `/api` path no route
claims is a 404 JSON `{ error: 'not found' }`, never the static handler's SPA shell — a 200 `index.html` used to read as success to a write sent to a
route the server lacks (a tab and a server on different checkouts). `postWrite` also reads a 2xx `text/html` reply, an older server's shell, as `status: 0`, not ok — the shape of a request that never got an answer.
It also bounds every write, request and body read alike: `WRITE_TIMEOUT_MS` (60 s) by default, `LONG_WRITE_TIMEOUT_MS` (5 min) for transcribe, git fetch,
the Sync menu and removing an account, whose routes chain subprocess timeouts. A timeout is that same `status: 0`, so a server that accepts the socket and
goes quiet can no longer hold a caller's busy flag until reload.

⚠️ Every `:id` route decodes its segment through `decodePath` in `index.ts`, never
`decodeURIComponent` directly. A malformed escape (a lone `%ZZ`) throws a `URIError` before any handler, before even `refuseWrite`. That is the client's
mistake, so a failed decode answers `400 {"error": "bad path encoding"}`, not the 500 below.

⚠️ Every route returns its handler's promise (`return serveX(...)`, never `void serveX(...)`), and one error floor stands under all of them. A handler that
throws, before its first await or after it, reaches `answerFailure` in `index.ts`: it logs `[dashboard] <method> <pathname> failed:` with the stack, without
the query string, and answers 500 `{ "error": "internal error" }` with `no-store`. An answer already begun is cut off instead, so the client sees a broken one
and not half a one. The error's own text stays in the log, because it can hold a path. A handler keeps its own `try` where it has a better answer, as the hub
does. The floor does not see a throw in a callback that runs after the handler has returned, such as a `close` listener. The process-wide
`unhandledRejection` handler only logs, and is for promises no request owns: the startup warms, a timer's work.
`test/guards/request-floor.test.ts` fails on a handler call that is not returned.

## Dev vs prod

- **Dev** (`pnpm dev`): Vite serves the page on `WEB_PORT` (default 5174) with HMR and
  proxies `/api` to the Node server on `PORT` (default 4173). The proxy sets `xfwd`, so
  the origin badge still sees the real client address, and stamps `X-Dashboard-Local-Address`, so a CGNAT stranger is not mistaken for a tailnet peer.
- **Prod** (`pnpm build` + `pnpm start`): the Node server static-serves `client/dist` and
  answers the API on `PORT`, auto-opening the browser. `serveStatic` decides what the browser may keep from the file it serves, never from the URL: a file
  under `assets/` has a content hash in its name and is `immutable` for a year, and everything else, `index.html` first of all, is `no-cache`. A missing asset
  is answered with `index.html`, so it is `no-cache` too. Each answer has a weak `ETag` (size and mtime), and `If-None-Match` gives a 304 without reading the
  file. HTML, JS, CSS, JSON and SVG go out gzipped to a client that takes it; each file is packed once and kept in memory until it changes
  (the latest 128 files).

Both servers bind all interfaces, so LAN/tailnet access works with zero app config — see
[remote access](remote-access.md).

<!-- docs-sync:
  sources:
    - server/index.ts
    - server/api.ts
    - vite.config.ts
    - package.json
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->

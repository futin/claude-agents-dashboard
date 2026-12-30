# Dictation in the reply composer (local whisper)

A mic button in the [reply composer](remote-message.md)'s action row lets you speak a
follow-up instead of typing it. The browser records with `MediaRecorder`, POSTs the clip to
`POST /api/transcribe`, and the server transcodes it with `ffmpeg` to 16kHz mono WAV and
runs a locally-installed `whisper-cli` over it. The transcript lands in the textarea as
**editable text** — you still tap **send**.

## Why local whisper, not the browser's own speech API

`webkitSpeechRecognition` is free, needs no install, and streams interim results as you
talk. It also ships your audio to Apple or Google to do it. This dashboard reads your
session transcripts off disk and makes exactly two kinds of outbound call by design — the ntfy
push in `lib/notify.ts` (see [push-notify](push-notify.md)) and the usage-limit read in
`lib/usage.ts` — and routing dictated follow-ups through a third party would still be
the loudest thing it does, on an app whose whole pitch is
that your transcripts never leave the machine. Local whisper keeps the audio on the same
box that already holds them. The cost is real: an install step (`brew install whisper-cpp`
plus a ~141MB model), and no interim text while you talk — whisper is batch, so the
composer shows a `transcribing…` spinner rather than words appearing live.

## HTTPS is load-bearing, not a nicety

`getUserMedia` — the API `MediaRecorder` is built on — refuses to run outside a [secure
context](https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts): HTTPS, or
`localhost`. That makes dictation impossible over a plain-http tailnet URL or a LAN IP,
which is exactly the shape of a phone visit to this dashboard. Before this feature,
publishing an HTTPS serve
([remote-access](../workflows/tailscale-setup.md#publishing-to-the-tailnet-pnpm-tailnet)) was a nicety —
no port number in the bookmark, no cert warning. Now it's the only route that lets a phone
dictate at all.

`MicButton` renders one of three ways, and the middle one is the deliberate part:

| Condition | Renders as |
|---|---|
| No engine (`transcribe: false` from `/api/health`) | **Nothing.** An explanation would be noise on every panel that will never have a mic. |
| Engine present, `window.isSecureContext` is false | **A disabled button**, labelled `🎙 https only`, titled "needs HTTPS — run `pnpm tunnel`" |
| Engine present, secure context | The working mic: idle → recording (pulsing dot + elapsed timer) → transcribing |

The middle row is the one worth defending. A button that just isn't there would be less
code, but a phone user who never sees it has no way to learn dictation exists, or why it
doesn't work *here*. A visibly dead button that names the fix is the honest failure mode —
the alternative is a support question that starts with "the mic never showed up."

`MicButton` is the control only. The take behind it is `useDictation`'s, called by the component that holds the text it fills: `ChatDrawer` for the follow-up,
`SpawnPanel` for the prompt. So a take outlives the composer it was started in, as the typed text does (#1013). Minimising the reply window, its end, a sent
reply and the resume box going away each take the mic off the screen, and none of them drops what was said. Exactly one mic shows while a take is on: the
button in the composer's action row, or, where no composer is drawn, the same button in a small row over the pinned panels (`TakeRow`). The panels tell the
drawer which it is through `onComposer`. A take that fails while the row shows it says why there until **discard**. One that ends in text leaves it in the
follow-up, so the next composer or the "This text was not sent." note has it.

### When the mic is refused after the gate

A secure context only buys the right to *ask*. `getUserMedia` can still reject, and the
rejection that matters most on a phone is the one that never prompts: when the browser
already holds a `denied` decision — for the origin, or for the browser app itself at the OS
level — it rejects immediately with `NotAllowedError` and shows no dialog at all. "It
didn't ask me" is therefore a symptom, not the absence of one.

`micErrorMessage` (`client/src/lib/dictation.ts`) maps the rejection to copy that names the
fix, and `useDictation`'s `catch` is its only caller:

| `DOMException.name` | Shown inline |
|---|---|
| `NotAllowedError`, `SecurityError` | `mic blocked — allow it in browser + OS settings` |
| `NotFoundError`, `OverconstrainedError` | `no microphone found` |
| `NotReadableError`, `AbortError` | `mic busy in another app` |
| anything else | `microphone unavailable (<name>)` |
| a throw with no `name` | `microphone unavailable` |

One string for every case was the original shape, and it cost a debugging session: a bare
"microphone unavailable" reads as *this machine has no mic* in exactly the situation where
the real cause is a permission decided silently. The catch-all row keeps the generic
wording but appends the name, so a failure nobody anticipated still reaches the user with
the one word needed to look it up. Same bet as the `🎙 https only` button above — a dead
end that names its own cause — applied to the runtime failure instead of the render-time
one.

## The pipeline

```
tap → MediaRecorder → POST /api/transcribe → ffmpeg (→ 16kHz mono wav) → whisper-cli -nt → parseOutput → textarea
```

- **Recording.** `useDictation` picks a mime type with `pickMimeType` before constructing
  the `MediaRecorder`: iOS Safari records `audio/mp4` natively, while Chrome and Android
  favor `audio/webm;codecs=opus`, so mp4 is tried first and the rest follow as fallbacks
  (`client/src/lib/dictation.ts`). A **hard 120s cap**, timed off the same interval that
  drives the visible `0:07` elapsed counter, calls the same stop path a tap would — a
  forgotten recording cannot run until the tab dies.
- **Upload.** The raw `Blob` is POSTed as the request body with the recorder's own
  `Content-Type` — no multipart wrapper, no base64. The server reads it with
  `readBinaryBody` — one of two thin wrappers over `readBody`, the single piece of
  request-stream plumbing in `api.ts`. `readJsonBody` is the other, and it collapses
  overflow and abort into one `null` because none of its callers tells them apart: every
  one answers 400 to both but `POST /api/routines/reconcile`, which reads either as a
  request for the plan, not the apply; this endpoint keeps the distinction, because it owes 413 for one and 400 for the other.
  The two were near-identical copies until they drifted on whether to `req.destroy()` a
  request that overflowed — they must not, since `req` and `res` share a socket and killing
  it truncates the error response into a bare connection reset. `sendBadBody` and
  `send413` now sequence that close from `res.on('finish')` instead.
- **Transcode.** A scratch directory (`fs.mkdtemp`, removed in a `finally` on every exit
  path) holds the upload and the wav ffmpeg produces from it: `ffmpeg -hide_banner
  -loglevel error -y -i <in> -ar 16000 -ac 1 <out>`. Real files, not a pipe, because
  whisper.cpp wants a seekable wav and a phone's recording is whatever codec and rate the
  browser chose.
- **Transcribe.** `whisper-cli -m <model> -f <wav> -nt`. Measured on this machine: a 3.2s
  clip finished in **1.275s wall clock** (whisper's own reported total was 977ms; the rest
  is process spawn and model load for `ggml-base.en.bin`, 147,964,211 bytes, kept at
  `~/.whisper/`).
- **Parse.** `-nt` is supposed to suppress timestamps, but `parseOutput` strips
  `[HH:MM:SS.mmm --> …]` brackets and blank lines anyway, and maps whisper's own
  `[BLANK_AUDIO]` / `(silence)` markers to `''`. This isn't padding for a case that can't
  happen: measured stdout from a real `-nt` run was a **leading newline, a leading space,
  the sentence, and no trailing newline** — `trim()` is doing real work on every response.
  All model/system diagnostics go to stderr, which is why the client never sees them.

## Append, never send: the transcript is a draft, not an instruction

`onText` hands the transcript to the component that holds the text, `ChatDrawer` or `SpawnPanel`, which folds it in with
`appendTranscript` — space-joined onto whatever is already typed, truncated to the cap it is given rather than silently overflowing the box.
`SpawnPanel` passes its own box's `PROMPT_CAP`. `ChatDrawer` holds one text for the reply and resume boxes and passes `MESSAGE_TEXT_CAP` for both; the
resume box itself stops at `PROMPT_CAP`, the same 4000 today, so lowering `PROMPT_CAP` alone would let a take overfill that box. It never touches **send**.

Two reasons, and either alone would be enough. First, `base.en` mangles code identifiers
often enough that unreviewed dictated text reaching the model is a worse outcome than
typing it wrong yourself — a misheard identifier that gets *executed* costs more than one
that merely gets *read*. Second, "append" means a second take extends a thought instead of
destroying the first one, so pausing mid-recording to think doesn't cost you your opening
line. A bigger model (`.env` swap to `small.en` or larger) narrows the first reason; neither
one is a reason to ever wire the mic straight to send.

## Endpoint

`POST /api/transcribe`, raw binary body, `Content-Type` set by the recorder:

| Code | When |
|---|---|
| 200 | `{text: string}` — possibly `''` when nothing was heard; the client shows "nothing heard" inline, not an error |
| 400 | empty body; upload aborted mid-read; or a `Content-Type` outside the mime allowlist (echoed back in the error message) |
| 403 | `bad token` or `read-only from this network` — `refuseWrite`, the same gate as every other route behind the write gate. The refusal is no longer silent: it prints one `rejected write: POST /api/transcribe from <peer> (…)` line on stderr, throttled to once per method+path per minute, carrying the method and path only — never the token, a prefix of it, or the query string. The listener's Host and cross-site guards (`lib/request-guard.ts`, [remote-access](remote-access.md#browser-side-guards)) also answer 403, before any route runs |
| 404 | feature off: `remoteAnswer` is false, or `probeTranscribe` is false (no model configured, or no working binary) |
| 405 | non-`POST` |
| 413 | body over `AUDIO_CAP` (8MB) — caught from an honest `Content-Length` before a byte is read, or from the running byte count otherwise |
| 429 | another transcription is already in flight |
| 500 | `ffmpeg` (`transcode`) or `whisper-cli` (`engine`) exited non-zero |
| 504 | either spawn ran past its 30s timeout |

`/api/transcribe` is a plain `pathname` match in `index.ts`, sitting beside `/api/notify/test`.

## The engine probe: cached, and what `transcribe` on `/api/health` means

`probeTranscribe` checks that `WHISPER_MODEL` points at a real file, then spawns `whisperBin -h` as an **async** child (`stdio: 'ignore'`, SIGKILLed after
2 s) and returns a promise — the caller that asks first waits on it, the event loop never does (#721). Concurrent callers share one child, and the server
kicks the probe at startup, so the first `/api/health` normally finds it settled. The exit status is ignored: the question is whether the binary is there
and executable. A missing or non-executable binary fails at once (an `error` event, `ENOENT` or `EACCES`), so a **timeout counts as present** — only a
process that was exec'd can run out the clock, and a cold `whisper-cli` on a loaded machine has taken 12.2 s to answer `-h` (2026-12-01, #692). The 2 s
ceiling bounds only how long the first asker waits, never the answer.

**Success is cached for the process lifetime; a failure is retried at most once a minute.** A `true` is final — the engine does not go away — so the
normal case spawns once per server run. A `false` is re-probed on the first call at least 60 s (`PROBE_RETRY_MS`) after the last probe, so a server with
no engine spawns at most one `-h` a minute, and only while something calls `/api/health`. Every failure logs one `dictation unavailable: <reason>` line
on stderr (`WHISPER_MODEL unset`, the missing model path, or the binary's spawn error code), once per distinct reason, and a timeout that counted as
present logs `whisper probe timed out after 2s; treating the binary as present`. `/api/health` itself is polled every 15s by `useRemoteAnswer`
(`POLL_MS` in `useRemoteAnswer.ts`) for the remote-answer toggle, only while the tab is visible and at once on return;
`useTranscribeAvailable`, the hook that actually reads this field, does not poll — it fetches on mount and memoises only a `true`, so after a
`false` the next composer to mount asks again and the mic comes back without a page reload.

**`transcribe` reports engine availability only — it does not fold in `remoteAnswer`**,
even though the endpoint 404s on both. That's deliberate, not a missed AND: a
`MessagePanel` cannot be on screen with remote answers off in the first place (the toggle
calls `dismissAllMessages()`, and the panel goes `gone`), so the mic has no surface to
render on regardless of what this flag says. Folding `remoteAnswer` in here would just
create a second, worse copy of state `useRemoteAnswer` already owns. The mic in `SpawnPanel` and `ResumePanel` *can* be on screen with the pill off,
so `transcribeErrorText` (`client/src/lib/dictation.ts`) names the cause for that 404: `remote answers are off — turn them on to dictate`. Any other
refusal carrying the server's `{ error }` shows it after `transcription failed: ` (`clip too large`, `no transcription engine`, …).
A 403 is worded by its cause: `bad token` reads `token needed — tap send to enter it`, a read-only one shows `READ_ONLY_TEXT`, and one from the
[request guard](remote-access.md#browser-side-guards) shows the server's own text, since no token would help.

**Why `/api/health` publishes this to callers with no token at all.** `serveHealth` needs
no `Authorization` header — it never did, since `origin`, `idleSecs`, and `answerSecs`
already ride on the same unauthenticated payload for the hooks and the toolbar badge to
read. Gating `transcribe` behind the token would not make the capability more private; it
would just break the mic for every caller the write gate wants a token from, because
`useRemoteAnswer` and `useTranscribeAvailable` both fetch `/api/health` with no
`Authorization` header — a token-configured browser would probe, get refused, and never
render the button at all. The bit sits beside other booleans that already leak nothing more
sensitive than "a feature is turned on"; it doesn't leak anything new in kind. `spawnAvailable`
is one; so are `tokenRequired` and `writeAccess`, which tell a caller with no token whether it
needs one — they announce only *that* a token is required, never which, which is the same
thing a 403 already announces.

What the token *does* gate is a spawn per request. `serveTranscribe` checks `remoteAnswer` →
`refuseWrite` → `probeTranscribe` → `isTranscribing()` → mime → body, in that order, so an
unauthenticated caller is refused at 403 before any audio is read or any per-request
process spawns. That is not the
same as "no spawn is reachable without a token": the capability probe itself (previous
section) caches its success for the process lifetime, retries a failure at most once a minute, and also runs behind the unauthenticated
`GET /api/health`, so it alone can be triggered with no token at all — one `whisper-cli -h` per server run, or at most one a minute while the probe
fails, never `ffmpeg` or a per-clip `whisper-cli` run. That ordering is about
keeping the auth boundary where every other route behind the write gate keeps it — not about hiding whether the
capability exists.

⚠️ `serveSpawn` runs the same two checks in the same order — toggle, `refuseWrite`, then its probe — but for a different reason: which probe applies
(`probeSpawn` for headless, `desktopAvailable` for desktop) is in the body, so it reads and parses the body *before* probing, where this handler refuses
first. Its probe therefore no longer refuses before the body is buffered; that hides nothing, for the same reason the probe is harmless here —
`GET /api/health` already publishes `spawnAvailable` and `desktopAvailable` unauthenticated from the same memoised probes — and its 64KB body cap bounds
the buffering. `api.ts` cross-references the two handlers in both directions on purpose: read both paragraphs before reordering either. See
[spawn](spawn.md#security-posture).

## The in-flight guard: a CPU- and memory-amplification defence

**One transcription at a time.** A module-level flag; a second concurrent request gets a
429 rather than queuing. Whisper saturates CPU cores, and this endpoint is reachable by
anything that can authenticate to it — an unbounded fan-out would turn one request into a
CPU amplifier against the host machine.

The check runs twice, for two different reasons — and they don't cover the same window.
`serveTranscribe` calls the exported `isTranscribing()` first, **before `readBinaryBody`**,
but `inFlight` only flips `true` inside `transcribe()`, which runs after `readBinaryBody`
has already buffered the whole body — so the window in which `isTranscribing()` still reads
`false` spans an entire upload's wall-clock duration, not a single tick, and is open to
however many callers arrive during it, not just two. What the early check buys is the
sequential case: a caller arriving while an earlier upload's transcription is already
running is turned back before it uploads a byte; a burst of N genuinely simultaneous
uploads will each still buffer up to 8MB before any of them sets the flag. `transcribe()`'s
own `inFlight` check is still the one that counts — CPU amplification stays fully bounded
either way, since only one whisper process ever runs — so the early check is an
optimisation for the sequential case, not a memory bound on a simultaneous burst.

**A caller that goes away gives the slot back at once.** `serveTranscribe` aborts an
`AbortSignal` when its response closes before it was written — a closed tab, a navigation —
and `transcribe()` SIGKILLs whichever of `ffmpeg` and `whisper-cli` is running, skips the
other and releases `inFlight`, answering nothing since nobody is left to read it. Without it
every other dictation read 429 until both spawns ran out their 30s timeouts. The signal hangs
off `res`, not `req`: a request's own `close` fires once its body has been read, so it would
abort every transcription.

Closing the chat drawer or the launch panel counts as going away too (#862): `useDictation` aborts its upload when it unmounts, which closes the connection. Before that the request
ran on for a transcript nobody would see, and the next recording got a 429 until it ended.

The guard is cheap, and the app is single-user, so this is all it needs; see [accepted
limits](#accepted-limits) for what it does not bound.

A stray exit does not close either mid-take (#945). While a take is recorded or transcribed (the hook's `live`), with a composer on screen or without, the
chat drawer and the launch panel refuse Escape, the backdrop and Back, as they do for typed text
([chat-panels](chat-panels.md#the-pinned-panels-own-shapes)). ✕ and Cancel still close and drop the take. The permission prompt alone holds nothing, since
nothing has been said yet.

## Security posture

⚠️ **Read this as an operator warning, not a reassurance.** The write gate covers
`/api/transcribe` exactly as it covers every other route behind the write gate: this machine always passes,
**every tailnet device passes while tailnet trust is on (the default)**, and anyone else needs
`ANSWER_TOKEN` — with no token set, a LAN peer is read-only. With `WHISPER_MODEL` configured,
**any trusted peer can cause `ffmpeg` and `whisper-cli` to run on this machine.** That is real,
and it is bounded by exactly four
things: the single-flight guard above (one clip at a time, 429 otherwise), a 30-second
timeout on each spawn, the 8MB body cap, and the mime allowlist. The feature is off
entirely when `WHISPER_MODEL` is unset — the route still matches, but `probeTranscribe`
fails and the handler answers 404 before anything spawns.

This was a deliberate choice, not an oversight: singling this one route out for mandatory
auth would break the common case of a desk-only setup with no token configured, and it
would make `/api/transcribe` behave differently from every other route behind the write gate in an app that
otherwise applies one consistent rule (the trust rule in [remote-access](remote-access.md)).
Turn tailnet trust off, or set a token and use it, if you share the tailnet — tagged devices
and users this machine is shared with count as tailnet; behind a public tunnel, treat the
token as the minimum. The mitigations above are what stand behind the gate.

## Accepted limits

- **`base.en` mangles code identifiers.** Exactly why the transcript is editable and send
  stays manual (see [above](#append-never-send-the-transcript-is-a-draft-not-an-instruction)).
  `small.en` is a `.env` swap (`WHISPER_MODEL`) if it grates.
- **Backgrounding Safari loses the clip.** iOS suspends the tab mid-recording; the panel
  returns to idle with an inline error. Not worked around — there is no API to resume a
  suspended `MediaRecorder`.
- **The probe doesn't check `ffmpeg`.** `probeTranscribe` looks for the model file and a
  runnable `whisper-cli` only. A machine with whisper installed and no `ffmpeg` advertises
  `transcribe: true`, renders the mic, and then fails every real request as `transcode` —
  diagnosable from the 500, but not caught up front.
- **No rate limit beyond one-at-a-time.** The in-flight guard bounds concurrency, not
  frequency; accepted for a single-user app.
- **A wrapper-script binary can outlive its timeout.** If `WHISPER_BIN` points at a wrapper that starts the engine as a child of its own, the SIGKILL at 30 s
  ends the wrapper and not the engine, which runs on until it is done. The guard is released all the same: `transcribe()` runs both programs through `runChild`
  (`server/lib/child-run.ts`), which settles from its own timer and does not wait for whoever still holds the pipes (#862). Not reachable with the plain
  `whisper-cli` binary this doc assumes.
- **Empty transcript is a success.** A clip that produces `''` still returns 200; the
  client shows "nothing heard" inline. Making silence an error would force the UI to guess
  "you didn't speak" from a status code that also means "whisper broke."
- **The backend's spawn surface grows by two external binaries** (`ffmpeg`, `whisper-cli`),
  neither bundled and neither present on a stock Mac — a real widening of the existing
  `lsof`/`ps`/`ioreg`/`open` spawn surface, accepted for what the feature buys.

<!-- docs-sync:
  sources:
    - server/lib/transcribe.ts
    - server/api.ts
    - server/index.ts
    - client/src/hooks/useDictation.ts
    - client/src/hooks/useTranscribeAvailable.ts
    - client/src/components/MicButton.tsx
    - client/src/components/TakeRow.tsx
    - client/src/components/ChatDrawer.tsx
    - client/src/lib/dictation.ts
    - client/src/components/MessagePanel.tsx
    - client/src/components/ResumePanel.tsx
    - client/src/components/SpawnPanel.tsx
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->

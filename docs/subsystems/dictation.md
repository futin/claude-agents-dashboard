# Dictation in the reply composer (local whisper)

A mic button lets you speak a follow-up or a launch prompt instead of typing it. The browser records, `POST /api/transcribe` transcodes the clip with `ffmpeg`
and runs a locally-installed `whisper-cli` over it, and the transcript lands in the textarea as **editable text**. Installing the engine is in
[dictation-setup](../workflows/dictation-setup.md).

## Why local whisper, not the browser's own speech API

`webkitSpeechRecognition` is free, needs no install, and streams interim results as you
talk. It also ships your audio to Apple or Google to do it, on an app whose whole pitch is
that your transcripts never leave the machine. Local whisper keeps the audio on the same
box that already holds them. The cost is real: an install step (`brew install whisper-cpp`
plus a ~141MB model), and no interim text while you talk, since whisper is batch.

## HTTPS is load-bearing, not a nicety

`getUserMedia` refuses to run outside a [secure
context](https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts): HTTPS, or
`localhost`. That makes dictation impossible over a plain-http tailnet URL or a LAN IP,
which is exactly the shape of a phone visit to this dashboard, so an
[HTTPS serve](../workflows/tailscale-setup.md#publishing-to-the-tailnet-pnpm-tailnet) is the only route that lets a phone dictate at all. There the mic
is shown disabled as `https only` rather than left out: a phone user who never sees it has no way to learn dictation exists, or why it doesn't work *here*.

## Append, never send: the transcript is a draft, not an instruction

The mic never touches **send**.

Two reasons, and either alone would be enough. First, `base.en` mangles code identifiers
often enough that unreviewed dictated text reaching the model is a worse outcome than
typing it wrong yourself — a misheard identifier that gets *executed* costs more than one
that merely gets *read*. Second, "append" means a second take extends a thought instead of
destroying the first one, so pausing mid-recording to think doesn't cost you your opening
line. A bigger model (`.env` swap to `small.en` or larger) narrows the first reason; neither
one is a reason to ever wire the mic straight to send.

## Security posture

⚠️ **Read this as an operator warning, not a reassurance.** The write gate covers
`/api/transcribe` exactly as it covers every other route behind the write gate: this machine always passes,
**every tailnet device passes while tailnet trust is on (the default)**, and anyone else needs
`ANSWER_TOKEN` — with no token set, a LAN peer is read-only. With `WHISPER_MODEL` configured,
**any trusted peer can cause `ffmpeg` and `whisper-cli` to run on this machine.** That is real,
and it is bounded by exactly four
things: one clip at a time (429 otherwise), a 30-second
timeout on each spawn, the 8MB body cap, and the mime allowlist. The feature is off
entirely when `WHISPER_MODEL` is unset: the handler answers 404 before anything spawns.

This was a deliberate choice, not an oversight: singling this one route out for mandatory
auth would break the common case of a desk-only setup with no token configured, and it
would make `/api/transcribe` behave differently from every other route behind the write gate in an app that
otherwise applies one consistent rule (the trust rule in [remote-access](remote-access.md)).
Turn tailnet trust off, or set a token and use it, if you share the tailnet — tagged devices
and users this machine is shared with count as tailnet; behind a public tunnel, treat the
token as the minimum.

`GET /api/health` publishes `transcribe`, whether the engine is there, to callers with no token, on purpose: a browser that still needs the token reads it
without one, and would otherwise never show the mic. So a caller without a token can start the probe: one `whisper-cli -h` per server run, or at most one
a minute while it fails, never `ffmpeg` or a per-clip run. It is not the only program an open read starts. The same request probes `claude --version` on the
same terms (never with `CLAUDE_BIN` empty), and other reads run `git`, `gh`, `ps` and `lsof`.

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
  frequency; accepted for a single-user app. It bounds CPU, not memory: each upload of a simultaneous burst still buffers up to 8MB before one of them takes the
  slot.
- **A wrapper-script binary can outlive its timeout.** If `WHISPER_BIN` points at a wrapper that starts the engine as a child of its own, the SIGKILL at 30 s
  ends the wrapper and not the engine, which runs on until it is done, while the slot is already free (#862). Not reachable with the plain
  `whisper-cli` binary this doc assumes.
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
  verified: cf875bf277efd53d7b6e77a15f9720d8106ce331
-->

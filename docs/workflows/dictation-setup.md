# Dictation — setup

Installs the engine behind [dictation](../subsystems/dictation.md): a mic button that
records in the browser and transcribes locally with whisper.cpp. Off by default —
`WHISPER_MODEL` unset disables the feature outright, the same "unset means off" rule
[push-notify](../subsystems/push-notify.md) uses for `NTFY_TOPIC`. About five minutes and
150MB of disk; no phone-side app to install, unlike [push notifications](push-notify-setup.md).

## Steps

**1. Install whisper.cpp.**

```bash
brew install whisper-cpp
```

This installs `whisper-cli` onto your `PATH` (override the lookup with `WHISPER_BIN` if
you built it elsewhere). `ffmpeg` is also required and is **not** installed by this
formula — check with `which ffmpeg` and `brew install ffmpeg` if it comes up empty.

**2. Download a model.**

```bash
mkdir -p ~/.whisper
curl -L -o ~/.whisper/ggml-base.en.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin
```

`base.en` is ~141MB and English-only — the smallest model still usable for dictation. It
mangles code identifiers often enough that the transcript stays editable rather than
auto-sending (see [dictation](../subsystems/dictation.md)); if that grates, `small.en` or a
multilingual model is a straight file swap — see [Choosing a different
model](#choosing-a-different-model) below.

**3. Point the dashboard at it.** In `.env` at the repo root:

```
WHISPER_MODEL=/Users/<you>/.whisper/ggml-base.en.bin
```

`WHISPER_BIN` (default `whisper-cli`) and `FFMPEG_BIN` (default `ffmpeg`) exist for a
non-PATH install of either binary — point them at an absolute path if `brew`'s symlink
isn't what you want resolved. **Restart the server** — like every other `.env`-only flag
here, this is read once at startup, not polled from Settings. Forget to, and the Settings
tab names the changed keys in a warning banner (`staleEnvKeys` on `GET /api/settings`,
names only — never values); it can only tell you a restart is pending, not apply them.

⚠️ Before turning this on somewhere other devices can reach: this endpoint has no auth
beyond the write gate every other gated route uses — every tailnet device may call it while
tailnet trust is on (the default), and a LAN client needs `ANSWER_TOKEN`. Read [dictation's security posture](../subsystems/dictation.md#security-posture)
before configuring a model on a machine other people's devices can reach.

**4. Confirm it's live.** Open a reply window (or wait for one to appear) — the mic button
should show up in the composer's action row, before **send**. If it doesn't, see
[Troubleshooting](#troubleshooting) below.

**5. For phone use, you also need the HTTPS tunnel.**

```bash
pnpm tunnel
```

`getUserMedia` — what `MediaRecorder` is built on — refuses to run outside a secure
context, so a plain-http tailnet URL or LAN IP can never record, full stop. This step used
to be a nicety (no port number in the bookmark, no cert warning); dictation is the first
feature that makes it load-bearing. Full setup:
[tailscale-setup](tailscale-setup.md#publishing-to-the-tailnet-pnpm-tailnet).

## Choosing a different model

Any `ggml-*.bin` file from the [whisper.cpp model
list](https://huggingface.co/ggerganov/whisper.cpp/tree/main) works — download it
alongside (or instead of) `base.en` and point `WHISPER_MODEL` at it. Bigger models are
slower and more accurate; there's no code-side ceiling on size, only wall-clock (each spawn
gets 30s before the request fails as a timeout). Multiple models can coexist on disk — only
the one path `WHISPER_MODEL` names is ever loaded, and the choice takes effect after a
server restart.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| No mic button at all | `GET /api/health` reports `transcribe: false` | Check `WHISPER_MODEL` points at a file that exists, and that the binary named by `WHISPER_BIN` (default `whisper-cli`) actually runs. The server's stderr names the cause in a `dictation unavailable: …` line. Restart the server after fixing `.env`; a model file or binary fixed in place is picked up without one, because a failed probe re-checks at most once a minute — then reopen the composer |
| Mic button renders but disabled, labelled `https only` | The page loaded over plain HTTP — a LAN IP, or the plain-port tailnet URL | Run `pnpm tunnel` (step 5) and load the `https://` hostname it fronts instead |
| Recording works, then "another clip is transcribing" (`429`) | Only one transcription runs at a time, by design | Wait a few seconds and try again — expected under back-to-back taps, not a bug |
| "nothing heard" after a take | The clip's transcript parsed to `''` | Not an error — speak louder or closer to the mic, or check the phone didn't mute mid-take |
| Transcription always fails (`500`, reason `transcode`) | The capability probe checks the model and `whisper-cli`, but never `ffmpeg` — so a missing `ffmpeg` still shows a working mic | `which ffmpeg`; install it if empty, or point `FFMPEG_BIN` at an absolute path |
| Transcription always fails (`500`, reason `engine`) | `whisper-cli` exited non-zero — often a model file that doesn't match what the installed binary expects | Re-download the model; confirm `whisper-cli -m <model> -f <any.wav> -nt` runs cleanly by hand |
| Every request times out (`504`) | A spawn ran past its 30s ceiling — a very slow machine, or an oversized model | Try a smaller model, or confirm nothing else is pinning the CPU |
| "token needed — tap send to enter it" (`403`) | `ANSWER_TOKEN` is set and the browser's saved token is missing or doesn't match | Re-enter the token in the composer's token prompt, same as the other remote-answer surfaces |
| "host not allowed — add it to ALLOWED_HOSTS …" (`403`) | The hostname in the address bar is not one the server accepts, and no token helps | Add it to `ALLOWED_HOSTS` in `.env` and restart the server ([remote-access](../subsystems/remote-access.md#browser-side-guards)) |
| "Read-only from this network" (`403`) | No `ANSWER_TOKEN` is set and this browser is not a trusted peer — a LAN IP, or a tailnet device while Settings › Shared › Trust tailnet devices is off | Open the dashboard through Tailscale with tailnet trust on, or set `ANSWER_TOKEN` ([remote-access](../subsystems/remote-access.md#who-may-write)) |

<!-- docs-sync:
  sources:
    - server/lib/config.ts
    - server/lib/transcribe.ts
    - server/api.ts
  kind: workflow
  verified: c0c2e1f437daec630b4a2e5bf457372e380224be
-->

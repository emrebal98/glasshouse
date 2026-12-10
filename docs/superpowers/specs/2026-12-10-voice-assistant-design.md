# Voice assistant: "Hey LG" to a chosen AI

Status: design approved 2026-12-10. For the owner's own fork; not proposed upstream.

## Goal

Saying "Hey LG" to the TV opens a small listening pill at the bottom centre of
the screen, shows what is heard, and either runs a command ("Netflix'i aç",
"kendini kapat", "sesi yirmiye getir") or, when LG's keyboard is up, types the
words into the field. Speech goes to a speech-to-text (STT) and a chat model
the owner chooses, over OpenAI-compatible endpoints; nothing goes to LG.

Out of scope for the first version: the remote's microphone key (its audio
comes from `voiceinput_hidraw`, not yet probed), spoken replies (TTS),
conversation memory, a wake word other than LG's.

## Findings it rests on

OLED55C34LA, webOS 11.2.0, December 2026 (to go into
docs/development/TV-RESEARCH.md with the implementation):

- The far-field mic is ALSA card 1 device 0, `WoV PDM Mic`, held by
  `voiceinput_sound` together with `SpeakerFeedback` (the echo reference).
  `voiceinput_preprocessor` cleans it with Kardome (`libKardomePreprocessor`,
  onnxruntime). The wake word engine is Sensory
  (`/usr/share/voiceinput/triggerThinq/models/snsr/*hi_lg*.snsr`).
- "Hey LG" logs `trigger_thinq [] voiceinput NL_FARVOICE_TRIGGER
  {"type":"HiLG","pass":"true",...}` to `/var/log/messages`. It does so with
  `voiceconductor` stopped and with LG's voice consent declined; LG's voice
  window does not open then.
- `luna://com.webos.service.voiceinput/startStreaming {"id":"internal1","subscribe":true}`
  answers `socketPath: /var/voiceinput/voiceinput_internal1.soc`, a Unix
  stream socket node's `net.connect` reads, and `state: "voice start"`.
  `stopStreaming {"id":"internal1"}` answers `"voice stop"`. Nothing shows on
  screen.
- The stream is s16le, 16 kHz, 5 interleaved channels, a steady 160 000 B/s in
  2560-byte packets, with no backlog. Channels 0, 1, 3 and 4 are identical;
  channel 2 differs (correlation 0.91). Channel 0 is used. Peaks were about
  1000 of 32767 at speaking distance; Whisper transcribed it without gain.
- Groq `whisper-large-v3-turbo` (`language=tr`) transcribed it correctly in
  about 0.4 s. On silence it returns Whisper's known "Altyazı M.K.".
  `openai/gpt-oss-120b` and `gpt-oss-20b` picked the right tool for 12 of 12
  Turkish commands in 0.3–0.6 s, about 620 tokens each.

## Components

### `server/lib/voice.js` (new, strict ES5)

One concern: the listening session. Off unless `config.voice.enabled`.

- **Trigger.** Follows `/var/log/messages` for
  `voiceinput NL_FARVOICE_TRIGGER` with `"pass":"true"`, the way
  `remotekeys.js` follows it for key presses (reuse its follower if it can be
  shared rather than opening a second tail). A trigger during a session is
  ignored.
- **Capture.** `startStreaming`, connect to the socket it names, keep channel 0
  of each frame. A simple energy detector (RMS over 30 ms against a floor
  learnt from the first 300 ms):
  - waits up to 5 s for speech to start, else ends as "no speech";
  - ends 0.8 s after speech stops, or at 10 s;
  - Back on the pill cancels.
  `stopStreaming` always runs when the session ends, including on error and on
  server stop.
- **Live text (setting `voice.liveText`, default on).** While speech goes on,
  about every 1.2 s the audio so far is sent for transcription and the text is
  pushed to the pill. With it off, only the final request is made.
- **Final text.** The whole utterance is sent once more. Text is dropped when
  the utterance had no speech by the detector, or matches a short list of
  known Whisper hallucinations ("Altyazı M.K.", "İzlediğiniz için teşekkürler"
  and the like). A leading "Hey LG" (as Whisper hears it: "hey el ci",
  "hayalci", ...) is stripped.
- **Route.**
  - LG's keyboard is up (`controls`' `keyboardVisibleFn` / typing route
    `ime`): dictation. The text goes through `controls`' `typeFromBox`. No pill
    is opened, as it would take focus from the field; a toast says
    "Dinliyorum…" at the start instead.
  - Otherwise: command. The text goes to the chat model with the tools below;
    each returned tool call is run through `controls.doControl`, and the pill
    shows the outcome.
- **Tools** (named after `doControl` actions, arguments validated before the
  call): `launchApp` (enum of installed apps, from `apps`), `closeApp`, `input`
  (enum of inputs), `volume` 0–100, `volumeStep`, `mute`, `media`
  (play/pause/stop/rewind/fastForward), `powerOff`, `screenOff`, `sleepTimer`,
  and `say` (a short answer shown on the pill when nothing fits). The system
  prompt names the language from settings.
- **HTTP.** Through curl, as `fetch.js` / the updater do, since node 0.12's
  TLS cannot be relied on against current endpoints. The key is passed via a
  curl config on stdin, not on the command line, so it is not in `ps`.
- **LG's assistant.** While enabled, `voiceconductor` is kept stopped through
  `services.js`, as Remote keys does for the AI key, so a TV with LG's voice
  consent given does not answer the same "Hey LG". Disabling restores it.

### Pill: `server/assets/voicebar-app/` (new web app, strict ES5)

A transparent `"defaultWindowType": "overlay"` app like `inputbar-app`,
launched by `voice.js` with `applicationManager/launch`, kept preloaded
(`preload: "full"`) as `homebar.js` does, so it shows at once.

Bottom centre, a rounded translucent pill:

1. listening: a pulsing mic dot and level bars driven by the audio level;
2. text appears and updates as live text arrives;
3. sending: the text settles, a shimmer runs across the pill;
4. result: a tick and a short line ("Netflix açılıyor", "Ses 20") or the
   `say` text; closes after 1.5 s;
5. errors: "Duyamadım", "Bağlantı yok", "Anlaşılamadı"; closes after 1.5 s.

It receives session events (`level`, `partial`, `final`, `sending`, `result`,
`error`, `end`) over server-sent events from a new route, reusing the SSE
handling already in `routes.js`. Back sends cancel. Levels are sent at most
every 100 ms.

Untried: launching an overlay app from the server on webOS 11 (the bars are
withheld there because key filters cannot open them, not because overlays
fail). First implementation step checks it on the C3; if it fails, the
fallback is toasts for start and result.

### Settings

`config.json` `voice`: `enabled` (false), `language` (`tr`), `liveText` (true),
`stt` `{ url, model, key }` (default Groq,
`https://api.groq.com/openai/v1/audio/transcriptions`,
`whisper-large-v3-turbo`), `chat` `{ url, model, key }` (default Groq,
`https://api.groq.com/openai/v1/chat/completions`, `openai/gpt-oss-120b`); one
key may serve both. Keys are never sent back to the dashboard in full (shown
as set / not set).

Dashboard: a Voice section (tab chosen during planning) with the switch, the
two endpoints, the keys, language, live text, and a "Test" button that runs a
session as if "Hey LG" had been heard. Strings keyed for translation, Turkish
included.

## Errors

No network or HTTP error: pill shows "Bağlantı yok" / the provider's message,
session ends, stream stopped. Socket refused or `startStreaming` failing: logged
once, pill shows an error. A tool call with arguments outside the enums or
ranges is not run. Free tier rate limits (HTTP 429): shown as such.

## Testing

`test/test-voice.js`, under a second, waiting on events not times: a fake log
line starts a session; a fake Unix socket feeds recorded frames (speech,
silence, nothing); a fake curl returns STT and chat answers. Covers: end on
silence, no-speech, hallucination dropped, wake word stripped, dictation route
vs command route, tool argument validation, `stopStreaming` on every exit,
cancel. Then on the C3: the overlay launch, end-to-end commands, dictation in
YouTube search.

## Docs

TV-RESEARCH.md (the findings above), TV-CHANGES.md (`voiceconductor` stopped
while enabled; audio sent to the configured endpoints), the dashboard doc for
the tab, IMPLEMENTATION.md (the session), `deploy.sh` `FILES` for the new
files.

## Addendum: channels and what is on screen (approved 2026-12-10)

- **Channel tools.** `channel` takes a number ("5") or a name ("TRT 1"),
  matched against Glasshouse Home's `channelList` (number first, then name,
  case and spacing ignored) and tuned with `apiadapter/tv/openChannel`, which
  also brings Live TV to the front. `channelStep` up/down runs the `channel`
  control (CH+/CH-). The model is given up to 150 channels as
  `number = name`. Without channels neither tool is offered. A channel not on
  the list is not tuned.
- **What is on screen.** Each command's system prompt names what is in front:
  the Home screen, Live TV with the channel from one
  `apiadapter/tv/getCurrentChannel` read, an input, or an app's title. A vague
  request ("next", "go back", a bare number) is read for that screen: channels
  in Live TV, playback in an app. A request naming an app, input or channel is
  always followed as said.
- **Not doing:** opening a film or episode inside an app (the owner declined
  sending titles to LG's catalogue), the programme guide, several commands at
  once.

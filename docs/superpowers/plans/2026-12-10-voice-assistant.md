# Voice Assistant Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** "Hey LG" on the TV starts a Glasshouse session that records the built-in microphone, transcribes it with a user-chosen OpenAI-compatible endpoint, and either types the text (keyboard open) or runs a Glasshouse control chosen by an LLM, with a pill at the bottom centre of the screen showing it.

**Architecture:** Four server modules, one concern each: `voice-audio` (pure: channel split, level, speech detector, WAV), `voice-text` (pure: transcript clean-up, tools, tool call to control), `voice-api` (curl calls to `/audio/transcriptions` and `/chat/completions`), `voice` (the session: log trigger, luna stream, socket, settings, events). Routes expose settings, a test and an SSE event stream; a `voicebar-app` overlay subscribes to the stream. Spec: `docs/superpowers/specs/2026-12-10-voice-assistant-design.md`.

**Tech Stack:** node 0.12 strict ES5 on the TV (server and TV pages), curl for HTTPS, luna-send subscriptions, EventSource in the overlay, modern JS in the dashboard (`assets/ui/`).

---

## Facts the tasks rely on (measured on OLED55C34LA, webOS 11.2.0)

- Trigger line in `/var/log/messages`: `... trigger_thinq [] voiceinput NL_FARVOICE_TRIGGER {"type":"HiLG",...,"pass":"true",...}`. It appears with LG's voice consent off and with `voiceconductor` stopped.
- `luna-send -i luna://com.webos.service.voiceinput/startStreaming '{"id":"internal1","subscribe":true}'` answers `{"subscribed":true,"socketPath":"/var/voiceinput/voiceinput_internal1.soc"}` then `{"state":"voice start"}`. `stopStreaming {"id":"internal1"}` ends it.
- The socket is a Unix stream: s16le, 16 kHz, 5 interleaved channels, 160000 B/s, 2560-byte packets. Channel 0 is used. Silence RMS ~60–90, speech 300–1100.
- Groq `whisper-large-v3-turbo` with `language=tr` transcribes the raw channel 0 without gain. On silence it invents "Altyazı M.K.".
- `doControl(action, value, cb)` actions used: `launch_app` (app id), `closeApp` (app id), `input` (`hdmi1`..`hdmi4`, `livetv`), `volume` (0–100), `volumeStep` (−100..100), `mute` (bool), `media` (`play|pause|stop|fastForward|rewind`), `powerOff`, `screenOff`, `sleepTimer` (`off|10|30|60|90|120`), `sendText` (≤500 chars).
- Existing patterns: log follower in `server/lib/remotekeys.js:2033-2100` over `logs.readLines` (`server/lib/logs.js:37`); secrets to curl over stdin with `-K -` in `server/lib/iptv-worker.js:262-267`; SSE in `server/lib/routes.js:295-335`; overlay app preload/launch in `server/lib/homebar.js:97,242`; app install through `tvApp(action, cb, appDir)` in `server/tvweb.js:1199`; `voiceconductor` stop through `services.switchHidden('voiceconductor', true, cb)` (`server/lib/services.js:642`).

## File map

| File | Does |
|---|---|
| Create `server/lib/voice-audio.js` | channel 0 from frames, RMS, speech detector, WAV bytes |
| Create `server/lib/voice-text.js` | clean transcript, hallucination filter, tools for the LLM, tool call → `{action, value, say}` |
| Create `server/lib/voice-api.js` | `transcribe`, `chat` over curl, key on stdin |
| Create `server/lib/voice.js` | settings, log trigger, session, events, voiceconductor, bar launch |
| Create `server/assets/voicebar-app/` | overlay pill (appinfo.json, packageinfo.json, index.html, icons) |
| Create `server/assets/ui/voice.js` | dashboard settings section |
| Modify `server/lib/routes.js` | `/api/voice`, `/api/voice/test`, `/api/voice/cancel`, `/api/voice/events` |
| Modify `server/tvweb.js` | config default, wiring |
| Modify `server/assets/ui.html` | section in the Remote tab, script tag |
| Modify `server/deploy.sh`, `scripts/check-es5.py` | new files |
| Create `test/test-voice-audio.js`, `test/test-voice-text.js`, `test/test-voice-api.js`, `test/test-voice.js` | tests |
| Modify docs | `docs/development/TV-RESEARCH.md`, `docs/TV-CHANGES.md`, `docs/dashboard/remote.md`, `docs/development/testing.md` if it lists checked pages |

---

### Task 1: TV pre-checks (manual, user runs on the TV)

Two facts the code depends on and that were not measured yet.

- [ ] **Step 1: Ask the user to run on the TV over SSH**

```sh
which curl; curl --version | head -1
curl -sS -o /dev/null -w "%{http_code}\n" https://api.groq.com/openai/v1/models
```

Expected: a curl path, and `401` (reached Groq without a key). If curl is missing or TLS fails, stop and report: `voice-api` needs another transport.

- [ ] **Step 2: Record the answer** in the spec's "Findings" list and commit.

```bash
git add docs/superpowers/specs/2026-12-10-voice-assistant-design.md
git commit -m "docs(voice): curl on the C3"
```

---

### Task 2: `voice-audio` — channel, level, WAV

**Files:**
- Create: `server/lib/voice-audio.js`
- Test: `test/test-voice-audio.js`

- [ ] **Step 1: Write the failing test**

```js
'use strict';
var assert = require('assert');
var audio = require('../server/lib/voice-audio');

// Two frames of 5 channels; channel 0 carries 100 then -200.
function frames(values) {
  var buf = new Buffer(values.length * audio.CHANNELS * 2);
  buf.fill(0);
  for (var i = 0; i < values.length; i++) {
    buf.writeInt16LE(values[i], i * audio.CHANNELS * 2);
    buf.writeInt16LE(7, i * audio.CHANNELS * 2 + 4); // channel 2, ignored
  }
  return buf;
}

var mono = audio.firstChannel(frames([100, -200]));
assert.strictEqual(mono.length, 4);
assert.strictEqual(mono.readInt16LE(0), 100);
assert.strictEqual(mono.readInt16LE(2), -200);

// A partial frame is not split: only whole frames are taken.
var cut = frames([5, 6]).slice(0, audio.CHANNELS * 2 + 3);
assert.strictEqual(audio.firstChannel(cut).length, 2);

assert.strictEqual(Math.round(audio.level(audio.firstChannel(frames([300, -300, 300, -300])))), 300);
assert.strictEqual(audio.level(new Buffer(0)), 0);

var wav = audio.wav([mono]);
assert.strictEqual(wav.length, 44 + 4);
assert.strictEqual(wav.toString('ascii', 0, 4), 'RIFF');
assert.strictEqual(wav.readUInt32LE(4), 36 + 4);
assert.strictEqual(wav.toString('ascii', 8, 12), 'WAVE');
assert.strictEqual(wav.readUInt16LE(22), 1);      // mono
assert.strictEqual(wav.readUInt32LE(24), 16000);  // rate
assert.strictEqual(wav.readUInt16LE(34), 16);     // bits
assert.strictEqual(wav.readUInt32LE(40), 4);
assert.strictEqual(wav.readInt16LE(44), 100);

console.log('ALL test-voice-audio.js assertions passed!');
```

- [ ] **Step 2: Run it to see it fail**

Run: `node test/test-voice-audio.js`
Expected: FAIL, `Cannot find module '../server/lib/voice-audio'`.

- [ ] **Step 3: Implement**

```js
'use strict';
/*
 * lib/voice-audio.js - the TV microphone's stream as voice needs it.
 *
 * voiceinput's socket carries s16le at 16 kHz in 5 interleaved channels
 * (160000 B/s, measured on a C3, webOS 11.2). Channels 0, 1, 3 and 4 are the
 * same samples; channel 0 is the quieter, cleaned one and the one used.
 */
var allocBuffer = require('./util').allocBuffer;

var CHANNELS = 5;
var RATE = 16000;
var FRAME = CHANNELS * 2;

// Channel 0 of every whole frame in buf, as mono s16le.
function firstChannel(buf) {
  var count = Math.floor(buf.length / FRAME);
  var out = allocBuffer(count * 2);
  for (var i = 0; i < count; i++) out.writeInt16LE(buf.readInt16LE(i * FRAME), i * 2);
  return out;
}

// Root mean square of mono s16le samples.
function level(mono) {
  var n = Math.floor(mono.length / 2);
  if (!n) return 0;
  var sum = 0;
  for (var i = 0; i < n; i++) { var v = mono.readInt16LE(i * 2); sum += v * v; }
  return Math.sqrt(sum / n);
}

// A WAV file of the mono chunks, for /audio/transcriptions.
function wav(chunks) {
  var data = Buffer.concat(chunks);
  var head = allocBuffer(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

module.exports = {
  CHANNELS: CHANNELS,
  RATE: RATE,
  FRAME: FRAME,
  firstChannel: firstChannel,
  level: level,
  wav: wav
};
```

- [ ] **Step 4: Run it to see it pass**

Run: `node test/test-voice-audio.js`
Expected: `ALL test-voice-audio.js assertions passed!`

- [ ] **Step 5: Commit**

```bash
git add server/lib/voice-audio.js test/test-voice-audio.js
git commit -m "feat(voice): microphone stream to mono, level and WAV"
```

---

### Task 3: `voice-audio` — speech detector

Decides when a command starts and ends from chunk levels and elapsed audio time, not wall-clock time, so tests feed chunks without waiting.

**Files:**
- Modify: `server/lib/voice-audio.js`
- Test: `test/test-voice-audio.js`

- [ ] **Step 1: Add the failing test** (before the final `console.log`)

```js
// 16 ms chunks at a given level: the detector only reads level and duration.
function run(levels, opts) {
  var d = audio.detector(opts || {});
  var events = [];
  for (var i = 0; i < levels.length; i++) {
    var e = d.feed(levels[i], 16);
    if (e) events.push(e);
  }
  return events;
}
function repeat(level, ms) { var a = []; for (var t = 0; t < ms; t += 16) a.push(level); return a; }

// Speech after 1 s, then 0.8 s of silence: speech, then end by silence.
var ev = run(repeat(70, 1000).concat(repeat(600, 1200), repeat(70, 900)));
assert.deepStrictEqual(ev.map(function (e) { return e.type; }), ['speech', 'end']);
assert.strictEqual(ev[1].reason, 'silence');

// Nothing over the threshold for the wait: end by nospeech.
ev = run(repeat(70, 5100));
assert.deepStrictEqual(ev, [{ type: 'end', reason: 'nospeech' }]);

// One loud chunk is a click, not speech.
ev = run(repeat(70, 300).concat([900], repeat(70, 5000)));
assert.strictEqual(ev[ev.length - 1].reason, 'nospeech');

// Talking past the limit: end by max.
ev = run(repeat(600, 10100));
assert.strictEqual(ev[ev.length - 1].reason, 'max');

// The threshold is settable.
ev = run(repeat(300, 2000).concat(repeat(70, 900)), { threshold: 400 });
assert.strictEqual(ev[ev.length - 1].reason, 'nospeech');
```

Node 0.12 has no `assert.deepStrictEqual`; use `assert.deepEqual` throughout this file instead.

- [ ] **Step 2: Run it to see it fail**

Run: `node test/test-voice-audio.js`
Expected: FAIL, `audio.detector is not a function`.

- [ ] **Step 3: Implement** — add before `module.exports` and export `detector`

```js
/*
 * When a command starts and ends, from each chunk's level. Speech is three
 * chunks in a row over the threshold (about 50 ms), so a click is not. Silence
 * on the C3's channel 0 measured 60-90 and speech 300-1100, hence 200.
 */
var DETECTOR = { threshold: 200, waitMs: 5000, silenceMs: 800, maxMs: 10000, onsetChunks: 3 };

function detector(opts) {
  var o = {};
  for (var k in DETECTOR) o[k] = opts && opts[k] != null ? opts[k] : DETECTOR[k];
  var elapsed = 0, loudRun = 0, quietMs = 0, speaking = false, done = false;
  return {
    speaking: function () { return speaking; },
    feed: function (lvl, ms) {
      if (done) return null;
      elapsed += ms;
      var loud = lvl >= o.threshold;
      if (!speaking) {
        loudRun = loud ? loudRun + 1 : 0;
        if (loudRun >= o.onsetChunks) { speaking = true; quietMs = 0; return { type: 'speech' }; }
        if (elapsed >= o.waitMs) { done = true; return { type: 'end', reason: 'nospeech' }; }
        return null;
      }
      quietMs = loud ? 0 : quietMs + ms;
      if (quietMs >= o.silenceMs) { done = true; return { type: 'end', reason: 'silence' }; }
      if (elapsed >= o.maxMs) { done = true; return { type: 'end', reason: 'max' }; }
      return null;
    }
  };
}
```

- [ ] **Step 4: Run it to see it pass**

Run: `node test/test-voice-audio.js`
Expected: `ALL test-voice-audio.js assertions passed!`

- [ ] **Step 5: Commit**

```bash
git add server/lib/voice-audio.js test/test-voice-audio.js
git commit -m "feat(voice): speech start and end from the microphone level"
```

---

### Task 4: `voice-text` — transcript clean-up

**Files:**
- Create: `server/lib/voice-text.js`
- Test: `test/test-voice-text.js`

- [ ] **Step 1: Write the failing test**

```js
'use strict';
var assert = require('assert');
var text = require('../server/lib/voice-text');

// The wake word heard at the start is dropped, as Whisper spells it.
assert.strictEqual(text.clean(' Hey LG, Netflix\'i aç.'), 'Netflix\'i aç.');
assert.strictEqual(text.clean('Hayalci, kendini kapat'), 'kendini kapat');
assert.strictEqual(text.clean('Hi LG sesi kıs'), 'sesi kıs');
assert.strictEqual(text.clean('Kendini kapat.'), 'Kendini kapat.');
assert.strictEqual(text.clean('Helga geldi'), 'Helga geldi');

// What Whisper invents on silence is no command.
assert.ok(text.invented('Altyazı M.K.'));
assert.ok(text.invented('altyazı: M.K.'));
assert.ok(text.invented('İzlediğiniz için teşekkürler.'));
assert.ok(text.invented('Abone olmayı unutmayın'));
assert.ok(text.invented(' ... '));
assert.ok(text.invented(''));
assert.ok(!text.invented('Netflix\'i aç'));

console.log('ALL test-voice-text.js assertions passed!');
```

- [ ] **Step 2: Run it to see it fail**

Run: `node test/test-voice-text.js`
Expected: FAIL, `Cannot find module`.

- [ ] **Step 3: Implement**

```js
'use strict';
/*
 * lib/voice-text.js - what voice does with a transcript: clean it, and turn
 * it into one of Glasshouse's controls through an LLM's tool call.
 */

// "Hey LG" as Whisper wrote it at the start of a recording on a C3:
// "Hey LG", "Hi LG", "Hayalci".
var WAKE = /^\s*(h[ae]y|hi)\s*[ae]?l\s*(g|ci|cı|ce|ji)\b[\s,.!]*/i;

// Lines Whisper is known to write for silence in Turkish, learnt from
// subtitle credits and video endings.
var INVENTED = [
  /^altyaz[ıi]/i,
  // [iİ]: JavaScript's /i does not fold the dotted capital İ to i.
  /^([iİ]zledi[gğ]iniz i[cç]in )?te[sş]ekk[uü]rler[.!]*$/i,
  /abone ol/i
];

function clean(s) {
  return String(s || '').replace(WAKE, '').trim();
}

function invented(s) {
  var t = String(s || '').trim();
  if (!/[0-9A-Za-zÀ-ÿĞğİıŞş]/.test(t)) return true;
  for (var i = 0; i < INVENTED.length; i++) if (INVENTED[i].test(t)) return true;
  return false;
}

module.exports = {
  clean: clean,
  invented: invented
};
```

- [ ] **Step 4: Run it to see it pass**

Run: `node test/test-voice-text.js`
Expected: `ALL test-voice-text.js assertions passed!`

- [ ] **Step 5: Commit**

```bash
git add server/lib/voice-text.js test/test-voice-text.js
git commit -m "feat(voice): drop the wake word and invented lines from a transcript"
```

---

### Task 5: `voice-text` — tools and tool call to control

**Files:**
- Modify: `server/lib/voice-text.js`
- Test: `test/test-voice-text.js`

- [ ] **Step 1: Add the failing test** (before the final `console.log`)

```js
var apps = [{ id: 'netflix', title: 'Netflix' }, { id: 'youtube.leanback.v4', title: 'YouTube' }];
var inputs = { hdmi1: 'PlayStation', hdmi2: 'HDMI 2' };
var tools = text.tools(apps, inputs);
var names = tools.map(function (t) { return t.function.name; });
assert.deepEqual(names, ['launchApp', 'closeApp', 'input', 'volume', 'volumeStep', 'mute',
  'media', 'powerOff', 'screenOff', 'sleepTimer', 'say']);
assert.deepEqual(tools[0].function.parameters.properties.appId['enum'], ['netflix', 'youtube.leanback.v4']);
assert.ok(/netflix = Netflix/.test(tools[0].function.description));
assert.deepEqual(tools[2].function.parameters.properties.id['enum'], ['hdmi1', 'hdmi2', 'livetv']);

function call(name, args) { return { 'function': { name: name, arguments: JSON.stringify(args) } }; }
var fg = 'com.webos.app.livetv';
assert.deepEqual(text.toControl(call('launchApp', { appId: 'netflix' }), fg), { action: 'launch_app', value: 'netflix' });
assert.deepEqual(text.toControl(call('closeApp', {}), fg), { action: 'closeApp', value: fg });
assert.deepEqual(text.toControl(call('input', { id: 'hdmi1' }), fg), { action: 'input', value: 'hdmi1' });
assert.deepEqual(text.toControl(call('volume', { level: 140 }), fg), { action: 'volume', value: 100 });
assert.deepEqual(text.toControl(call('volumeStep', { delta: -5 }), fg), { action: 'volumeStep', value: -5 });
assert.deepEqual(text.toControl(call('mute', { on: true }), fg), { action: 'mute', value: true });
assert.deepEqual(text.toControl(call('media', { key: 'pause' }), fg), { action: 'media', value: 'pause' });
assert.deepEqual(text.toControl(call('powerOff', {}), fg), { action: 'powerOff', value: null });
assert.deepEqual(text.toControl(call('screenOff', {}), fg), { action: 'screenOff', value: null });
// Minutes round to the TV's own steps.
assert.deepEqual(text.toControl(call('sleepTimer', { minutes: 45 }), fg), { action: 'sleepTimer', value: '30' });
assert.deepEqual(text.toControl(call('sleepTimer', { minutes: 0 }), fg), { action: 'sleepTimer', value: 'off' });
assert.deepEqual(text.toControl(call('sleepTimer', { minutes: 500 }), fg), { action: 'sleepTimer', value: '120' });
assert.deepEqual(text.toControl(call('say', { text: 'Bilmiyorum' }), fg), { say: 'Bilmiyorum' });
// A broken call is no control.
assert.strictEqual(text.toControl({ 'function': { name: 'launchApp', arguments: '{' } }, fg), null);
assert.strictEqual(text.toControl(call('format', {}), fg), null);

assert.ok(/Türkçe|Turkish/.test(text.prompt('tr')));
```

- [ ] **Step 2: Run it to see it fail**

Run: `node test/test-voice-text.js`
Expected: FAIL, `text.tools is not a function`.

- [ ] **Step 3: Implement** — add before `module.exports` and export `tools`, `toControl`, `prompt`

```js
function tool(name, description, properties, required) {
  return { type: 'function', 'function': { name: name, description: description,
    parameters: { type: 'object', properties: properties || {}, required: required || [] } } };
}

// The tools, named for what the model is asked and mapped to doControl in toControl.
function tools(apps, inputs) {
  var appIds = [], appNames = [], inputIds = [], inputNames = [], k;
  for (var i = 0; i < apps.length; i++) {
    appIds.push(apps[i].id);
    appNames.push(apps[i].id + ' = ' + apps[i].title);
  }
  for (k in inputs) { inputIds.push(k); inputNames.push(k + ' = ' + inputs[k]); }
  if (inputIds.indexOf('livetv') === -1) { inputIds.push('livetv'); inputNames.push('livetv = Live TV'); }
  return [
    tool('launchApp', 'Open an app. Installed: ' + appNames.join(', '),
      { appId: { type: 'string', 'enum': appIds } }, ['appId']),
    tool('closeApp', 'Close the app in front.'),
    tool('input', 'Switch the TV input. Inputs: ' + inputNames.join(', '),
      { id: { type: 'string', 'enum': inputIds } }, ['id']),
    tool('volume', 'Set the volume to a level 0-100.', { level: { type: 'integer' } }, ['level']),
    tool('volumeStep', 'Change the volume by a number of steps, negative is quieter. "A bit" is 5.',
      { delta: { type: 'integer' } }, ['delta']),
    tool('mute', 'Mute or unmute.', { on: { type: 'boolean' } }, ['on']),
    tool('media', 'Control playback.',
      { key: { type: 'string', 'enum': ['play', 'pause', 'stop', 'fastForward', 'rewind'] } }, ['key']),
    tool('powerOff', 'Turn the TV off.'),
    tool('screenOff', 'Turn only the screen off; sound keeps playing.'),
    tool('sleepTimer', 'Turn the TV off after some minutes; 0 cancels.', { minutes: { type: 'integer' } }, ['minutes']),
    tool('say', 'Answer in one short sentence when no other tool fits.', { text: { type: 'string' } }, ['text'])
  ];
}

var LANG_NAMES = { tr: 'Turkish (Türkçe)', en: 'English', de: 'German', fr: 'French', es: 'Spanish' };

function prompt(lang) {
  return 'You control an LG TV. The user spoke one command in ' + (LANG_NAMES[lang] || lang) +
    '. Call exactly one tool. Answer with say, in the same language, only if no other tool fits.';
}

var SLEEP_STEPS = [10, 30, 60, 90, 120];

function sleepValue(minutes) {
  var m = Number(minutes) || 0;
  if (m <= 0) return 'off';
  var chosen = SLEEP_STEPS[0];
  for (var i = 0; i < SLEEP_STEPS.length; i++) if (SLEEP_STEPS[i] <= m) chosen = SLEEP_STEPS[i];
  return String(chosen);
}

function clamp(n, lo, hi) { n = Math.round(Number(n) || 0); return Math.max(lo, Math.min(hi, n)); }

// The model's tool call as a doControl {action, value}, or {say}; null for none.
function toControl(call, foregroundApp) {
  var fn = call && call['function'];
  if (!fn) return null;
  var a;
  try { a = JSON.parse(fn.arguments || '{}') || {}; } catch (e) { return null; }
  switch (fn.name) {
    case 'launchApp': return a.appId ? { action: 'launch_app', value: String(a.appId) } : null;
    case 'closeApp': return foregroundApp ? { action: 'closeApp', value: foregroundApp } : null;
    case 'input': return a.id ? { action: 'input', value: String(a.id) } : null;
    case 'volume': return { action: 'volume', value: clamp(a.level, 0, 100) };
    case 'volumeStep': return { action: 'volumeStep', value: clamp(a.delta, -100, 100) };
    case 'mute': return { action: 'mute', value: a.on !== false };
    case 'media': return a.key ? { action: 'media', value: String(a.key) } : null;
    case 'powerOff': return { action: 'powerOff', value: null };
    case 'screenOff': return { action: 'screenOff', value: null };
    case 'sleepTimer': return { action: 'sleepTimer', value: sleepValue(a.minutes) };
    case 'say': return a.text ? { say: String(a.text) } : null;
  }
  return null;
}
```

- [ ] **Step 4: Run it to see it pass**

Run: `node test/test-voice-text.js`
Expected: `ALL test-voice-text.js assertions passed!`

- [ ] **Step 5: Commit**

```bash
git add server/lib/voice-text.js test/test-voice-text.js
git commit -m "feat(voice): tools for the model and its call as a control"
```

---

### Task 6: `voice-api` — curl to the endpoints

The key goes to curl on stdin as a config line, never in the arguments, so `ps` does not show it (the pattern in `server/lib/iptv-worker.js:262-267`). The chat body goes in a temporary file.

**Files:**
- Create: `server/lib/voice-api.js`
- Test: `test/test-voice-api.js`

- [ ] **Step 1: Write the failing test**

```js
'use strict';
var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var api = require('../server/lib/voice-api');

var dir = path.join(os.tmpdir(), 'tvweb-voice-api-' + process.pid);
try { fs.mkdirSync(dir); } catch (e) {}
var argsLog = path.join(dir, 'args'), stdinLog = path.join(dir, 'stdin'), bodyLog = path.join(dir, 'body');
// A curl that records its arguments, stdin and -d file, and prints $REPLY.
fs.writeFileSync(path.join(dir, 'curl'),
  '#!/bin/sh\n' +
  'echo "$*" > "' + argsLog + '"\n' +
  'cat > "' + stdinLog + '"\n' +
  'for a in "$@"; do case "$a" in @*) cat "${a#@}" > "' + bodyLog + '";; esac; done\n' +
  'printf "%s" "$REPLY"\n');
fs.chmodSync(path.join(dir, 'curl'), 493);
api.init({ clientDirs: [dir], tmpDir: dir });

var settings = { url: 'https://api.example/v1/', model: 'whisper-x', key: 'gsk_secret', lang: 'tr' };
var wavFile = path.join(dir, 'a.wav');
fs.writeFileSync(wavFile, 'RIFF');

function finish() {
  console.log('ALL test-voice-api.js assertions passed!');
  process.exit(0);
}

process.env.REPLY = '{"text":" Kendini kapat."}';
api.transcribe(settings, wavFile, function (err, said) {
  assert.ifError(err);
  assert.strictEqual(said, 'Kendini kapat.');
  var args = fs.readFileSync(argsLog, 'utf8');
  assert.ok(args.indexOf('https://api.example/v1/audio/transcriptions') !== -1, args);
  assert.ok(args.indexOf('--form-string model=whisper-x') !== -1, args);
  assert.ok(args.indexOf('--form-string language=tr') !== -1, args);
  assert.ok(args.indexOf('file=@' + wavFile) !== -1, args);
  assert.ok(args.indexOf('gsk_secret') === -1, 'key in arguments');
  assert.ok(fs.readFileSync(stdinLog, 'utf8').indexOf('Authorization: Bearer gsk_secret') !== -1);

  process.env.REPLY = '{"choices":[{"message":{"tool_calls":[{"function":{"name":"powerOff","arguments":"{}"}}]}}]}';
  var ai = { url: 'https://api.example/v1', model: 'm', key: 'k2' };
  api.chat(ai, [{ role: 'user', content: 'kapat' }], [{ type: 'function' }], function (err, message) {
    assert.ifError(err);
    assert.strictEqual(message.tool_calls[0]['function'].name, 'powerOff');
    var body = JSON.parse(fs.readFileSync(bodyLog, 'utf8'));
    assert.strictEqual(body.model, 'm');
    assert.strictEqual(body.tool_choice, 'required');
    assert.ok(fs.readFileSync(argsLog, 'utf8').indexOf('/chat/completions') !== -1);

    process.env.REPLY = '{"error":{"message":"Invalid API Key"}}';
    api.chat(ai, [], [], function (err) {
      assert.ok(err && /Invalid API Key/.test(err.message), err && err.message);
      finish();
    });
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `node test/test-voice-api.js`
Expected: FAIL, `Cannot find module`.

- [ ] **Step 3: Implement**

```js
'use strict';
/*
 * lib/voice-api.js - speech to text and the model's tool call, from any
 * OpenAI-compatible endpoint (Groq, OpenAI, a local whisper.cpp or Ollama).
 *
 * curl, not node's https: node 0.12 on the TV cannot always agree TLS with a
 * current API host. The key goes on curl's stdin as a config line (-K -) so
 * it is never in a process list.
 */
var fs = require('fs');
var path = require('path');
var spawn = require('child_process').spawn;

var clientDirs = ['/usr/bin', '/bin', '/usr/local/bin', '/opt/bin', '/media/developer/bin'];
var tmpDir = '/tmp';
var MAX_REPLY = 256 * 1024;
var seq = 0;

function init(opts) {
  if (opts.clientDirs) clientDirs = opts.clientDirs;
  if (opts.tmpDir) tmpDir = opts.tmpDir;
}

function curlPath() {
  for (var i = 0; i < clientDirs.length; i++) {
    var p = clientDirs[i] + '/curl';
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function endpoint(base, rest) { return String(base || '').replace(/\/+$/, '') + rest; }

function quote(s) { return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }

// Runs curl with args and the key, and gives the reply parsed as JSON.
function run(args, key, timeoutMs, cb) {
  var bin = curlPath();
  if (!bin) return cb(new Error('curl not found'));
  var child = spawn(bin, ['-sS', '--max-time', String(Math.ceil(timeoutMs / 1000)), '-K', '-'].concat(args),
    { stdio: ['pipe', 'pipe', 'pipe'] });
  var out = '', errText = '', done = false;
  function finish(err, value) { if (!done) { done = true; cb(err, value); } }
  child.stdout.on('data', function (d) { if (out.length < MAX_REPLY) out += d; });
  child.stderr.on('data', function (d) { errText += d; });
  child.on('error', function (e) { finish(e); });
  child.on('close', function (code) {
    if (code !== 0) return finish(new Error('curl ' + code + ': ' + errText.trim()));
    var json;
    try { json = JSON.parse(out); } catch (e) { return finish(new Error('not JSON: ' + out.slice(0, 120))); }
    if (json && json.error) return finish(new Error(String(json.error.message || json.error)));
    finish(null, json);
  });
  child.stdin.end(key ? 'header = "Authorization: Bearer ' + quote(key) + '"\n' : '');
}

// settings: {url, model, key, lang}. cb(err, text)
function transcribe(settings, wavFile, cb) {
  var args = ['--form-string', 'model=' + settings.model,
    '-F', 'file=@' + wavFile + ';type=audio/wav', '--form-string', 'response_format=json'];
  if (settings.lang) args.push('--form-string', 'language=' + settings.lang);
  args.push(endpoint(settings.url, '/audio/transcriptions'));
  run(args, settings.key, 20000, function (err, json) {
    if (err) return cb(err);
    cb(null, String(json && json.text || '').trim());
  });
}

// settings: {url, model, key}. cb(err, message) with message.tool_calls or .content
function chat(settings, messages, tools, cb) {
  var file = path.join(tmpDir, 'tvweb-voice-chat-' + process.pid + '-' + (++seq) + '.json');
  var body = { model: settings.model, messages: messages, tools: tools, tool_choice: 'required', temperature: 0 };
  try { fs.writeFileSync(file, JSON.stringify(body)); } catch (e) { return cb(e); }
  run(['-H', 'Content-Type: application/json', '-d', '@' + file, endpoint(settings.url, '/chat/completions')],
    settings.key, 20000, function (err, json) {
      fs.unlink(file, function () {});
      if (err) return cb(err);
      var m = json && json.choices && json.choices[0] && json.choices[0].message;
      if (!m) return cb(new Error('no answer'));
      cb(null, m);
    });
}

module.exports = {
  init: init,
  curlPath: curlPath,
  transcribe: transcribe,
  chat: chat
};
```

- [ ] **Step 4: Run it to see it pass**

Run: `node test/test-voice-api.js`
Expected: `ALL test-voice-api.js assertions passed!`

- [ ] **Step 5: Commit**

```bash
git add server/lib/voice-api.js test/test-voice-api.js
git commit -m "feat(voice): transcription and tool calls over curl"
```

---

### Task 7: `voice` — settings and the session

The session, driven by fakes in the test: a log file, a luna Subscription constructor, a `connect` that returns an EventEmitter in place of the socket, and `voice-api` stubbed through `opts.api`.

**Files:**
- Create: `server/lib/voice.js`
- Test: `test/test-voice.js`

- [ ] **Step 1: Write the failing test**

```js
'use strict';
var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var EventEmitter = require('events').EventEmitter;
var audio = require('../server/lib/voice-audio');
var voice = require('../server/lib/voice');

var dir = path.join(os.tmpdir(), 'tvweb-voice-' + process.pid);
try { fs.mkdirSync(dir); } catch (e) {}
var LOG = path.join(dir, 'messages');
fs.writeFileSync(LOG, '');
var TRIGGER = '2026-12-09T22:03:41Z [1.0] user.info trigger_thinq [] voiceinput NL_FARVOICE_TRIGGER ' +
  '{"power_state":"active","type":"HiLG","pass":"true","text":"hiLG"}\n';

var config = { allowControl: true, voice: { enabled: true, liveText: false, lang: 'tr',
  stt: { url: 'https://x/v1', model: 'w', key: 'k' }, ai: { url: 'https://x/v1', model: 'm', key: 'k' } } };
var socket = null, lunaCalls = [], controls = [], events = [], keyboardOpen = false, barLaunches = 0;

function Sub(uri, payload, appId, handlers) { this.uri = uri; this.handlers = handlers; }
Sub.prototype.start = function () {
  var h = this.handlers;
  setImmediate(function () { h.message({ returnValue: true, subscribed: true, socketPath: '/fake.soc' }); });
};
Sub.prototype.stop = function () {};

// 16 ms of 5-channel frames with channel 0 at a constant amplitude.
function chunk(amp) {
  var buf = new Buffer(256 * audio.FRAME);
  buf.fill(0);
  for (var i = 0; i < 256; i++) buf.writeInt16LE(i % 2 ? amp : -amp, i * audio.FRAME);
  return buf;
}
function speak(ms, amp) { for (var t = 0; t < ms; t += 16) socket.emit('data', chunk(amp)); }

var heard = 'Hey LG, kendini kapat.', chatCall = { 'function': { name: 'powerOff', arguments: '{}' } };
voice.init({
  config: config,
  messagesPath: LOG,
  pollMs: 10,
  luna: function (uri, params, cb) { lunaCalls.push(uri); setImmediate(function () { cb({ returnValue: true }); }); },
  subscription: Sub,
  connect: function () { socket = new EventEmitter(); socket.destroy = function () {}; setImmediate(function () { socket.emit('connect'); }); return socket; },
  api: {
    transcribe: function (s, file, cb) { assert.ok(fs.existsSync(file)); setImmediate(function () { cb(null, heard); }); },
    chat: function (s, messages, tools, cb) { setImmediate(function () { cb(null, { tool_calls: [chatCall] }); }); }
  },
  doControl: function (action, value, cb) { controls.push([action, value]); setImmediate(function () { cb({ ok: true }); }); },
  keyboardVisible: function () { return keyboardOpen; },
  foregroundApp: function (cb) { cb('com.webos.app.livetv'); },
  apps: function () { return [{ id: 'netflix', title: 'Netflix' }]; },
  inputs: function () { return { hdmi1: 'HDMI 1' }; },
  services: { switchHidden: function (id, off, cb) { if (cb) cb({ ok: true }); }, isDisabled: function () { return false; } },
  openBar: function () { barLaunches++; },
  tmpDir: dir
});
voice.watch(function (e) { events.push(e); });

// Level events come every 80 ms; the tests follow the other states.
function steps() { return events.filter(function (e) { return e.state !== 'level'; }); }
function states() { return steps().map(function (e) { return e.state; }); }
function when(test, fn) { (function poll() { if (test()) fn(); else setTimeout(poll, 5); })(); }

// 1. A command: trigger, speech, silence, power off.
voice.start();
fs.appendFileSync(LOG, TRIGGER);
when(function () { return socket; }, function () {
  speak(400, 70); speak(600, 800); speak(900, 70);
  when(function () { return states().indexOf('done') !== -1; }, function () {
    assert.deepEqual(controls, [['powerOff', null]]);
    assert.deepEqual(states(), ['listening', 'speech', 'sending', 'done']);
    assert.strictEqual(steps()[3].text, 'kendini kapat.');
    assert.strictEqual(barLaunches, 1);
    assert.ok(lunaCalls.indexOf('com.webos.service.voiceinput/stopStreaming') !== -1);
    second();
  });
});

// 2. Nothing said: "nospeech", nothing sent.
function second() {
  events = []; controls = []; socket = null;
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(5100, 70);
    when(function () { return states().indexOf('error') !== -1; }, function () {
      assert.strictEqual(steps()[steps().length - 1].reason, 'nospeech');
      assert.deepEqual(controls, []);
      third();
    });
  });
}

// 3. Keyboard open: dictation, typed as said, no bar, no model.
function third() {
  events = []; controls = []; socket = null; keyboardOpen = true; barLaunches = 0;
  heard = 'Hey LG merhaba dünya';
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(600, 800); speak(900, 70);
    when(function () { return states().indexOf('done') !== -1; }, function () {
      assert.deepEqual(controls, [['sendText', 'merhaba dünya']]);
      assert.strictEqual(barLaunches, 0);
      fourth();
    });
  });
}

// 4. Off: a trigger does nothing.
function fourth() {
  events = []; socket = null; keyboardOpen = false;
  config.voice.enabled = false;
  voice.apply();
  fs.appendFileSync(LOG, TRIGGER);
  setTimeout(function () {
    assert.strictEqual(socket, null);
    assert.deepEqual(events, []);
    console.log('ALL test-voice.js assertions passed!');
    process.exit(0);
  }, 60);
}
```

- [ ] **Step 2: Run it to see it fail**

Run: `node test/test-voice.js`
Expected: FAIL, `Cannot find module`.

- [ ] **Step 3: Implement**

```js
'use strict';
/*
 * lib/voice.js - a voice assistant on "Hey LG" with a model of the owner's
 * choosing in place of LG's.
 *
 * The TV's own wake word engine (voiceinput, Sensory) logs NL_FARVOICE_TRIGGER
 * whether or not LG's voice consent is given and with voiceconductor stopped,
 * so the trigger is read from the log and LG's assistant is kept stopped while
 * this is on. The microphone comes from voiceinput/startStreaming's socket.
 */
var fs = require('fs');
var path = require('path');
var net = require('net');
var msg = require('./say').msg;
var logs = require('./logs');
var audio = require('./voice-audio');
var text = require('./voice-text');

var TRIGGER = /voiceinput NL_FARVOICE_TRIGGER .*"pass":"true"/;
var STREAM = { id: 'internal1', subscribe: true };
var LIVE_EVERY_MS = 1200;
var LEVEL_EVERY_MS = 80;

var config, lunaFn, Subscription, connectFn, api, doControlFn, keyboardVisibleFn, foregroundAppFn;
var appsFn, inputsFn, servicesModule, openBarFn, tmpDir, messagesPath, pollMs, detectorOpts;
var listeners = [];
var following = false, poll = null, cursor = null;
var session = null;

function init(opts) {
  config = opts.config;
  lunaFn = opts.luna;
  Subscription = opts.subscription;
  connectFn = opts.connect || function (p) { return net.connect(p); };
  api = opts.api || require('./voice-api');
  doControlFn = opts.doControl;
  keyboardVisibleFn = opts.keyboardVisible || function () { return false; };
  foregroundAppFn = opts.foregroundApp || function (cb) { cb(null); };
  appsFn = opts.apps || function () { return []; };
  inputsFn = opts.inputs || function () { return {}; };
  servicesModule = opts.services;
  openBarFn = opts.openBar || function () {};
  tmpDir = opts.tmpDir || '/tmp';
  messagesPath = opts.messagesPath || logs.MESSAGES_LOG;
  pollMs = opts.pollMs || 200;
  detectorOpts = opts.detector || {};
}

function settings() { return (config && config.voice) || {}; }
function enabled() { return !!settings().enabled; }

// ---- events, for the bar and the dashboard

function emit(e) {
  e.at = Date.now();
  for (var i = 0; i < listeners.length; i++) {
    try { listeners[i](e); } catch (err) { console.log('voice: listener: ' + err.message); }
  }
}

function watch(fn) {
  listeners.push(fn);
  return function () { var i = listeners.indexOf(fn); if (i !== -1) listeners.splice(i, 1); };
}

// ---- the trigger, from the log

function follow(on) {
  if (on && !following) {
    following = true;
    // From the end: a trigger logged before switching on is not one.
    try { var st = fs.statSync(messagesPath); cursor = { end: st.size, ino: st.ino }; } catch (e) { cursor = { end: 0, ino: null }; }
    poll = setInterval(readLog, pollMs);
    if (poll.unref) poll.unref();
  } else if (!on && following) {
    following = false;
    clearInterval(poll);
    poll = null;
  }
}

function readLog() {
  var r = logs.readLines(messagesPath, cursor.end, cursor.ino, 64 * 1024, true);
  cursor = { end: r.end, ino: r.ino };
  if (r.text && TRIGGER.test(r.text)) triggered();
}

function start() { apply(); }

// Settings changed: follow the log and keep LG's assistant stopped while on.
function apply() {
  follow(enabled());
  if (servicesModule && servicesModule.switchHidden) {
    servicesModule.switchHidden('voiceconductor', enabled(), function (r) {
      if (r && r.ok === false) console.log('voice: voiceconductor: ' + (r.error || 'not switched'));
    });
  }
  if (!enabled()) cancel();
}

// ---- a session

function triggered() {
  if (!enabled() || session) return;
  var dictation = !!keyboardVisibleFn();
  session = { dictation: dictation, chunks: [], rest: null, detector: audio.detector(detectorOpts),
    lastLevel: 0, lastLive: 0, livePending: false, ended: false, sub: null, socket: null };
  if (!dictation) openBarFn();
  emit({ state: 'listening', dictation: dictation });
  var s = session;
  s.sub = new Subscription('luna://com.webos.service.voiceinput/startStreaming', STREAM, null, {
    message: function (m) {
      if (s !== session || s.socket) return;
      if (!m || m.returnValue === false) return fail(s, 'mic', m && m.errorText);
      if (m.socketPath) listen(s, m.socketPath);
    },
    error: function () {}
  });
  s.sub.start();
}

function listen(s, socketPath) {
  s.socket = connectFn(socketPath);
  s.socket.on('data', function (d) { if (s === session && !s.ended) heard(s, d); });
  s.socket.on('error', function (e) { fail(s, 'mic', e.message); });
}

function heard(s, d) {
  if (s.rest) { d = Buffer.concat([s.rest, d]); s.rest = null; }
  var whole = d.length - d.length % audio.FRAME;
  if (whole < d.length) s.rest = d.slice(whole);
  if (!whole) return;
  var mono = audio.firstChannel(d.slice(0, whole));
  s.chunks.push(mono);
  var lvl = audio.level(mono);
  var ms = mono.length / 2 / audio.RATE * 1000;
  var e = s.detector.feed(lvl, ms);
  var now = Date.now();
  if (now - s.lastLevel >= LEVEL_EVERY_MS) { s.lastLevel = now; emit({ state: 'level', level: Math.round(lvl) }); }
  if (e && e.type === 'speech') emit({ state: 'speech' });
  if (e && e.type === 'end') return finish(s, e.reason);
  if (settings().liveText && s.detector.speaking() && !s.livePending && now - s.lastLive >= LIVE_EVERY_MS) live(s);
}

function writeWav(s, cb) {
  var file = path.join(tmpDir, 'tvweb-voice-' + process.pid + '.wav');
  fs.writeFile(file, audio.wav(s.chunks), function (err) { cb(err, file); });
}

// What was heard so far, while still listening.
function live(s) {
  s.livePending = true;
  s.lastLive = Date.now();
  writeWav(s, function (err, file) {
    if (err) { s.livePending = false; return; }
    api.transcribe(sttSettings(), file, function (err2, said) {
      s.livePending = false;
      if (s === session && !s.ended && !err2) emit({ state: 'partial', text: text.clean(said) });
    });
  });
}

function stopStream(s) {
  if (s.sub) { s.sub.stop(); s.sub = null; }
  if (s.socket) { try { s.socket.destroy(); } catch (e) {} s.socket = null; }
  lunaFn('com.webos.service.voiceinput/stopStreaming', { id: STREAM.id }, function () {});
}

function finish(s, reason) {
  s.ended = true;
  stopStream(s);
  if (reason === 'nospeech') return fail(s, 'nospeech');
  emit({ state: 'sending' });
  writeWav(s, function (err, file) {
    if (err) return fail(s, 'mic', err.message);
    api.transcribe(sttSettings(), file, function (err2, said) {
      if (s !== session) return;
      if (err2) return fail(s, 'network', err2.message);
      var words = text.clean(said);
      if (text.invented(words)) return fail(s, 'nospeech');
      if (s.dictation) return run(s, words, { action: 'sendText', value: words });
      decide(s, words);
    });
  });
}

function decide(s, words) {
  foregroundAppFn(function (fg) {
    var messages = [{ role: 'system', content: text.prompt(settings().lang || 'en') }, { role: 'user', content: words }];
    api.chat(aiSettings(), messages, text.tools(appsFn(), inputsFn()), function (err, m) {
      if (s !== session) return;
      if (err) return fail(s, 'network', err.message);
      var call = m && m.tool_calls && m.tool_calls[0];
      var c = call ? text.toControl(call, fg) : (m && m.content ? { say: m.content } : null);
      if (!c) return fail(s, 'unknown');
      if (c.say) return done(s, words, c.say);
      run(s, words, c);
    });
  });
}

function run(s, words, c) {
  doControlFn(c.action, c.value, function (r) {
    if (s !== session) return;
    if (!r || r.ok === false) return fail(s, 'control', r && r.error);
    done(s, words, null, c);
  });
}

function done(s, words, answer, c) {
  emit({ state: 'done', text: words, answer: answer || null, action: c ? c.action : null, value: c ? c.value : null });
  session = null;
}

function fail(s, reason, detail) {
  if (s !== session) return;
  if (!s.ended) { s.ended = true; stopStream(s); }
  if (detail) console.log('voice: ' + reason + ': ' + detail);
  emit({ state: 'error', reason: reason, message: errorText(reason) });
  session = null;
}

function errorText(reason) {
  switch (reason) {
    case 'nospeech': return msg('srv.voice.nospeech', 'Did not hear anything');
    case 'network': return msg('srv.voice.network', 'Could not reach the voice service');
    case 'unknown': return msg('srv.voice.unknown', 'Did not understand');
    case 'control': return msg('srv.voice.control', 'The TV did not do it');
  }
  return msg('srv.voice.mic', 'The microphone did not start');
}

// Back on the bar, or switching off.
function cancel() {
  var s = session;
  if (!s) return;
  if (!s.ended) { s.ended = true; stopStream(s); }
  session = null;
  emit({ state: 'cancelled' });
}

function sttSettings() {
  var v = settings(), st = v.stt || {};
  return { url: st.url, model: st.model, key: st.key, lang: v.lang };
}

function aiSettings() {
  var v = settings(), ai = v.ai || {}, st = v.stt || {};
  return { url: ai.url || st.url, model: ai.model, key: ai.key || st.key };
}

// A sentence through the model, without running it: the dashboard's Test.
function test(words, cb) {
  var messages = [{ role: 'system', content: text.prompt(settings().lang || 'en') }, { role: 'user', content: words }];
  api.chat(aiSettings(), messages, text.tools(appsFn(), inputsFn()), function (err, m) {
    if (err) return cb({ ok: false, error: err.message });
    var call = m && m.tool_calls && m.tool_calls[0];
    cb({ ok: true, tool: call ? call['function'].name : null, arguments: call ? call['function'].arguments : null,
      content: m && m.content || null });
  });
}

module.exports = {
  init: init,
  start: start,
  apply: apply,
  watch: watch,
  cancel: cancel,
  test: test,
  isFollowingLog: function () { return following; },
  busy: function () { return !!session; }
};
```

`logs.readLines(file, from, ino, maxBytes, true)` returns `{text, end, ino}` of the complete lines after `from` and starts over when the inode changes (`server/lib/logs.js:24-60`).

- [ ] **Step 4: Run it to see it pass**

Run: `node test/test-voice.js`
Expected: `ALL test-voice.js assertions passed!` in under a second. If the first case times out, print `states()` to see where the session stopped.

- [ ] **Step 5: Commit**

```bash
git add server/lib/voice.js test/test-voice.js
git commit -m "feat(voice): Hey LG session from the log trigger to a control"
```

---

### Task 8: Routes

**Files:**
- Modify: `server/lib/routes.js` (init opts and the dispatch near `/api/audio/soundbar/events`, `:2160`)

- [ ] **Step 1: Add the module to routes' init**

In routes' `init(opts)` beside the other modules, add `voiceModule = opts.voice;` and `var voiceModule = null;` with the other module variables, typed for check-module-calls:

```js
/** @type {typeof import('./voice')} */
var voiceModule = null;
```

- [ ] **Step 2: Add the routes** next to the soundbar events line

```js
  if (pathname === '/api/voice/events' && voiceModule) return voiceEvents(req, res);
  if (pathname === '/api/voice' && voiceModule) {
    if (req.method === 'GET') return send(res, 200, JSON.stringify({ ok: true, voice: voiceView() }));
    if (req.method !== 'POST') return send(res, 405, JSON.stringify({ ok: false }));
    return readJsonBody(req, res, function (body) { saveVoice(body || {}, function (r) { send(res, r.ok ? 200 : 400, JSON.stringify(r)); }); });
  }
  if (pathname === '/api/voice/test' && voiceModule && req.method === 'POST') {
    return readJsonBody(req, res, function (body) {
      voiceModule.test(String(body && body.text || '').slice(0, 300), function (r) { send(res, 200, JSON.stringify(r)); });
    });
  }
  if (pathname === '/api/voice/cancel' && voiceModule && req.method === 'POST') {
    voiceModule.cancel();
    return send(res, 200, JSON.stringify({ ok: true }));
  }
```

- [ ] **Step 3: Add the helpers** after `soundbarEvents` (`:295-335`)

```js
// voice's events as they happen, for voicebar-app and the dashboard.
function voiceEvents(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Connection': 'keep-alive' });
  res.write(': open\n\n');
  var closed = false;
  var unsubscribe = voiceModule.watch(function (e) {
    if (closed) return;
    if (!res.writable || res.finished) return cleanup();
    res.write('data: ' + JSON.stringify(e) + '\n\n');
  });
  var heartbeat = setInterval(function () { if (!closed) res.write(': ping\n\n'); }, 15000);
  function cleanup() { if (closed) return; closed = true; clearInterval(heartbeat); unsubscribe(); }
  req.on('close', cleanup);
  res.on('close', cleanup);
}

// The settings without the keys: only whether each is set.
function voiceView() {
  var v = config.voice || {}, st = v.stt || {}, ai = v.ai || {};
  return { enabled: !!v.enabled, liveText: v.liveText !== false, lang: v.lang || 'en',
    stt: { url: st.url || '', model: st.model || '', keySet: !!st.key },
    ai: { url: ai.url || '', model: ai.model || '', keySet: !!ai.key } };
}

// An absent key means unchanged and '' clears it, as for the MQTT password.
function saveVoice(body, cb) {
  var cur = config.voice || {};
  function part(name) {
    var b = body[name] || {}, c = cur[name] || {}, out = { url: c.url, model: c.model, key: c.key };
    if (typeof b.url === 'string') out.url = b.url.trim();
    if (typeof b.model === 'string') out.model = b.model.trim();
    if (typeof b.key === 'string') out.key = b.key.trim();
    return out;
  }
  var next = { enabled: body.enabled != null ? !!body.enabled : !!cur.enabled,
    liveText: body.liveText != null ? !!body.liveText : cur.liveText !== false,
    lang: typeof body.lang === 'string' && /^[a-z]{2}$/.test(body.lang) ? body.lang : (cur.lang || 'en'),
    stt: part('stt'), ai: part('ai') };
  if (next.enabled && !(next.stt.url && next.stt.model && next.ai.model)) {
    return cb({ ok: false, error: msg('srv.voice.incomplete', 'Fill in the addresses and models first') });
  }
  writeSettings({ voice: next }, function (err) {
    if (err) return cb({ ok: false, error: err.message });
    config.voice = next;
    voiceModule.apply();
    cb({ ok: true, voice: voiceView() });
  });
}
```

Check the exact name of routes' settings writer at `server/lib/routes.js:511` (`writeSettings`) and that `msg` is required in routes.js; use those names.

- [ ] **Step 4: Run the checks**

Run: `node test/run-all.js && python scripts/check-module-calls.py && python scripts/check-es5.py`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add server/lib/routes.js
git commit -m "feat(voice): settings, test, cancel and event routes"
```

---

### Task 9: Wiring in tvweb.js

**Files:**
- Modify: `server/tvweb.js` (CONFIG defaults ~:228, module wiring near `homebar.init` ~:816, routes init)

- [ ] **Step 1: Add the default** to `CONFIG`

```js
  // The voice assistant on "Hey LG" (lib/voice). Groq's endpoint and models by default.
  voice: {
    enabled: false,
    liveText: true,
    lang: 'tr',
    stt: { url: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo', key: '' },
    ai: { url: '', model: 'openai/gpt-oss-120b', key: '' }
  },
```

`lang` defaults to `'tr'` here because this branch is for the owner's own TV; change it to `'en'` if it is ever offered upstream.

- [ ] **Step 2: Require and init the modules**

```js
var voice = require('./lib/voice');
var voiceApi = require('./lib/voice-api');
```

and after telemetry, controls, services and luna are ready:

```js
voiceApi.init({ clientDirs: fetchLib.clientDirs(), tmpDir: '/tmp' });
voice.init({
  config: CONFIG,
  luna: luna,
  subscription: lunaTransport.Subscription,
  doControl: doControl,
  keyboardVisible: function () { return controlsKeyboardVisible(); },
  foregroundApp: function (cb) {
    luna('com.webos.applicationManager/getForegroundAppInfo', {}, function (r) { cb(r && r.appId || null); });
  },
  apps: function () { return telemetry.getInstalledApps(); },
  inputs: function () { return telemetry.inputNameMap; },
  services: servicesModule,
  openBar: function () {
    luna('com.webos.applicationManager/launch', { id: 'com.tvweb.voicebar', params: { at: Date.now() } }, function () {});
  }
});
voice.start();
```

Use whatever tvweb.js already passes as `keyboardVisible` to `controls.init` (`server/tvweb.js:1048`) for `controlsKeyboardVisible`, and its name for the fetch module (`fetchLib` at `:2658`). Pass `voice: voice` to `routes.init`.

- [ ] **Step 3: Install and preload the bar when switched on**

In `voice.apply`'s caller path: in `saveVoice` success, and at start when `CONFIG.voice.enabled`, run once:

```js
tvApp('install', function () {
  luna('com.webos.applicationManager/launch', { id: 'com.tvweb.voicebar', preload: 'full' }, function () {});
}, 'voicebar-app');
```

Put this in tvweb.js as `function voiceBarReady()` and pass it to routes as `opts.voiceBarReady`, called after `voiceModule.apply()` when `next.enabled`.

- [ ] **Step 4: Run the checks**

Run: `node test/run-all.js && npx tsc && python scripts/check-module-calls.py`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add server/tvweb.js server/lib/routes.js
git commit -m "feat(voice): wire the voice assistant into the server"
```

---

### Task 10: voicebar-app, the pill

**Files:**
- Create: `server/assets/voicebar-app/appinfo.json`, `packageinfo.json`, `index.html`, `assets/icon80.png`, `assets/icon130.png`
- Modify: `server/deploy.sh` (FILES), `scripts/check-es5.py` (targets list, `:247`)

- [ ] **Step 1: Copy the app frame from inputbar-app**

```bash
mkdir -p server/assets/voicebar-app/assets
cp server/assets/inputbar-app/assets/icon80.png server/assets/inputbar-app/assets/icon130.png server/assets/voicebar-app/assets/
sed 's/com\.tvweb\.inputbar/com.tvweb.voicebar/; s/"title": *"[^"]*"/"title": "Glasshouse Voice"/' server/assets/inputbar-app/appinfo.json > server/assets/voicebar-app/appinfo.json
sed 's/com\.tvweb\.inputbar/com.tvweb.voicebar/g' server/assets/inputbar-app/packageinfo.json > server/assets/voicebar-app/packageinfo.json
cat server/assets/voicebar-app/appinfo.json
```

Expected: `"id": "com.tvweb.voicebar"`, `"defaultWindowType": "overlay"`, transparent background, as inputbar's.

- [ ] **Step 2: Write `index.html`** (ES5)

```html
<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; height: 100%; background: transparent; overflow: hidden; font-family: 'LG Smart UI', sans-serif; }
  #pill { position: absolute; left: 50%; bottom: 72px; transform: translate(-50%, 40px); opacity: 0;
    min-width: 280px; max-width: 1100px; padding: 18px 32px; border-radius: 48px;
    background: rgba(18, 18, 22, 0.82); color: #fff; font-size: 30px; line-height: 40px;
    display: flex; align-items: center; transition: transform 220ms ease-out, opacity 220ms ease-out; }
  #pill.on { transform: translate(-50%, 0); opacity: 1; }
  #wave { display: flex; align-items: center; height: 40px; margin-right: 22px; }
  #wave i { display: block; width: 6px; margin: 0 3px; height: 8px; border-radius: 3px; background: #7ab8ff; transition: height 90ms linear; }
  #text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #text.quiet { color: rgba(255, 255, 255, 0.6); }
  #pill.sending #text { background: linear-gradient(90deg, #fff 40%, #7ab8ff 50%, #fff 60%); background-size: 300% 100%;
    -webkit-background-clip: text; color: transparent; animation: shine 1.1s linear infinite; }
  @keyframes shine { from { background-position: 100% 0; } to { background-position: 0 0; } }
  #pill.done #wave i { background: #6fdc8c; }
  #pill.error #wave i { background: #ff8a7a; }
</style>
</head>
<body>
<div id="pill"><div id="wave"><i></i><i></i><i></i><i></i><i></i></div><div id="text" class="quiet"></div></div>
<script>
var PORT = 8080; // tvweb:port
var BASE = 'http://localhost:' + PORT;
var KEY = { back: 461, backspace: 8 };
var pill = document.getElementById('pill');
var textEl = document.getElementById('text');
var bars = document.getElementById('wave').getElementsByTagName('i');
var source = null, closeTimer = null;
var L = { listening: 'Dinliyorum…', sending: 'Gönderiliyor…' };

function setText(s, quiet) { textEl.textContent = s; textEl.className = quiet ? 'quiet' : ''; }

function setLevel(level) {
  var h = Math.max(8, Math.min(40, level / 25));
  for (var i = 0; i < bars.length; i++) bars[i].style.height = Math.round(h * (0.6 + Math.random() * 0.8)) + 'px';
}

function show(cls) { if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; } pill.className = 'on' + (cls ? ' ' + cls : ''); }

function closeSoon(ms) {
  if (closeTimer) clearTimeout(closeTimer);
  closeTimer = setTimeout(function () { pill.className = ''; setTimeout(function () { window.close(); }, 240); }, ms);
}

function onEvent(e) {
  if (e.state === 'listening') { show(''); setText(L.listening, true); setLevel(0); }
  else if (e.state === 'level') setLevel(e.level);
  else if (e.state === 'partial' && e.text) setText(e.text, false);
  else if (e.state === 'sending') { show('sending'); if (textEl.className === 'quiet') setText(L.sending, true); }
  else if (e.state === 'done') { show('done'); setText('✓ ' + (e.answer || e.text), false); closeSoon(1500); }
  else if (e.state === 'error') { show('error'); setText(e.message, true); closeSoon(1500); }
  else if (e.state === 'cancelled') closeSoon(0);
}

function connect() {
  if (source) return;
  source = new EventSource(BASE + '/api/voice/events');
  source.onmessage = function (m) { try { onEvent(JSON.parse(m.data)); } catch (err) {} };
}

function post(url) {
  var x = new XMLHttpRequest();
  x.open('POST', BASE + url, true);
  x.setRequestHeader('Content-Type', 'application/json');
  x.send('{}');
}

document.addEventListener('keydown', function (e) {
  var k = e.keyCode;
  if (k === KEY.back || k === KEY.backspace) { post('/api/voice/cancel'); closeSoon(0); e.preventDefault(); }
}, true);

connect();
document.addEventListener('webOSRelaunch', function () { connect(); show(''); setText(L.listening, true); }, true);
</script>
</body>
</html>
```

The two strings in `L` are Turkish for this branch; the server-side error and result texts come translated already through `msg()`.

- [ ] **Step 3: Add the files to deploy and the ES5 check**

In `server/deploy.sh` FILES, beside the inputbar-app lines:

```
assets/voicebar-app/appinfo.json assets/voicebar-app/index.html assets/voicebar-app/packageinfo.json assets/voicebar-app/assets/icon80.png assets/voicebar-app/assets/icon130.png
```

and beside `lib/...` entries: `lib/voice.js lib/voice-api.js lib/voice-audio.js lib/voice-text.js`.

In `scripts/check-es5.py` targets add `assets / 'voicebar-app' / 'index.html',`.

- [ ] **Step 4: Run the checks**

Run: `python scripts/check-es5.py && python scripts/check-drift.py`
Expected: both pass. If check-es5 rejects `@keyframes`-free CSS or `textContent`, follow its message.

- [ ] **Step 5: Commit**

```bash
git add server/assets/voicebar-app server/deploy.sh scripts/check-es5.py
git commit -m "feat(voice): the listening pill at the bottom of the screen"
```

---

### Task 11: First run on the TV (manual)

- [ ] **Step 1: Deploy** — the user runs `server/deploy.sh <tv-address>` from the branch.
- [ ] **Step 2: Fill in the settings** — until Task 12 exists, the user sets them over SSH:

```sh
cd /var/lib/tvweb && node -e '
var f="config.json", c=JSON.parse(require("fs").readFileSync(f));
c.voice={enabled:true,liveText:true,lang:"tr",stt:{url:"https://api.groq.com/openai/v1",model:"whisper-large-v3-turbo",key:process.env.K},ai:{url:"",model:"openai/gpt-oss-120b",key:""}};
require("fs").writeFileSync(f, JSON.stringify(c,null,2));' && /var/lib/tvweb/tvwebctl restart
```

run as `K=gsk_... sh -c '<the above>'` so the key is not in the shell history file; or wait for Task 12.

- [ ] **Step 3: Try it** — "Hey LG", then "Netflix'i aç", "sesi biraz kıs", "kendini kapat", and with LG's keyboard open in YouTube search, "Hey LG" then a search phrase.
- [ ] **Step 4: Read the log** — `grep voice /var/lib/tvweb/tvweb.log | tail -30`.
- [ ] **Step 5: Decide on the pill** — if the pill does not show on webOS 11 (launch refused in the log), report it; the fallback is a toast on `listening` and `done` through `doControl('toast', ...)`, done as its own task.

---

### Task 12: Dashboard section in the Remote tab

**Files:**
- Modify: `server/assets/ui.html` (after `disc-remotekeys`, before `disc-remote-pointer` at `:1712`; add `<script src="ui/voice.js">` with the other ui scripts)
- Create: `server/assets/ui/voice.js`
- Modify: `server/assets/ui/tabs.js:113` (load on the Remote tab)

- [ ] **Step 1: Markup**

```html
<details class="pv-d" id="disc-voice">
  <summary><span data-t="voice.title">Voice assistant</span></summary>
  <div class="pv-sub" data-t="voice.sub">Say "Hey LG" and a command, or with the keyboard open, what to type. Speech goes to the service set here, not to LG.</div>
  <div class="prot-table">
    <div class="prot-row"><div class="prot-main"><div class="prot-title" data-t="voice.on">Voice assistant</div></div>
      <button class="pill" id="voice-enabled" type="button"></button></div>
    <div class="prot-row"><div class="prot-main"><div class="prot-title" data-t="voice.live">Show the words while speaking</div>
      <div class="prot-desc" data-t="voice.live.desc">Sends what was heard every second, so about five requests a command.</div></div>
      <button class="pill" id="voice-live" type="button"></button></div>
  </div>
  <label><span data-t="voice.lang">Language</span> <input id="voice-lang" maxlength="2" size="3"></label>
  <h4 data-t="voice.stt">Speech to text</h4>
  <label><span data-t="voice.url">Address</span> <input id="voice-stt-url" size="40"></label>
  <label><span data-t="voice.model">Model</span> <input id="voice-stt-model" size="30"></label>
  <label><span data-t="voice.key">Key</span> <input id="voice-stt-key" type="password" autocomplete="off"></label>
  <h4 data-t="voice.ai">Commands</h4>
  <label><span data-t="voice.url.same">Address (empty: as above)</span> <input id="voice-ai-url" size="40"></label>
  <label><span data-t="voice.model">Model</span> <input id="voice-ai-model" size="30"></label>
  <label><span data-t="voice.key.same">Key (empty: as above)</span> <input id="voice-ai-key" type="password" autocomplete="off"></label>
  <div><button id="voice-save" type="button" data-t="voice.save">Save</button>
    <input id="voice-test-text" value="Netflix'i aç"> <button id="voice-test" type="button" data-t="voice.test">Test</button>
    <span id="voice-status"></span></div>
</details>
```

- [ ] **Step 2: Script** `server/assets/ui/voice.js`

```js
// The Remote tab's voice assistant section (lib/voice).
let voiceState = null;

function voiceField(id) { return q('#' + id); }

function showVoice(v) {
  voiceState = v;
  const on = voiceField('voice-enabled'), live = voiceField('voice-live');
  on.textContent = v.enabled ? t('common.on', 'On') : t('common.off', 'Off');
  on.classList.toggle('on', v.enabled);
  live.textContent = v.liveText ? t('common.on', 'On') : t('common.off', 'Off');
  live.classList.toggle('on', v.liveText);
  voiceField('voice-lang').value = v.lang;
  voiceField('voice-stt-url').value = v.stt.url;
  voiceField('voice-stt-model').value = v.stt.model;
  voiceField('voice-stt-key').placeholder = v.stt.keySet ? t('voice.keySet', 'Set; type to replace') : '';
  voiceField('voice-ai-url').value = v.ai.url;
  voiceField('voice-ai-model').value = v.ai.model;
  voiceField('voice-ai-key').placeholder = v.ai.keySet ? t('voice.keySet', 'Set; type to replace') : '';
}

async function loadVoice() {
  const r = await fetch(api('/api/voice')).then((x) => x.json()).catch(() => null);
  if (r && r.ok) showVoice(r.voice);
}

async function saveVoice(patch) {
  const status = voiceField('voice-status');
  const body = Object.assign({
    lang: voiceField('voice-lang').value.trim(),
    stt: { url: voiceField('voice-stt-url').value, model: voiceField('voice-stt-model').value },
    ai: { url: voiceField('voice-ai-url').value, model: voiceField('voice-ai-model').value },
  }, patch);
  const sttKey = voiceField('voice-stt-key').value, aiKey = voiceField('voice-ai-key').value;
  if (sttKey) body.stt.key = sttKey;
  if (aiKey) body.ai.key = aiKey;
  const r = await fetch(api('/api/voice'), { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body) }).then((x) => x.json()).catch(() => null);
  if (r && r.ok) {
    voiceField('voice-stt-key').value = '';
    voiceField('voice-ai-key').value = '';
    showVoice(r.voice);
    status.textContent = t('voice.saved', 'Saved');
  } else {
    status.textContent = (r && r.error) || t('voice.saveFailed', 'Could not save');
  }
}

async function testVoice() {
  const status = voiceField('voice-status');
  status.textContent = t('voice.testing', 'Asking…');
  const r = await fetch(api('/api/voice/test'), { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: voiceField('voice-test-text').value }) }).then((x) => x.json()).catch(() => null);
  if (!r || !r.ok) { status.textContent = (r && r.error) || t('voice.testFailed', 'No answer'); return; }
  status.textContent = r.tool ? `${r.tool} ${r.arguments || ''}` : (r.content || '');
}

voiceField('voice-enabled').addEventListener('click', () => saveVoice({ enabled: !(voiceState && voiceState.enabled) }));
voiceField('voice-live').addEventListener('click', () => saveVoice({ liveText: !(voiceState && voiceState.liveText) }));
voiceField('voice-save').addEventListener('click', () => saveVoice({}));
voiceField('voice-test').addEventListener('click', testVoice);
```

Check `q`, `t` and `api` are the helpers other ui scripts use (`server/assets/ui/apps.js:974` uses `api(...)`); use `common.on`/`common.off` only if those keys exist, else add `voice.on.state`/`voice.off.state`.

- [ ] **Step 3: Load on the tab** — in `server/assets/ui/tabs.js:113`: `if (name === 'remote') { loadApps(); loadRemotePointer(); loadVoice(); }`

- [ ] **Step 4: Run the checks**

Run: `python scripts/check-ui-ids.py && python scripts/check-strings.py && node test/run-all.js`
Expected: pass. Add the new keys to `server/assets/i18n/` per docs/STRINGS.md if check-strings asks.

- [ ] **Step 5: Commit**

```bash
git add server/assets/ui.html server/assets/ui/voice.js server/assets/ui/tabs.js server/assets/i18n
git commit -m "feat(voice): settings in the Remote tab"
```

---

### Task 13: Docs

**Files:**
- Modify: `docs/development/TV-RESEARCH.md`, `docs/TV-CHANGES.md`, `docs/dashboard/remote.md`, `docs/development/testing.md` (only if it lists check-es5's pages or the test files)

- [ ] **Step 1: TV-RESEARCH** — add a section "The far-field microphone and Hey LG (C3, webOS 11.2.0)" with the measured facts from the top of this plan: WoV PDM Mic at card 1 device 0 held by `voiceinput_sound`; Kardome preprocessing; the Sensory trigger and its log line, present with LG's consent off and voiceconductor stopped; `startStreaming` and its socket; the 5-channel format and which channels match; `getDevices` output; `getVoiceUiEvents` closing at once; `microphone/getMicrophones` empty.
- [ ] **Step 2: TV-CHANGES** — "Voice assistant (off by default): while on, LG's voiceconductor is stopped, as for Remote keys, and Glasshouse Voice (`com.tvweb.voicebar`) is installed. Speech after "Hey LG" goes to the address set on the Remote tab."
- [ ] **Step 3: dashboard/remote.md** — the section, its settings, the Test button, that keys are not shown back, and the cost note (a command is one or about five requests with live words).
- [ ] **Step 4: Run** `scripts/check-all.sh`; expected all checks pass.
- [ ] **Step 5: Commit**

```bash
git add docs
git commit -m "docs(voice): the microphone findings, what changes on the TV, the settings"
```

---

### Task 14: Push

- [ ] **Step 1:** `git push -u origin voice-assistant` (the user's fork; never main).
- [ ] **Step 2:** No PR upstream: the owner builds this for their own TV.

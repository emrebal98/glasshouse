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
var os = require('os');
var path = require('path');
var net = require('net');
var msg = require('./say').msg;
var logs = require('./logs');
var audio = require('./voice-audio');
var text = require('./voice-text');

// "Hey LG", or the remote's microphone button (an MR23 on a C3, webOS 11.2),
// which reaches no one while LG's assistant is stopped.
var TRIGGER = /voiceinput NL_FARVOICE_TRIGGER .*"pass":"true"|lginput2 NL_BUTTON_CLICK .*"button_type":"KEY_VOICE"/;
var STREAM = { id: 'internal1', subscribe: true };
// Of speech: a first partial sooner had about 50 ms of it, and Whisper made
// one up ("Altyazı M.K.").
var LIVE_EVERY_MS = 1200;
// Audio kept from before speech starts; the rest of the wait, up to 5 s of
// silence, only gives Whisper something to make up words for.
var PREROLL_BYTES = 0.4 * audio.RATE * 2;
var LEVEL_EVERY_MS = 80;
var CONDUCTOR = 'voiceconductor';
// The voice bar's own app (lib/voicebar), never the app "close" means.
var BAR_APP = 'com.tvweb.voicebar';
var LIVE_TV = 'com.webos.app.livetv';

var config, lunaFn, Subscription, connectFn, api, doControlFn, keyboardVisibleFn, foregroundAppFn;
var soundFn, duckAfterMs, channelsFn, appsFn, inputsFn, switchableFn, openBarFn, switchedFn, writeSettingsFn, onPollFn, tmpDir, messagesPath, pollMs, micStartMs, sessionMaxMs, detectorOpts;
/** @type {typeof import('./services') | null} */
var servicesModule = null;
var availableFn, conductorKeptOffFn;
var listeners = [];
var following = false, poll = null, cursor = null;
var session = null;
var seq = 0;

/*
 * opts.tmpDir holds the recordings and the request bodies, so it is made
 * readable by the server alone (tvweb passes /var/lib/tvweb/voice).
 * opts.micStartMs is how long voiceinput has to hand over its socket, and
 * then how long the socket may go without sending audio.
 * opts.sessionMaxMs bounds a whole session, from the trigger to its end, so
 * a callback that never comes cannot keep "Hey LG" busy for good.
 * opts.switched(on) hears each change of the settings: the bar's app is
 * installed while this is on (lib/voicebar).
 * opts.switchableInputs() lists the input ids doControl('input') takes;
 * only those are offered to the model.
 * opts.available() says whether the TV has voiceinput (defaults to the
 * check below); where it does not, nothing here starts.
 * opts.conductorKeptOff() says whether Remote keys wants LG's assistant off
 * (the AI button set), so switching voice off leaves it off.
 * opts.onPoll, for tests, is called after each read of the log.
 */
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
  switchableFn = opts.switchableInputs || function () { return null; };
  servicesModule = opts.services || null;
  availableFn = opts.available || hasVoiceinput;
  conductorKeptOffFn = opts.conductorKeptOff || function () { return false; };
  channelsFn = opts.channels || function (cb) { cb(null); };
  soundFn = opts.sound || function () { return null; };
  duckAfterMs = opts.duckAfterMs || DUCK_AFTER_MS;
  openBarFn = opts.openBar || function () {};
  switchedFn = opts.switched || function () {};
  writeSettingsFn = opts.writeSettings || function (patch, cb) { cb(null); };
  onPollFn = opts.onPoll || function () {};
  tmpDir = opts.tmpDir || path.join(os.tmpdir(), 'tvweb-voice');
  messagesPath = opts.messagesPath || logs.MESSAGES_LOG;
  pollMs = opts.pollMs || 200;
  micStartMs = opts.micStartMs || 3000;
  sessionMaxMs = opts.sessionMaxMs || 30000;
  detectorOpts = opts.detector || {};
  if (typeof api.init === 'function') api.init({ tmpDir: tmpDir });
}

// voiceinput's files, or its service file: checked once, as neither comes or
// goes while the server runs.
var VOICEINPUT_PATHS = ['/usr/share/voiceinput', '/usr/share/luna-service2/services.d/com.webos.service.voiceinput.service'];
var voiceinputFound = null;
function hasVoiceinput() {
  if (voiceinputFound === null) voiceinputFound = VOICEINPUT_PATHS.some(function (p) { return fs.existsSync(p); });
  return voiceinputFound;
}

// 0700: the recordings are the owner's voice. Made when voice is switched on
// or a request first needs it, not at every start.
function privateDir() {
  try {
    if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, 448);
    else fs.chmodSync(tmpDir, 448);
  } catch (e) {
    console.log('voice: ' + tmpDir + ': ' + e.code);
  }
}

function settings() { return (config && config.voice) || {}; }
function available() { return !!availableFn(); }
// Switched on, on a TV that has voiceinput.
function enabled() { return !!settings().enabled && available(); }

// ---- events, for the bar and the dashboard

function emit(e) {
  e.at = Date.now();
  // A copy: a listener that unsubscribes itself would shift the next one past the loop.
  var current = listeners.slice();
  for (var i = 0; i < current.length; i++) {
    try { current[i](e); } catch (err) { console.log('voice: listener: ' + err.message); }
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
    /*
     * From the end: a trigger logged before switching on is not one. ino as a
     * String, as logs.readLines compares it, or the first read would take the
     * file for another one and read it whole, old triggers and all.
     */
    try { var st = fs.statSync(messagesPath); cursor = { end: st.size, ino: String(st.ino) }; } catch (e) { cursor = { end: 0, ino: null }; }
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
  if (r) {
    cursor = { end: r.end, ino: r.ino };
    if (r.text && TRIGGER.test(r.text)) triggered();
  }
  onPollFn();
}

function start() {
  follow(enabled());
  if (!enabled()) return;
  privateDir();
  conductor(true);
}

// Settings changed: follow the log and keep LG's assistant stopped while on.
function apply() {
  follow(enabled());
  if (enabled()) privateDir();
  conductor(enabled());
  if (!enabled()) cancel();
  switchedFn(enabled());
}

/*
 * LG's assistant is stopped while this is on, and started again when it goes
 * off only if this stopped it: Remote keys stops it too for the AI button,
 * and the owner may have it off. voice.stoppedConductor records that this
 * did, across restarts. With the AI button set in Remote keys, which wants it
 * off too, going off leaves it off and hands it over: the flag is cleared.
 */
function conductor(on) {
  var svc = servicesModule;
  if (!svc) return;
  var mine = !!settings().stoppedConductor;
  if (on) {
    // Already off: someone else's doing unless the flag says it was this.
    if (svc.isDisabled(CONDUCTOR) || !svc.available(CONDUCTOR)) return;
    svc.switchHidden(CONDUCTOR, true, function (r) {
      if (!r || !r.ok) return conductorLog(r);
      // Switched off while this was in flight: the off path saw no flag to act on.
      if (!enabled()) return svc.switchHidden(CONDUCTOR, false, conductorLog);
      markConductor(true);
    });
  } else if (mine && conductorKeptOffFn()) {
    markConductor(false);
  } else if (mine) {
    svc.switchHidden(CONDUCTOR, false, function (r) {
      // The flag stays until LG's assistant is really back, so a later try still owns it.
      if (!r || r.ok === false) return conductorLog(r);
      // Voice came back on while this was in flight: the on path owns the flag now.
      if (enabled()) return;
      markConductor(false);
    });
  }
}

/*
 * An uninstall: LG's assistant started again if this stopped it, whatever
 * Remote keys wants, as its own restore runs too. cb(ok).
 */
function restoreConductor(cb) {
  if (!settings().stoppedConductor || !servicesModule) return cb(true);
  servicesModule.switchHidden(CONDUCTOR, false, function (r) {
    if (!r || r.ok === false) { conductorLog(r); return cb(false); }
    markConductor(false);
    cb(true);
  });
}

function conductorLog(r) {
  if (!r || r.ok === false) console.log('voice: ' + CONDUCTOR + ': ' + logDetail(r && r.error || 'not switched'));
}

function markConductor(on) {
  if (config) {
    config.voice = config.voice || {};
    if (on) config.voice.stoppedConductor = true;
    else delete config.voice.stoppedConductor;
  }
  writeSettingsFn({ voice: { stoppedConductor: on ? true : undefined } }, function (err) {
    if (err) console.log('voice: settings: ' + logDetail(err.message));
  });
}

// ---- a session

// Whether a session's callback comes too late: cancelled, failed or done.
function gone(s) { return s !== session; }

// As routes.js shows them: a chime and a lowered sound unless chosen otherwise.
var SOUNDS = ['off', 'chime', 'click', 'rollover'];
var DUCKS = ['off', 'lower', 'mute'];
function chosen(list, value, fallback) { return list.indexOf(value) !== -1 ? value : fallback; }

/*
 * The TV's sound while listening: lowered to half or muted, after the
 * chime has played (it is about 0.4 s), and set back as listening ends, before
 * the command runs. A level of 4 or less is left as it is, and so is an
 * external output that gives no level.
 */
var DUCK_AFTER_MS = 450;
var DUCK_QUIET = 4;
function duck(s) {
  var mode = chosen(DUCKS, settings().duck, 'lower'), now = soundFn() || {};
  if (mode === 'mute' && now.muted === false) {
    s.ducked = { muted: true };
    return doControlFn('mute', true, function () {});
  }
  if (mode === 'lower' && now.muted !== true && typeof now.volume === 'number' && now.volume > DUCK_QUIET) {
    s.ducked = { volume: now.volume };
    doControlFn('volume', Math.round(now.volume / 2), function () {});
  }
}
function unduck(s) {
  if (s.duckTimer) { clearTimeout(s.duckTimer); s.duckTimer = null; }
  var was = s.ducked;
  s.ducked = null;
  if (!was) return;
  if (was.muted) doControlFn('mute', false, function () {});
  else doControlFn('volume', was.volume, function () {});
}

function triggered() {
  if (!enabled() || session) return;
  var dictation = !!keyboardVisibleFn();
  var s = session = { dictation: dictation, chunks: [], split: audio.splitter(), detector: audio.detector(detectorOpts),
    lastLevel: 0, spokenMs: 0, liveAtMs: 0, livePending: false, ended: false, sub: null, socket: null, connected: false,
    watchdog: null, quiet: null, deadline: null, duckTimer: null, ducked: null };
  s.deadline = setTimeout(function () {
    s.deadline = null;
    if (!gone(s)) fail(s, 'timeout');
  }, sessionMaxMs);
  var sound = chosen(SOUNDS, settings().sound, 'chime');
  // The bar plays the chime: it is launched now, before its event stream is up.
  if (!dictation) {
    try { openBarFn(sound); } catch (e) { return fail(s, 'mic', e.message); }
  }
  emit({ state: 'listening', dictation: dictation, sound: sound });
  s.duckTimer = setTimeout(function () {
    s.duckTimer = null;
    if (!gone(s) && !s.ended) duck(s);
  }, duckAfterMs);
  s.watchdog = setTimeout(function () {
    s.watchdog = null;
    if (!gone(s) && !s.ended && !s.connected) fail(s, 'mic', 'no microphone socket');
  }, micStartMs);
  try {
    s.sub = new Subscription('com.webos.service.voiceinput/startStreaming', STREAM, null, {
      message: function (m) {
        if (gone(s) || s.ended) return;
        if (!m || m.returnValue === false) return fail(s, 'mic', m && m.errorText);
        // One socket a session: a second path is ignored.
        if (typeof m.socketPath === 'string' && !s.socket) listen(s, m.socketPath);
      },
      error: function (e) {
        if (!gone(s) && !s.ended) fail(s, 'mic', e && e.message);
      }
    });
    s.sub.start();
  } catch (e) {
    fail(s, 'mic', e.message);
  }
}

function listen(s, socketPath) {
  try { s.socket = connectFn(socketPath); } catch (e) { return fail(s, 'mic', e.message); }
  s.socket.on('connect', function () {
    s.connected = true;
    if (s.watchdog) { clearTimeout(s.watchdog); s.watchdog = null; }
    if (!gone(s) && !s.ended) expectAudio(s);
  });
  s.socket.on('data', function (d) {
    if (gone(s) || s.ended) return;
    expectAudio(s);
    heard(s, d);
  });
  s.socket.on('error', function (e) { if (!gone(s) && !s.ended) fail(s, 'mic', e.message); });
  // voiceinput closing the stream ends the command as if silence had.
  function closed() {
    if (gone(s) || s.ended) return;
    if (s.detector.speaking()) finish(s, 'closed');
    else fail(s, 'nospeech');
  }
  s.socket.on('end', closed);
  s.socket.on('close', closed);
}

// A socket that stays open with nothing on it is a microphone that stalled.
function expectAudio(s) {
  if (s.quiet) clearTimeout(s.quiet);
  s.quiet = setTimeout(function () {
    s.quiet = null;
    if (!gone(s) && !s.ended) fail(s, 'mic', 'no audio');
  }, micStartMs);
}

function heard(s, d) {
  var mono = s.split(d);
  if (!mono.length) return;
  s.chunks.push(mono);
  var lvl = audio.level(mono);
  var ms = mono.length / 2 / audio.RATE * 1000;
  var e = s.detector.feed(lvl, ms);
  var now = Date.now();
  if (now - s.lastLevel >= LEVEL_EVERY_MS) { s.lastLevel = now; emit({ state: 'level', level: Math.round(lvl) }); }
  if (e && e.type === 'speech') { preroll(s); emit({ state: 'speech' }); }
  if (e && e.type === 'end') return finish(s, e.reason);
  if (!s.detector.speaking()) return;
  s.spokenMs += ms;
  if (settings().liveText && !s.livePending && s.spokenMs - s.liveAtMs >= LIVE_EVERY_MS) live(s);
}

// Drops what came before speech started, but for PREROLL_BYTES.
function preroll(s) {
  var kept = 0, i = s.chunks.length;
  while (i > 0 && kept < PREROLL_BYTES) kept += s.chunks[--i].length;
  s.chunks = s.chunks.slice(i);
}

// Each write its own file, so a partial never writes the one the final reads.
function writeWav(s, cb) {
  privateDir();
  var file = path.join(tmpDir, 'tvweb-voice-' + process.pid + '-' + (++seq) + '-' + Date.now() + '.wav');
  fs.writeFile(file, audio.wav(s.chunks), { flag: 'wx', mode: 384 }, function (err) {
    if (err) { fs.unlink(file, function () {}); return cb(err); }
    cb(null, file);
  });
}

function transcribeWav(s, file, cb) {
  api.transcribe(sttSettings(), file, function (err, said) {
    fs.unlink(file, function () {});
    cb(err, said);
  });
}

// What was heard so far, while still listening.
function live(s) {
  s.livePending = true;
  s.liveAtMs = s.spokenMs;
  writeWav(s, function (err, file) {
    if (err) { s.livePending = false; return; }
    if (gone(s) || s.ended) { s.livePending = false; return fs.unlink(file, function () {}); }
    transcribeWav(s, file, function (err2, said) {
      s.livePending = false;
      if (gone(s) || s.ended || err2) return;
      var words = text.clean(said);
      if (!text.invented(words)) emit({ state: 'partial', text: words });
    });
  });
}

function stopStream(s) {
  if (s.watchdog) { clearTimeout(s.watchdog); s.watchdog = null; }
  if (s.quiet) { clearTimeout(s.quiet); s.quiet = null; }
  if (s.sub) { s.sub.stop(); s.sub = null; }
  if (s.socket) { try { s.socket.destroy(); } catch (e) {} s.socket = null; }
  lunaFn('com.webos.service.voiceinput/stopStreaming', { id: STREAM.id }, function () {});
}

function endStream(s) {
  if (s.ended) return;
  s.ended = true;
  stopStream(s);
  unduck(s);
}

function finish(s, reason) {
  endStream(s);
  if (reason === 'nospeech') return fail(s, 'nospeech');
  emit({ state: 'sending' });
  writeWav(s, function (err, file) {
    if (err) return fail(s, 'mic', err.message);
    if (gone(s)) return fs.unlink(file, function () {});
    transcribeWav(s, file, function (err2, said) {
      if (gone(s)) return;
      if (err2) return fail(s, 'network', err2.message);
      var words = text.clean(said);
      if (text.invented(words)) return fail(s, 'nospeech');
      if (s.dictation) return run(s, words, { action: 'sendText', value: words });
      decide(s, words);
    });
  });
}

/*
 * What a command is read against: the apps, inputs and channels it may name,
 * and what is on screen, with Live TV's channel read as it is asked.
 */
function context(words, cb) {
  foregroundAppFn(function (fg) {
    var ctx = { apps: appsFn(), inputs: inputsFn(), switchableInputs: switchableFn(),
      foregroundApp: fg && fg !== BAR_APP ? fg : null, words: words, lang: settings().lang || 'en', channels: null };
    channelsFn(function (list) {
      ctx.channels = list && list.length ? list : null;
      if (ctx.foregroundApp !== LIVE_TV) return ready(null);
      lunaFn('com.webos.service.apiadapter/tv/getCurrentChannel', {}, function (r) {
        var id = r && r.returnValue !== false && typeof r.channelId === 'string' ? r.channelId : null;
        var hit = null;
        (ctx.channels || []).forEach(function (c) { if (c.id === id) hit = c; });
        ready(hit || (r && typeof r.channelNumber === 'string' ? { number: r.channelNumber, name: String(r.channelName || '') } : null));
      });
    });
    function ready(channel) {
      ctx.messages = [{ role: 'system', content: text.prompt(ctx.lang, text.screen(ctx.foregroundApp, ctx.apps, channel, ctx.inputs)) },
        { role: 'user', content: words }];
      ctx.tools = text.tools(ctx.apps, ctx.inputs, ctx.switchableInputs, ctx.channels);
      cb(ctx);
    }
  });
}

function decide(s, words) {
  context(words, function (ctx) {
    if (gone(s)) return;
    api.chat(aiSettings(), ctx.messages, ctx.tools, function (err, m) {
      if (gone(s)) return;
      if (err) return fail(s, 'network', err.message);
      var call = m && m.tool_calls && m.tool_calls[0];
      var c = call ? text.toControl(call, ctx) : (m ? text.say(m.content) : null);
      // What was heard and chosen, so a misheard command can be told from a misread one.
      console.log('voice: heard "' + words.replace(/[\x00-\x1f]+/g, ' ').slice(0, 120) + '" -> ' +
        (call && call['function'] ? call['function'].name + ' ' + String(call['function'].arguments || '').slice(0, 80) : 'no tool'));
      if (!c) return fail(s, 'unknown');
      if (c.say) return done(s, words, c.say);
      run(s, words, c);
    });
  });
}

function run(s, words, c) {
  // Tuning is not a control: openChannel tunes, and brings Live TV to the front.
  // YouTube opens a search with launch=voice&vq=, as LG's voice search has it.
  var act = c.action === 'openChannel' ? function (cb) {
    lunaFn('com.webos.service.apiadapter/tv/openChannel', { channelId: c.value }, answered(cb));
  } : c.action === 'youtubeSearch' ? function (cb) {
    lunaFn('com.webos.applicationManager/launch', { id: 'youtube.leanback.v4',
      params: { contentTarget: 'https://www.youtube.com/tv?launch=voice&vq=' + encodeURIComponent(c.value) } }, answered(cb));
  } : function (cb) { doControlFn(c.action, c.value, cb); };
  function answered(cb) { return function (r) { cb({ ok: !!(r && r.returnValue), error: r && r.errorText }); }; }
  act(function (r) {
    if (gone(s)) return;
    if (!r || r.ok === false) return fail(s, 'control', r && r.error);
    done(s, words, null, c);
  });
}

function done(s, words, answer, c) {
  emit({ state: 'done', text: words, answer: answer || null, action: c ? c.action : null, value: c ? c.value : null,
    name: c ? nameOf(c) : null });
  endSession(s);
}

// What the bar names after "Opening" or "Switching to": the app's or input's title.
function nameOf(c) {
  if (c.action === 'openChannel') return c.name || null;
  if (c.action === 'youtubeSearch') return c.value;
  var i, apps = appsFn() || [], inputs = inputsFn() || {};
  if (c.action === 'launch_app') {
    for (i = 0; i < apps.length; i++) if (apps[i] && apps[i].id === c.value) return apps[i].title || null;
  }
  if (c.action === 'input' && Object.prototype.hasOwnProperty.call(inputs, c.value) && typeof inputs[c.value] === 'string') {
    return inputs[c.value];
  }
  return null;
}

function endSession(s) {
  if (s.deadline) { clearTimeout(s.deadline); s.deadline = null; }
  if (session === s) session = null;
}

/*
 * An error's text for the log: curl's and the service's messages can carry
 * the endpoint, a header or a key, so those are cut out, and it is capped.
 */
function logDetail(detail) {
  return String(detail)
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, '[url]')
    .replace(/\b(?:bearer|basic)\s+\S+/gi, '[secret]')
    .replace(/(^|\n)\s*[A-Za-z][A-Za-z0-9-]*:[^\n]*/g, '$1[header]')
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '[secret]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function fail(s, reason, detail) {
  if (gone(s)) return;
  endStream(s);
  var clean = detail ? logDetail(detail) : '';
  console.log('voice: ' + reason + (clean ? ': ' + clean : ''));
  emit({ state: 'error', reason: reason, message: errorText(reason) });
  endSession(s);
}

function errorText(reason) {
  switch (reason) {
    case 'nospeech': return msg('srv.voice.nospeech', 'Did not hear anything');
    case 'network': return msg('srv.voice.network', 'Could not reach the voice service');
    case 'unknown': return msg('srv.voice.unknown', 'Did not understand');
    case 'control': return msg('srv.voice.control', 'The TV did not do it');
    case 'timeout': return msg('srv.voice.timeout', 'Took too long');
  }
  return msg('srv.voice.mic', 'The microphone did not start');
}

// Back on the bar, or switching off.
function cancel() {
  var s = session;
  if (!s) return;
  endStream(s);
  endSession(s);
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
  privateDir();
  context(words, function (ctx) {
    api.chat(aiSettings(), ctx.messages, ctx.tools, function (err, m) {
      // The browser gets the error as the log does: curl's and the service's text can carry keys.
      if (err) return cb({ ok: false, error: logDetail(err.message) });
      var call = m && m.tool_calls && m.tool_calls[0];
      var fn = call && call['function'];
      cb({ ok: true, tool: fn && typeof fn.name === 'string' ? fn.name : null,
        arguments: fn && fn.arguments !== undefined ? fn.arguments : null,
        content: m && m.content || null });
    });
  });
}

module.exports = {
  init: init,
  start: start,
  apply: apply,
  watch: watch,
  cancel: cancel,
  test: test,
  available: available,
  enabled: enabled,
  restoreConductor: restoreConductor,
  isFollowingLog: function () { return following; },
  busy: function () { return !!session; },
  logDetail: logDetail
};

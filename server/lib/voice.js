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
var appsFn, inputsFn, openBarFn, tmpDir, messagesPath, pollMs, detectorOpts;
/** @type {typeof import('./services') | null} */
var servicesModule = null;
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
  servicesModule = opts.services || null;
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

'use strict';
var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var EventEmitter = require('events').EventEmitter;
var allocBuffer = require('../server/lib/util').allocBuffer;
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
  var buf = allocBuffer(256 * audio.FRAME);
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

'use strict';
var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var EventEmitter = require('events').EventEmitter;
var allocBuffer = require('../server/lib/util').allocBuffer;
var audio = require('../server/lib/voice-audio');
var voice = require('../server/lib/voice');

var dir = path.join(os.tmpdir(), 'tvweb-voice-test-' + process.pid);
var wavDir = path.join(dir, 'private');
try { fs.mkdirSync(dir); } catch (e) {}
var LOG = path.join(dir, 'messages');
var TRIGGER = '2026-12-09T22:03:41Z [1.0] user.info trigger_thinq [] voiceinput NL_FARVOICE_TRIGGER ' +
  '{"power_state":"active","type":"HiLG","pass":"true","text":"hiLG"}\n';
// A trigger logged before the server started is not one.
fs.writeFileSync(LOG, 'old line\n' + TRIGGER + TRIGGER);

process.on('exit', function () {
  [wavDir, dir].forEach(function (d) {
    try { fs.readdirSync(d).forEach(function (f) { try { fs.unlinkSync(path.join(d, f)); } catch (e) {} }); } catch (e) {}
    try { fs.rmdirSync(d); } catch (e) {}
  });
});

var config = { allowControl: true, voice: { enabled: true, liveText: false, lang: 'tr',
  stt: { url: 'https://x/v1', model: 'w', key: 'k' }, ai: { url: 'https://x/v1', model: 'm', key: 'k' } } };
var socket = null, connects = 0, lunaCalls = [], controls = [], events = [], keyboardOpen = false, barLaunches = 0;
var chats = 0, transcribed = [], holdTranscribe = null;
// How the fake voiceinput answers startStreaming.
var subMode = 'normal';

function Sub(uri, payload, appId, handlers) {
  if (subMode === 'throw') throw new Error('no luna');
  this.handlers = handlers;
}
Sub.prototype.start = function () {
  var h = this.handlers;
  setImmediate(function () {
    if (subMode === 'error') return h.error(new Error('ls-hubd went away'));
    if (subMode === 'silent') return h.message({ returnValue: true, subscribed: true });
    h.message({ returnValue: true, subscribed: true, socketPath: '/fake.soc' });
    if (subMode === 'twice') h.message({ returnValue: true, socketPath: '/other.soc' });
  });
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

var conductor = { available: true, disabled: false, switches: [] };
var patches = [];
var pollWaiters = [];

var heard = 'Hey LG, kendini kapat.', chatCall = { 'function': { name: 'powerOff', arguments: '{}' } };
function options(messagesPath) {
  return {
    config: config,
    messagesPath: messagesPath,
    pollMs: 10,
    micStartMs: 50,
    tmpDir: wavDir,
    onPoll: function () { var w = pollWaiters; pollWaiters = []; w.forEach(function (fn) { fn(); }); },
    luna: function (uri, params, cb) { lunaCalls.push(uri); setImmediate(function () { cb({ returnValue: true }); }); },
    subscription: Sub,
    connect: function () {
      connects++;
      var sock = socket = new EventEmitter();
      sock.destroy = function () {};
      setImmediate(function () { sock.emit('connect'); });
      return sock;
    },
    api: {
      transcribe: function (s, file, cb) {
        assert.ok(fs.existsSync(file));
        transcribed.push(file);
        if (holdTranscribe) return holdTranscribe(cb);
        setImmediate(function () { cb(null, heard); });
      },
      chat: function (s, messages, tools, cb) { chats++; setImmediate(function () { cb(null, { tool_calls: [chatCall] }); }); }
    },
    doControl: function (action, value, cb) { controls.push([action, value]); setImmediate(function () { cb({ ok: true }); }); },
    keyboardVisible: function () { return keyboardOpen; },
    foregroundApp: function (cb) { cb('com.webos.app.livetv'); },
    apps: function () { return [{ id: 'netflix', title: 'Netflix' }]; },
    inputs: function () { return { hdmi1: 'HDMI 1' }; },
    services: {
      available: function () { return conductor.available; },
      isDisabled: function () { return conductor.disabled; },
      switchHidden: function (id, off, cb) {
        assert.strictEqual(id, 'voiceconductor');
        conductor.switches.push(off);
        conductor.disabled = off;
        setImmediate(function () { cb({ ok: true }); });
      }
    },
    writeSettings: function (patch, cb) { patches.push(JSON.parse(JSON.stringify(patch))); cb(null); },
    openBar: function () { barLaunches++; }
  };
}
voice.init(options(LOG));
voice.watch(function (e) { events.push(e); });

// Level events come every 80 ms; the tests follow the other states.
function steps() { return events.filter(function (e) { return e.state !== 'level'; }); }
function states() { return steps().map(function (e) { return e.state; }); }
function when(test, fn) { (function poll() { if (test()) fn(); else setTimeout(poll, 5); })(); }
function afterPoll(fn) { pollWaiters.push(fn); }
function wavsLeft() { return fs.readdirSync(wavDir).filter(function (f) { return /\.wav$/.test(f); }); }
function reset() { events = []; controls = []; socket = null; connects = 0; chats = 0; transcribed = []; subMode = 'normal'; }
function last() { return steps()[steps().length - 1]; }

// The log poll is unref'd, so this also keeps the test alive while it waits on one.
setTimeout(function () { throw new Error('test-voice.js timed out in: ' + JSON.stringify(states())); }, 3000);

var tests = [];
function next() {
  var t = tests.shift();
  if (!t) {
    console.log('ALL test-voice.js assertions passed!');
    process.exit(0);
  }
  reset();
  t();
}

// Switched on at start: LG's assistant is stopped, and that this did so is kept.
voice.start();
assert.deepEqual(conductor.switches, [true]);
tests.push(function () {
  when(function () { return patches.length; }, function () {
    assert.deepEqual(patches, [{ voice: { stoppedConductor: true } }]);
    assert.strictEqual(config.voice.stoppedConductor, true);
    // The private directory exists, and the old triggers in the log started nothing.
    assert.ok(fs.statSync(wavDir).isDirectory());
    afterPoll(function () {
      assert.deepEqual(events, []);
      assert.strictEqual(connects, 0);
      next();
    });
  });
});

// A command: trigger, speech, silence, power off, and no recording left.
tests.push(function () {
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(400, 70); speak(600, 800); speak(900, 70);
    when(function () { return states().indexOf('done') !== -1; }, function () {
      assert.deepEqual(controls, [['powerOff', null]]);
      assert.deepEqual(states(), ['listening', 'speech', 'sending', 'done']);
      assert.strictEqual(steps()[3].text, 'kendini kapat.');
      assert.strictEqual(barLaunches, 1);
      assert.ok(lunaCalls.indexOf('com.webos.service.voiceinput/stopStreaming') !== -1);
      when(function () { return !wavsLeft().length; }, next);
    });
  });
});

// Live text: the partial and the final each read their own recording.
tests.push(function () {
  config.voice.liveText = true;
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(600, 800);
    when(function () { return transcribed.length === 1; }, function () {
      speak(900, 70);
      when(function () { return states().indexOf('done') !== -1; }, liveDone);
    });
    function liveDone() {
      config.voice.liveText = false;
      assert.strictEqual(transcribed.length, 2);
      assert.notStrictEqual(transcribed[0], transcribed[1]);
      when(function () { return !wavsLeft().length; }, next);
    }
  });
});

// Nothing said: "nospeech", nothing sent.
tests.push(function () {
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(5100, 70);
    when(function () { return states().indexOf('error') !== -1; }, function () {
      assert.strictEqual(last().reason, 'nospeech');
      assert.deepEqual(controls, []);
      next();
    });
  });
});

// Keyboard open: dictation, typed as said, no bar, no model.
tests.push(function () {
  keyboardOpen = true; barLaunches = 0;
  heard = 'Hey LG merhaba dünya';
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(600, 800); speak(900, 70);
    when(function () { return states().indexOf('done') !== -1; }, function () {
      assert.deepEqual(controls, [['sendText', 'merhaba dünya']]);
      assert.strictEqual(barLaunches, 0);
      keyboardOpen = false;
      heard = 'Hey LG, kendini kapat.';
      next();
    });
  });
});

// voiceinput closing the socket after speech sends what was said.
tests.push(function () {
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(600, 800);
    socket.emit('end');
    socket.emit('close');
    when(function () { return states().indexOf('done') !== -1; }, function () {
      assert.deepEqual(states(), ['listening', 'speech', 'sending', 'done']);
      assert.deepEqual(controls, [['powerOff', null]]);
      next();
    });
  });
});

// ... and before any speech, is nothing heard.
tests.push(function () {
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(200, 70);
    socket.emit('close');
    when(function () { return states().indexOf('error') !== -1; }, function () {
      assert.strictEqual(last().reason, 'nospeech');
      assert.deepEqual(transcribed, []);
      next();
    });
  });
});

// A second socket path for the same session is ignored.
tests.push(function () {
  subMode = 'twice';
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(600, 800); speak(900, 70);
    when(function () { return states().indexOf('done') !== -1; }, function () {
      assert.strictEqual(connects, 1);
      next();
    });
  });
});

// The subscription failing before any socket ends the session as "mic".
tests.push(function () {
  subMode = 'error';
  var logged = [], log = console.log;
  console.log = function (line) { logged.push(line); };
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return states().indexOf('error') !== -1; }, function () {
    console.log = log;
    // From the error itself, not the watchdog after it.
    assert.deepEqual(logged, ['voice: mic: ls-hubd went away']);
    assert.strictEqual(last().reason, 'mic');
    assert.strictEqual(connects, 0);
    assert.ok(!voice.busy());
    next();
  });
});

// No socket within micStartMs: "mic", not a session left listening.
tests.push(function () {
  subMode = 'silent';
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return states().indexOf('error') !== -1; }, function () {
    assert.strictEqual(last().reason, 'mic');
    assert.ok(!voice.busy());
    next();
  });
});

// A Subscription that throws.
tests.push(function () {
  subMode = 'throw';
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return states().indexOf('error') !== -1; }, function () {
    assert.strictEqual(last().reason, 'mic');
    assert.ok(!voice.busy());
    next();
  });
});

// Cancelled while the recording is out: the answer is dropped, nothing runs.
tests.push(function () {
  var release = null;
  holdTranscribe = function (cb) { release = cb; };
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(600, 800); speak(900, 70);
    when(function () { return release; }, function () {
      holdTranscribe = null;
      voice.cancel();
      release(null, heard);
      setImmediate(function () {
        assert.deepEqual(states(), ['listening', 'speech', 'sending', 'cancelled']);
        assert.strictEqual(chats, 0);
        assert.deepEqual(controls, []);
        when(function () { return !wavsLeft().length; }, next);
      });
    });
  });
});

// Cancelled while the recording is written: it is never sent.
tests.push(function () {
  var stop = voice.watch(function (e) { if (e.state === 'sending') voice.cancel(); });
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(600, 800); speak(900, 70);
    stop();
    assert.deepEqual(states(), ['listening', 'speech', 'sending', 'cancelled']);
    // The write has nothing to signal when it is dropped; 50 ms is ample for it.
    setTimeout(function () {
      assert.deepEqual(transcribed, []);
      assert.deepEqual(wavsLeft(), []);
      next();
    }, 50);
  });
});

// The log's details reach the console without addresses, headers or keys.
tests.push(function () {
  var d = voice.logDetail('curl 6: Could not resolve host https://api.groq.com/openai/v1?key=abc\n' +
    'Authorization: Bearer gsk_0123456789abcdefghijklmnop');
  assert.ok(d.indexOf('groq') === -1 && d.indexOf('gsk_') === -1 && d.indexOf('Bearer') === -1, d);
  assert.ok(d.length <= 80);
  assert.strictEqual(voice.logDetail('HTTP 401: Invalid API Key'), 'HTTP 401: Invalid API Key');
  next();
});

// Off: LG's assistant back on, since this stopped it, and no trigger read.
tests.push(function () {
  config.voice.enabled = false;
  voice.apply();
  assert.ok(!voice.isFollowingLog());
  assert.deepEqual(conductor.switches, [true, false]);
  when(function () { return patches.length === 2; }, function () {
    assert.strictEqual(patches[1].voice.stoppedConductor, undefined);
    assert.strictEqual(config.voice.stoppedConductor, undefined);
    next();
  });
});

// Off already (Remote keys' AI button): on and off again leave it off.
tests.push(function () {
  conductor.disabled = true;
  conductor.switches = [];
  config.voice.enabled = true;
  voice.apply();
  config.voice.enabled = false;
  voice.apply();
  assert.deepEqual(conductor.switches, []);
  assert.strictEqual(conductor.disabled, true);
  assert.strictEqual(patches.length, 2);
  next();
});

// start() with the feature off does not touch it, flag or not.
tests.push(function () {
  conductor.disabled = false;
  config.voice.stoppedConductor = true;
  voice.start();
  assert.deepEqual(conductor.switches, []);
  delete config.voice.stoppedConductor;
  next();
});

// No log file yet: polling goes on, and a trigger in it once made is heard.
tests.push(function () {
  var missing = path.join(dir, 'messages-later');
  voice.init(options(missing));
  config.voice.enabled = true;
  conductor.disabled = true;
  voice.start();
  afterPoll(function () {
    afterPoll(function () {
      assert.deepEqual(events, []);
      fs.writeFileSync(missing, TRIGGER);
      when(function () { return states().indexOf('listening') !== -1; }, function () {
        voice.cancel();
        next();
      });
    });
  });
});

next();

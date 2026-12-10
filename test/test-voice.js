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
// The remote's microphone button, as an MR23 logs it on a C3 (webOS 11.2).
var MIC_KEY = '2026-12-10T15:43:04.383051Z [51059.348547620] user.info lginput2 [] lginput2 NL_BUTTON_CLICK ' +
  '{"remote_type":"LGE MR23","button_type":"KEY_VOICE"}\n';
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
var tvSound = null, barSounds = [];
var lunaParams = [], lastChat = null, channelList = null, lunaAnswers = {};
var socket = null, connects = 0, lunaCalls = [], controls = [], events = [], keyboardOpen = false, barLaunches = 0;
var chats = 0, transcribed = [], sizes = [], holdTranscribe = null, chatError = null, chatContent;
// Set to make a step throw or never answer.
var switches = [];
var barThrows = false, connectThrows = false, holdForeground = false, holdControl = false;
// How the fake voiceinput answers startStreaming.
var subMode = 'normal';
// luna.js puts luna:// in front of every uri itself: one given with it never reaches the bus.
var subUris = [], lunaPrefixed = [];
function noScheme(uri) {
  if (/^luna:\/\//.test(uri)) { lunaPrefixed.push(uri); throw new Error('luna:// given to luna: ' + uri); }
}
process.on('exit', function (code) {
  if (!code && lunaPrefixed.length) { console.error('luna:// uris: ' + lunaPrefixed.join(', ')); process.exitCode = 1; }
});

function Sub(uri, payload, appId, handlers) {
  noScheme(uri);
  subUris.push(uri);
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

// hold collects the next switch's callback; error makes it fail; answered counts the replies.
var conductor = { available: true, disabled: false, switches: [], hold: null, error: null, answered: 0 };
var patches = [];
var pollWaiters = [];

var voiceinputThere = true, foreground = 'com.webos.app.livetv', keptOff = false;
var heard = 'Hey LG, kendini kapat.', chatCall = { 'function': { name: 'powerOff', arguments: '{}' } };
function options(messagesPath, extra) {
  var o = {
    config: config,
    messagesPath: messagesPath,
    pollMs: 5,
    micStartMs: 50,
    tmpDir: wavDir,
    onPoll: function () { var w = pollWaiters; pollWaiters = []; w.forEach(function (fn) { fn(); }); },
    luna: function (uri, params, cb) {
      noScheme(uri);
      lunaCalls.push(uri);
      lunaParams.push(params);
      setImmediate(function () { cb(lunaAnswers[uri] || { returnValue: true }); });
    },
    channels: function (cb) { setImmediate(function () { cb(channelList); }); },
    subscription: Sub,
    connect: function () {
      if (connectThrows) throw new Error('EACCES');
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
        sizes.push(fs.statSync(file).size);
        if (holdTranscribe) return holdTranscribe(cb);
        setImmediate(function () { cb(null, heard); });
      },
      chat: function (s, messages, tools, cb) {
        chats++;
        lastChat = { messages: messages, tools: tools.map(function (t) { return t['function'].name; }) };
        setImmediate(function () { if (chatError) cb(chatError); else if (chatContent !== undefined) cb(null, { content: chatContent }); else cb(null, { tool_calls: [chatCall] }); });
      }
    },
    doControl: function (action, value, cb) {
      controls.push([action, value]);
      if (!holdControl) setImmediate(function () { cb({ ok: true }); });
    },
    keyboardVisible: function () { return keyboardOpen; },
    foregroundApp: function (cb) { if (!holdForeground) cb(foreground); },
    available: function () { return voiceinputThere; },
    conductorKeptOff: function () { return keptOff; },
    apps: function () { return [{ id: 'netflix', title: 'Netflix' }, { id: 'youtube.leanback.v4', title: 'YouTube' }]; },
    inputs: function () { return { hdmi1: 'HDMI 1' }; },
    services: {
      available: function () { return conductor.available; },
      isDisabled: function () { return conductor.disabled; },
      switchHidden: function (id, off, cb) {
        assert.strictEqual(id, 'voiceconductor');
        conductor.switches.push(off);
        if (conductor.hold) return conductor.hold.push(cb);
        var error = conductor.error;
        if (!error) conductor.disabled = off;
        setImmediate(function () {
          cb(error ? { ok: false, error: error } : { ok: true });
          conductor.answered++;
        });
      }
    },
    writeSettings: function (patch, cb) { patches.push(JSON.parse(JSON.stringify(patch))); cb(null); },
    openBar: function (sound) { if (barThrows) throw new Error('no app manager'); barLaunches++; barSounds.push(sound); },
    switched: function (on) { switches.push(on); },
    sound: function () { return tvSound; },
    duckAfterMs: 1
  };
  for (var k in extra || {}) o[k] = extra[k];
  return o;
}
function quietLog(fn) {
  var logged = [], log = console.log;
  console.log = function (line) { logged.push(line); };
  return function () { console.log = log; return logged; };
}
voice.init(options(LOG));
// Made when voice first needs it, not at every start.
assert.ok(!fs.existsSync(wavDir), 'init alone makes no directory');
voice.watch(function (e) { events.push(e); });

// Level events come every 80 ms; the tests follow the other states.
function steps() { return events.filter(function (e) { return e.state !== 'level'; }); }
function states() { return steps().map(function (e) { return e.state; }); }
function when(test, fn) { (function poll() { if (test()) fn(); else setImmediate(poll); })(); }
function afterPoll(fn) { pollWaiters.push(fn); }
function wavsLeft() { return fs.readdirSync(wavDir).filter(function (f) { return /\.wav$/.test(f); }); }
function reset() { events = []; controls = []; socket = null; connects = 0; chats = 0; transcribed = []; sizes = []; subMode = 'normal'; }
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
      assert.deepEqual(subUris, ['com.webos.service.voiceinput/startStreaming']);
      assert.deepEqual(controls, [['powerOff', null]]);
      assert.deepEqual(states(), ['listening', 'speech', 'sending', 'done']);
      assert.strictEqual(steps()[3].text, 'kendini kapat.');
      assert.strictEqual(steps()[3].name, null);
      assert.strictEqual(barLaunches, 1);
      assert.ok(lunaCalls.indexOf('com.webos.service.voiceinput/stopStreaming') !== -1);
      when(function () { return !wavsLeft().length; }, next);
    });
  });
});

// While listening the TV's sound is lowered to half, and set back before
// the command runs, so "volume 20" is not undone. The chime is named to the bar.
tests.push(function () {
  tvSound = { volume: 40, muted: false };
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket && controls.length === 1; }, function () {
    assert.deepEqual(controls, [['volume', 20]]);
    assert.strictEqual(events[0].state, 'listening');
    assert.strictEqual(events[0].sound, 'chime');
    assert.strictEqual(barSounds[barSounds.length - 1], 'chime');
    speak(400, 70); speak(600, 800); speak(900, 70);
    when(function () { return states().indexOf('done') !== -1; }, function () {
      assert.deepEqual(controls, [['volume', 20], ['volume', 40], ['powerOff', null]]);
      // Muting: only a sound that was on, and unmuted again; a quiet TV is left alone.
      config.voice.duck = 'mute';
      config.voice.sound = 'off';
      reset();
      when(function () { return !voice.busy(); }, function () {
        fs.appendFileSync(LOG, TRIGGER);
        when(function () { return socket && controls.length === 1; }, function () {
          assert.deepEqual(controls, [['mute', true]]);
          assert.strictEqual(events[0].sound, 'off');
          voice.cancel();
          assert.deepEqual(controls, [['mute', true], ['mute', false]]);
          tvSound = { volume: 3, muted: false };
          config.voice.duck = 'lower';
          reset();
          fs.appendFileSync(LOG, TRIGGER);
          when(function () { return socket; }, function () {
            setTimeout(function () {
              voice.cancel();
              assert.deepEqual(controls, [], 'volume 3 is quiet enough');
              tvSound = { volume: 40, muted: true };
              config.voice.duck = 'mute';
              reset();
              fs.appendFileSync(LOG, TRIGGER);
              when(function () { return socket; }, function () {
                setTimeout(function () {
                  voice.cancel();
                  assert.deepEqual(controls, [], 'already muted');
                  tvSound = null;
                  delete config.voice.duck;
                  delete config.voice.sound;
                  reset();
                  when(function () { return !wavsLeft().length; }, next);
                }, 20);
              });
            }, 20);
          });
        });
      });
    });
  });
});

// The microphone button starts a session as "Hey LG" does; other buttons do not.
tests.push(function () {
  fs.appendFileSync(LOG, MIC_KEY.replace('KEY_VOICE', 'KEY_OK'));
  setTimeout(function () {
    assert.ok(!voice.busy(), 'another button');
    fs.appendFileSync(LOG, MIC_KEY);
    when(function () { return socket; }, function () {
      speak(400, 70); speak(600, 800); speak(900, 70);
      when(function () { return states().indexOf('done') !== -1; }, function () {
        assert.deepEqual(controls, [['powerOff', null]]);
        when(function () { return !wavsLeft().length; }, next);
      });
    });
  }, 30);
});

// YouTube's search, opened with the words as LG's own voice search does.
tests.push(function () {
  chatCall = { 'function': { name: 'youtubeSearch', arguments: '{"query":"kedi videoları"}' } };
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(400, 70); speak(600, 800); speak(900, 70);
    when(function () { return states().indexOf('done') !== -1; }, function () {
      var at = lunaCalls.lastIndexOf('com.webos.applicationManager/launch');
      assert.ok(at !== -1, lunaCalls.join());
      assert.deepEqual(lunaParams[at], { id: 'youtube.leanback.v4',
        params: { contentTarget: 'https://www.youtube.com/tv?launch=voice&vq=kedi%20videolar%C4%B1' } });
      assert.strictEqual(steps()[3].action, 'youtubeSearch');
      assert.strictEqual(steps()[3].name, 'kedi videoları');
      chatCall = { 'function': { name: 'powerOff', arguments: '{}' } };
      when(function () { return !wavsLeft().length; }, next);
    });
  });
});

// Live TV in front: its channel is in the prompt, and a channel asked for is tuned.
tests.push(function () {
  channelList = [{ id: 'c1', number: '1', name: 'TRT 1' }, { id: 'c5', number: '5', name: 'Kanal D' }];
  lunaAnswers['com.webos.service.apiadapter/tv/getCurrentChannel'] = { returnValue: true, channelId: 'c1' };
  foreground = 'com.webos.app.livetv';
  chatCall = { 'function': { name: 'channel', arguments: '{"channel":"Kanal D"}' } };
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(400, 70); speak(600, 800); speak(900, 70);
    when(function () { return states().indexOf('done') !== -1; }, function () {
      assert.ok(/On screen now: Live TV, channel 1 TRT 1\./.test(lastChat.messages[0].content), lastChat.messages[0].content);
      assert.ok(lastChat.tools.indexOf('channel') !== -1 && lastChat.tools.indexOf('channelStep') !== -1);
      var at = lunaCalls.indexOf('com.webos.service.apiadapter/tv/openChannel');
      assert.ok(at !== -1, lunaCalls.join());
      assert.deepEqual(lunaParams[at], { channelId: 'c5' });
      assert.deepEqual(controls, []);
      assert.strictEqual(steps()[3].action, 'openChannel');
      assert.strictEqual(steps()[3].name, 'Kanal D');
      // Elsewhere: no channel read, and the screen named; no channels, no channel tools.
      channelList = null;
      foreground = 'netflix';
      chatCall = { 'function': { name: 'powerOff', arguments: '{}' } };
      reset();
      lunaCalls = []; lunaParams = [];
      when(function () { return !voice.busy(); }, function () {
        fs.appendFileSync(LOG, TRIGGER);
        when(function () { return socket; }, function () {
          speak(400, 70); speak(600, 800); speak(900, 70);
          when(function () { return states().indexOf('done') !== -1; }, function () {
            assert.ok(/On screen now: the app Netflix\./.test(lastChat.messages[0].content), lastChat.messages[0].content);
            assert.strictEqual(lastChat.tools.indexOf('channel'), -1);
            assert.strictEqual(lunaCalls.indexOf('com.webos.service.apiadapter/tv/getCurrentChannel'), -1);
            foreground = 'com.webos.app.livetv';
            delete lunaAnswers['com.webos.service.apiadapter/tv/getCurrentChannel'];
            when(function () { return !wavsLeft().length; }, next);
          });
        });
      });
    });
  });
});

// An app opened: the done event names it for the bar.
tests.push(function () {
  chatCall = { 'function': { name: 'launchApp', arguments: '{"appId":"netflix"}' } };
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(400, 70); speak(600, 800); speak(900, 70);
    when(function () { return states().indexOf('done') !== -1; }, function () {
      chatCall = { 'function': { name: 'powerOff', arguments: '{}' } };
      assert.deepEqual(controls, [['launch_app', 'netflix']]);
      assert.strictEqual(last().name, 'Netflix');
      when(function () { return !wavsLeft().length; }, next);
    });
  });
});

// "Close" with the voice bar reported in front: the bar is never what gets closed.
tests.push(function () {
  chatCall = { 'function': { name: 'closeApp', arguments: '{}' } };
  foreground = 'com.tvweb.voicebar';
  var restore = quietLog();
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(600, 800); speak(900, 70);
    when(function () { return states().indexOf('error') !== -1 || states().indexOf('done') !== -1; }, function () {
      restore();
      chatCall = { 'function': { name: 'powerOff', arguments: '{}' } };
      foreground = 'com.webos.app.livetv';
      assert.ok(!controls.some(function (c) { return c[0] === 'closeApp'; }), JSON.stringify(controls));
      assert.ok(lunaCalls.every(function (u) { return u !== 'com.webos.applicationManager/closeByAppId'; }));
      when(function () { return !wavsLeft().length; }, next);
    });
  });
});

// Live text: none before 1.2 s of speech; then the partial and the final each
// read their own recording, with the silence before speech cut to 0.4 s.
// A made-up partial is not shown.
tests.push(function () {
  config.voice.liveText = true;
  heard = 'Altyazı M.K.';
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(3000, 70);
    speak(1100, 800);
    setImmediate(function () {
      assert.strictEqual(transcribed.length, 0, 'no partial before 1.2 s of speech');
      speak(200, 800);
      when(function () { return transcribed.length === 1; }, function () {
        assert.ok(sizes[0] < 44 + (400 + 1300 + 50) * 32, 'the silence before speech is cut: ' + sizes[0]);
        setImmediate(function () {
          heard = 'Hey LG, kendini kapat.';
          speak(900, 70);
          when(function () { return states().indexOf('done') !== -1; }, liveDone);
        });
      });
    });
    function liveDone() {
      config.voice.liveText = false;
      assert.strictEqual(transcribed.length, 2);
      assert.notStrictEqual(transcribed[0], transcribed[1]);
      assert.strictEqual(states().indexOf('partial'), -1, JSON.stringify(states()));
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
  // The dropped recording is unlinked with nothing else to signal it, so the unlink is watched.
  var unlink = fs.unlink;
  fs.unlink = function (file, cb) {
    unlink.call(fs, file, function (err) {
      if (cb) cb(err);
      if (/\.wav$/.test(file)) {
        fs.unlink = unlink;
        assert.deepEqual(transcribed, []);
        assert.deepEqual(wavsLeft(), []);
        next();
      }
    });
  };
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(600, 800); speak(900, 70);
    stop();
    assert.deepEqual(states(), ['listening', 'speech', 'sending', 'cancelled']);
  });
});

// A socket that connects and then sends nothing is a stalled microphone.
tests.push(function () {
  voice.init(options(LOG, { micStartMs: 20 }));
  var restore = quietLog();
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return states().indexOf('error') !== -1; }, function () {
    voice.init(options(LOG));
    assert.deepEqual(restore(), ['voice: mic: no audio']);
    assert.strictEqual(last().reason, 'mic');
    assert.strictEqual(connects, 1);
    assert.ok(!voice.busy());
    next();
  });
});

// ... and so is one that stops sending after some audio.
tests.push(function () {
  voice.init(options(LOG, { micStartMs: 20 }));
  var restore = quietLog();
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return socket; }, function () {
    speak(300, 800);
    when(function () { return states().indexOf('error') !== -1; }, function () {
      voice.init(options(LOG));
      assert.deepEqual(restore(), ['voice: mic: no audio']);
      assert.deepEqual(states(), ['listening', 'speech', 'error']);
      assert.ok(!voice.busy());
      next();
    });
  });
});

// The bar failing to open ends the session rather than leaving it busy.
tests.push(function () {
  var restore = quietLog();
  barThrows = true;
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return states().indexOf('error') !== -1; }, function () {
    barThrows = false;
    assert.deepEqual(restore(), ['voice: mic: no app manager']);
    assert.deepEqual(states(), ['error']);
    assert.strictEqual(last().reason, 'mic');
    assert.ok(!voice.busy());
    next();
  });
});

// So does connecting to the socket throwing.
tests.push(function () {
  var restore = quietLog();
  connectThrows = true;
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return states().indexOf('error') !== -1; }, function () {
    connectThrows = false;
    assert.deepEqual(restore(), ['voice: mic: EACCES']);
    assert.strictEqual(last().reason, 'mic');
    assert.ok(!voice.busy());
    next();
  });
});

// A step whose callback never comes is ended by the session's deadline.
[['foreground app', function (on) { holdForeground = on; }],
 ['control', function (on) { holdControl = on; }]].forEach(function (c) {
  tests.push(function () {
    voice.init(options(LOG, { sessionMaxMs: 40 }));
    c[1](true);
    var restore = quietLog();
    fs.appendFileSync(LOG, TRIGGER);
    when(function () { return socket; }, function () {
      speak(600, 800); speak(900, 70);
      when(function () { return states().indexOf('error') !== -1; }, function () {
        c[1](false);
        voice.init(options(LOG));
        assert.deepEqual(restore().filter(function (l) { return !/^voice: heard /.test(l); }), ['voice: timeout'], c[0]);
        assert.deepEqual(states(), ['listening', 'speech', 'sending', 'error'], c[0]);
        assert.strictEqual(last().reason, 'timeout');
        assert.ok(last().message);
        assert.ok(!voice.busy());
        next();
      });
    });
  });
});

// A listener that unsubscribes itself does not make the next one miss the event.
tests.push(function () {
  var got = [];
  var stopFirst = voice.watch(function () { stopFirst(); });
  var stopSecond = voice.watch(function (e) { got.push(e.state); });
  fs.appendFileSync(LOG, TRIGGER);
  when(function () { return got.length; }, function () {
    assert.deepEqual(got, ['listening']);
    voice.cancel();
    stopSecond();
    next();
  });
});

// A plain reply is bounded like the say tool: trimmed, 200 characters, and blank is not understood.
[['  ' + new Array(300).join('a') + '  ', 'done', new Array(201).join('a')],
 ['   ', 'error', null]].forEach(function (c) {
  tests.push(function () {
    chatContent = c[0];
    var seen = [];
    var stop = voice.watch(function (e) { seen.push(e); });
    var restore = quietLog();
    fs.appendFileSync(LOG, TRIGGER);
    when(function () { return socket; }, function () {
      speak(600, 800); speak(900, 70);
      when(function () { return seen.some(function (e) { return e.state === c[1]; }); }, function () {
        restore();
        stop();
        chatContent = undefined;
        var e = seen[seen.length - 1];
        if (c[1] === 'done') assert.strictEqual(e.answer, c[2]);
        else assert.strictEqual(e.reason, 'unknown');
        next();
      });
    });
  });
});

// Test: a tool call without its function is no tool, and errors reach the browser cleaned.
tests.push(function () {
  chatCall = { id: 'call_1' };
  voice.test('kapat', function (r) {
    assert.deepEqual(r, { ok: true, tool: null, arguments: null, content: null });
    chatCall = { 'function': { arguments: '{}' } };
    voice.test('kapat', function (r2) {
      assert.strictEqual(r2.tool, null);
      assert.strictEqual(r2.arguments, '{}');
      chatError = new Error('curl: (22) https://api.example.com/v1?key=sk_0123456789abcdefghijklmnop 401');
      voice.test('kapat', function (r3) {
        chatError = null;
        chatCall = { 'function': { name: 'powerOff', arguments: '{}' } };
        assert.strictEqual(r3.ok, false);
        assert.ok(r3.error.indexOf('example') === -1 && r3.error.indexOf('sk_') === -1, r3.error);
        next();
      });
    });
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
  assert.deepEqual(switches, [false], 'the bar hears it');
  when(function () { return patches.length === 2; }, function () {
    assert.strictEqual(patches[1].voice.stoppedConductor, undefined);
    assert.strictEqual(config.voice.stoppedConductor, undefined);
    next();
  });
});

// Off with Remote keys' AI button set: LG's assistant stays off, and the flag goes, as it is not this one's now.
tests.push(function () {
  config.voice.enabled = true;
  config.voice.stoppedConductor = true;
  conductor.disabled = true;
  conductor.switches = [];
  keptOff = true;
  var before = patches.length;
  config.voice.enabled = false;
  voice.apply();
  keptOff = false;
  assert.deepEqual(conductor.switches, []);
  assert.strictEqual(conductor.disabled, true);
  assert.strictEqual(config.voice.stoppedConductor, undefined);
  assert.strictEqual(patches.length, before + 1);
  assert.strictEqual(patches[before].voice.stoppedConductor, undefined);
  conductor.disabled = false;
  next();
});

// An uninstall starts LG's assistant again where this stopped it, and only then.
tests.push(function () {
  conductor.switches = [];
  voice.restoreConductor(function (ok) {
    assert.strictEqual(ok, true);
    assert.deepEqual(conductor.switches, [], 'not stopped by this: left alone');
    config.voice.stoppedConductor = true;
    conductor.disabled = true;
    // Whatever Remote keys wants: its own restore runs too.
    keptOff = true;
    voice.restoreConductor(function (ok2) {
      keptOff = false;
      assert.strictEqual(ok2, true);
      assert.deepEqual(conductor.switches, [false]);
      assert.strictEqual(conductor.disabled, false);
      assert.strictEqual(config.voice.stoppedConductor, undefined);
      conductor.answered = 0;
      next();
    });
  });
});

// Off already (Remote keys' AI button): on and off again leave it off.
tests.push(function () {
  conductor.disabled = true;
  conductor.switches = [];
  var before = patches.length;
  config.voice.enabled = true;
  voice.apply();
  config.voice.enabled = false;
  voice.apply();
  assert.deepEqual(conductor.switches, []);
  assert.strictEqual(conductor.disabled, true);
  assert.strictEqual(patches.length, before);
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

// Switched off while stopping LG's assistant: the stop is undone and not recorded.
tests.push(function () {
  conductor.disabled = false;
  conductor.switches = [];
  conductor.hold = [];
  var before = patches.length;
  config.voice.enabled = true;
  voice.apply();
  config.voice.enabled = false;
  voice.apply();
  assert.deepEqual(conductor.switches, [true]);
  var held = conductor.hold;
  conductor.hold = null;
  conductor.disabled = true;
  held[0]({ ok: true });
  assert.deepEqual(conductor.switches, [true, false]);
  when(function () { return conductor.answered && !conductor.disabled; }, function () {
    assert.strictEqual(patches.length, before);
    assert.strictEqual(config.voice.stoppedConductor, undefined);
    conductor.answered = 0;
    next();
  });
});

// Starting LG's assistant again failing keeps the flag, so a later try still does it.
tests.push(function () {
  config.voice.enabled = false;
  config.voice.stoppedConductor = true;
  conductor.disabled = true;
  conductor.switches = [];
  conductor.error = 'refused by https://tv.local/x';
  var before = patches.length;
  var restore = quietLog();
  voice.apply();
  when(function () { return conductor.answered; }, function () {
    var logged = restore();
    assert.deepEqual(logged, ['voice: voiceconductor: refused by [url]']);
    assert.strictEqual(config.voice.stoppedConductor, true);
    assert.strictEqual(patches.length, before);
    conductor.error = null;
    conductor.answered = 0;
    voice.apply();
    when(function () { return conductor.answered; }, function () {
      assert.deepEqual(conductor.switches, [false, false]);
      assert.strictEqual(conductor.disabled, false);
      assert.strictEqual(config.voice.stoppedConductor, undefined);
      assert.strictEqual(patches.length, before + 1);
      conductor.answered = 0;
      next();
    });
  });
});

// Off and on again while stopping LG's assistant is in flight: the late off reply keeps the flag.
tests.push(function () {
  config.voice.enabled = true;
  config.voice.stoppedConductor = true;
  conductor.disabled = true;
  conductor.switches = [];
  conductor.hold = [];
  var before = patches.length;
  var held = conductor.hold;
  // The real switch updates the disabled list at once, before its reply.
  config.voice.enabled = false;
  voice.apply();
  conductor.disabled = false;
  config.voice.enabled = true;
  voice.apply();
  conductor.disabled = true;
  assert.deepEqual(conductor.switches, [false, true]);
  conductor.hold = null;
  held[0]({ ok: true });
  held[1]({ ok: true });
  assert.strictEqual(config.voice.stoppedConductor, true, 'the flag survives the stale reply');
  assert.ok(patches.slice(before).every(function (p) { return p.voice.stoppedConductor === true; }));
  config.voice.enabled = false;
  config.voice.stoppedConductor = true;
  conductor.disabled = true;
  conductor.switches = [];
  voice.apply();
  when(function () { return conductor.answered; }, function () {
    assert.deepEqual(conductor.switches, [false], 'off still restores it');
    conductor.answered = 0;
    next();
  });
});

// A TV without voiceinput: switched on in the settings, nothing follows the log or stops LG's assistant.
tests.push(function () {
  voiceinputThere = false;
  config.voice.enabled = true;
  conductor.disabled = false;
  conductor.switches = [];
  switches = [];
  voice.start();
  voice.apply();
  assert.ok(!voice.available());
  assert.ok(!voice.isFollowingLog());
  assert.deepEqual(conductor.switches, []);
  assert.deepEqual(switches, [false], 'the bar is not wanted');
  config.voice.enabled = false;
  voiceinputThere = true;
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

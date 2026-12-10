/*
 * test/test-voicebar.js - the voice bar's app (lib/voicebar): installed when
 * the voice assistant is switched on and kept preloaded, launched with its
 * words on "Hey LG" (installed first where it was not), preloaded again once
 * closed, and left on the TV, not preloaded, when switched off. A busy
 * installer is waited out.
 */
var assert = require('assert');
var voicebar = require('../server/lib/voicebar');
var waitFor = require('./wait-for').waitFor;

console.log('Running test-voicebar.js ...');

var wanted = false, installOk = true, installerBusy = false, refreshAnswer = null, preloadOk = true;
var appCalls = [], launches = [], preloads = 0, preloadAnswers = 0, closes = [];
// luna.js puts luna:// in front itself: a uri given with it never reaches the bus.
function noScheme(uri) { if (/^luna:\/\//.test(uri)) throw new Error('luna:// given to luna: ' + uri); }
function FakeSub(uri) { noScheme(uri); this.handlers = {}; }
FakeSub.prototype.start = function () { sub = this; };
var sub = null;

voicebar.init({
  luna: function (uri, params, cb) {
    noScheme(uri);
    var ok = true;
    if (uri === 'com.webos.applicationManager/closeByAppId') closes.push(params.id);
    if (uri === 'com.webos.applicationManager/launch' && params.preload === 'full') { preloads++; ok = preloadOk; }
    else if (uri === 'com.webos.applicationManager/launch') launches.push(params);
    setImmediate(function () {
      cb({ returnValue: ok });
      if (params.preload === 'full') preloadAnswers++;
    });
  },
  app: function (action, cb) {
    appCalls.push(action);
    var busy = installerBusy;
    setImmediate(function () {
      if (busy) return cb({ ok: false, busy: true, error: 'an install is in progress' });
      if (action === 'refresh') return cb(refreshAnswer);
      cb({ ok: action === 'install' ? installOk : true });
    });
  },
  wanted: function () { return wanted; },
  locale: function () { return 'en_GB'; },
  Subscription: FakeSub,
  delaysMs: 5,
  retryMs: 20
});

var steps = [
  // Off at the start: the installer is not asked.
  function (next) {
    voicebar.start(function () {
      assert.deepEqual(appCalls, []);
      console.log('  \u2713 off at the start, the app is left alone');
      next();
    });
  },
  // The installer busy while it is not known whether the app is there: launched anyway.
  function (next) {
    wanted = true;
    installerBusy = true;
    voicebar.open();
    waitFor(function () { return launches.length === 1; }, function () {
      assert.deepEqual(appCalls, ['install']);
      installerBusy = false;
      appCalls.length = 0;
      console.log('  \u2713 "Hey LG" with a busy installer launches an app that may be there');
      next();
    }, 'the launch with a busy installer', 2000);
  },
  // "Hey LG" before the app is on the TV: installed, then launched with its words.
  function (next) {
    voicebar.open();
    waitFor(function () { return launches.length === 2; }, function () {
      assert.deepEqual(appCalls, ['install']);
      var l = launches[1];
      assert.strictEqual(l.id, voicebar.APP);
      assert.strictEqual(typeof l.params.voice, 'number');
      assert.strictEqual(l.params.words.listening, 'Listening\u2026');
      assert.strictEqual(l.params.words.opening, 'Opening {name}');
      assert.strictEqual(l.params.words.nospeech, 'Did not hear anything');
      console.log('  \u2713 "Hey LG" installs the app where it was not, then opens it with its words');
      next();
    }, 'the launch after install', 2000);
  },
  // Not running: preloaded; closed after it ran: preloaded again.
  function (next) {
    sub.handlers.message({ running: [] });
    waitFor(function () { return preloads === 1; }, function () {
      sub.handlers.message({ running: [{ id: voicebar.APP }] });
      sub.handlers.message({ running: [] });
      waitFor(function () { return preloads === 2; }, function () {
        console.log('  \u2713 kept preloaded, and preloaded again once closed');
        next();
      }, 'a second preload', 2000);
    }, 'a preload', 2000);
  },
  // Installed: the next "Hey LG" launches without the installer.
  function (next) {
    voicebar.open();
    waitFor(function () { return launches.length === 3; }, function () {
      assert.deepEqual(appCalls, ['install']);
      console.log('  \u2713 once installed, "Hey LG" only launches it');
      next();
    }, 'the third launch', 2000);
  },
  // Switched off: a preloaded copy is closed, the app stays, and is not preloaded until switched on.
  function (next) {
    sub.handlers.message({ running: [{ id: voicebar.APP }] });
    wanted = false;
    voicebar.switched(false);
    assert.deepEqual(closes, [voicebar.APP], 'the resident copy is closed');
    var before = preloads;
    voicebar.poke();
    sub.handlers.message({ running: [{ id: voicebar.APP }] });
    sub.handlers.message({ running: [] });
    setTimeout(function () {
      assert.strictEqual(preloads, before, 'no preload while off');
      assert.deepEqual(appCalls, ['install'], 'the app is not removed');
      assert.deepEqual(closes, [voicebar.APP], 'closed only while running');
      console.log('  \u2713 switched off, the running copy is closed, the app is kept and not preloaded');
      next();
    }, 30);
  },
  // Switched on again: preloaded, with no install.
  function (next) {
    wanted = true;
    var before = preloads;
    voicebar.switched(true);
    waitFor(function () { return preloads > before; }, function () {
      assert.deepEqual(appCalls, ['install']);
      console.log('  \u2713 switched on, the installed app is preloaded');
      next();
    }, 'the preload after switching on', 2000);
  },
  // Preloads refused: the TV switching on tries again each time, past the failure limit.
  function (next) {
    preloadOk = false;
    var attempts = 0;
    (function poke() {
      if (attempts === 7) {
        preloadOk = true;
        console.log('  \u2713 the TV switching on resets the preload failure count');
        return next();
      }
      var before = preloadAnswers;
      voicebar.poke();
      // Waits for the answer, which the failure count follows.
      waitFor(function () { return preloadAnswers > before; }, function () { attempts++; poke(); },
        'preload attempt ' + (attempts + 1), 2000);
    })();
  },
  // The refresh refused because the installer is busy: not taken for a missing app, tried again.
  function (next) {
    appCalls.length = 0;
    installerBusy = true;
    voicebar.start();
    waitFor(function () { return appCalls.length >= 2; }, function () {
      var before = launches.length;
      voicebar.open();
      waitFor(function () { return launches.length === before + 1; }, function () {
        assert.ok(appCalls.every(function (a) { return a === 'refresh'; }), 'launched without installing: still known to be there');
        installerBusy = false;
        refreshAnswer = { ok: true };
        var preloadsBefore = preloads;
        waitFor(function () { return preloads > preloadsBefore; }, function () {
          console.log('  \u2713 a busy installer at the start is waited out, then the app is preloaded');
          next();
        }, 'the preload after the wait', 2000);
      }, 'the launch', 2000);
    }, 'the start tried again', 2000);
  },
  // An app known missing, a busy installer at "Hey LG": installed once it is free.
  function (next) {
    appCalls.length = 0;
    refreshAnswer = { ok: false, error: 'no' };
    voicebar.start(function () {
      refreshAnswer = { ok: true, installed: false };
      installerBusy = true;
      var before = launches.length, preloadsBefore = preloads;
      voicebar.open();
      waitFor(function () { return appCalls.indexOf('install') !== -1; }, function () {
        installerBusy = false;
        // The new subscription answers with nothing running once installed.
        waitFor(function () { return appCalls.filter(function (a) { return a === 'install'; }).length >= 2 && sub; }, function () {
          sub.handlers.message({ running: [] });
        }, 'the install once the installer was free', 2000);
        waitFor(function () { return preloads > preloadsBefore; }, function () {
          assert.strictEqual(launches.length, before, 'not launched while the app was not there');
          assert.ok(appCalls.filter(function (a) { return a === 'install'; }).length >= 2, 'installed once the installer was free');
          console.log('  \u2713 a missing app is installed once a busy installer is free');
          next();
        }, 'the install after the wait', 2000);
      }, 'the busy install', 2000);
    });
  },
  // A refused install: no launch.
  function (next) {
    installOk = false;
    refreshAnswer = { ok: true, installed: false };
    appCalls.length = 0;
    var before = launches.length;
    voicebar.start(function () {
      voicebar.open();
      waitFor(function () { return appCalls.length === 3; }, function () {
        setTimeout(function () {
          assert.deepEqual(appCalls.slice(0, 3), ['refresh', 'install', 'install']);
          assert.strictEqual(launches.length, before, 'no launch without the app');
          console.log('  \u2713 an app that could not be installed is not launched');
          next();
        }, 20);
      }, 'the refused install', 2000);
    });
  }
];

(function run(i) {
  if (i >= steps.length) {
    console.log('ALL test-voicebar.js assertions passed!');
    process.exit(0);
  }
  steps[i](function () { run(i + 1); });
})(0);

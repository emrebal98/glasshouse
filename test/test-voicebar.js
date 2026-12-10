/*
 * test/test-voicebar.js - the voice bar's app (lib/voicebar): installed when
 * the voice assistant is switched on and kept preloaded, launched with its
 * words on "Hey LG" (installed first where it was not), preloaded again once
 * closed, and removed when switched off.
 */
var assert = require('assert');
var voicebar = require('../server/lib/voicebar');
var waitFor = require('./wait-for').waitFor;

console.log('Running test-voicebar.js ...');

var wanted = false, installOk = true, refreshAnswer = null;
var appCalls = [], launches = [], preloads = 0;
function FakeSub() { this.handlers = {}; }
FakeSub.prototype.start = function () { sub = this; };
var sub = null;

voicebar.init({
  luna: function (uri, params, cb) {
    if (uri === 'com.webos.applicationManager/launch' && params.preload === 'full') preloads++;
    else if (uri === 'com.webos.applicationManager/launch') launches.push(params);
    setImmediate(function () { cb({ returnValue: true }); });
  },
  app: function (action, cb) {
    appCalls.push(action);
    setImmediate(function () {
      if (action === 'refresh') return cb(refreshAnswer);
      cb({ ok: action === 'install' ? installOk : true });
    });
  },
  wanted: function () { return wanted; },
  locale: function () { return 'en_GB'; },
  Subscription: FakeSub,
  delaysMs: 5
});

var steps = [
  // Off at the start: the installer is not asked.
  function (next) {
    voicebar.start(function () {
      assert.deepEqual(appCalls, []);
      console.log('  ✓ off at the start, the app is left alone');
      next();
    });
  },
  // "Hey LG" before the app is on the TV: installed, then launched with its words.
  function (next) {
    wanted = true;
    voicebar.open();
    waitFor(function () { return launches.length === 1; }, function () {
      assert.deepEqual(appCalls, ['install']);
      assert.strictEqual(launches[0].id, voicebar.APP);
      assert.strictEqual(typeof launches[0].params.voice, 'number');
      assert.strictEqual(launches[0].params.words.listening, 'Listening…');
      assert.strictEqual(launches[0].params.words.opening, 'Opening {name}');
      assert.strictEqual(launches[0].params.words.nospeech, 'Did not hear anything');
      console.log('  ✓ "Hey LG" installs the app where it was not, then opens it with its words');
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
        console.log('  ✓ kept preloaded, and preloaded again once closed');
        next();
      }, 'a second preload', 2000);
    }, 'a preload', 2000);
  },
  // Installed: the next "Hey LG" launches without the installer.
  function (next) {
    voicebar.open();
    waitFor(function () { return launches.length === 2; }, function () {
      assert.deepEqual(appCalls, ['install']);
      console.log('  ✓ once installed, "Hey LG" only launches it');
      next();
    }, 'the second launch', 2000);
  },
  // Switched off: removed, and not preloaded or installed again until switched on.
  function (next) {
    wanted = false;
    voicebar.switched(false);
    waitFor(function () { return appCalls.length === 2; }, function () {
      assert.deepEqual(appCalls, ['install', 'remove']);
      var before = preloads;
      voicebar.poke();
      sub.handlers.message({ running: [{ id: voicebar.APP }] });
      sub.handlers.message({ running: [] });
      setTimeout(function () {
        assert.strictEqual(preloads, before, 'no preload while off');
        console.log('  ✓ switched off, the app is removed and not preloaded');
        next();
      }, 30);
    }, 'the removal', 2000);
  },
  // Switched on again: installed and preloaded.
  function (next) {
    wanted = true;
    var before = preloads;
    voicebar.switched(true);
    waitFor(function () { return preloads > before; }, function () {
      assert.deepEqual(appCalls, ['install', 'remove', 'install']);
      console.log('  ✓ switched on, the app is installed and preloaded');
      next();
    }, 'the preload after switching on', 2000);
  },
  // A refused install: no launch.
  function (next) {
    wanted = false;
    voicebar.switched(false);
    installOk = false;
    wanted = true;
    var before = launches.length;
    voicebar.open();
    waitFor(function () { return appCalls.length === 5; }, function () {
      setTimeout(function () {
        assert.deepEqual(appCalls.slice(3), ['remove', 'install']);
        assert.strictEqual(launches.length, before, 'no launch without the app');
        console.log('  ✓ an app that could not be installed is not launched');
        next();
      }, 20);
    }, 'the refused install', 2000);
  }
];

(function run(i) {
  if (i >= steps.length) {
    console.log('ALL test-voicebar.js assertions passed!');
    process.exit(0);
  }
  steps[i](function () { run(i + 1); });
})(0);

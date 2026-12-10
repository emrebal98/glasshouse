'use strict';
/*
 * lib/voicebar.js - Glasshouse Voice, the pill at the bottom of the screen
 * that shows what the voice assistant hears and did (assets/voicebar-app/).
 *
 * The app is installed once the voice assistant is on and stays on the TV
 * (removed with Glasshouse, as the other bars are); preloading stops while it
 * is off. It is kept preloaded, as the other bars are (lib/homebar.js),
 * so "Hey LG" shows the pill without the app's start-up: a launch then only
 * relaunches the loaded copy, which reads the event stream itself.
 *
 * Strict ES5: runs on node 0.12.
 */
var luna = require('./luna');
var say = require('./say');
var runningApps = require('./running');

var APP = 'com.tvweb.voicebar';
var AFTER_CLOSE_MS = 1200;
var AFTER_START_MS = 5000;
var MAX_FAILURES = 5;
// While the installer is busy with a package, the app is tried again later.
var RETRY_MS = 30000;
var afterCloseMs = AFTER_CLOSE_MS, afterStartMs = AFTER_START_MS, retryMs = RETRY_MS;

var lunaFn = null;
var appFn = function (action, cb) { cb({ ok: false }); };
var wantedFn = function () { return false; };
var onFn = function () { return true; };
var localeFn = function () { return ''; };
var Subscription = luna.Subscription;
// null until the installer has been asked, then whether the app is on the TV.
var installed = null;
var installing = [];
var sub = null, running = null, timer = null, retryTimer = null, failures = 0;

function schedule(ms) {
  clearTimeout(timer);
  timer = setTimeout(ensure, ms);
  if (timer.unref) timer.unref();
}

function ensure() {
  timer = null;
  if (failures >= MAX_FAILURES || running !== false || installed !== true) return;
  if (!wantedFn() || !onFn()) return;
  lunaFn('com.webos.applicationManager/launch', { id: APP, preload: 'full' }, function (r) {
    if (r && r.returnValue) { failures = 0; return; }
    failures++;
    console.log('voicebar: preload refused: ' + ((r && (r.errorText || r.errorCode)) || 'no answer') +
      (failures >= MAX_FAILURES ? '; not trying again' : ''));
    if (failures < MAX_FAILURES) schedule(2000 * failures * 5);
  });
}

function runningChanged(r) {
  if (!r || !Array.isArray(r.running)) return;
  var now = r.running.some(function (a) { return a && a.id === APP; });
  var was = running;
  running = now;
  if (now) {
    clearTimeout(timer);
    timer = null;
  } else if (was !== false) {
    schedule(afterCloseMs);
  }
}

function watchRunning() {
  if (sub || !lunaFn) return;
  // One subscription shared with the other bars (lib/running.js).
  sub = runningApps.watch(runningChanged, Subscription);
}

// Start again once the installer is free.
function retryLater() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(function () { retryTimer = null; start(); }, retryMs);
  if (retryTimer.unref) retryTimer.unref();
}

// The app put on the TV, once at a time; cb(ok, busy). A refusal because the
// installer is busy says nothing about the app, so installed is left as it was.
function install(cb) {
  installing.push(cb);
  if (installing.length > 1) return;
  appFn('install', function (r) {
    var busy = !!(r && r.busy);
    var ok = !!(r && r.ok);
    if (!busy) installed = ok;
    if (!ok) console.log('voicebar: app not installed: ' + ((r && r.error) || 'no answer'));
    var waiting = installing;
    installing = [];
    waiting.forEach(function (fn) { fn(ok, busy); });
  });
}

/*
 * opts: luna (call), app(action, cb) installing or refreshing its app
 * (tvweb's tvApp; a refusal because the installer is busy carries busy: true),
 * wanted() whether the voice assistant is on, on() whether the TV is,
 * locale() the TV's menu locale, Subscription, delaysMs and retryMs for the
 * tests.
 */
function init(opts) {
  opts = opts || {};
  if (opts.luna) lunaFn = opts.luna;
  if (typeof opts.app === 'function') appFn = opts.app;
  if (typeof opts.wanted === 'function') wantedFn = opts.wanted;
  if (typeof opts.on === 'function') onFn = opts.on;
  if (typeof opts.locale === 'function') localeFn = opts.locale;
  if (opts.Subscription) Subscription = opts.Subscription;
  if (opts.delaysMs) afterCloseMs = afterStartMs = opts.delaysMs;
  if (opts.retryMs) retryMs = opts.retryMs;
}

/*
 * At the server's start, after the other apps' refresh (the installer takes
 * one job at a time): the app brought up to this release, or installed where
 * the voice assistant was switched on before it had one.
 */
function start(cb) {
  cb = cb || function () {};
  if (!wantedFn()) return cb();
  appFn('refresh', function (r) {
    if (r && r.installed === false) {
      return install(function (ok, busy) {
        if (ok) { watchRunning(); schedule(afterStartMs); } else if (busy) retryLater();
        cb();
      });
    }
    if (r && r.busy) { retryLater(); return cb(); }
    installed = !!(r && r.ok);
    if (installed) { watchRunning(); schedule(afterStartMs); }
    cb();
  });
}

// The voice assistant switched on or off (lib/voice's switched). Off stops the
// preloading and closes a preloaded copy, so it does not stay resident; the
// app stays on the TV.
function switched(on) {
  if (on) {
    if (installed === true) return poke();
    return install(function (ok, busy) {
      if (ok) { failures = 0; watchRunning(); schedule(afterStartMs); } else if (busy) retryLater();
    });
  }
  clearTimeout(timer);
  timer = null;
  if (running && lunaFn) lunaFn('com.webos.applicationManager/closeByAppId', { id: APP }, function () {});
}

// The TV switched on: preloaded again.
function poke() {
  if (!wantedFn() || installed !== true) return;
  failures = 0;
  watchRunning();
  schedule(afterStartMs);
}

/*
 * The pill's words in the TV's menu language. Its page is the app's own and
 * loads no translation file, so they come with each launch. The errors share
 * lib/voice.js's keys, as the dashboard shows the same reasons.
 */
function words() {
  var locale = '';
  try { locale = String(localeFn() || ''); } catch (e) {}
  return {
    listening: say.textForLocale('voice.bar.listening', 'Listening…', locale),
    sending: say.textForLocale('voice.bar.sending', 'Thinking…', locale),
    done: say.textForLocale('voice.bar.done', 'Done', locale),
    opening: say.textForLocale('voice.bar.opening', 'Opening {name}', locale),
    switching: say.textForLocale('voice.bar.switching', 'Switching to {name}', locale),
    liveTv: say.textForLocale('voice.bar.liveTv', 'Live TV', locale),
    closing: say.textForLocale('voice.bar.closing', 'Closing the app', locale),
    volume: say.textForLocale('voice.bar.volume', 'Volume {value}', locale),
    volumeUp: say.textForLocale('voice.bar.volumeUp', 'Volume up', locale),
    volumeDown: say.textForLocale('voice.bar.volumeDown', 'Volume down', locale),
    searching: say.textForLocale('voice.bar.searching', 'Searching for {query}', locale),
    channelUp: say.textForLocale('voice.bar.channelUp', 'Next channel', locale),
    channelDown: say.textForLocale('voice.bar.channelDown', 'Previous channel', locale),
    home: say.textForLocale('voice.bar.home', 'Home', locale),
    muted: say.textForLocale('voice.bar.muted', 'Sound off', locale),
    unmuted: say.textForLocale('voice.bar.unmuted', 'Sound on', locale),
    play: say.textForLocale('voice.bar.play', 'Playing', locale),
    pause: say.textForLocale('voice.bar.pause', 'Paused', locale),
    stop: say.textForLocale('voice.bar.stop', 'Stopped', locale),
    fastForward: say.textForLocale('voice.bar.fastForward', 'Fast forward', locale),
    rewind: say.textForLocale('voice.bar.rewind', 'Rewind', locale),
    powerOff: say.textForLocale('voice.bar.powerOff', 'Turning off', locale),
    screenOff: say.textForLocale('voice.bar.screenOff', 'Screen off', locale),
    sleepOff: say.textForLocale('voice.bar.sleepOff', 'Sleep timer off', locale),
    sleep: say.textForLocale('voice.bar.sleep', 'Turning off in {minutes} min', locale),
    nospeech: say.textForLocale('srv.voice.nospeech', 'Did not hear anything', locale),
    network: say.textForLocale('srv.voice.network', 'Could not reach the voice service', locale),
    unknown: say.textForLocale('srv.voice.unknown', 'Did not understand', locale),
    control: say.textForLocale('srv.voice.control', 'The TV did not do it', locale),
    timeout: say.textForLocale('srv.voice.timeout', 'Took too long', locale),
    mic: say.textForLocale('srv.voice.mic', 'The microphone did not start', locale)
  };
}

// "Hey LG": the pill shown, installed first if it was not.
// sound: the chime the bar plays as it opens (lib/voice's choice), or 'off'.
function open(sound) {
  if (!lunaFn) return;
  function launch() {
    lunaFn('com.webos.applicationManager/launch', { id: APP, params: { voice: Date.now(), words: words(), sound: sound || 'off' } }, function (r) {
      if (!r || r.returnValue === false) {
        console.log('voicebar: launch refused: ' + ((r && (r.errorText || r.errorCode)) || 'no answer'));
      }
    });
  }
  if (installed === true) return launch();
  install(function (ok, busy) {
    if (ok) { watchRunning(); launch(); return; }
    if (!busy) return;
    // The installer is busy: an app that may be there is launched anyway, one
    // known to be missing is installed once the installer is free.
    if (installed !== false) launch(); else retryLater();
  });
}

module.exports = { init: init, start: start, switched: switched, poke: poke, open: open, words: words,
  runningChanged: runningChanged, APP: APP };

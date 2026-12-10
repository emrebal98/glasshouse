/**
 * test/test-voice-routes.js - the voice assistant's routes: the settings never
 * hand a key back and a POST without one leaves it, bad values are refused,
 * a save applies, and the event stream is dropped when its client goes.
 *
 * Strict ES5: runs on node 0.12.
 */
var assert = require('assert');
var events = require('events');

var mockEnv = require('./mocks/mock-env');
var env = mockEnv.createMockEnv({ files: {} });
env.install();

var routes = require('../server/lib/routes');

console.log('Running test-voice-routes.js ...');

var CONFIG_FILE = '/var/lib/tvweb/config.json';
env.files[CONFIG_FILE] = JSON.stringify({ voice: { stoppedConductor: true } });
var config = { allowControl: true, token: 'tok', web: { enabled: false },
  voice: { stoppedConductor: true, stt: { key: 'secret-stt' } } };

var applied = 0, cancelled = 0, tested = [], watchers = [];
var voice = {
  apply: function () { applied++; },
  cancel: function () { cancelled++; },
  test: function (words, cb) { tested.push(words); cb({ ok: true, tool: 'volume', arguments: '{}', content: null }); },
  watch: function (fn) {
    watchers.push(fn);
    return function () { watchers.splice(watchers.indexOf(fn), 1); };
  }
};
routes.init({ config: config, configFile: CONFIG_FILE, voice: voice, fromHomebrewChannel: function () { return false; } });

function request(method, url, jsonBody, done) {
  var req = new events.EventEmitter();
  req.url = url;
  req.method = method;
  req.headers = { host: '192.168.1.131:8080', 'content-type': 'application/json' };
  req.connection = { remoteAddress: '192.168.1.50' };
  req.setEncoding = function () {};
  req.destroy = function () {};
  var res = {
    statusCode: null, body: '',
    writeHead: function (code) { res.statusCode = code; },
    setHeader: function () {},
    end: function (chunk) {
      if (chunk) res.body += chunk;
      done(res.statusCode, res.body ? JSON.parse(res.body) : null);
    }
  };
  routes.handleRequest(req, res);
  if (jsonBody !== undefined) req.emit('data', JSON.stringify(jsonBody));
  req.emit('end');
}

var good = { enabled: true, lang: 'tr', liveText: true,
  stt: { url: 'https://stt.example/v1', model: 'whisper-1' }, ai: { model: 'gpt-4o-mini', key: 'secret-ai' } };

function steps(list) {
  (function next() { var fn = list.shift(); if (fn) fn(next); })();
}

steps([
  function (next) {
    request('GET', '/api/voice?k=tok', undefined, function (code, r) {
      assert.strictEqual(code, 200);
      assert.strictEqual(r.voice.stt.keySet, true);
      assert.strictEqual(r.voice.ai.keySet, false);
      assert.ok(JSON.stringify(r).indexOf('secret') === -1, 'no key in the reply');
      assert.ok(JSON.stringify(r).indexOf('stoppedConductor') === -1, 'voice\'s own flag is not shown');
      console.log('  ✓ GET says whether each key is set, never the key');
      next();
    });
  },
  function (next) {
    var bad = [{ enabled: 'yes' }, { lang: 'english' }, { liveText: 1 }, { stt: { url: 'ftp://x' } },
      { stt: { url: 'http://x/' + new Array(300).join('a') } }, { ai: { model: 'a b' } },
      { stt: { key: 'a\nb' } }, { ai: { key: new Array(302).join('k') } }, { stt: 'x' }];
    (function one() {
      var body = bad.shift();
      if (!body) {
        assert.strictEqual(applied, 0);
        assert.strictEqual(config.voice.stt.key, 'secret-stt');
        console.log('  ✓ a bad value is refused and nothing is saved or applied');
        return next();
      }
      request('POST', '/api/voice?k=tok', body, function (code, r) {
        assert.strictEqual(code, 400, JSON.stringify(body));
        assert.strictEqual(r.ok, false);
        one();
      });
    })();
  },
  function (next) {
    request('POST', '/api/voice?k=tok', good, function (code, r) {
      assert.strictEqual(code, 200, JSON.stringify(r));
      assert.strictEqual(applied, 1);
      assert.strictEqual(config.voice.stt.key, 'secret-stt', 'a missing key is unchanged');
      assert.strictEqual(config.voice.ai.key, 'secret-ai');
      assert.strictEqual(config.voice.stoppedConductor, true, 'voice\'s flag survives');
      assert.strictEqual(r.voice.ai.keySet, true);
      assert.strictEqual(r.voice.lang, 'tr');
      assert.ok(JSON.stringify(r).indexOf('secret') === -1);
      var file = JSON.parse(env.files[CONFIG_FILE]);
      assert.strictEqual(file.voice.stoppedConductor, true, 'and in the file');
      assert.strictEqual(file.voice.ai.key, 'secret-ai');
      console.log('  ✓ a save keeps a key not sent and the internal flag, and applies');
      next();
    });
  },
  function (next) {
    request('POST', '/api/voice?k=tok', { stt: { key: '' }, stoppedConductor: false }, function (code, r) {
      assert.strictEqual(code, 200);
      assert.strictEqual(r.voice.stt.keySet, false, 'an empty key clears it');
      assert.strictEqual(config.voice.stoppedConductor, true, 'the page cannot set the flag');
      request('POST', '/api/voice?k=tok', { enabled: true, ai: { model: '' } }, function (code2) {
        assert.strictEqual(code2, 400, 'on needs the addresses and models');
        console.log('  ✓ an empty key clears, the flag is not accepted, and on needs the settings');
        next();
      });
    });
  },
  function (next) {
    request('POST', '/api/voice/test?k=tok', { text: 'volume up' }, function (code, r) {
      assert.strictEqual(code, 200);
      assert.deepEqual(tested, ['volume up']);
      assert.strictEqual(r.tool, 'volume');
      request('POST', '/api/voice/cancel?k=tok', {}, function (code2) {
        assert.strictEqual(code2, 200);
        assert.strictEqual(cancelled, 1);
        console.log('  ✓ test and cancel reach the module');
        next();
      });
    });
  },
  function (next) {
    config.allowControl = false;
    request('POST', '/api/voice?k=tok', good, function (code) {
      assert.strictEqual(code, 403);
      config.allowControl = true;
      console.log('  ✓ with control off the settings are refused');
      next();
    });
  },
  function (next) {
    var req = new events.EventEmitter();
    req.url = '/api/voice/events?k=tok'; req.method = 'GET'; req.headers = { host: '192.168.1.131:8080' };
    req.connection = { remoteAddress: '192.168.1.50' };
    var written = '';
    var res = new events.EventEmitter();
    res.writable = true; res.finished = false;
    res.writeHead = function (code, h) { assert.strictEqual(code, 200); assert.strictEqual(h['Content-Type'], 'text/event-stream'); };
    res.write = function (c) { written += c; };
    res.end = function () {};
    routes.handleRequest(req, res);
    assert.strictEqual(watchers.length, 1);
    watchers[0]({ state: 'listening' });
    assert.ok(written.indexOf('data: {"state":"listening"}\n\n') !== -1, written);
    res.emit('close');
    assert.strictEqual(watchers.length, 0, 'dropped when the client goes');
    console.log('  ✓ events stream to the client and stop when it closes');
    next();
  },
  function () {
    console.log('ALL test-voice-routes.js assertions passed!');
  }
]);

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

var applied = 0, cancelled = 0, tested = [], watchers = [], voiceinputThere = true;
var voice = {
  available: function () { return voiceinputThere; },
  apply: function () { applied++; },
  cancel: function () { cancelled++; },
  test: function (words, cb) { tested.push(words); cb({ ok: true, tool: 'volume', arguments: '{}', content: null }); },
  watch: function (fn) {
    watchers.push(fn);
    return function () {
      var i = watchers.indexOf(fn);
      if (i !== -1) watchers.splice(i, 1);
    };
  }
};
routes.init({ config: config, configFile: CONFIG_FILE, voice: voice, fromHomebrewChannel: function () { return false; } });

function request(method, url, jsonBody, done, headers, remote) {
  var req = new events.EventEmitter();
  req.url = url;
  req.method = method;
  req.headers = { host: '192.168.1.131:8080', 'content-type': 'application/json' };
  for (var h in headers || {}) req.headers[h] = headers[h];
  req.connection = { remoteAddress: remote || '192.168.1.50' };
  req.socket = req.connection;
  req.setEncoding = function () {};
  req.destroy = function () {};
  var res = {
    statusCode: null, body: '',
    writeHead: function (code) { res.statusCode = code; },
    setHeader: function () {},
    end: function (chunk) {
      if (chunk) res.body += chunk;
      // A sound comes back as a WAV, not JSON.
      done(res.statusCode, res.body && res.body.slice(0, 4) !== 'RIFF' ? JSON.parse(res.body) : null);
    }
  };
  routes.handleRequest(req, res);
  if (typeof jsonBody === 'string') req.emit('data', jsonBody);
  else if (jsonBody !== undefined) req.emit('data', JSON.stringify(jsonBody));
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
      assert.strictEqual(r.voice.available, true);
      assert.strictEqual(r.voice.stt.keySet, true);
      assert.strictEqual(r.voice.ai.keySet, true, 'the AI falls back to the transcription key');
      assert.strictEqual(r.voice.ai.usesSttKey, true);
      assert.ok(JSON.stringify(r).indexOf('secret') === -1, 'no key in the reply');
      assert.ok(JSON.stringify(r).indexOf('stoppedConductor') === -1, 'voice\'s own flag is not shown');
      console.log('  ✓ GET says whether each key is set, never the key');
      next();
    });
  },
  function (next) {
    // A language lib/voice-text does not name to the model is refused too.
    var bad = [{ enabled: 'yes' }, { lang: 'english' }, { lang: 'nl' }, { lang: 'constructor' }, { liveText: 1 }, { sound: 'own' }, { sound: 1 }, { duck: 'quiet' }, { duck: true }, { stt: { url: 'ftp://x' } },
      { stt: { url: 'http://x/' + new Array(300).join('a') } }, { ai: { model: 'a b' } },
      { stt: { key: 'a\nb' } }, { ai: { key: new Array(302).join('k') } }, { stt: 'x' },
      // A secret in the address would be stored and shown back.
      { stt: { url: 'https://api.example/v1?key=sk-123' } }, { ai: { url: 'https://api.example/v1#sk-123' } },
      { stt: { url: 'https://user:sk-123@api.example/v1' } }, { ai: { url: 'https://sk-123@api.example' } },
      [good]];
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
  // A TV without voiceinput: said so, and switching on is refused with a reason.
  function (next) {
    voiceinputThere = false;
    var before = applied;
    request('GET', '/api/voice?k=tok', undefined, function (code, r) {
      assert.strictEqual(r.voice.available, false);
      request('POST', '/api/voice?k=tok', good, function (code2, r2) {
        voiceinputThere = true;
        assert.strictEqual(code2, 400);
        assert.strictEqual(r2.ok, false);
        assert.ok(/voice input/.test(r2.error), r2.error);
        assert.strictEqual(applied, before);
        request('POST', '/api/voice?k=tok', { lang: 'it' }, function (code3, r3) {
          assert.strictEqual(code3, 200, JSON.stringify(r3));
          assert.strictEqual(r3.voice.lang, 'it');
          console.log('  \u2713 a TV without voiceinput says so and refuses on; Italian is a language');
          request('POST', '/api/voice?k=tok', { lang: 'tr' }, function () { next(); });
        });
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
    request('POST', '/api/voice?k=tok', { ai: { model: '@cf/meta/llama-3-8b-instruct' } }, function (codeAt, rAt) {
      assert.strictEqual(codeAt, 200, JSON.stringify(rAt));
      assert.strictEqual(config.voice.ai.model, '@cf/meta/llama-3-8b-instruct');
      next();
    });
  },
  function (next) {
    // A URL with '@' in its path is still an address.
    request('POST', '/api/voice?k=tok', { stt: { url: 'https://api.example/v1/@models' } }, function (code) {
      assert.strictEqual(code, 200);
      // __proto__ is an own key of the parsed body, so it neither sets nor pollutes.
      request('POST', '/api/voice?k=tok', '{"__proto__": {"enabled": false, "lang": "de", "polluted": 1}}', function (code2, r) {
        assert.strictEqual(code2, 200, JSON.stringify(r));
        assert.strictEqual(r.voice.enabled, true);
        assert.strictEqual(r.voice.lang, 'tr');
        assert.strictEqual(({}).polluted, undefined);
        assert.strictEqual(({}).enabled, undefined);
        // Only liveText sets live text; "live" is not another name for it.
        assert.strictEqual(r.voice.liveText, true);
        request('POST', '/api/voice?k=tok', { live: false }, function (code3, r3) {
          assert.strictEqual(code3, 200);
          assert.strictEqual(r3.voice.liveText, true);
          console.log('  ✓ an address may hold @ in its path, __proto__ and live change nothing');
          next();
        });
      });
    });
  },
  function (next) {
    // The start sound and what happens to the TV's sound while listening.
    request('GET', '/api/voice?k=tok', undefined, function (code, r) {
      assert.strictEqual(r.voice.sound, 'chime', 'a chime unless chosen otherwise');
      assert.strictEqual(r.voice.duck, 'lower');
      request('POST', '/api/voice?k=tok', { sound: 'rollover', duck: 'mute' }, function (code2, r2) {
        assert.strictEqual(code2, 200, JSON.stringify(r2));
        assert.strictEqual(r2.voice.sound, 'rollover');
        assert.strictEqual(r2.voice.duck, 'mute');
        assert.strictEqual(config.voice.sound, 'rollover');
        request('POST', '/api/voice?k=tok', { liveText: true }, function (code3, r3) {
          assert.strictEqual(r3.voice.sound, 'rollover', 'kept when another field is saved');
          request('GET', '/api/voice/sound?k=tok&name=chime', undefined, function (code4) {
            assert.strictEqual(code4, 200);
            request('GET', '/api/voice/sound?k=tok&name=..%2Fui.html', undefined, function (code5) {
              assert.strictEqual(code5, 404);
              request('POST', '/api/voice?k=tok', { sound: 'chime', duck: 'lower' }, function () {
                console.log('  ✓ the start sound and ducking are chosen, kept and served');
                next();
              });
            });
          });
        });
      });
    });
  },
  function (next) {
    // No AI address or key of its own: the transcription service's, as voice.js uses them.
    config.voice.stt = { url: 'https://stt.example/v1', model: 'whisper-1', key: 'secret-stt' };
    config.voice.ai = { model: 'gpt-4o-mini' };
    request('GET', '/api/voice?k=tok', undefined, function (code, r) {
      assert.deepEqual(r.voice.ai, { url: 'https://stt.example/v1', model: 'gpt-4o-mini', keySet: true, usesSttKey: true });
      config.voice.ai = { url: 'https://ai.example/v1', model: 'gpt-4o-mini', key: 'secret-ai' };
      request('GET', '/api/voice?k=tok', undefined, function (code2, r2) {
        assert.deepEqual(r2.voice.ai, { url: 'https://ai.example/v1', model: 'gpt-4o-mini', keySet: true, usesSttKey: false });
        config.voice.stt = {}; config.voice.ai = {};
        request('GET', '/api/voice?k=tok', undefined, function (code3, r3) {
          assert.deepEqual(r3.voice.ai, { url: '', model: '', keySet: false, usesSttKey: false });
          assert.ok(JSON.stringify(r).indexOf('secret') === -1 && JSON.stringify(r2).indexOf('secret') === -1);
          console.log('  ✓ the AI\'s address and key fall back to the transcription service\'s');
          next();
        });
      });
    });
  },
  function (next) {
    var bodies = [{}, { text: '   ' }, { text: 42 }, { text: ['volume up'] }, ['volume up']];
    tested = [];
    (function one() {
      var body = bodies.shift();
      if (!body) {
        request('POST', '/api/voice/test?k=tok', { text: '  ' + new Array(400).join('a') + ' ' }, function (code, r) {
          assert.strictEqual(code, 200, JSON.stringify(r));
          assert.strictEqual(tested.length, 1);
          assert.strictEqual(tested[0].length, 300);
          assert.strictEqual(tested[0].charAt(0), 'a');
          console.log('  ✓ test takes a non-empty string, trimmed and cut to 300');
          next();
        });
        return;
      }
      request('POST', '/api/voice/test?k=tok', body, function (code) {
        assert.strictEqual(code, 400, JSON.stringify(body));
        assert.deepEqual(tested, []);
        one();
      });
    })();
  },
  function (next) {
    var c = cancelled;
    request('POST', '/api/voice/cancel?k=tok', {}, function (code) {
      assert.strictEqual(code, 415, 'not JSON');
      request('POST', '/api/voice/cancel?k=tok', {}, function (code2) {
        assert.strictEqual(code2, 403, 'another site');
        // The bar, served by the server itself on the TV.
        request('POST', '/api/voice/cancel', {}, function (code3) {
          assert.strictEqual(code3, 200);
          assert.strictEqual(cancelled, c + 1);
          console.log('  ✓ cancel is guarded like the other POSTs, and the bar on the TV passes');
          next();
        }, { host: 'localhost:8080', origin: 'http://localhost:8080' }, '127.0.0.1');
      }, { origin: 'http://evil.example' });
    }, { 'content-type': 'text/plain' });
  },
  function (next) {
    var paths = ['/api/voice', '/api/voice/test', '/api/voice/cancel', '/api/voice/events'];
    (function one() {
      var p = paths.shift();
      if (!p) {
        request('GET', '/api/voice', undefined, function (code, r) {
          assert.strictEqual(code, 401, 'no token from another address');
          assert.strictEqual(r.ok, false);
          request('POST', '/api/voice/cancel', {}, function (code2) {
            assert.strictEqual(code2, 401);
            console.log('  ✓ other methods get 405, and no token from the network gets 401');
            next();
          });
        });
        return;
      }
      request(p === '/api/voice/events' ? 'POST' : 'PUT', p + '?k=tok', undefined, function (code) {
        assert.strictEqual(code, 405, p);
        one();
      });
    })();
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
    var setI = setInterval, clearI = clearInterval, heartbeat = null, cleared = [];
    setInterval = function (fn, ms) { heartbeat = setI(fn, ms); return heartbeat; };
    clearInterval = function (h) { cleared.push(h); return clearI(h); };
    try {
      routes.handleRequest(req, res);
      assert.strictEqual(watchers.length, 1);
      watchers[0]({ state: 'listening' });
      assert.ok(written.indexOf('data: {"state":"listening"}\n\n') !== -1, written);
      res.emit('close');
    } finally {
      setInterval = setI; clearInterval = clearI;
    }
    assert.strictEqual(watchers.length, 0, 'dropped when the client goes');
    assert.ok(heartbeat && cleared.indexOf(heartbeat) !== -1, 'the heartbeat is stopped');
    console.log('  ✓ events stream to the client and stop when it closes');
    next();
  },
  function (next) {
    function open() {
      var req = new events.EventEmitter();
      req.url = '/api/voice/events?k=tok'; req.method = 'GET'; req.headers = { host: '192.168.1.131:8080' };
      req.connection = { remoteAddress: '192.168.1.50' };
      var res = new events.EventEmitter();
      res.writable = true; res.finished = false; res.code = null;
      res.writeHead = function (code) { res.code = code; };
      res.setHeader = function () {};
      res.write = function () {};
      res.end = function () {};
      routes.handleRequest(req, res);
      return res;
    }
    var open8 = [];
    for (var i = 0; i < 8; i++) open8.push(open());
    assert.strictEqual(watchers.length, 8);
    var ninth = open();
    assert.strictEqual(ninth.code, 503, 'a ninth stream is refused');
    assert.strictEqual(watchers.length, 8);
    open8[0].emit('close');
    var again = open();
    assert.strictEqual(again.code, 200, 'a closed stream frees its place');
    open8.slice(1).concat([again]).forEach(function (r) { r.emit('close'); });
    assert.strictEqual(watchers.length, 0);
    console.log('  ✓ at most 8 event streams at once');
    next();
  },
  function () {
    console.log('ALL test-voice-routes.js assertions passed!');
  }
]);

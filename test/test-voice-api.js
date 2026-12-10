'use strict';
var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var EventEmitter = require('events').EventEmitter;
var api = require('../server/lib/voice-api');
var toBuffer = require('../server/lib/util').toBuffer;

var dir = path.join(os.tmpdir(), 'tvweb-voice-api-' + process.pid);
try { fs.mkdirSync(dir); } catch (e) {}
var argsLog = path.join(dir, 'args'), stdinLog = path.join(dir, 'stdin'), bodyLog = path.join(dir, 'body');
// A curl that records its arguments, stdin and -d file, prints $REPLY and,
// for -w, a newline and $CODE (200 by default).
var fake = [
  "#!/usr/bin/env node",
  "var fs = require('fs');",
  "var args = process.argv.slice(2);",
  "fs.writeFileSync(" + JSON.stringify(argsLog) + ", args.join(' '));",
  "fs.writeFileSync(" + JSON.stringify(stdinLog) + ", fs.readFileSync(0));",
  "args.forEach(function (a) { if (a.charAt(0) === '@') fs.writeFileSync(" + JSON.stringify(bodyLog) + ", fs.readFileSync(a.slice(1))); });",
  "process.stdout.write(process.env.REPLY + (args.indexOf('-w') !== -1 ? '\\n' + (process.env.CODE || '200') : ''));"
].join('\n') + '\n';
fs.writeFileSync(path.join(dir, 'curl'), fake);
fs.chmodSync(path.join(dir, 'curl'), 493);
// Windows cannot run a shebang script directly: hand it to node.
var spawns = 0;
var runner = function (bin, args, opts) {
  spawns++;
  if (process.platform === 'win32') return require('child_process').spawn(process.execPath, [bin].concat(args), opts);
  return require('child_process').spawn(bin, args, opts);
};
api.init({ clientDirs: [dir], tmpDir: dir, spawn: runner });

process.on('exit', function () {
  fs.readdirSync(dir).forEach(function (f) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) {} });
  try { fs.rmdirSync(dir); } catch (e) {}
});

function bodyFilesLeft() {
  return fs.readdirSync(dir).filter(function (f) { return /^tvweb-voice-.*\.json$/.test(f); });
}

// A child process in the test's own hands: what it writes, and when it ends.
function fakeChild() {
  var c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.stdin = new EventEmitter();
  c.stdin.end = function () {};
  return c;
}

var settings = { url: 'https://api.example/v1/', model: 'whisper-x', key: 'gsk_secret', lang: 'tr' };
// curl -F reads a backslash as its own syntax; Windows takes forward slashes.
var wavFile = path.join(dir, 'a.wav').replace(/\\/g, '/');
fs.writeFileSync(wavFile, 'RIFF');
var ai = { url: 'https://api.example/v1', model: 'm', key: 'k2' };

function finish() {
  console.log('ALL test-voice-api.js assertions passed!');
  process.exit(0);
}

// What is refused never reaches curl.
function refused(next) {
  var before = spawns;
  var cases = [
    [{ url: 'ftp://api.example/v1', model: 'm', key: 'k' }, /http/],
    [{ url: 'file:///etc/passwd', model: 'm', key: 'k' }, /http/],
    [{ url: '', model: 'm', key: 'k' }, /http/],
    [{ url: 'https://api.example/v1', model: 'm', key: 'k\nurl = "http://evil"' }, /key/],
    [{ url: 'https://api.example/v1', model: 'm\r', key: 'k' }, /model/]
  ];
  var left = cases.length * 2 + 2;
  function one(re) {
    return function (err) {
      assert.ok(err && re.test(err.message), err && err.message);
      if (--left === 0) {
        assert.strictEqual(spawns, before, 'curl ran for a refused setting');
        assert.deepEqual(bodyFilesLeft(), []);
        next();
      }
    };
  }
  cases.forEach(function (c) {
    api.chat(c[0], [], [], one(c[1]));
    api.transcribe(c[0], wavFile, one(c[1]));
  });
  api.transcribe(settings, dir + '/a;type=text/plain.wav', one(/path/));
  api.transcribe(settings, 'C:\\tmp\\a.wav', one(/path/));
}

process.env.REPLY = '{"text":" Kendini kapat."}';
api.transcribe(settings, wavFile, function (err, said) {
  assert.ifError(err);
  assert.strictEqual(said, 'Kendini kapat.');
  var args = fs.readFileSync(argsLog, 'utf8');
  assert.ok(args.indexOf('--url https://api.example/v1/audio/transcriptions') !== -1, args);
  assert.ok(args.indexOf('--proto =http,https') !== -1, args);
  assert.ok(args.indexOf('--form-string model=whisper-x') !== -1, args);
  assert.ok(args.indexOf('--form-string language=tr') !== -1, args);
  assert.ok(args.indexOf('--form-string temperature=0') !== -1, args);
  assert.ok(args.indexOf('file=@' + wavFile) !== -1, args);
  assert.ok(args.indexOf('gsk_secret') === -1, 'key in arguments');
  assert.ok(fs.readFileSync(stdinLog, 'utf8').indexOf('Authorization: Bearer gsk_secret"') !== -1);

  process.env.REPLY = '{"choices":[{"message":{"tool_calls":[{"function":{"name":"powerOff","arguments":"{}"}}]}}]}';
  // A key pasted with a space around it still works.
  api.chat({ url: ai.url, model: ai.model, key: ' k2 ' }, [{ role: 'user', content: 'kapat' }], [{ type: 'function' }], function (err, message) {
    assert.ifError(err);
    assert.strictEqual(message.tool_calls[0]['function'].name, 'powerOff');
    var body = JSON.parse(fs.readFileSync(bodyLog, 'utf8'));
    assert.strictEqual(body.model, 'm');
    assert.strictEqual(body.tool_choice, 'required');
    assert.ok(fs.readFileSync(argsLog, 'utf8').indexOf('/chat/completions') !== -1);
    assert.ok(fs.readFileSync(stdinLog, 'utf8').indexOf('Bearer k2"') !== -1);
    assert.deepEqual(bodyFilesLeft(), []);

    process.env.REPLY = '{"error":{"message":"Invalid API Key"}}';
    api.chat(ai, [], [], function (err) {
      assert.ok(err && /Invalid API Key/.test(err.message), err && err.message);
      assert.deepEqual(bodyFilesLeft(), []);

      // A status that is not 2xx is an error, with the body's message.
      process.env.CODE = '401';
      api.chat(ai, [], [], function (err) {
        assert.ok(err && err.message === 'HTTP 401: Invalid API Key', err && err.message);
        process.env.REPLY = '<html>Bad gateway</html>';
        process.env.CODE = '502';
        api.transcribe(settings, wavFile, function (err) {
          assert.strictEqual(err && err.message, 'HTTP 502');
          delete process.env.CODE;
          refused(inProcess);
        });
      });
    });
  });
});

// The rest with a child the test drives.
function inProcess() {
  var child;
  api.init({ spawn: function () { return (child = fakeChild()); } });

  // A character split across two chunks of output arrives whole.
  api.chat(ai, [], [], function (err, message) {
    assert.ifError(err);
    assert.strictEqual(message.content, 'Sesi kıs, çok');
    assert.deepEqual(bodyFilesLeft(), []);
    epipe();
  });
  var reply = toBuffer('{"choices":[{"message":{"content":"Sesi kıs, çok"}}]}\n200', 'utf8');
  var at = reply.indexOf(toBuffer('ç', 'utf8')) + 1;
  child.stdout.emit('data', reply.slice(0, at));
  child.stdout.emit('data', reply.slice(at));
  child.emit('close', 0);

  // curl gone before it read the key: no throw, and close reports it.
  function epipe() {
    api.init({ spawn: function () {
      child = fakeChild();
      child.stdin.end = function () {
        var e = new Error('write EPIPE');
        setImmediate(function () { child.stdin.emit('error', e); child.emit('close', 26); });
      };
      return child;
    } });
    api.chat(ai, [], [], function (err) {
      assert.ok(err && /curl 26/.test(err.message), err && err.message);
      assert.deepEqual(bodyFilesLeft(), []);
      notAnObject();
    });
  }

  function notAnObject() {
    api.init({ spawn: function () { return (child = fakeChild()); } });
    api.chat(ai, [], [], function (err) {
      assert.ok(err && /no answer/.test(err.message), err && err.message);
      thrown();
    });
    child.stdout.emit('data', toBuffer('{"choices":[{"message":"powerOff"}]}\n200'));
    child.emit('close', 0);
  }

  // spawn throwing still removes the request body.
  function thrown() {
    api.init({ spawn: function () { throw new Error('EAGAIN'); } });
    api.chat(ai, [], [], function (err) {
      assert.ok(err && /EAGAIN/.test(err.message));
      assert.deepEqual(bodyFilesLeft(), []);
      finish();
    });
  }
}

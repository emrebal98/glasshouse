'use strict';
var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var api = require('../server/lib/voice-api');

var dir = path.join(os.tmpdir(), 'tvweb-voice-api-' + process.pid);
try { fs.mkdirSync(dir); } catch (e) {}
var argsLog = path.join(dir, 'args'), stdinLog = path.join(dir, 'stdin'), bodyLog = path.join(dir, 'body');
// A curl that records its arguments, stdin and -d file, and prints $REPLY.
var fake = [
  "#!/usr/bin/env node",
  "var fs = require('fs');",
  "var args = process.argv.slice(2);",
  "fs.writeFileSync(" + JSON.stringify(argsLog) + ", args.join(' '));",
  "fs.writeFileSync(" + JSON.stringify(stdinLog) + ", fs.readFileSync(0));",
  "args.forEach(function (a) { if (a.charAt(0) === '@') fs.writeFileSync(" + JSON.stringify(bodyLog) + ", fs.readFileSync(a.slice(1))); });",
  "process.stdout.write(process.env.REPLY);"
].join('\n') + '\n';
fs.writeFileSync(path.join(dir, 'curl'), fake);
fs.chmodSync(path.join(dir, 'curl'), 493);
// Windows cannot run a shebang script directly: hand it to node.
var runner = process.platform === 'win32' ? function (bin, args, opts) {
  return require('child_process').spawn(process.execPath, [bin].concat(args), opts);
} : null;
api.init({ clientDirs: [dir], tmpDir: dir, spawn: runner });

var settings = { url: 'https://api.example/v1/', model: 'whisper-x', key: 'gsk_secret', lang: 'tr' };
var wavFile = path.join(dir, 'a.wav');
fs.writeFileSync(wavFile, 'RIFF');

function finish() {
  console.log('ALL test-voice-api.js assertions passed!');
  process.exit(0);
}

process.env.REPLY = '{"text":" Kendini kapat."}';
api.transcribe(settings, wavFile, function (err, said) {
  assert.ifError(err);
  assert.strictEqual(said, 'Kendini kapat.');
  var args = fs.readFileSync(argsLog, 'utf8');
  assert.ok(args.indexOf('https://api.example/v1/audio/transcriptions') !== -1, args);
  assert.ok(args.indexOf('--form-string model=whisper-x') !== -1, args);
  assert.ok(args.indexOf('--form-string language=tr') !== -1, args);
  assert.ok(args.indexOf('file=@' + wavFile) !== -1, args);
  assert.ok(args.indexOf('gsk_secret') === -1, 'key in arguments');
  assert.ok(fs.readFileSync(stdinLog, 'utf8').indexOf('Authorization: Bearer gsk_secret') !== -1);

  process.env.REPLY = '{"choices":[{"message":{"tool_calls":[{"function":{"name":"powerOff","arguments":"{}"}}]}}]}';
  var ai = { url: 'https://api.example/v1', model: 'm', key: 'k2' };
  api.chat(ai, [{ role: 'user', content: 'kapat' }], [{ type: 'function' }], function (err, message) {
    assert.ifError(err);
    assert.strictEqual(message.tool_calls[0]['function'].name, 'powerOff');
    var body = JSON.parse(fs.readFileSync(bodyLog, 'utf8'));
    assert.strictEqual(body.model, 'm');
    assert.strictEqual(body.tool_choice, 'required');
    assert.ok(fs.readFileSync(argsLog, 'utf8').indexOf('/chat/completions') !== -1);

    process.env.REPLY = '{"error":{"message":"Invalid API Key"}}';
    api.chat(ai, [], [], function (err) {
      assert.ok(err && /Invalid API Key/.test(err.message), err && err.message);
      finish();
    });
  });
});

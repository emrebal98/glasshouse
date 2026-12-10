'use strict';
/*
 * lib/voice-api.js - speech to text and the model's tool call, from any
 * OpenAI-compatible endpoint (Groq, OpenAI, a local whisper.cpp or Ollama).
 *
 * curl, not node's https: node 0.12 on the TV cannot always agree TLS with a
 * current API host. The key goes on curl's stdin as a config line (-K -) so
 * it is never in a process list.
 */
var fs = require('fs');
var path = require('path');
var spawn = /** @type {typeof import('child_process').spawn} */ (require('child_process').spawn); // init({spawn}) lets a test run a shell-script curl on Windows

var clientDirs = ['/usr/bin', '/bin', '/usr/local/bin', '/opt/bin', '/media/developer/bin'];
var tmpDir = '/tmp';
var MAX_REPLY = 256 * 1024;
var seq = 0;

function init(opts) {
  if (opts.clientDirs) clientDirs = opts.clientDirs;
  if (opts.tmpDir) tmpDir = opts.tmpDir;
  if (opts.spawn) spawn = opts.spawn;
}

function curlPath() {
  for (var i = 0; i < clientDirs.length; i++) {
    var p = clientDirs[i] + '/curl';
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function endpoint(base, rest) { return String(base || '').replace(/\/+$/, '') + rest; }

function quote(s) { return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }

// Runs curl with args and the key, and gives the reply parsed as JSON.
function run(args, key, timeoutMs, cb) {
  var bin = curlPath();
  if (!bin) return cb(new Error('curl not found'));
  var child = spawn(bin, ['-sS', '--max-time', String(Math.ceil(timeoutMs / 1000)), '-K', '-'].concat(args),
    { stdio: ['pipe', 'pipe', 'pipe'] });
  var out = '', errText = '', done = false;
  function finish(err, value) { if (!done) { done = true; cb(err, value); } }
  child.stdout.on('data', function (d) { if (out.length < MAX_REPLY) out += d; });
  child.stderr.on('data', function (d) { errText += d; });
  child.on('error', function (e) { finish(e); });
  child.on('close', function (code) {
    if (code !== 0) return finish(new Error('curl ' + code + ': ' + errText.trim()));
    var json;
    try { json = JSON.parse(out); } catch (e) { return finish(new Error('not JSON: ' + out.slice(0, 120))); }
    if (json && json.error) return finish(new Error(String(json.error.message || json.error)));
    finish(null, json);
  });
  child.stdin.end(key ? 'header = "Authorization: Bearer ' + quote(key) + '"\n' : '');
}

// settings: {url, model, key, lang}. cb(err, text)
function transcribe(settings, wavFile, cb) {
  var args = ['--form-string', 'model=' + settings.model,
    '-F', 'file=@' + wavFile + ';type=audio/wav', '--form-string', 'response_format=json'];
  if (settings.lang) args.push('--form-string', 'language=' + settings.lang);
  args.push(endpoint(settings.url, '/audio/transcriptions'));
  run(args, settings.key, 20000, function (err, json) {
    if (err) return cb(err);
    cb(null, String(json && json.text || '').trim());
  });
}

// settings: {url, model, key}. cb(err, message) with message.tool_calls or .content
function chat(settings, messages, tools, cb) {
  var file = path.join(tmpDir, 'tvweb-voice-chat-' + process.pid + '-' + (++seq) + '.json');
  var body = { model: settings.model, messages: messages, tools: tools, tool_choice: 'required', temperature: 0 };
  try { fs.writeFileSync(file, JSON.stringify(body)); } catch (e) { return cb(e); }
  run(['-H', 'Content-Type: application/json', '-d', '@' + file, endpoint(settings.url, '/chat/completions')],
    settings.key, 20000, function (err, json) {
      fs.unlink(file, function () {});
      if (err) return cb(err);
      var m = json && json.choices && json.choices[0] && json.choices[0].message;
      if (!m) return cb(new Error('no answer'));
      cb(null, m);
    });
}

module.exports = {
  init: init,
  curlPath: curlPath,
  transcribe: transcribe,
  chat: chat
};

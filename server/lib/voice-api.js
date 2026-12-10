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
// After the body, so the status can be split off it: curl -w has had
// %{http_code} since 7.10, well before the TV's 7.53.
var STATUS_TRAILER = '\n%{http_code}';
var CONTROL = /[\x00-\x1f\x7f]/;

// opts.tmpDir: a directory only the server can read, for the request bodies.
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

// The URL for a path under the configured base, or null when the base is not http(s).
function endpoint(base, rest) {
  var b = String(base || '').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(b) || CONTROL.test(b)) return null;
  return b + rest;
}

// A value for a double-quoted curl config line. A newline in it would start
// a config line of its own, so control characters are refused, not escaped.
function quote(s) { return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }

function badSetting(settings) {
  var key = settings.key == null ? '' : String(settings.key);
  if (CONTROL.test(key.trim())) return 'the key has a control character';
  if (settings.model != null && CONTROL.test(String(settings.model))) return 'the model has a control character';
  return null;
}

function tempFile(ext) {
  return path.join(tmpDir, 'tvweb-voice-' + process.pid + '-' + (++seq) + '-' + Date.now() + ext);
}

function apiError(code, body) {
  var detail = 'HTTP ' + code, json = null;
  try { json = JSON.parse(body); } catch (e) {}
  var e = json && json.error;
  var m = e && (typeof e === 'string' ? e : e.message);
  if (m) detail += ': ' + String(m);
  return new Error(detail);
}

// Runs curl with args and the key, and gives the reply parsed as JSON.
function run(url, args, key, timeoutMs, cb) {
  var bin = curlPath();
  if (!bin) return cb(new Error('curl not found'));
  var child;
  try {
    child = spawn(bin, ['-sS', '--max-time', String(Math.ceil(timeoutMs / 1000)), '--proto', '=http,https',
      '-w', STATUS_TRAILER, '-K', '-'].concat(args, ['--url', url]), { stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    return cb(e);
  }
  var out = [], outLength = 0, errText = '', done = false;
  function finish(err, value) { if (!done) { done = true; cb(err, value); } }
  // Kept as Buffers and decoded once, so a character split across chunks survives.
  child.stdout.on('data', function (d) {
    if (outLength > MAX_REPLY) return;
    out.push(d);
    outLength += d.length;
  });
  child.stderr.on('data', function (d) { errText += d; });
  child.on('error', function (e) { finish(e); });
  child.on('close', function (code) {
    if (code !== 0) return finish(new Error('curl ' + code + ': ' + errText.trim()));
    if (outLength > MAX_REPLY) return finish(new Error('reply too long'));
    var all = Buffer.concat(out, outLength).toString('utf8');
    var cut = all.lastIndexOf('\n');
    var status = cut === -1 ? all : all.slice(cut + 1);
    var body = cut === -1 ? '' : all.slice(0, cut);
    if (!/^2\d\d$/.test(status)) return finish(apiError(status, body));
    var json;
    try { json = JSON.parse(body); } catch (e) { return finish(new Error('not JSON: ' + body.slice(0, 120))); }
    if (json && json.error) return finish(new Error(String(json.error.message || json.error)));
    finish(null, json);
  });
  // A curl that exits before reading its config would otherwise throw EPIPE
  // out of the server; close reports the failure.
  child.stdin.on('error', function () {});
  key = key == null ? '' : String(key).trim();
  child.stdin.end(key ? 'header = "Authorization: Bearer ' + quote(key) + '"\n' : '');
}

// settings: {url, model, key, lang}. cb(err, text)
function transcribe(settings, wavFile, cb) {
  var url = endpoint(settings.url, '/audio/transcriptions');
  if (!url) return cb(new Error('the address must start with http:// or https://'));
  var bad = badSetting(settings);
  if (bad) return cb(new Error(bad));
  // -F reads ; , and " in a file name as its own syntax.
  if (/[;,"\\]/.test(String(wavFile))) return cb(new Error('unusable recording path'));
  var args = ['--form-string', 'model=' + settings.model,
    '-F', 'file=@' + wavFile + ';type=audio/wav', '--form-string', 'response_format=json'];
  if (settings.lang) args.push('--form-string', 'language=' + settings.lang);
  args.push('--form-string', 'temperature=0');
  run(url, args, settings.key, 20000, function (err, json) {
    if (err) return cb(err);
    cb(null, String(json && json.text || '').trim());
  });
}

// settings: {url, model, key}. cb(err, message) with message.tool_calls or .content
function chat(settings, messages, tools, cb) {
  var url = endpoint(settings.url, '/chat/completions');
  if (!url) return cb(new Error('the address must start with http:// or https://'));
  var bad = badSetting(settings);
  if (bad) return cb(new Error(bad));
  var file = tempFile('.json');
  var body = { model: settings.model, messages: messages, tools: tools, tool_choice: 'required', temperature: 0 };
  try { fs.writeFileSync(file, JSON.stringify(body), { flag: 'wx', mode: 384 }); } catch (e) { return cb(e); }
  run(url, ['-H', 'Content-Type: application/json', '-d', '@' + file], settings.key, 20000, function (err, json) {
    try { fs.unlinkSync(file); } catch (e) {}
    if (err) return cb(err);
    var m = json && json.choices && json.choices[0] && json.choices[0].message;
    if (!m || typeof m !== 'object') return cb(new Error('no answer'));
    cb(null, m);
  });
}

module.exports = {
  init: init,
  curlPath: curlPath,
  transcribe: transcribe,
  chat: chat
};

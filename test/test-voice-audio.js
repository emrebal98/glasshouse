'use strict';
var assert = require('assert');
var audio = require('../server/lib/voice-audio');
var allocBuffer = require('../server/lib/util').allocBuffer;

// Two frames of 5 channels; channel 0 carries 100 then -200.
function frames(values) {
  var buf = allocBuffer(values.length * audio.CHANNELS * 2);
  buf.fill(0);
  for (var i = 0; i < values.length; i++) {
    buf.writeInt16LE(values[i], i * audio.CHANNELS * 2);
    buf.writeInt16LE(7, i * audio.CHANNELS * 2 + 4); // channel 2, ignored
  }
  return buf;
}

var mono = audio.splitter()(frames([100, -200]));
assert.strictEqual(mono.length, 4);
assert.strictEqual(mono.readInt16LE(0), 100);
assert.strictEqual(mono.readInt16LE(2), -200);

// A chunk that ends mid-frame: the tail is kept for the next chunk, so
// every later sample still comes from channel 0.
var split = audio.splitter();
var three = frames([5, 6, 8]);
var a = split(three.slice(0, audio.FRAME + 3));
var b = split(three.slice(audio.FRAME + 3, 2 * audio.FRAME + 7));
var c = split(three.slice(2 * audio.FRAME + 7));
assert.deepEqual([a.length, b.length, c.length], [2, 2, 2]);
assert.deepEqual([a.readInt16LE(0), b.readInt16LE(0), c.readInt16LE(0)], [5, 6, 8]);
// Less than a frame in all gives nothing yet.
assert.strictEqual(audio.splitter()(frames([1]).slice(0, 4)).length, 0);

assert.strictEqual(Math.round(audio.level(audio.splitter()(frames([300, -300, 300, -300])))), 300);
assert.strictEqual(audio.level(allocBuffer(0)), 0);

var wav = audio.wav([mono]);
assert.strictEqual(wav.length, 44 + 4);
assert.strictEqual(wav.toString('ascii', 0, 4), 'RIFF');
assert.strictEqual(wav.readUInt32LE(4), 36 + 4);
assert.strictEqual(wav.toString('ascii', 8, 12), 'WAVE');
assert.strictEqual(wav.readUInt16LE(22), 1);      // mono
assert.strictEqual(wav.readUInt32LE(24), 16000);  // rate
assert.strictEqual(wav.readUInt16LE(34), 16);     // bits
assert.strictEqual(wav.readUInt32LE(40), 4);
assert.strictEqual(wav.readInt16LE(44), 100);

// 16 ms chunks at a given level: the detector only reads level and duration.
function run(levels, opts) {
  var d = audio.detector(opts || {});
  var events = [];
  for (var i = 0; i < levels.length; i++) {
    var e = d.feed(levels[i], 16);
    if (e) events.push(e);
  }
  return events;
}
function repeat(level, ms) { var a = []; for (var t = 0; t < ms; t += 16) a.push(level); return a; }

// Speech after 1 s, then 0.8 s of silence: speech, then end by silence.
var ev = run(repeat(70, 1000).concat(repeat(600, 1200), repeat(70, 900)));
assert.deepEqual(ev.map(function (e) { return e.type; }), ['speech', 'end']);
assert.strictEqual(ev[1].reason, 'silence');

// Nothing over the threshold for the wait: end by nospeech.
ev = run(repeat(70, 5100));
assert.deepEqual(ev, [{ type: 'end', reason: 'nospeech' }]);

// One loud chunk is a click, not speech.
ev = run(repeat(70, 300).concat([900], repeat(70, 5000)));
assert.strictEqual(ev[ev.length - 1].reason, 'nospeech');

// Talking past the limit: end by max.
ev = run(repeat(600, 10100));
assert.strictEqual(ev[ev.length - 1].reason, 'max');

// The limit counts from speech onset: a command begun at 4.9 s gets the full 10 s.
ev = run(repeat(70, 4900).concat(repeat(600, 9800)));
assert.deepEqual(ev.map(function (e) { return e.type; }), ['speech']);
ev = run(repeat(70, 4900).concat(repeat(600, 10200)));
assert.deepEqual(ev.map(function (e) { return e.type; }), ['speech', 'end']);
assert.strictEqual(ev[1].reason, 'max');

// A duration that is not a number is ignored, not counted.
var d = audio.detector({});
assert.strictEqual(d.feed(70, NaN), null);
assert.strictEqual(d.feed(70, Infinity), null);
assert.strictEqual(d.feed(70, undefined), null);
assert.strictEqual(d.feed(70, 4990), null);
assert.deepEqual(d.feed(70, 16), { type: 'end', reason: 'nospeech' });

// The threshold is settable.
ev = run(repeat(300, 2000).concat(repeat(70, 3200)), { threshold: 400 });
assert.strictEqual(ev[ev.length - 1].reason, 'nospeech');

console.log('ALL test-voice-audio.js assertions passed!');

'use strict';
var assert = require('assert');
var audio = require('../server/lib/voice-audio');

// Two frames of 5 channels; channel 0 carries 100 then -200.
function frames(values) {
  var buf = new Buffer(values.length * audio.CHANNELS * 2);
  buf.fill(0);
  for (var i = 0; i < values.length; i++) {
    buf.writeInt16LE(values[i], i * audio.CHANNELS * 2);
    buf.writeInt16LE(7, i * audio.CHANNELS * 2 + 4); // channel 2, ignored
  }
  return buf;
}

var mono = audio.firstChannel(frames([100, -200]));
assert.strictEqual(mono.length, 4);
assert.strictEqual(mono.readInt16LE(0), 100);
assert.strictEqual(mono.readInt16LE(2), -200);

// A partial frame is not split: only whole frames are taken.
var cut = frames([5, 6]).slice(0, audio.CHANNELS * 2 + 3);
assert.strictEqual(audio.firstChannel(cut).length, 2);

assert.strictEqual(Math.round(audio.level(audio.firstChannel(frames([300, -300, 300, -300])))), 300);
assert.strictEqual(audio.level(new Buffer(0)), 0);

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

// The threshold is settable.
ev = run(repeat(300, 2000).concat(repeat(70, 3200)), { threshold: 400 });
assert.strictEqual(ev[ev.length - 1].reason, 'nospeech');

console.log('ALL test-voice-audio.js assertions passed!');

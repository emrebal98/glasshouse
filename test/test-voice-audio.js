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

console.log('ALL test-voice-audio.js assertions passed!');

'use strict';
/*
 * lib/voice-audio.js - the TV microphone's stream as voice needs it.
 *
 * voiceinput's socket carries s16le at 16 kHz in 5 interleaved channels
 * (160000 B/s, measured on a C3, webOS 11.2). Channels 0, 1, 3 and 4 are the
 * same samples; channel 0 is the quieter, cleaned one and the one used.
 */
var allocBuffer = require('./util').allocBuffer;

var CHANNELS = 5;
var RATE = 16000;
var FRAME = CHANNELS * 2;

/*
 * A function that takes the socket's chunks in order and gives channel 0 of
 * each as mono s16le. A chunk need not end on a frame: the bytes past the last
 * whole frame are kept and put in front of the next chunk, or every later
 * sample would come from the wrong channel.
 */
function splitter() {
  var rest = null;
  return function (chunk) {
    if (rest) { chunk = Buffer.concat([rest, chunk]); rest = null; }
    var whole = chunk.length - chunk.length % FRAME;
    if (whole < chunk.length) {
      rest = allocBuffer(chunk.length - whole);
      chunk.copy(rest, 0, whole);
    }
    var count = whole / FRAME;
    var out = allocBuffer(count * 2);
    for (var i = 0; i < count; i++) out.writeInt16LE(chunk.readInt16LE(i * FRAME), i * 2);
    return out;
  };
}

// Root mean square of mono s16le samples.
function level(mono) {
  var n = Math.floor(mono.length / 2);
  if (!n) return 0;
  var sum = 0;
  for (var i = 0; i < n; i++) { var v = mono.readInt16LE(i * 2); sum += v * v; }
  return Math.sqrt(sum / n);
}

// A WAV file of the mono chunks, for /audio/transcriptions.
function wav(chunks) {
  var data = Buffer.concat(chunks);
  var head = allocBuffer(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/*
 * When a command starts and ends, from each chunk's level. Speech is three
 * chunks in a row over the threshold (about 50 ms), so a click is not. Silence
 * on the C3's channel 0 measured 60-90 and speech 300-1100, hence 200.
 * waitMs counts from the start, maxMs from speech onset, so a command begun
 * late still gets the whole limit.
 */
var DETECTOR = { threshold: 200, waitMs: 5000, silenceMs: 800, maxMs: 10000, onsetChunks: 3 };

function detector(opts) {
  var o = {};
  for (var k in DETECTOR) o[k] = opts && opts[k] != null ? opts[k] : DETECTOR[k];
  var elapsed = 0, spoken = 0, loudRun = 0, quietMs = 0, speaking = false, done = false;
  return {
    speaking: function () { return speaking; },
    feed: function (lvl, ms) {
      if (done || typeof ms !== 'number' || !isFinite(ms)) return null;
      elapsed += ms;
      var loud = lvl >= o.threshold;
      if (!speaking) {
        loudRun = loud ? loudRun + 1 : 0;
        if (loudRun >= o.onsetChunks) { speaking = true; quietMs = 0; return { type: 'speech' }; }
        if (elapsed >= o.waitMs) { done = true; return { type: 'end', reason: 'nospeech' }; }
        return null;
      }
      spoken += ms;
      quietMs = loud ? 0 : quietMs + ms;
      if (quietMs >= o.silenceMs) { done = true; return { type: 'end', reason: 'silence' }; }
      if (spoken >= o.maxMs) { done = true; return { type: 'end', reason: 'max' }; }
      return null;
    }
  };
}

module.exports = {
  detector: detector,
  CHANNELS: CHANNELS,
  RATE: RATE,
  FRAME: FRAME,
  splitter: splitter,
  level: level,
  wav: wav
};

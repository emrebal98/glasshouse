'use strict';
var assert = require('assert');
var text = require('../server/lib/voice-text');

// The wake word heard at the start is dropped, as Whisper spells it.
assert.strictEqual(text.clean(' Hey LG, Netflix\'i aç.'), 'Netflix\'i aç.');
assert.strictEqual(text.clean('Hayalci, kendini kapat'), 'kendini kapat');
assert.strictEqual(text.clean('Hi LG sesi kıs'), 'sesi kıs');
assert.strictEqual(text.clean('Kendini kapat.'), 'Kendini kapat.');
assert.strictEqual(text.clean('Helga geldi'), 'Helga geldi');

// What Whisper invents on silence is no command.
assert.ok(text.invented('Altyazı M.K.'));
assert.ok(text.invented('altyazı: M.K.'));
assert.ok(text.invented('İzlediğiniz için teşekkürler.'));
assert.ok(text.invented('Abone olmayı unutmayın'));
assert.ok(text.invented(' ... '));
assert.ok(text.invented(''));
assert.ok(!text.invented('Netflix\'i aç'));

console.log('ALL test-voice-text.js assertions passed!');

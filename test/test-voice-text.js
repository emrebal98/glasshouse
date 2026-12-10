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

var apps = [{ id: 'netflix', title: 'Netflix' }, { id: 'youtube.leanback.v4', title: 'YouTube' }];
var inputs = { hdmi1: 'PlayStation', hdmi2: 'HDMI 2' };
var tools = text.tools(apps, inputs);
var names = tools.map(function (t) { return t.function.name; });
assert.deepEqual(names, ['launchApp', 'closeApp', 'input', 'volume', 'volumeStep', 'mute',
  'media', 'powerOff', 'screenOff', 'sleepTimer', 'say']);
assert.deepEqual(tools[0].function.parameters.properties.appId['enum'], ['netflix', 'youtube.leanback.v4']);
assert.ok(/netflix = Netflix/.test(tools[0].function.description));
assert.deepEqual(tools[2].function.parameters.properties.id['enum'], ['hdmi1', 'hdmi2', 'livetv']);

function call(name, args) { return { 'function': { name: name, arguments: JSON.stringify(args) } }; }
var fg = 'com.webos.app.livetv';
assert.deepEqual(text.toControl(call('launchApp', { appId: 'netflix' }), fg), { action: 'launch_app', value: 'netflix' });
assert.deepEqual(text.toControl(call('closeApp', {}), fg), { action: 'closeApp', value: fg });
assert.deepEqual(text.toControl(call('input', { id: 'hdmi1' }), fg), { action: 'input', value: 'hdmi1' });
assert.deepEqual(text.toControl(call('volume', { level: 140 }), fg), { action: 'volume', value: 100 });
assert.deepEqual(text.toControl(call('volumeStep', { delta: -5 }), fg), { action: 'volumeStep', value: -5 });
assert.deepEqual(text.toControl(call('mute', { on: true }), fg), { action: 'mute', value: true });
assert.deepEqual(text.toControl(call('media', { key: 'pause' }), fg), { action: 'media', value: 'pause' });
assert.deepEqual(text.toControl(call('powerOff', {}), fg), { action: 'powerOff', value: null });
assert.deepEqual(text.toControl(call('screenOff', {}), fg), { action: 'screenOff', value: null });
// Minutes round to the TV's own steps.
assert.deepEqual(text.toControl(call('sleepTimer', { minutes: 45 }), fg), { action: 'sleepTimer', value: '30' });
assert.deepEqual(text.toControl(call('sleepTimer', { minutes: 0 }), fg), { action: 'sleepTimer', value: 'off' });
assert.deepEqual(text.toControl(call('sleepTimer', { minutes: 500 }), fg), { action: 'sleepTimer', value: '120' });
assert.deepEqual(text.toControl(call('say', { text: 'Bilmiyorum' }), fg), { say: 'Bilmiyorum' });
// A broken call is no control.
assert.strictEqual(text.toControl({ 'function': { name: 'launchApp', arguments: '{' } }, fg), null);
assert.strictEqual(text.toControl(call('format', {}), fg), null);

assert.ok(/Türkçe|Turkish/.test(text.prompt('tr')));

console.log('ALL test-voice-text.js assertions passed!');

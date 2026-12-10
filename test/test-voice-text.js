'use strict';
var assert = require('assert');
var text = require('../server/lib/voice-text');

// The wake word heard at the start is dropped, as Whisper spells it.
assert.strictEqual(text.clean(' Hey LG, Netflix\'i aç.'), 'Netflix\'i aç.');
assert.strictEqual(text.clean('Hayalci, kendini kapat'), 'kendini kapat');
assert.strictEqual(text.clean('Hi LG sesi kıs'), 'sesi kıs');
assert.strictEqual(text.clean('Kendini kapat.'), 'Kendini kapat.');
assert.strictEqual(text.clean('Helga geldi'), 'Helga geldi');
assert.strictEqual(text.clean('Hayalcı, kendini kapat'), 'kendini kapat');
assert.strictEqual(text.clean('Hey, LG Netflix\'i aç'), 'Netflix\'i aç');
assert.strictEqual(text.clean('Hi, LG. Sesi aç'), 'Sesi aç');
assert.strictEqual(text.clean('Hey LG? Sesi kıs'), 'Sesi kıs');
assert.strictEqual(text.clean('Hey Elge: sesi kıs'), 'sesi kıs');
assert.strictEqual(text.clean('Hayal gücü'), 'Hayal gücü');
assert.strictEqual(text.clean('Hayalcılık güzel'), 'Hayalcılık güzel');
assert.strictEqual(text.clean('hey ali'), 'hey ali');
assert.strictEqual(text.clean('Hey LGçok'), 'Hey LGçok');

// What Whisper invents on silence is no command.
assert.ok(text.invented('Altyazı M.K.'));
assert.ok(text.invented('altyazı: M.K.'));
assert.ok(text.invented('İzlediğiniz için teşekkürler.'));
assert.ok(text.invented('Abone olmayı unutmayın'));
assert.ok(text.invented(' ... '));
assert.ok(text.invented(''));
assert.ok(!text.invented('Netflix\'i aç'));
assert.ok(text.invented('Bizi izlediğiniz için teşekkürler'));
assert.ok(text.invented('Dinlediğiniz için teşekkürler!'));
assert.ok(text.invented('Teşekkür ederim.'));
assert.ok(text.invented('Teşekkürler.'));
assert.ok(text.invented('Beni dinlediğiniz için teşekkür ederiz...'));
assert.ok(!text.invented('teşekkürler, sesi kıs'));
assert.ok(!text.invented('Teşekkürler sesi kıs'));
assert.ok(text.invented('Çok teşekkür ederim.'));
assert.ok(text.invented('çok teşekkürler'));
assert.ok(text.invented('Teşekkürler efendim.'));
assert.ok(!text.invented('Çok teşekkürler, sesi kıs'));

var apps = [{ id: 'netflix', title: 'Netflix' }, { id: 'youtube.leanback.v4', title: 'YouTube' }];
var inputs = { hdmi1: 'PlayStation', hdmi2: 'HDMI 2' };
var tools = text.tools(apps, inputs);
var names = tools.map(function (t) { return t.function.name; });
assert.deepEqual(names, ['launchApp', 'closeApp', 'input', 'volume', 'volumeStep', 'mute',
  'media', 'home', 'powerOff', 'screenOff', 'sleepTimer', 'say', 'youtubeSearch']);
assert.deepEqual(tools[0].function.parameters.properties.appId['enum'], ['netflix', 'youtube.leanback.v4']);
assert.ok(/netflix = Netflix/.test(tools[0].function.description));
assert.deepEqual(tools[2].function.parameters.properties.id['enum'], ['hdmi1', 'hdmi2', 'livetv']);
// No apps: the property has no enum at all, as an empty one is invalid JSON Schema.
var bare = text.tools([], {});
assert.deepEqual(bare[0].function.parameters.properties.appId, { type: 'string' });
assert.deepEqual(bare[2].function.parameters.properties.id['enum'], ['livetv']);

function call(name, args) { return { 'function': { name: name, arguments: JSON.stringify(args) } }; }
var fg = 'com.webos.app.livetv';
var ctx = { apps: apps, inputs: inputs, foregroundApp: fg };
assert.deepEqual(text.toControl(call('launchApp', { appId: 'netflix' }), ctx), { action: 'launch_app', value: 'netflix' });
assert.deepEqual(text.toControl(call('closeApp', {}), ctx), { action: 'closeApp', value: fg });
assert.deepEqual(text.toControl(call('input', { id: 'hdmi1' }), ctx), { action: 'input', value: 'hdmi1' });
assert.deepEqual(text.toControl(call('input', { id: 'livetv' }), ctx), { action: 'input', value: 'livetv' });
assert.deepEqual(text.toControl(call('volume', { level: 140 }), ctx), { action: 'volume', value: 100 });
assert.deepEqual(text.toControl(call('volume', { level: -3 }), ctx), { action: 'volume', value: 0 });
assert.deepEqual(text.toControl(call('volumeStep', { delta: -5 }), ctx), { action: 'volumeStep', value: -5 });
assert.deepEqual(text.toControl(call('mute', { on: true }), ctx), { action: 'mute', value: true });
assert.deepEqual(text.toControl(call('mute', { on: false }), ctx), { action: 'mute', value: false });
assert.deepEqual(text.toControl(call('media', { key: 'pause' }), ctx), { action: 'media', value: 'pause' });
assert.deepEqual(text.toControl(call('home', {}), ctx), { action: 'rcu', value: 'home' });

// The TV is switched off only on words that ask for it: a misheard "sesi
// kapat" (mute) once turned it off.
function heard(words, lang) { return { apps: apps, inputs: inputs, foregroundApp: fg, words: words, lang: lang || 'tr' }; }
['Kendini kapat.', 'Hey LG, kendini kapat', 'Televizyonu kapat', "TV'yi kapat", 'Tiviyi kapat lütfen', 'Kapan.', 'kapan artık'].forEach(function (w) {
  assert.deepEqual(text.toControl(call('powerOff', {}), heard(w)), { action: 'powerOff', value: null }, w);
});
['Sesi kapat', 'Sesi kapat.', 'Kapat', 'Ekranı kapat', 'Netflix\'i kapat', 'Bu uygulamayı kapat', 'Kendini kapatma',
 'Televizyonun sesini kapat', 'sessize al', ''].forEach(function (w) {
  assert.strictEqual(text.toControl(call('powerOff', {}), heard(w)), null, w);
});
['Turn yourself off', 'Turn off the TV', 'Switch the television off', 'power off', 'Shut down'].forEach(function (w) {
  assert.deepEqual(text.toControl(call('powerOff', {}), heard(w, 'en')), { action: 'powerOff', value: null }, w);
});
['Turn off the sound', 'Turn the volume off', 'Turn off', 'Mute', 'Turn the screen off'].forEach(function (w) {
  assert.strictEqual(text.toControl(call('powerOff', {}), heard(w, 'en')), null, w);
});
assert.deepEqual(text.toControl(call('powerOff', {}), heard('Schalte den Fernseher aus', 'de')), { action: 'powerOff', value: null });
assert.deepEqual(text.toControl(call('powerOff', {}), heard('Éteins la télé', 'fr')), { action: 'powerOff', value: null });
assert.deepEqual(text.toControl(call('powerOff', {}), heard('Apaga la tele', 'es')), { action: 'powerOff', value: null });
assert.deepEqual(text.toControl(call('powerOff', {}), heard('Spegni la TV', 'it')), { action: 'powerOff', value: null });
assert.strictEqual(text.toControl(call('powerOff', {}), heard('Schalte den Ton aus', 'de')), null);
assert.strictEqual(text.toControl(call('powerOff', {}), ctx), null, 'no words, no power off');
assert.deepEqual(text.toControl(call('screenOff', {}), ctx), { action: 'screenOff', value: null });
// Minutes round to the TV's own steps.
assert.deepEqual(text.toControl(call('sleepTimer', { minutes: 45 }), ctx), { action: 'sleepTimer', value: '30' });
assert.deepEqual(text.toControl(call('sleepTimer', { minutes: 0 }), ctx), { action: 'sleepTimer', value: 'off' });
assert.deepEqual(text.toControl(call('sleepTimer', { minutes: 500 }), ctx), { action: 'sleepTimer', value: '120' });
assert.deepEqual(text.toControl(call('say', { text: 'Bilmiyorum' }), ctx), { say: 'Bilmiyorum' });
// say takes only a non-empty string, cut to 200 characters.
assert.strictEqual(text.toControl(call('say', { text: '   ' }), ctx), null);
assert.strictEqual(text.toControl(call('say', { text: 42 }), ctx), null);
assert.strictEqual(text.toControl(call('say', { text: ['a'] }), ctx), null);
assert.strictEqual(text.toControl(call('say', { text: { a: 1 } }), ctx), null);
assert.strictEqual(text.toControl(call('say', { text: new Array(300).join('a') }), ctx).say.length, 200);
// A broken call is no control.
assert.strictEqual(text.toControl({ 'function': { name: 'launchApp', arguments: '{' } }, ctx), null);
assert.strictEqual(text.toControl(call('format', {}), ctx), null);
// Missing or bad arguments never become a command: a missing level is not
// volume 0, a missing minutes is not "timer off", a missing on is not mute.
[
  call('volume', {}), call('volume', { level: 'loud' }), call('volume', { level: null }),
  call('mute', {}), call('mute', { on: 'true' }), call('mute', { on: 1 }),
  call('sleepTimer', {}), call('sleepTimer', { minutes: 'soon' }), call('sleepTimer', { minutes: null }),
  call('volumeStep', {}), call('volumeStep', { delta: 0 }), call('volumeStep', { delta: 'x' }),
  call('launchApp', { appId: 'com.evil.app' }), call('launchApp', {}), call('launchApp', { appId: 'constructor' }),
  call('input', { id: 'hdmi9' }), call('input', { id: 'toString' }), call('input', {}),
  call('media', { key: 'eject' }), call('media', {}),
  { 'function': { name: 'volume', arguments: 'null' } }
].forEach(function (c) { assert.strictEqual(text.toControl(c, ctx), null, c['function'].name + ' ' + c['function'].arguments); });
// No context means nothing to launch or switch to.
assert.strictEqual(text.toControl(call('launchApp', { appId: 'netflix' }), {}), null);
assert.strictEqual(text.toControl(call('closeApp', {}), {}), null);

// Only the inputs doControl takes are offered or run: a TV's AV or component input is not.
var switchable = ['hdmi1', 'hdmi2', 'hdmi3', 'hdmi4', 'livetv'];
var tvInputs = { hdmi1: 'PlayStation', av1: 'AV', comp1: 'Component' };
var offered = text.tools(apps, tvInputs, switchable)[2].function;
assert.deepEqual(offered.parameters.properties.id['enum'], ['hdmi1', 'livetv']);
assert.ok(!/av1|comp1/.test(offered.description), offered.description);
var tvCtx = { apps: apps, inputs: tvInputs, switchableInputs: switchable };
assert.strictEqual(text.toControl(call('input', { id: 'av1' }), tvCtx), null);
assert.deepEqual(text.toControl(call('input', { id: 'hdmi1' }), tvCtx), { action: 'input', value: 'hdmi1' });
assert.strictEqual(text.toControl(call('input', { id: 'hdmi2' }), tvCtx), null, 'not on this TV');
// Live TV only where doControl takes it.
assert.deepEqual(text.tools(apps, tvInputs, ['hdmi1'])[2].function.parameters.properties.id['enum'], ['hdmi1']);
assert.strictEqual(text.toControl(call('input', { id: 'livetv' }), { inputs: tvInputs, switchableInputs: ['hdmi1'] }), null);

// The languages the dashboard offers (assets/ui/voice.js) are the ones named to the model.
var uiSource = require('fs').readFileSync(require('path').join(__dirname, '../server/assets/ui/voice.js'), 'utf8');
var uiLangs = JSON.parse(uiSource.match(/const VOICE_LANGS = (\[.*\]);/)[1].replace(/'/g, '"')).map(function (l) { return l[0]; });
assert.deepEqual(uiLangs.slice().sort(), text.LANGS.slice().sort());
assert.ok(/Italian/.test(text.prompt('it')));

assert.ok(/Türkçe|Turkish/.test(text.prompt('tr')));
assert.ok(/constructor/.test(text.prompt('constructor')));
assert.ok(!/function/.test(text.prompt('constructor')));
assert.ok(/English/.test(text.prompt('tr')), 'mixed-language names are expected');
assert.ok(/never for the sound/.test(tools[8].function.description), tools[7].function.description);
assert.ok(/Sesi kapat/.test(tools[5].function.description), tools[5].function.description);

console.log('ALL test-voice-text.js assertions passed!');

assert.deepEqual(text.say('  hi  '), { say: 'hi' });
assert.deepEqual(text.say(new Array(300).join('a')), { say: new Array(201).join('a') });
assert.strictEqual(text.say('   '), null);
assert.strictEqual(text.say(null), null);
assert.strictEqual(text.say(5), null);

// Channels: offered only where there are some, matched by number then name.
var channels = [
  { id: 'c1', number: '1', name: 'TRT 1' }, { id: 'c5', number: '5', name: 'Kanal D' },
  { id: 'c7', number: '7', name: 'Show TV' }, { id: 'c10', number: '10', name: 'TRT 1 HD' }
];
var chanTools = text.tools(apps, inputs, undefined, channels);
var chanNames = chanTools.map(function (t) { return t.function.name; });
assert.ok(chanNames.indexOf('channel') !== -1 && chanNames.indexOf('channelStep') !== -1, chanNames.join());
assert.ok(/5 = Kanal D/.test(chanTools[chanNames.indexOf('channel')].function.description));
assert.strictEqual(names.indexOf('channel'), -1, 'no channels, no channel tool');
assert.strictEqual(text.tools(apps, inputs, undefined, []).map(function (t) { return t.function.name; }).indexOf('channelStep'), -1);
var many = [];
for (var n = 1; n <= 400; n++) many.push({ id: 'm' + n, number: String(n), name: 'Channel ' + n });
assert.ok(text.tools(apps, inputs, undefined, many)[chanNames.indexOf('channel')].function.description.length < 4000);

var chanCtx = { apps: apps, inputs: inputs, channels: channels };
function tune(v) { return text.toControl(call('channel', { channel: v }), chanCtx); }
assert.deepEqual(tune('5'), { action: 'openChannel', value: 'c5', name: 'Kanal D' });
assert.deepEqual(tune(5), { action: 'openChannel', value: 'c5', name: 'Kanal D' });
assert.deepEqual(tune('05'), { action: 'openChannel', value: 'c5', name: 'Kanal D' });
assert.deepEqual(tune('kanal d'), { action: 'openChannel', value: 'c5', name: 'Kanal D' });
assert.deepEqual(tune('KANAL-D'), { action: 'openChannel', value: 'c5', name: 'Kanal D' });
assert.deepEqual(tune('TRT 1'), { action: 'openChannel', value: 'c1', name: 'TRT 1' }, 'exact name before a longer one');
assert.deepEqual(tune('Show'), { action: 'openChannel', value: 'c7', name: 'Show TV' }, 'one channel starting so');
assert.strictEqual(tune('TRT'), null, 'two channels start so');
assert.strictEqual(tune('99'), null);
assert.strictEqual(tune('Star'), null);
assert.strictEqual(tune(''), null);
assert.strictEqual(text.toControl(call('channel', { channel: '5' }), { apps: apps, inputs: inputs }), null, 'no list');
assert.deepEqual(text.toControl(call('channelStep', { direction: 'up' }), chanCtx), { action: 'channel', value: 'up' });
assert.deepEqual(text.toControl(call('channelStep', { direction: 'down' }), chanCtx), { action: 'channel', value: 'down' });
assert.strictEqual(text.toControl(call('channelStep', { direction: 'sideways' }), chanCtx), null);

// YouTube's search: offered where YouTube is installed, with a query of some words.
var ytApps = apps;
var noYt = [{ id: 'netflix', title: 'Netflix' }];
assert.strictEqual(text.tools(noYt, inputs).map(function (t) { return t.function.name; }).indexOf('youtubeSearch'), -1, 'no YouTube, no search');
var ytCtx = { apps: ytApps, inputs: inputs };
assert.deepEqual(text.toControl(call('youtubeSearch', { query: '  kedi  videoları ' }), ytCtx), { action: 'youtubeSearch', value: 'kedi videoları' });
assert.strictEqual(text.toControl(call('youtubeSearch', { query: '' }), ytCtx), null);
assert.strictEqual(text.toControl(call('youtubeSearch', { query: 5 }), ytCtx), null);
assert.strictEqual(text.toControl(call('youtubeSearch', { query: 'kedi' }), { apps: noYt, inputs: inputs }), null, 'YouTube not installed');
assert.strictEqual(text.toControl(call('youtubeSearch', { query: new Array(300).join('a') }), ytCtx).value.length, 150);
assert.ok(/YouTube, a phrase that is not a command is a search/.test(text.prompt('tr', 'the app YouTube')));

// What is on screen, for the prompt.
assert.strictEqual(text.screen(null, apps), 'the Home screen');
assert.strictEqual(text.screen('netflix', apps), 'the app Netflix');
assert.strictEqual(text.screen('com.webos.app.livetv', apps, { number: '5', name: 'Kanal D' }), 'Live TV, channel 5 Kanal D');
assert.strictEqual(text.screen('com.webos.app.livetv', apps, null), 'Live TV');
assert.strictEqual(text.screen('com.webos.app.hdmi2', apps), 'the TV input HDMI 2');
assert.strictEqual(text.screen('some.app', apps), 'the app some.app');
var onLive = text.prompt('tr', 'Live TV, channel 5 Kanal D');
assert.ok(/On screen now: Live TV, channel 5 Kanal D\./.test(onLive), onLive);
assert.ok(/names an app, input or channel/.test(onLive), onLive);
assert.ok(!/On screen/.test(text.prompt('tr')));
console.log('ALL test-voice-text.js channel assertions passed!');

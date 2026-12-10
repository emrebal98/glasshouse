'use strict';
/*
 * lib/voice-text.js - what voice does with a transcript: clean it, and turn
 * it into one of Glasshouse's controls through an LLM's tool call.
 */

/*
 * "Hey LG" as Whisper wrote it at the start of a recording on a C3:
 * "Hey LG", "Hey, LG", "Hi LG", "Hayalci". The word end is spelt out because
 * \b only knows ASCII letters, so it saw one after "Hayalcı" in "Hayalcılık".
 */
var WAKE = /^\s*(?:(?:h[ae]y|hi)[\s,.!]*e?l\s*(?:ge|g|c[iı])|hayalc[iı])(?![A-Za-z0-9_ÇçĞğİıÖöŞşÜü])[\s,.!?:;]*/i;

// Lines Whisper is known to write for silence in Turkish, learnt from
// subtitle credits and video endings.
var INVENTED = [
  /^altyaz[ıi]/i,
  // [iİ]: JavaScript's /i does not fold the dotted capital İ to i.
  // Only as the whole utterance: "teşekkürler, sesi kıs" is a command.
  /^(?:(?:bizi|beni)\s+)?(?:(?:[iİ]zle|dinle)di[gğ]iniz\s+i[cç]in\s+)?(?:[cç]ok\s+)?te[sş]ekk[uü]r(?:ler|\s+eder[iı][mz])(?:\s+efendim)?[\s.,!?…]*$/i,
  /abone ol/i
];

function clean(s) {
  return String(s || '').replace(WAKE, '').trim();
}

function invented(s) {
  var t = String(s || '').trim();
  if (!/[0-9A-Za-zÀ-ÿĞğİıŞş]/.test(t)) return true;
  for (var i = 0; i < INVENTED.length; i++) if (INVENTED[i].test(t)) return true;
  return false;
}

function tool(name, description, properties, required) {
  return { type: 'function', 'function': { name: name, description: description,
    parameters: { type: 'object', properties: properties || {}, required: required || [] } } };
}

// An empty enum is invalid JSON Schema, which some services refuse the whole request for.
function idProperty(ids) {
  return ids.length ? { type: 'string', 'enum': ids } : { type: 'string' };
}

var MEDIA_KEYS = ['play', 'pause', 'stop', 'fastForward', 'rewind'];

/*
 * The tools, named for what the model is asked and mapped to doControl in toControl.
 * switchable: the input ids doControl('input') takes (tvweb passes them); the
 * TV's other inputs are not offered, as they could not be switched to.
 */
function tools(apps, inputs, switchable, channels) {
  var appIds = [], appNames = [], inputIds = [], inputNames = [], k;
  for (var i = 0; i < apps.length; i++) {
    appIds.push(apps[i].id);
    appNames.push(apps[i].id + ' = ' + apps[i].title);
  }
  for (k in inputs) {
    if (k !== 'livetv' && knownInput(inputs, k, switchable)) { inputIds.push(k); inputNames.push(k + ' = ' + inputs[k]); }
  }
  if (knownInput(inputs, 'livetv', switchable)) { inputIds.push('livetv'); inputNames.push('livetv = ' + (inputs && typeof inputs.livetv === 'string' ? inputs.livetv : 'Live TV')); }
  return [
    tool('launchApp', 'Open an app. Installed: ' + appNames.join(', '),
      { appId: idProperty(appIds) }, ['appId']),
    tool('closeApp', 'Close the app in front.'),
    tool('input', 'Switch the TV input. Inputs: ' + inputNames.join(', '),
      { id: idProperty(inputIds) }, ['id']),
    tool('volume', 'Set the volume to a level 0-100.', { level: { type: 'integer' } }, ['level']),
    tool('volumeStep', 'Change the volume by a number of steps, negative is quieter. "A bit" is 5.',
      { delta: { type: 'integer' } }, ['delta']),
    tool('mute', 'Mute or unmute the sound. "Sesi kapat" / "turn the sound off" mutes.', { on: { type: 'boolean' } }, ['on']),
    tool('media', 'Control playback.',
      { key: { type: 'string', 'enum': MEDIA_KEYS } }, ['key']),
    tool('home', 'Go to the Home screen, as the remote\'s Home button ("ana ekran", "ana sayfaya dön").'),
    tool('powerOff', 'Turn the whole TV off, only when asked to turn the TV itself off ("kendini kapat", ' +
      '"televizyonu kapat"); never for the sound, the screen or an app.'),
    tool('screenOff', 'Turn only the screen off; sound keeps playing.'),
    tool('sleepTimer', 'Turn the TV off after some minutes; 0 cancels.', { minutes: { type: 'integer' } }, ['minutes']),
    tool('say', 'Answer in one short sentence when no other tool fits.', { text: { type: 'string' } }, ['text'])
  ].concat(searchTools(apps), channelTools(channels));
}

var YOUTUBE = 'youtube.leanback.v4';
function hasApp(apps, id) {
  for (var i = 0; apps && i < apps.length; i++) if (apps[i] && apps[i].id === id) return true;
  return false;
}
function searchTools(apps) {
  if (!hasApp(apps, YOUTUBE)) return [];
  return [tool('youtubeSearch', 'Search YouTube for videos and show the results ("YouTube\'da kedi videoları ara"). ' +
    'In YouTube, a phrase that is not a command is a search.', { query: { type: 'string' } }, ['query'])];
}

// Up to CHANNELS_NAMED channels are listed to the model; any on the list can be tuned by number.
var CHANNELS_NAMED = 150;
function channelTools(channels) {
  if (!channels || !channels.length) return [];
  var named = [];
  for (var i = 0; i < channels.length && named.length < CHANNELS_NAMED; i++) {
    if (channels[i] && channels[i].number) named.push(channels[i].number + ' = ' + channels[i].name);
  }
  return [
    tool('channel', 'Tune Live TV to a channel, by its number or name. Channels: ' + named.join(', '),
      { channel: { type: 'string' } }, ['channel']),
    tool('channelStep', 'Go to the next (up) or previous (down) channel in Live TV.',
      { direction: { type: 'string', 'enum': ['up', 'down'] } }, ['direction'])
  ];
}

// For matching a spoken channel name: lower case, Turkish dotted and dotless i alike, letters and digits only.
function plain(s) {
  return String(s).replace(/İ/g, 'i').replace(/I/g, 'i').toLowerCase().replace(/ı/g, 'i').replace(/[^0-9a-zà-ÿğş]+/g, '');
}

// The channel asked for: by number, else by name, else the one channel whose name starts so.
function findChannel(channels, asked) {
  if (!channels || (typeof asked !== 'string' && !isNumber(asked))) return null;
  var said = String(asked).trim(), i;
  if (!said) return null;
  if (/^\d+$/.test(said)) {
    for (i = 0; i < channels.length; i++) if (/^\d+$/.test(channels[i].number) && Number(channels[i].number) === Number(said)) return channels[i];
  }
  for (i = 0; i < channels.length; i++) if (channels[i].number === said) return channels[i];
  var want = plain(said), starts = [];
  if (!want) return null;
  for (i = 0; i < channels.length; i++) {
    var name = plain(channels[i].name);
    if (name === want) return channels[i];
    if (name.indexOf(want) === 0) starts.push(channels[i]);
  }
  return starts.length === 1 ? starts[0] : null;
}

/*
 * What is in front, as the prompt names it. fg: the app id (null for Home);
 * channel: {number, name} while Live TV is; inputs: {hdmi2: 'PlayStation'}.
 */
function screen(fg, apps, channel, inputs) {
  if (!fg) return 'the Home screen';
  if (fg === LIVE_TV) return 'Live TV' + (channel && channel.number ? ', channel ' + channel.number + (channel.name ? ' ' + channel.name : '') : '');
  var hdmi = /^com\.webos\.app\.hdmi(\d)$/.exec(fg);
  if (hdmi) {
    var named = inputs && typeof inputs['hdmi' + hdmi[1]] === 'string' ? inputs['hdmi' + hdmi[1]] : 'HDMI ' + hdmi[1];
    return 'the TV input ' + named;
  }
  for (var i = 0; apps && i < apps.length; i++) if (apps[i] && apps[i].id === fg && apps[i].title) return 'the app ' + apps[i].title;
  return 'the app ' + fg;
}
var LIVE_TV = 'com.webos.app.livetv';

// The languages the owner may pick (routes refuses others, and the dashboard's
// list in assets/ui/voice.js must match), named to the model.
var LANG_NAMES = { tr: 'Turkish (Türkçe)', en: 'English', de: 'German', fr: 'French', es: 'Spanish', it: 'Italian' };

function prompt(lang, onScreen) {
  return 'You control an LG TV. The user spoke one command in ' + (Object.prototype.hasOwnProperty.call(LANG_NAMES, lang) ? LANG_NAMES[lang] : lang) +
    ', often with app names and other words in English. The text comes from speech recognition, so words may be ' +
    'misheard or spelt as they sound: pick what was most likely meant, matching names by sound. ' +
    'Call exactly one tool. Answer with say, in the same language, only if no other tool fits.' +
    (onScreen ? ' On screen now: ' + onScreen + '. Read a vague request for what is on screen: in Live TV "next", ' +
      '"back" or a bare number mean channels, in an app they mean playback; in YouTube, a phrase that is not a command is a search. A request that names an app, input or ' +
      'channel is followed as said, whatever is on screen.' : '');
}

var SLEEP_STEPS = [10, 30, 60, 90, 120];

function isNumber(n) { return typeof n === 'number' && isFinite(n); }

// A minutes count of 0 or less is an explicit "cancel", so 'off'.
function sleepValue(m) {
  if (m <= 0) return 'off';
  var chosen = SLEEP_STEPS[0];
  for (var i = 0; i < SLEEP_STEPS.length; i++) if (SLEEP_STEPS[i] <= m) chosen = SLEEP_STEPS[i];
  return String(chosen);
}

function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, Math.round(n))); }

function knownApp(apps, id) {
  for (var i = 0; i < (apps || []).length; i++) if (apps[i] && apps[i].id === id) return true;
  return false;
}

function knownInput(inputs, id, switchable) {
  if (switchable && switchable.indexOf(id) === -1) return false;
  return id === 'livetv' || !!(inputs && Object.prototype.hasOwnProperty.call(inputs, id));
}

/*
 * Whether the words ask for the TV itself to switch off. The model once took
 * "sesi kapat" (mute) for powerOff, and an unwanted power off is the one
 * command that cannot be taken back by voice, so it also needs the TV, or
 * the model itself, named with the verb, and no word for the sound, the
 * screen or an app. A language with no phrases here never powers off by voice.
 */
var POWER_PHRASES = {
  tr: { not: /(^|[^a-zçğıöşü])(ses|ekran|uygulama)/, yes: [
    /(^|\s)(kendini|kendin|televizyon\S*|tv\S*|t[iı]v[iı]\S*)\s+(\S+\s+)?kapat(?!ma)/,
    /(^|\s)kapan([\s.!?,]|$)/] },
  en: { not: /\b(sound|volume|audio|screen|picture|app|mute)\b/, yes: [
    /\b(turn|switch)\b.*\b(yourself|tv|television|telly)\b.*\boff\b/,
    /\b(turn|switch)\s+off\s+(the\s+)?(tv|television|telly)\b/,
    /\bpower\s+off\b/, /\bshut\s*down\b/] },
  de: { not: /(ton|lautstärke|bildschirm|bild\b|stumm)/, yes: [/(fernseher|fernsehen|tv|dich)\b.*\baus\b/, /(fernseher|tv)\b.*ausschalten/] },
  fr: { not: /(son\b|volume|écran|ecran)/, yes: [/[ée]tein[sd]?[- ]?(toi\b|(la|le)\s+(t[ée]l[ée]|tv|t[ée]l[ée]viseur))/] },
  es: { not: /(sonido|volumen|pantalla)/, yes: [/ap[aá]gate\b/, /apaga(r)?\s+(la\s+(tele|tv|televisi[oó]n)|el\s+televisor)/] },
  it: { not: /(audio|volume|suono|schermo)/, yes: [/\bspegniti\b/, /\bspegni\s+(la\s+(tv|tele|televisione)|il\s+televisore)/] }
};

function asksPowerOff(words, lang) {
  var p = Object.prototype.hasOwnProperty.call(POWER_PHRASES, lang) ? POWER_PHRASES[lang] : null;
  if (!p || typeof words !== 'string') return false;
  // toLowerCase turns İ into i and a combining dot, and I into i, not ı.
  var w = clean(words).replace(/İ/g, 'i').replace(/I/g, lang === 'tr' ? 'ı' : 'i').toLowerCase();
  if (p.not.test(w)) return false;
  for (var i = 0; i < p.yes.length; i++) if (p.yes[i].test(w)) return true;
  return false;
}

/*
 * The model's tool call as a doControl {action, value}, or {say}; null for
 * none. ctx: {apps: [{id, title}], inputs: {id: name}, switchableInputs, foregroundApp,
 * words, lang}, the
 * same lists tools() was given, so an app or input the model made up, or an
 * argument it left out, is no command rather than a guess.
 */
function toControl(call, ctx) {
  var fn = call && call['function'];
  if (!fn) return null;
  ctx = ctx || {};
  var a;
  try { a = JSON.parse(fn.arguments || '{}'); } catch (e) { return null; }
  if (!a || typeof a !== 'object') return null;
  switch (fn.name) {
    case 'launchApp':
      return typeof a.appId === 'string' && knownApp(ctx.apps, a.appId) ? { action: 'launch_app', value: a.appId } : null;
    case 'closeApp': return ctx.foregroundApp ? { action: 'closeApp', value: ctx.foregroundApp } : null;
    case 'input':
      return typeof a.id === 'string' && knownInput(ctx.inputs, a.id, ctx.switchableInputs) ? { action: 'input', value: a.id } : null;
    case 'volume': return isNumber(a.level) ? { action: 'volume', value: clamp(a.level, 0, 100) } : null;
    case 'volumeStep':
      if (!isNumber(a.delta)) return null;
      var step = clamp(a.delta, -100, 100);
      return step ? { action: 'volumeStep', value: step } : null;
    case 'mute': return typeof a.on === 'boolean' ? { action: 'mute', value: a.on } : null;
    case 'media': return MEDIA_KEYS.indexOf(a.key) !== -1 ? { action: 'media', value: a.key } : null;
    case 'channel':
      var ch = findChannel(ctx.channels, a.channel);
      return ch ? { action: 'openChannel', value: ch.id, name: ch.name || ch.number } : null;
    case 'youtubeSearch':
      var query = typeof a.query === 'string' ? a.query.replace(/\s+/g, ' ').trim().slice(0, 150) : '';
      return query && hasApp(ctx.apps, YOUTUBE) ? { action: 'youtubeSearch', value: query } : null;
    case 'channelStep': return a.direction === 'up' || a.direction === 'down' ? { action: 'channel', value: a.direction } : null;
    case 'home': return { action: 'rcu', value: 'home' };
    case 'powerOff': return asksPowerOff(ctx.words, ctx.lang) ? { action: 'powerOff', value: null } : null;
    case 'screenOff': return { action: 'screenOff', value: null };
    case 'sleepTimer': return isNumber(a.minutes) ? { action: 'sleepTimer', value: sleepValue(a.minutes) } : null;
    case 'say':
      return say(a.text);
  }
  return null;
}

// A spoken reply as {say}: a non-empty string, trimmed, at most 200 characters; else null.
function say(value) {
  var said = typeof value === 'string' ? value.trim() : '';
  return said ? { say: said.slice(0, 200) } : null;
}

module.exports = {
  LANGS: Object.keys(LANG_NAMES),
  tools: tools,
  toControl: toControl,
  say: say,
  prompt: prompt,
  screen: screen,
  clean: clean,
  invented: invented
};

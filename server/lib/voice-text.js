'use strict';
/*
 * lib/voice-text.js - what voice does with a transcript: clean it, and turn
 * it into one of Glasshouse's controls through an LLM's tool call.
 */

// "Hey LG" as Whisper wrote it at the start of a recording on a C3:
// "Hey LG", "Hi LG", "Hayalci".
var WAKE = /^\s*(h[ae]y|hi)\s*[ae]?l\s*(g|ci|cı|ce|ji)\b[\s,.!]*/i;

// Lines Whisper is known to write for silence in Turkish, learnt from
// subtitle credits and video endings.
var INVENTED = [
  /^altyaz[ıi]/i,
  // [iİ]: JavaScript's /i does not fold the dotted capital İ to i.
  /^([iİ]zledi[gğ]iniz i[cç]in )?te[sş]ekk[uü]rler[.!]*$/i,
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

// The tools, named for what the model is asked and mapped to doControl in toControl.
function tools(apps, inputs) {
  var appIds = [], appNames = [], inputIds = [], inputNames = [], k;
  for (var i = 0; i < apps.length; i++) {
    appIds.push(apps[i].id);
    appNames.push(apps[i].id + ' = ' + apps[i].title);
  }
  for (k in inputs) { inputIds.push(k); inputNames.push(k + ' = ' + inputs[k]); }
  if (inputIds.indexOf('livetv') === -1) { inputIds.push('livetv'); inputNames.push('livetv = Live TV'); }
  return [
    tool('launchApp', 'Open an app. Installed: ' + appNames.join(', '),
      { appId: { type: 'string', 'enum': appIds } }, ['appId']),
    tool('closeApp', 'Close the app in front.'),
    tool('input', 'Switch the TV input. Inputs: ' + inputNames.join(', '),
      { id: { type: 'string', 'enum': inputIds } }, ['id']),
    tool('volume', 'Set the volume to a level 0-100.', { level: { type: 'integer' } }, ['level']),
    tool('volumeStep', 'Change the volume by a number of steps, negative is quieter. "A bit" is 5.',
      { delta: { type: 'integer' } }, ['delta']),
    tool('mute', 'Mute or unmute.', { on: { type: 'boolean' } }, ['on']),
    tool('media', 'Control playback.',
      { key: { type: 'string', 'enum': ['play', 'pause', 'stop', 'fastForward', 'rewind'] } }, ['key']),
    tool('powerOff', 'Turn the TV off.'),
    tool('screenOff', 'Turn only the screen off; sound keeps playing.'),
    tool('sleepTimer', 'Turn the TV off after some minutes; 0 cancels.', { minutes: { type: 'integer' } }, ['minutes']),
    tool('say', 'Answer in one short sentence when no other tool fits.', { text: { type: 'string' } }, ['text'])
  ];
}

var LANG_NAMES = { tr: 'Turkish (Türkçe)', en: 'English', de: 'German', fr: 'French', es: 'Spanish' };

function prompt(lang) {
  return 'You control an LG TV. The user spoke one command in ' + (LANG_NAMES[lang] || lang) +
    '. Call exactly one tool. Answer with say, in the same language, only if no other tool fits.';
}

var SLEEP_STEPS = [10, 30, 60, 90, 120];

function sleepValue(minutes) {
  var m = Number(minutes) || 0;
  if (m <= 0) return 'off';
  var chosen = SLEEP_STEPS[0];
  for (var i = 0; i < SLEEP_STEPS.length; i++) if (SLEEP_STEPS[i] <= m) chosen = SLEEP_STEPS[i];
  return String(chosen);
}

function clamp(n, lo, hi) { n = Math.round(Number(n) || 0); return Math.max(lo, Math.min(hi, n)); }

// The model's tool call as a doControl {action, value}, or {say}; null for none.
function toControl(call, foregroundApp) {
  var fn = call && call['function'];
  if (!fn) return null;
  var a;
  try { a = JSON.parse(fn.arguments || '{}') || {}; } catch (e) { return null; }
  switch (fn.name) {
    case 'launchApp': return a.appId ? { action: 'launch_app', value: String(a.appId) } : null;
    case 'closeApp': return foregroundApp ? { action: 'closeApp', value: foregroundApp } : null;
    case 'input': return a.id ? { action: 'input', value: String(a.id) } : null;
    case 'volume': return { action: 'volume', value: clamp(a.level, 0, 100) };
    case 'volumeStep': return { action: 'volumeStep', value: clamp(a.delta, -100, 100) };
    case 'mute': return { action: 'mute', value: a.on !== false };
    case 'media': return a.key ? { action: 'media', value: String(a.key) } : null;
    case 'powerOff': return { action: 'powerOff', value: null };
    case 'screenOff': return { action: 'screenOff', value: null };
    case 'sleepTimer': return { action: 'sleepTimer', value: sleepValue(a.minutes) };
    case 'say': return a.text ? { say: String(a.text) } : null;
  }
  return null;
}

module.exports = {
  tools: tools,
  toControl: toControl,
  prompt: prompt,
  clean: clean,
  invented: invented
};

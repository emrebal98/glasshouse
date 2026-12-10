// The Remote tab's voice assistant section (lib/voice).

// The languages lib/voice-text names to the model (its LANG_NAMES, which the
// server checks a choice against), in their own words.
const VOICE_LANGS = [['tr', 'Türkçe'], ['en', 'English'], ['de', 'Deutsch'], ['fr', 'Français'], ['es', 'Español'], ['it', 'Italiano']];
let voiceView = null;
let voiceAiUrlShown = '';   // what the AI address field was filled with, to send it only when changed
let voiceEdited = false;    // a field typed in since the last fill, kept over a reload

async function voiceRequest(path, body) {
  try {
    const res = await fetch(api(path), body === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const r = await res.json();
    return r && typeof r === 'object' ? r : { ok: false };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function loadVoice() {
  const r = await voiceRequest('/api/voice');
  const box = q('disc-voice');
  // Only where the TV has voiceinput: elsewhere neither this nor the Remote tab is shown for it.
  const available = !!(r.ok && r.voice && r.voice.available);
  if (available !== voiceAvailable) { voiceAvailable = available; showRemoteTab(); }
  if (!available) { box.hidden = true; return; }
  box.hidden = false;
  renderVoice(r.voice, !voiceEdited);
}

function renderVoice(v, fillFields) {
  voiceView = v;
  q('voice-summary').textContent = v.enabled ? t('common.on', 'On') : t('common.off', 'Off');
  updateToggle('voice-enabled', { cls: v.enabled ? 'good' : 'idle', label: v.enabled ? t('common.on', 'On') : t('common.off', 'Off') });
  updateToggle('voice-livetext', { cls: v.liveText ? 'good' : 'idle', label: v.liveText ? t('common.on', 'On') : t('common.off', 'Off') });
  q('voice-sound-sel').value = v.sound;
  q('voice-sound-play').disabled = v.sound === 'off';
  q('voice-duck-sel').value = v.duck;

  const sel = q('voice-lang');
  const langs = VOICE_LANGS.some(l => l[0] === v.lang) ? VOICE_LANGS : VOICE_LANGS.concat([[v.lang, v.lang]]);
  sel.innerHTML = langs.map(l => `<option value="${esc(l[0])}">${esc(l[1])}</option>`).join('');
  sel.value = v.lang;

  const aiOwnKey = v.ai.keySet && !v.ai.usesSttKey;
  q('voice-stt-key').placeholder = v.stt.keySet ? t('remote.voice.key.saved', 'Saved') : '';
  q('voice-stt-key-hint').textContent = v.stt.keySet
    ? t('remote.voice.key.keep', 'Leave blank to keep it.')
    : t('remote.voice.key.plain', 'Stored on the TV in plain text.');
  q('voice-stt-clear').hidden = !v.stt.keySet;
  q('voice-ai-key').placeholder = aiOwnKey ? t('remote.voice.key.saved', 'Saved')
    : v.ai.usesSttKey ? t('remote.voice.key.usesStt', 'Uses the speech key') : '';
  q('voice-ai-key-hint').textContent = aiOwnKey
    ? t('remote.voice.key.keep', 'Leave blank to keep it.')
    : t('remote.voice.key.same', 'Empty: the speech-to-text key.');
  q('voice-ai-clear').hidden = !aiOwnKey;
  q('voice-ai-url').placeholder = v.stt.url;

  if (!fillFields) return;
  q('voice-stt-url').value = v.stt.url;
  q('voice-stt-model').value = v.stt.model;
  q('voice-stt-key').value = '';
  // The view gives the speech address where the AI has none. Shown, it would be
  // saved as the AI's own and stay when the speech address changes.
  voiceAiUrlShown = v.ai.url === v.stt.url && !aiOwnKey ? '' : v.ai.url;
  q('voice-ai-url').value = voiceAiUrlShown;
  q('voice-ai-model').value = v.ai.model;
  q('voice-ai-key').value = '';
  voiceEdited = false;
}

document.addEventListener('input', e => {
  if (e.target && e.target.closest && e.target.closest('#disc-voice') && e.target.id !== 'voice-test-text') voiceEdited = true;
});

async function voicePost(body, msgId) {
  const msg = q(msgId);
  msg.className = 'cfg-msg';
  msg.textContent = '';
  const r = await voiceRequest('/api/voice', body);
  if (!r.ok) {
    msg.className = 'cfg-msg bad';
    msg.textContent = r.error || t('remote.voice.saveFailed', 'Could not save');
    return false;
  }
  return true;
}

async function voiceToggle(field) {
  if (!voiceView) return;
  const btn = q(field === 'enabled' ? 'voice-enabled' : 'voice-livetext');
  btn.disabled = true;
  const ok = await voicePost({ [field]: !voiceView[field] }, 'voice-toggle-msg');
  btn.disabled = false;
  if (ok) await loadVoice();
}

// The start sound or the TV's sound while listening, saved as chosen.
async function voiceChoose(field, value) {
  if (!voiceView) return;
  const ok = await voicePost({ [field]: value }, 'voice-toggle-msg');
  await loadVoice();
  if (ok && field === 'sound') voiceSoundPlay();
}

let voiceSoundPreview = null;
function voiceSoundPlay() {
  const name = q('voice-sound-sel').value;
  if (name === 'off') return;
  if (voiceSoundPreview) voiceSoundPreview.pause();
  voiceSoundPreview = new Audio(api('/api/voice/sound?name=' + encodeURIComponent(name)));
  voiceSoundPreview.play().catch(() => {});
}

async function voiceSave() {
  const sttKey = q('voice-stt-key').value, aiKey = q('voice-ai-key').value;
  const aiUrl = q('voice-ai-url').value.trim();
  const body = {
    lang: q('voice-lang').value,
    stt: { url: q('voice-stt-url').value.trim(), model: q('voice-stt-model').value.trim() },
    ai: { model: q('voice-ai-model').value.trim() }
  };
  // A key is sent only when typed: empty keeps the one saved.
  if (sttKey) body.stt.key = sttKey;
  if (aiKey) body.ai.key = aiKey;
  if (aiUrl !== voiceAiUrlShown) body.ai.url = aiUrl;
  const btn = q('voice-save');
  btn.disabled = true;
  const ok = await voicePost(body, 'voice-msg');
  btn.disabled = false;
  if (!ok) return;
  voiceEdited = false;
  await loadVoice();
  const msg = q('voice-msg');
  msg.className = 'cfg-msg good';
  msg.textContent = t('remote.voice.saved', 'Saved');
}

async function voiceClearKey(part) {
  if (await voicePost({ [part]: { key: '' } }, 'voice-msg')) await loadVoice();
}

// launchApp {appId: netflix}: the tool and its arguments as the model gave them.
function voiceCallText(r) {
  if (!r.tool) return r.content || t('remote.voice.test.none', 'The model chose nothing.');
  let args = r.arguments;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch (e) { /* shown as given */ } }
  if (args && typeof args === 'object') {
    args = Object.keys(args).map(k => k + ': ' + (typeof args[k] === 'string' ? args[k] : JSON.stringify(args[k]))).join(', ');
    return args ? r.tool + ' {' + args + '}' : r.tool;
  }
  return args ? r.tool + ' ' + args : r.tool;
}

async function voiceTest() {
  const msg = q('voice-test-msg');
  const btn = q('voice-test-btn');
  btn.disabled = true;
  msg.className = 'cfg-msg';
  msg.textContent = t('remote.voice.test.asking', 'Asking the model…');
  const r = await voiceRequest('/api/voice/test', { text: q('voice-test-text').value });
  btn.disabled = false;
  if (!r.ok) {
    msg.className = 'cfg-msg bad';
    msg.textContent = r.error || t('remote.voice.test.failed', 'No answer');
    return;
  }
  msg.className = 'cfg-msg good';
  msg.textContent = voiceCallText(r);
}

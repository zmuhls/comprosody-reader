// Comprosody Lite browser app: library, reading pane, and a chunked player that
// highlights each word as it is spoken.

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

async function api(path, options = {}) {
  const res = await fetch(`/api${path}`, { credentials: 'same-origin', ...options });
  if (res.status === 401 && path !== '/login') { showLogin(); throw new Error('Sign in first'); }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Request failed (${res.status})`);
  }
  return res.status === 204 ? null : res.json();
}

function setStatus(text, isError = false) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('err', isError);
}

// ---------- Session ----------

function showLogin() { $('app').hidden = true; $('login').hidden = false; $('password').focus(); }

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').textContent = '';
  try {
    await api('/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('password').value }) });
    start();
  } catch (err) { $('login-error').textContent = err.message; }
});

// ---------- Library ----------

let docs = [];
let current = null; // { doc, chunks, spans: Map<offset, el>, offsets: number[] }

async function loadLibrary() {
  ({ docs } = await api('/docs'));
  const list = $('doc-list');
  list.replaceChildren(...docs.map((d) => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.setAttribute('aria-current', String(current?.doc.id === d.id));
    const pct = d.chars ? Math.min(100, Math.round((d.position / d.chars) * 100)) : 0;
    const minutes = Math.max(1, Math.round(d.chars / 5 / 160));
    b.innerHTML = '<span class="t"></span><span class="m"></span><span class="bar"><i></i></span>';
    b.querySelector('.t').textContent = d.title;
    b.querySelector('.m').textContent = `${minutes} min · ${pct}%`;
    b.querySelector('i').style.width = `${pct}%`;
    b.addEventListener('click', () => { openDoc(d.id); $('sidebar').classList.remove('open'); });
    li.append(b);
    return li;
  }));
  $('empty-library').hidden = docs.length > 0;
}

async function openDoc(id) {
  stop();
  const { doc, chunks } = await api(`/docs/${id}`);
  const reader = $('reader');
  const spans = new Map();
  const offsets = [];
  const frag = document.createDocumentFragment();
  // Paragraphs on blank lines; words are \S+ runs, matching the server.
  const paraRe = /[^\n]+(?:\n(?!\n)[^\n]*)*/g;
  for (const para of doc.text.matchAll(paraRe)) {
    const p = document.createElement('p');
    let last = 0;
    for (const w of para[0].matchAll(/\S+/g)) {
      if (w.index > last) p.append(para[0].slice(last, w.index));
      const s = document.createElement('span');
      s.className = 'w';
      const offset = para.index + w.index;
      s.dataset.o = String(offset);
      s.textContent = w[0];
      spans.set(offset, s);
      offsets.push(offset);
      p.append(s);
      last = w.index + w[0].length;
    }
    frag.append(p);
  }
  reader.replaceChildren(frag);
  current = { doc, chunks, spans, offsets };
  spokenUpTo = 0;
  $('doc-title').textContent = doc.title;
  $('delete-btn').hidden = false;
  store.set('lastDoc', id);
  const resume = nearestOffset(doc.position);
  if (resume !== undefined && doc.position > 0) {
    markSpoken(resume);
    spans.get(resume)?.scrollIntoView({ block: 'center' });
    setStatus('Resuming where you left off');
  } else {
    reader.scrollTop = 0;
    setStatus('');
  }
  cursor = doc.position;
  updateProgress(doc.position);
  loadLibrary();
}

function nearestOffset(pos) {
  const o = current?.offsets;
  if (!o?.length) return undefined;
  let lo = 0, hi = o.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (o[mid] <= pos) lo = mid; else hi = mid - 1; }
  return o[lo];
}

$('delete-btn').addEventListener('click', async () => {
  if (!current || !confirm(`Delete “${current.doc.title}”?`)) return;
  stop();
  await api(`/docs/${current.doc.id}`, { method: 'DELETE' });
  current = null;
  $('reader').innerHTML = '<div class="welcome"><p>Deleted.</p></div>';
  $('doc-title').textContent = 'Nothing open';
  $('delete-btn').hidden = true;
  loadLibrary();
});

// ---------- Add dialog ----------

let activeTab = 'text';
document.querySelectorAll('[role="tab"]').forEach((tab) => tab.addEventListener('click', () => {
  activeTab = tab.dataset.tab;
  document.querySelectorAll('[role="tab"]').forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
  document.querySelectorAll('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== activeTab; });
}));
$('new-btn').addEventListener('click', () => { $('add-error').textContent = ''; $('add-dialog').showModal(); });
$('add-submit').addEventListener('click', async () => {
  const btn = $('add-submit');
  $('add-error').textContent = '';
  btn.disabled = true;
  btn.textContent = 'Adding…';
  try {
    let result;
    if (activeTab === 'text') {
      result = await api('/docs/text', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: $('text-title').value, text: $('text-body').value }) });
    } else if (activeTab === 'url') {
      result = await api('/docs/url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: $('url-input').value }) });
    } else {
      const file = $('file-input').files[0];
      if (!file) throw new Error('Choose a file first');
      result = await api(`/docs/file?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
    }
    $('add-dialog').close();
    $('text-title').value = ''; $('text-body').value = ''; $('url-input').value = ''; $('file-input').value = '';
    await openDoc(result.id);
  } catch (err) {
    $('add-error').textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Add to library';
  }
});

// ---------- Settings ----------

let settings = null;
const providerRadios = () => [...document.querySelectorAll('input[name="provider"]')];

function showProviderSection(provider) {
  document.querySelectorAll('[data-prov]').forEach((s) => { s.hidden = s.dataset.prov !== provider; });
}
providerRadios().forEach((r) => r.addEventListener('change', () => showProviderSection(r.value)));

async function openSettings(message = '') {
  $('settings-error').textContent = message;
  try { settings = await api('/settings'); } catch (err) { $('settings-error').textContent = err.message; }
  if (settings) {
    providerRadios().forEach((r) => { r.checked = r.value === settings.provider; });
    showProviderSection(settings.provider);
    const el = settings.elevenlabs;
    $('el-key').value = '';
    $('el-key-state').textContent = el.keySet
      ? `Key saved (ending ${el.keyHint})${el.keySource === 'server' ? ', set as a Railway variable' : ''}.`
      : 'No key saved yet.';
    $('el-key-clear').hidden = el.keySource !== 'app';
    $('qwen-url').value = settings.qwen.url;
    $('qwen-token').value = '';
    $('qwen-token-state').textContent = settings.qwen.tokenSet ? 'A token is saved.' : '';
    $('qwen-voice').value = settings.qwen.voiceId;
  }
  $('sidebar').classList.remove('open');
  if (!$('settings-dialog').open) $('settings-dialog').showModal();
  if (settings && !settings.elevenlabs.keySet && settings.provider === 'elevenlabs') $('el-key').focus();
}

async function saveSettings(body) {
  await api('/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

$('settings-btn').addEventListener('click', () => openSettings());
$('settings-cancel').addEventListener('click', () => $('settings-dialog').close());
$('el-key-clear').addEventListener('click', async () => {
  if (!confirm('Remove the saved ElevenLabs key?')) return;
  try { await saveSettings({ clearElevenlabsKey: true }); await openSettings(); loadVoices(); }
  catch (err) { $('settings-error').textContent = err.message; }
});
$('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('settings-save');
  $('settings-error').textContent = '';
  const provider = providerRadios().find((r) => r.checked)?.value || 'elevenlabs';
  const body = { provider };
  if ($('el-key').value.trim()) body.elevenlabsApiKey = $('el-key').value.trim();
  if (provider === 'qwen') {
    body.qwenUrl = $('qwen-url').value.trim();
    body.qwenVoiceId = $('qwen-voice').value.trim();
    if ($('qwen-token').value.trim()) body.qwenToken = $('qwen-token').value.trim();
  }
  btn.disabled = true;
  btn.textContent = body.elevenlabsApiKey ? 'Checking key…' : 'Saving…';
  try {
    await saveSettings(body);
    $('el-key').value = '';
    $('qwen-token').value = '';
    $('settings-dialog').close();
    speechCache.clear();
    await loadVoices();
    if ($('voice').options.length) setStatus('Voice ready');
  } catch (err) {
    $('settings-error').textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save';
  }
});

// ---------- Voices & speed ----------

let voiceProvider = null;
async function loadVoices() {
  const select = $('voice');
  try {
    const { provider, defaultVoiceId, voices } = await api('/voices');
    voiceProvider = provider;
    if (!provider) {
      select.replaceChildren();
      const el = $('status');
      el.classList.add('err');
      el.textContent = 'No voice yet. ';
      const b = document.createElement('button');
      b.className = 'linkish';
      b.textContent = 'Add your ElevenLabs key';
      b.addEventListener('click', () => openSettings());
      el.append(b);
      return false;
    }
    const saved = store.get('voice', '');
    select.replaceChildren(...voices.map((v) => new Option(v.category === 'cloned' ? `★ ${v.name}` : v.name, v.id)));
    select.value = voices.some((v) => v.id === saved) ? saved : defaultVoiceId || voices[0]?.id || '';
    setStatus('');
    return true;
  } catch (err) { setStatus(err.message, true); return true; }
}
$('voice').addEventListener('change', () => {
  store.set('voice', $('voice').value);
  // Remember the pick as the default on every device too.
  if (voiceProvider === 'elevenlabs') saveSettings({ elevenlabsVoiceId: $('voice').value }).catch(() => {});
  speechCache.clear();
  if (playing) playFrom(cursor);
});
$('speed').value = store.get('speed', '1');
$('speed').addEventListener('change', () => {
  store.set('speed', $('speed').value);
  audio.playbackRate = Number($('speed').value);
});

// ---------- Player ----------

const audio = new Audio();
audio.preservesPitch = true;
let playing = false;
let chunkIndex = -1;
let words = []; // [{ o: absolute offset, start, end }] in seconds
let cursor = 0; // absolute char offset of the current word
let nowSpan = null;
let token = 0; // invalidates stale async work after stop/seek
const speechCache = new Map(); // `${docId}:${chunk}` -> Promise<speech>

function fetchSpeech(index) {
  const key = `${current.doc.id}:${index}`;
  if (!speechCache.has(key)) {
    const p = api(`/docs/${current.doc.id}/speech`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chunk: index, voiceId: $('voice').value }),
    });
    p.catch(() => speechCache.delete(key));
    speechCache.set(key, p);
  }
  return speechCache.get(key);
}

function chunkForOffset(pos) {
  const chunks = current.chunks;
  const i = chunks.findIndex((c) => pos < c.end);
  return i < 0 ? -1 : i;
}

async function playFrom(pos) {
  if (!current) return;
  const index = chunkForOffset(pos);
  if (index < 0) { stop(); setStatus('Finished'); return; }
  const my = ++token;
  playing = true;
  renderPlay();
  setStatus(speechCache.has(`${current.doc.id}:${index}`) ? '' : 'Generating voice…');
  let speech;
  try {
    speech = await fetchSpeech(index);
  } catch (err) {
    if (my === token) { stop(); setStatus(err.message, true); }
    return;
  }
  if (my !== token) return;
  chunkIndex = index;
  const base = speech.chunk.start;
  audio.src = speech.audioUrl;
  audio.playbackRate = Number($('speed').value);
  await new Promise((resolve) => audio.addEventListener('loadedmetadata', resolve, { once: true }));
  if (my !== token) return;
  const scale = speech.timing === 'estimated' ? audio.duration : 1;
  words = speech.words.map((w) => ({ o: base + w.charStart, start: w.start * scale, end: w.end * scale }));
  const startWord = words.find((w) => w.o >= pos) ?? words[0];
  audio.currentTime = pos > base ? startWord.start : 0;
  try { await audio.play(); } catch (err) { if (my === token) { stop(); setStatus('Tap play to start audio'); } return; }
  setStatus('');
  if (index + 1 < current.chunks.length) fetchSpeech(index + 1).catch(() => {});
  requestAnimationFrame(() => tick(my));
}

function tick(my) {
  if (my !== token || !playing) return;
  const t = audio.currentTime;
  let lo = 0, hi = words.length - 1, found = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (words[mid].start <= t) { found = mid; lo = mid + 1; } else hi = mid - 1; }
  if (found >= 0) highlight(words[found].o);
  requestAnimationFrame(() => tick(my));
}

function highlight(offset) {
  if (offset === cursor && nowSpan) return;
  cursor = offset;
  const span = current.spans.get(offset);
  if (!span || span === nowSpan) return;
  nowSpan?.classList.remove('now');
  markSpoken(offset);
  span.classList.add('now');
  nowSpan = span;
  const r = span.getBoundingClientRect();
  const view = $('reader').getBoundingClientRect();
  if (r.top < view.top + 40 || r.bottom > view.bottom - 80) span.scrollIntoView({ block: 'center', behavior: 'smooth' });
  updateProgress(offset);
  savePosition();
}

let spokenUpTo = 0; // index into current.offsets: words before it are greyed
function indexOfOffset(pos) {
  const o = current.offsets;
  let lo = 0, hi = o.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (o[mid] < pos) lo = mid + 1; else hi = mid; }
  return lo;
}
function markSpoken(offset) {
  // Touch only the words between the old and new cursor.
  const target = indexOfOffset(offset);
  const o = current.offsets;
  for (let i = Math.min(spokenUpTo, target); i < Math.max(spokenUpTo, target); i += 1) {
    current.spans.get(o[i]).classList.toggle('spoken', i < target);
  }
  spokenUpTo = target;
}

function updateProgress(offset) {
  const total = current?.doc.text.length || 1;
  $('progress-fill').style.width = `${Math.min(100, (offset / total) * 100)}%`;
}

let saveTimer = 0;
function savePosition() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = 0;
    if (!current) return;
    current.doc.position = cursor;
    api(`/docs/${current.doc.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ position: cursor }) }).catch(() => {});
  }, 4000);
}

function pause() {
  token += 1;
  playing = false;
  audio.pause();
  renderPlay();
  if (current) {
    current.doc.position = cursor;
    api(`/docs/${current.doc.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ position: cursor }) }).catch(() => {});
  }
}

function stop() {
  token += 1;
  playing = false;
  audio.pause();
  audio.removeAttribute('src');
  chunkIndex = -1;
  nowSpan?.classList.remove('now');
  nowSpan = null;
  speechCache.clear();
  renderPlay();
}

function renderPlay() {
  $('play-btn').textContent = playing ? '❚❚' : '▶';
  $('play-btn').setAttribute('aria-label', playing ? 'Pause' : 'Play');
}

audio.addEventListener('ended', () => {
  if (!playing || !current) return;
  const next = current.chunks[chunkIndex + 1];
  if (next) playFrom(next.start);
  else { pause(); cursor = 0; setStatus('Finished'); }
});

$('play-btn').addEventListener('click', () => {
  if (!current) return;
  if (playing) pause();
  else playFrom(cursor >= current.doc.text.length - 1 ? 0 : cursor);
});
function skip(direction) {
  if (!current) return;
  const i = Math.max(0, chunkForOffset(cursor));
  const target = direction < 0
    ? (cursor - current.chunks[i].start > 40 ? current.chunks[i] : current.chunks[Math.max(0, i - 1)])
    : current.chunks[i + 1];
  if (!target) return;
  cursor = target.start;
  markSpoken(cursor);
  updateProgress(cursor);
  if (playing) playFrom(cursor);
  else current.spans.get(nearestOffset(cursor))?.scrollIntoView({ block: 'center' });
}
$('back-btn').addEventListener('click', () => skip(-1));
$('fwd-btn').addEventListener('click', () => skip(1));

$('reader').addEventListener('click', (e) => {
  const span = e.target.closest?.('.w');
  if (!span || !current || window.getSelection()?.toString()) return;
  const offset = Number(span.dataset.o);
  cursor = offset;
  markSpoken(offset);
  playFrom(offset);
});

document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, select, dialog')) return;
  if (e.code === 'Space') { e.preventDefault(); $('play-btn').click(); }
  else if (e.code === 'ArrowLeft') skip(-1);
  else if (e.code === 'ArrowRight') skip(1);
});

$('menu-btn').addEventListener('click', () => $('sidebar').classList.toggle('open'));

if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => !playing && $('play-btn').click());
  navigator.mediaSession.setActionHandler('pause', () => playing && pause());
  navigator.mediaSession.setActionHandler('previoustrack', () => skip(-1));
  navigator.mediaSession.setActionHandler('nexttrack', () => skip(1));
}

// ---------- Boot ----------

async function start() {
  $('login').hidden = true;
  $('app').hidden = false;
  const [, hasVoice] = await Promise.all([loadLibrary(), loadVoices()]);
  if (hasVoice === false) openSettings('Paste your ElevenLabs API key to start reading.');
  const last = store.get('lastDoc', '');
  if (last && docs.some((d) => d.id === last)) openDoc(last);
}

(async () => {
  const session = await fetch('/api/session').then((r) => r.json()).catch(() => ({ authenticated: false }));
  if (session.authenticated) start(); else showLogin();
})();

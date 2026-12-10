// Comprosody Lite browser app: library, reading pane, and a chunked player that
// highlights each word as it is spoken.

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;

class ApiError extends Error {
  constructor(message, status = 0, retryable = false) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, { credentials: 'same-origin', ...options });
  } catch {
    throw new ApiError(navigator.onLine === false ? 'You are offline' : 'Could not reach the server', 0, true);
  }
  if (res.status === 401 && path !== '/login') { showLogin(); throw new ApiError('Sign in first', 401); }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(body.error || `Request failed (${res.status})`, res.status, body.retryable ?? res.status >= 500);
  }
  return res.status === 204 ? null : res.json();
}
const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Re-run a request that failed in a way worth retrying (a dropped connection, a busy server). */
async function withRetry(task, stillWanted = () => true) {
  const delays = [1200, 3500];
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await task();
    } catch (err) {
      if (!err.retryable || attempt >= delays.length || !stillWanted()) throw err;
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
  }
}

function setStatus(text, isError = false, action) {
  const el = $('status');
  el.classList.toggle('err', isError);
  el.textContent = text;
  if (action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'linkish';
    b.textContent = action.label;
    b.addEventListener('click', action.run);
    el.append(' ', b);
  }
}

// ---------- Session ----------

let authRequired = false;
function showLogin() { $('app').hidden = true; $('login').hidden = false; $('password').focus(); }

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').textContent = '';
  try {
    await api('/login', json('POST', { password: $('password').value }));
    $('password').value = '';
    start();
  } catch (err) { $('login-error').textContent = err.message; }
});
$('logout-btn').addEventListener('click', async () => {
  leaveDoc();
  await api('/logout', { method: 'POST' }).catch(() => {});
  $('settings-dialog').close();
  showLogin();
});

// ---------- Library ----------

let docs = [];
// The open document. Words are tracked by index: starts/ends are character
// offsets into doc.text, paraOf maps a word to its paragraph block.
let current = null; // { doc, chunks, paras, starts, ends, paraOf, visible, observer }
let openToken = 0;

function listenTime(chars) {
  const minutes = Math.max(1, Math.round(chars / 5 / 160));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function renderLibrary() {
  const q = $('doc-filter').value.trim().toLowerCase();
  const shown = q ? docs.filter((d) => d.title.toLowerCase().includes(q)) : docs;
  $('doc-list').replaceChildren(...shown.map((d) => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('aria-current', String(current?.doc.id === d.id));
    const pct = d.chars ? Math.min(100, Math.round((d.position / d.chars) * 100)) : 0;
    b.innerHTML = '<span class="t"></span><span class="m"></span><span class="bar"><i></i></span>';
    b.querySelector('.t').textContent = d.title;
    b.querySelector('.m').textContent = `${listenTime(d.chars)} · ${pct}%`;
    b.querySelector('i').style.width = `${pct}%`;
    b.addEventListener('click', () => { openDoc(d.id); $('sidebar').classList.remove('open'); });
    li.append(b);
    return li;
  }));
  $('doc-filter').hidden = docs.length < 6 && !q;
  $('empty-library').hidden = docs.length > 0;
  $('no-match').hidden = !(docs.length > 0 && shown.length === 0);
}
$('doc-filter').addEventListener('input', renderLibrary);

async function loadLibrary() {
  ({ docs } = await api('/docs'));
  renderLibrary();
}

function showWelcome(message) {
  const box = document.createElement('div');
  box.className = 'welcome';
  const p = document.createElement('p');
  p.textContent = message;
  box.append(p);
  $('reader').replaceChildren(box);
  $('doc-title').textContent = 'Nothing open';
  $('delete-btn').hidden = true;
  $('rename-btn').hidden = true;
  updateProgress(0);
}

/** Save the place in the open document and release its audio. Resolves once the place is saved. */
function leaveDoc() {
  const saved = flushPosition();
  stop();
  clearPrepared();
  current?.observer.disconnect();
  return saved;
}

/** Split one very long paragraph into blocks at sentence ends, so no single block is huge. */
function blockRanges(text) {
  const MAX = 4000;
  if (text.length <= MAX) return [[0, text.length]];
  const ranges = [];
  let pos = 0;
  while (text.length - pos > MAX) {
    const window = text.slice(pos, pos + 3000);
    let cut = -1;
    for (const mark of ['. ', '! ', '? ', '.\n', '.” ', '." ']) cut = Math.max(cut, window.lastIndexOf(mark) + mark.length);
    if (cut < 1000) cut = window.lastIndexOf(' ') + 1;
    if (cut < 1000) cut = window.length;
    ranges.push([pos, pos + cut]);
    pos += cut;
  }
  ranges.push([pos, text.length]);
  return ranges;
}

async function openDoc(id) {
  const my = ++openToken;
  const saved = leaveDoc();
  setStatus('Opening…');
  let data;
  try {
    await saved; // so reopening the same document comes back to the same place
    data = await api(`/docs/${id}`);
  } catch (err) {
    if (my !== openToken) return;
    setStatus(err.message, true);
    if (err.status === 404) { store.set('lastDoc', ''); current = null; showWelcome('That document is gone.'); loadLibrary().catch(() => {}); }
    return;
  }
  if (my !== openToken) return;
  const { doc, chunks } = data;

  // Each paragraph starts as plain text. A paragraph only gets one element
  // per word while it is near the screen, so a whole book stays light.
  const paras = [];
  const starts = [];
  const ends = [];
  const paraOf = [];
  const frag = document.createDocumentFragment();
  const paraRe = /[^\n]+(?:\n(?!\n)[^\n]*)*/g; // paragraphs are separated by blank lines
  for (const para of doc.text.matchAll(paraRe)) {
    const ranges = blockRanges(para[0]);
    ranges.forEach(([from, to], n) => {
      const text = para[0].slice(from, to);
      const first = starts.length;
      for (const w of text.matchAll(/\S+/g)) { // words are \S+ runs, matching the server
        starts.push(para.index + from + w.index);
        ends.push(para.index + from + w.index + w[0].length);
        paraOf.push(paras.length);
      }
      if (starts.length === first) return;
      const el = document.createElement('p');
      if (n < ranges.length - 1) el.className = 'run';
      el.dataset.p = String(paras.length);
      el.textContent = text;
      paras.push({ el, text, start: para.index + from, first, last: starts.length - 1, spans: null });
      frag.append(el);
    });
  }
  $('reader').replaceChildren(frag);

  const visible = new Set();
  const observer = new IntersectionObserver((entries) => {
    if (current?.observer !== observer) return;
    for (const entry of entries) {
      const pi = Number(entry.target.dataset.p);
      if (entry.isIntersecting) { visible.add(pi); upgrade(pi); } else { visible.delete(pi); downgrade(pi); }
    }
  }, { root: $('reader'), rootMargin: '700px 0px' });

  current = { doc, chunks, paras, starts, ends, paraOf, visible, observer };
  for (const para of paras) observer.observe(para.el);
  spokenUpTo = 0;
  nowIndex = -1;
  cursor = Math.min(doc.position, doc.text.length);
  savedPosition = cursor;
  $('doc-title').textContent = doc.title;
  document.title = `${doc.title} · Comprosody Lite`;
  $('delete-btn').hidden = false;
  $('rename-btn').hidden = false;
  store.set('lastDoc', id);
  if (cursor > 0 && starts.length) {
    const wi = wordAt(cursor);
    markSpoken(wi);
    scrollToSpan(spanFor(wi), false);
    setStatus('Resuming where you left off');
  } else {
    $('reader').scrollTop = 0;
    setStatus('');
  }
  updateProgress(cursor);
  updateMediaSession();
  renderLibrary();
}

$('delete-btn').addEventListener('click', async () => {
  if (!current || !confirm(`Delete “${current.doc.title}”?`)) return;
  const id = current.doc.id;
  openToken += 1;
  stop();
  clearPrepared();
  current.observer.disconnect();
  current = null;
  try {
    await api(`/docs/${id}`, { method: 'DELETE' });
    showWelcome('Deleted.');
    setStatus('');
  } catch (err) {
    showWelcome('');
    setStatus(err.message, true);
  }
  store.set('lastDoc', '');
  document.title = 'Comprosody Lite';
  loadLibrary().catch(() => {});
});

$('rename-btn').addEventListener('click', async () => {
  if (!current) return;
  const title = prompt('Rename this document', current.doc.title)?.trim();
  if (!title || title === current.doc.title) return;
  try {
    await api(`/docs/${current.doc.id}`, json('PATCH', { title }));
    current.doc.title = title;
    $('doc-title').textContent = title;
    document.title = `${title} · Comprosody Lite`;
    updateMediaSession();
    await loadLibrary();
  } catch (err) { setStatus(err.message, true); }
});

// ---------- Add dialog ----------

let activeTab = 'text';
document.querySelectorAll('[role="tab"]').forEach((tab) => tab.addEventListener('click', () => {
  activeTab = tab.dataset.tab;
  document.querySelectorAll('[role="tab"]').forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
  document.querySelectorAll('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== activeTab; });
}));
$('new-btn').addEventListener('click', () => { $('add-error').textContent = ''; $('sidebar').classList.remove('open'); $('add-dialog').showModal(); });

async function importFile(file) {
  if (file.size > MAX_UPLOAD_BYTES) throw new ApiError('That file is too large (the limit is 40 MB)');
  return api(`/docs/file?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
}

/** Open what was just imported, and say so if only its first part fit. */
async function showImported(result) {
  await loadLibrary().catch(() => {});
  await openDoc(result.id);
  if (result.truncated) setStatus('That was very long, so only the first part (about 330,000 words) was kept.');
}

$('add-submit').addEventListener('click', async () => {
  const btn = $('add-submit');
  $('add-error').textContent = '';
  btn.disabled = true;
  btn.textContent = activeTab === 'text' ? 'Adding…' : 'Reading…';
  try {
    let result;
    if (activeTab === 'text') {
      result = await api('/docs/text', json('POST', { title: $('text-title').value, text: $('text-body').value }));
    } else if (activeTab === 'url') {
      result = await api('/docs/url', json('POST', { url: $('url-input').value }));
    } else {
      const file = $('file-input').files[0];
      if (!file) throw new ApiError('Choose a file first');
      result = await importFile(file);
    }
    $('add-dialog').close();
    $('text-title').value = ''; $('text-body').value = ''; $('url-input').value = ''; $('file-input').value = '';
    await showImported(result);
  } catch (err) {
    $('add-error').textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Add to library';
  }
});

// Dropping a PDF, EPUB or text file anywhere on the page imports it.
addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
addEventListener('drop', async (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (!file || $('app').hidden) return;
  e.preventDefault();
  setStatus(`Reading ${file.name}…`);
  try {
    const result = await importFile(file);
    $('add-dialog').close();
    await showImported(result);
  } catch (err) { setStatus(err.message, true); }
});

// ---------- Settings ----------

let settings = null;
const providerRadios = () => [...document.querySelectorAll('input[name="provider"]')];
const count = (n) => Number(n).toLocaleString();

function showProviderSection(provider) {
  document.querySelectorAll('[data-prov]').forEach((s) => { s.hidden = s.dataset.prov !== provider; });
}
providerRadios().forEach((r) => r.addEventListener('change', () => {
  showProviderSection(r.value);
  $('settings-error').textContent = '';
  if (r.value === 'qwen') showVoiceStatus();
}));

async function showUsage() {
  $('usage-line').textContent = '';
  try {
    const u = await api('/usage');
    const parts = [];
    if (u.provider) {
      const resets = u.provider.resetsAt ? `, resets ${new Date(u.provider.resetsAt).toLocaleDateString()}` : '';
      parts.push(`ElevenLabs credits: ${count(u.provider.used)} of ${count(u.provider.limit)} used${resets}.`);
    }
    parts.push(`New audio today: ${count(u.today)} characters${u.dailyLimit ? ` of ${count(u.dailyLimit)} allowed` : ''}.`);
    parts.push(`Saved audio: ${Math.round(u.cache.bytes / 1048576)} MB.`);
    $('usage-line').textContent = parts.join(' ');
  } catch { /* usage is a nicety */ }
}

/** Says whether the Qwen voice server on the owner's computer is answering. */
async function showVoiceStatus() {
  const el = $('qwen-status');
  el.className = 'small-print status-line';
  el.textContent = 'Checking your voice server…';
  try {
    const s = await api('/voice-status?provider=qwen');
    if (s.online) {
      el.classList.add('ok');
      el.textContent = `Connected: ${s.model || 'Qwen3-TTS'}${s.device ? ` on ${s.device}` : ''}.`;
    } else if (s.configured) {
      el.classList.add('off');
      el.textContent = 'Your voice server is not answering. Start it on your computer and leave its window open.';
    } else {
      el.textContent = 'Not connected yet. Start the voice server on your computer; it connects by itself.';
    }
  } catch (err) {
    el.textContent = err.message;
  }
}
$('qwen-check').addEventListener('click', async () => {
  await showVoiceStatus();
  // A server that came up since the dialog opened also changes what is saved.
  settings = await api('/settings').catch(() => settings);
  if (settings) $('qwen-url').value = settings.qwen.url;
});

async function openSettings(message = '', firstRun = false) {
  $('settings-error').textContent = message;
  try { settings = await api('/settings'); } catch (err) { $('settings-error').textContent = err.message; }
  if (settings) {
    if (firstRun && settings.provider === 'elevenlabs') $('settings-error').textContent = 'Paste your ElevenLabs API key to start reading.';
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
  $('logout-btn').hidden = !authRequired;
  $('sidebar').classList.remove('open');
  if (!$('settings-dialog').open) $('settings-dialog').showModal();
  if (settings && !settings.elevenlabs.keySet && settings.provider === 'elevenlabs') $('el-key').focus();
  if (settings?.provider === 'qwen') showVoiceStatus();
  showUsage();
}

const saveSettings = (body) => api('/settings', json('PUT', body));

$('settings-btn').addEventListener('click', () => openSettings());
$('settings-cancel').addEventListener('click', () => $('settings-dialog').close());
$('el-key-clear').addEventListener('click', async () => {
  if (!confirm('Remove the saved ElevenLabs key?')) return;
  try { await saveSettings({ clearElevenlabsKey: true }); stop(); clearPrepared(); await openSettings(); loadVoices(); }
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
    stop();
    clearPrepared();
    const ready = await loadVoices();
    if (ready && $('voice').options.length) setStatus('Voice ready');
  } catch (err) {
    $('settings-error').textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save';
  }
});

// ---------- Voices & speed ----------

let voiceProvider = null;
/** Fills the voice menu. Resolves false when no voice provider is set up yet. */
async function loadVoices() {
  const select = $('voice');
  try {
    const { provider, defaultVoiceId, voices } = await withRetry(() => api('/voices'));
    voiceProvider = provider;
    if (!provider) {
      select.replaceChildren();
      setStatus('No voice yet.', true, { label: 'Open settings', run: () => openSettings() });
      return false;
    }
    const saved = store.get('voice', '');
    select.replaceChildren(...voices.map((v) => new Option(v.category === 'cloned' || v.category === 'professional' ? `★ ${v.name}` : v.name, v.id)));
    select.value = voices.some((v) => v.id === saved) ? saved : defaultVoiceId || voices[0]?.id || '';
    setStatus('');
    return true;
  } catch (err) {
    setStatus(err.message, true, { label: 'Open settings', run: () => openSettings() });
    return true;
  }
}
$('voice').addEventListener('change', () => {
  store.set('voice', $('voice').value);
  // Remember the pick as the default on every device too.
  if (voiceProvider === 'elevenlabs') saveSettings({ elevenlabsVoiceId: $('voice').value }).catch(() => {});
  const wasPlaying = playing;
  stop();
  clearPrepared();
  if (wasPlaying) playFrom(cursor);
});
const rate = () => Number($('speed').value) || 1;
$('speed').value = store.get('speed', '1');
$('speed').addEventListener('change', () => {
  store.set('speed', $('speed').value);
  audio.playbackRate = rate();
});

// ---------- Words on the page ----------

let cursor = 0; // character offset of the current word
let nowIndex = -1; // index of the word being spoken, or -1
let nowSpan = null;
let spokenUpTo = 0; // words before this index are greyed

/** Index of the word at or just before a character offset. */
function wordAt(pos) {
  const s = current.starts;
  let lo = 0, hi = s.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (s[mid] <= pos) lo = mid; else hi = mid - 1; }
  return lo;
}

/** Colour one paragraph for the current place: fully read, partly read, or unread. */
function paintPara(pi) {
  const para = current.paras[pi];
  const allSpoken = para.last < spokenUpTo;
  para.el.classList.toggle('spoken', allSpoken);
  if (para.spans) {
    for (let k = 0; k < para.spans.length; k += 1) para.spans[k].classList.toggle('spoken', !allSpoken && para.first + k < spokenUpTo);
  }
}

/** Give a paragraph one element per word, so words can be clicked and highlighted. */
function upgrade(pi) {
  const para = current.paras[pi];
  if (para.spans) return;
  const frag = document.createDocumentFragment();
  const spans = [];
  let last = 0;
  for (let wi = para.first; wi <= para.last; wi += 1) {
    const from = current.starts[wi] - para.start;
    const to = current.ends[wi] - para.start;
    if (from > last) frag.append(para.text.slice(last, from));
    const span = document.createElement('span');
    span.className = 'w';
    span.dataset.w = String(wi);
    span.textContent = para.text.slice(from, to);
    spans.push(span);
    frag.append(span);
    last = to;
  }
  if (last < para.text.length) frag.append(para.text.slice(last));
  para.el.replaceChildren(frag);
  para.spans = spans;
  paintPara(pi);
}

/** Return a paragraph that scrolled away to plain text. */
function downgrade(pi) {
  const para = current.paras[pi];
  if (!para.spans) return;
  if (nowIndex >= para.first && nowIndex <= para.last) return; // it holds the live highlight
  const selection = document.getSelection();
  if (selection && !selection.isCollapsed && selection.anchorNode && para.el.contains(selection.anchorNode)) return;
  para.el.textContent = para.text;
  para.spans = null;
  paintPara(pi);
}

function spanFor(wi) {
  const pi = current.paraOf[wi];
  upgrade(pi);
  return current.paras[pi].spans[wi - current.paras[pi].first];
}

function markSpoken(wi) {
  const last = current.starts.length - 1;
  if (last < 0) return;
  const a = current.paraOf[Math.min(spokenUpTo, wi, last)];
  const b = current.paraOf[Math.min(Math.max(spokenUpTo, wi), last)];
  spokenUpTo = wi;
  for (let pi = a; pi <= b; pi += 1) paintPara(pi);
}

// The sentence around the current word gets a soft background. Where the
// browser supports it this is one painted range; otherwise a class per word.
const paintRanges = typeof Highlight === 'function' && Boolean(globalThis.CSS?.highlights);
let sentence = null; // { from, to, before?: Range, after?: Range }
const SENTENCE_END = /[.!?…]["'”’)\]]*$/;
const ABBREVIATION = /^(mr|mrs|ms|dr|st|sr|jr|prof|vs|etc|no|vol|fig|e\.g|i\.e)\.$/i;

function endsSentence(k) {
  const word = current.doc.text.slice(current.starts[k], current.ends[k]);
  return SENTENCE_END.test(word) && !ABBREVIATION.test(word);
}
function sentenceBounds(i) {
  const { paraOf } = current;
  const pi = paraOf[i];
  let from = i;
  while (from > 0 && i - from < 120 && paraOf[from - 1] === pi && !endsSentence(from - 1)) from -= 1;
  let to = i;
  while (to < paraOf.length - 1 && to - i < 120 && !endsSentence(to) && paraOf[to + 1] === pi) to += 1;
  return { from, to };
}
function clearSentence() {
  if (!sentence) return;
  if (paintRanges) CSS.highlights.delete('sentence');
  else if (current) {
    const para = current.paras[current.paraOf[sentence.from]];
    for (let k = sentence.from; k <= sentence.to; k += 1) para?.spans?.[k - para.first]?.classList.remove('sent');
  }
  sentence = null;
}
function showSentence(i, span) {
  if (!sentence || i < sentence.from || i > sentence.to) {
    clearSentence();
    sentence = sentenceBounds(i);
    if (paintRanges) {
      sentence.before = new Range();
      sentence.after = new Range();
      CSS.highlights.set('sentence', new Highlight(sentence.before, sentence.after));
    } else {
      for (let k = sentence.from; k <= sentence.to; k += 1) spanFor(k).classList.add('sent');
    }
  }
  if (paintRanges) {
    // Two ranges around the current word, so its own colour stays on top.
    sentence.before.setStartBefore(spanFor(sentence.from));
    sentence.before.setEndBefore(span);
    sentence.after.setStartAfter(span);
    sentence.after.setEndAfter(spanFor(sentence.to));
  }
}

// Reading follows the voice, unless you scrolled away yourself a moment ago.
let lastUserScroll = 0;
let autoScrollUntil = 0;
$('reader').addEventListener('scroll', () => { if (Date.now() > autoScrollUntil) lastUserScroll = Date.now(); }, { passive: true });

function scrollToSpan(span, smooth = true) {
  if (!span) return;
  autoScrollUntil = Date.now() + 900;
  span.scrollIntoView({ block: 'center', behavior: smooth && !reducedMotion ? 'smooth' : 'auto' });
}
function keepInView(span) {
  if (document.hidden || Date.now() - lastUserScroll < 4000) return;
  const r = span.getBoundingClientRect();
  const view = $('reader').getBoundingClientRect();
  if (r.top < view.top + 40 || r.bottom > view.bottom - 80) scrollToSpan(span);
}

function highlightWord(wi) {
  if (wi === nowIndex && nowSpan?.isConnected) return;
  const previousPara = nowIndex >= 0 ? current.paraOf[nowIndex] : -1;
  nowSpan?.classList.remove('now');
  nowIndex = wi;
  cursor = current.starts[wi];
  markSpoken(wi);
  const span = spanFor(wi);
  span.classList.add('now');
  nowSpan = span;
  showSentence(wi, span);
  keepInView(span);
  const pi = current.paraOf[wi];
  if (previousPara >= 0 && previousPara !== pi && !current.visible.has(previousPara)) downgrade(previousPara);
  updateProgress(cursor);
  savePosition();
}

function updateProgress(offset) {
  const total = current?.doc.text.length || 1;
  $('progress-fill').style.width = `${Math.min(100, (offset / total) * 100)}%`;
}

// ---------- Saving your place ----------

let saveTimer = 0;
let savedPosition = -1;
function flushPosition(keepalive = false) {
  clearTimeout(saveTimer);
  saveTimer = 0;
  if (!current || cursor === savedPosition) return Promise.resolve();
  savedPosition = cursor;
  current.doc.position = cursor;
  const entry = docs.find((d) => d.id === current.doc.id);
  if (entry) {
    entry.position = cursor;
    // Keep the open document's row in the library in step, without redrawing the list.
    const row = document.querySelector('.doc-list [aria-current="true"]');
    const pct = entry.chars ? Math.min(100, Math.round((cursor / entry.chars) * 100)) : 0;
    if (row) {
      row.querySelector('.m').textContent = `${listenTime(entry.chars)} · ${pct}%`;
      row.querySelector('i').style.width = `${pct}%`;
    }
  }
  // keepalive lets the request finish even while the page is closing.
  return fetch(`/api/docs/${current.doc.id}`, { ...json('PATCH', { position: cursor }), credentials: 'same-origin', keepalive }).catch(() => {});
}
function savePosition() {
  if (!saveTimer) saveTimer = setTimeout(() => flushPosition(), 4000);
}
addEventListener('pagehide', () => flushPosition(true));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushPosition(true);
  else if (playing) { sync(); if (nowSpan) scrollToSpan(nowSpan, false); }
});

// ---------- Player ----------

const audio = new Audio();
audio.preservesPitch = true;
audio.preload = 'auto';
let audioKind = 'none'; // 'unlock' (a silent clip) or 'speech'
let unlocked = false;
let playing = false;
let chunkIndex = -1;
let words = []; // [{ i: word index, start, end }] with times in seconds
let token = 0; // invalidates stale async work after pause/seek
let audioErrors = 0;

// Each passage is fetched whole (timing plus audio) before it is needed, so
// moving to the next one needs no network at that moment.
const prepared = new Map(); // key -> { index, promise }
let prepGeneration = 0;
const speechKey = (index) => `${current.doc.id}:${$('voice').value}:${index}`;

function release(entry) {
  entry.promise.then((speech) => URL.revokeObjectURL(speech.url)).catch(() => {});
}
function clearPrepared() {
  prepGeneration += 1;
  for (const entry of prepared.values()) release(entry);
  prepared.clear();
}
function prepare(index) {
  const key = speechKey(index);
  if (!prepared.has(key)) {
    const generation = prepGeneration;
    const docId = current.doc.id;
    const voiceId = $('voice').value;
    const wanted = () => generation === prepGeneration;
    const promise = withRetry(async () => {
      const speech = await api(`/docs/${docId}/speech`, json('POST', { chunk: index, start: current?.chunks[index]?.start, voiceId }));
      let res;
      try {
        res = await fetch(speech.audioUrl, { credentials: 'same-origin' });
      } catch {
        throw new ApiError('The audio did not finish downloading', 0, true);
      }
      if (!res.ok) throw new ApiError('The audio could not be loaded', res.status, true);
      const blob = await res.blob();
      if (!wanted()) throw new ApiError('Cancelled');
      return { ...speech, url: URL.createObjectURL(blob) };
    }, wanted);
    promise.catch(() => { if (prepared.get(key)?.promise === promise) prepared.delete(key); });
    prepared.set(key, { index, promise });
    // Keep the passages around the current one; let the rest go.
    for (const [k, entry] of prepared) {
      if (Math.abs(entry.index - index) > 2) { release(entry); prepared.delete(k); }
    }
  }
  return prepared.get(key).promise;
}

function chunkForOffset(pos) {
  return current.chunks.findIndex((c) => pos < c.end);
}

/** Phones only allow audio that starts inside a tap. Start a silent clip in the tap; later starts are then allowed. */
function unlockAudio() {
  if (unlocked) return;
  unlocked = true;
  audioKind = 'unlock';
  audio.src = '/silence.mp3';
  audio.play().catch((err) => { if (err?.name === 'NotAllowedError') unlocked = false; });
}

function metadataReady(el, ms = 15000) {
  return new Promise((resolve, reject) => {
    const settle = (fn) => () => {
      clearTimeout(timer);
      el.removeEventListener('loadedmetadata', ok);
      el.removeEventListener('error', bad);
      fn();
    };
    const ok = settle(resolve);
    const bad = settle(() => reject(new ApiError('That audio could not be played', 0, true)));
    const timer = setTimeout(bad, ms);
    el.addEventListener('loadedmetadata', ok);
    el.addEventListener('error', bad);
  });
}

function setBusy(busy) {
  $('play-btn').classList.toggle('busy', busy);
  $('play-btn').setAttribute('aria-busy', String(busy));
}

function renderPlay() {
  $('play-btn').textContent = playing ? '❚❚' : '▶';
  $('play-btn').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  if (!playing) setBusy(false);
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
}

function fail(err) {
  token += 1;
  playing = false;
  audio.pause();
  renderPlay();
  flushPosition();
  if (err.status === 409 && current) {
    // The voice provider changed under this page: its passages are out of date.
    openDoc(current.doc.id).then(() => setStatus('The voice changed. Press play to continue.'));
  } else if (err.status === 503) setStatus(err.message || 'No voice yet.', true, { label: 'Open settings', run: () => openSettings() });
  else if (err.status === 401) setStatus('');
  else setStatus(err.message || 'Playback stopped', true, { label: 'Try again', run: () => playFrom(cursor) });
}

async function playFrom(pos) {
  if (!current) return;
  const index = chunkForOffset(pos);
  if (index < 0) { finish(); return; }
  const my = ++token;
  playing = true;
  renderPlay();
  unlockAudio();

  // Same passage already loaded: move within it instead of loading again.
  if (index === chunkIndex && audioKind === 'speech' && words.length && audio.readyState >= 1) {
    seekWithin(pos, current.chunks[index].start);
  } else {
    const ready = prepared.has(speechKey(index));
    setBusy(!ready);
    if (!ready) setStatus('Generating voice…');
    let speech;
    try {
      speech = await prepare(index);
    } catch (err) {
      if (my === token) fail(err);
      return;
    }
    if (my !== token) return;
    chunkIndex = index;
    audioKind = 'speech';
    audio.src = speech.url;
    audio.playbackRate = rate();
    try {
      await metadataReady(audio);
    } catch (err) {
      if (my === token) fail(err);
      return;
    }
    if (my !== token) return;
    const base = speech.chunk.start;
    // Estimated timing arrives as fractions of the clip; scale it to seconds.
    const length = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (speech.chunk.end - base) / 15;
    const scale = speech.timing === 'estimated' ? length : 1;
    words = speech.words.map((w) => ({ i: wordAt(base + w.charStart), start: w.start * scale, end: w.end * scale }));
    seekWithin(pos, base);
  }

  audio.playbackRate = rate();
  try {
    await audio.play();
  } catch (err) {
    if (my !== token) return;
    token += 1;
    playing = false;
    renderPlay();
    if (err?.name === 'NotAllowedError') { unlocked = false; setStatus('Tap play to start the audio'); }
    else fail(new ApiError('That audio could not be played', 0, true));
    return;
  }
  if (my !== token) return;
  audioErrors = 0;
  setBusy(false);
  setStatus('');
  updateMediaSession();
  // Stay ahead of the listener: one passage for a cloud voice, two for a home GPU,
  // whose passages are shorter and take longer to make.
  if (index + 1 < current.chunks.length) {
    prepare(index + 1)
      .then(() => { if (voiceProvider === 'qwen' && my === token && index + 2 < current.chunks.length) return prepare(index + 2); })
      .catch(() => {});
  }
  requestAnimationFrame(() => loop(my));
}

function seekWithin(pos, base) {
  if (!words.length) return;
  const target = pos > base ? (words.find((w) => current.starts[w.i] >= pos) ?? words[words.length - 1]) : words[0];
  try { audio.currentTime = pos > base ? target.start : 0; } catch { /* not seekable yet */ }
}

/** Move the highlight to the word being spoken right now. */
function sync() {
  if (!playing || audioKind !== 'speech' || !words.length || !current) return;
  const t = audio.currentTime;
  let lo = 0, hi = words.length - 1, found = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (words[mid].start <= t) { found = mid; lo = mid + 1; } else hi = mid - 1; }
  if (found >= 0) highlightWord(words[found].i);
}
function loop(my) {
  if (my !== token || !playing) return;
  sync();
  requestAnimationFrame(() => loop(my));
}
// Animation frames stop in a background tab; this keeps your place moving there.
audio.addEventListener('timeupdate', () => { if (document.hidden) sync(); });

function pause() {
  token += 1;
  playing = false;
  audio.pause();
  renderPlay();
  flushPosition();
  renderLibrary();
}

function stop() {
  token += 1;
  playing = false;
  audio.pause();
  audio.removeAttribute('src');
  audioKind = 'none';
  chunkIndex = -1;
  words = [];
  nowSpan?.classList.remove('now');
  nowSpan = null;
  nowIndex = -1;
  clearSentence();
  renderPlay();
}

function finish() {
  pause();
  setStatus('Finished');
}

audio.addEventListener('ended', () => {
  if (audioKind !== 'speech' || !playing || !current) return;
  const next = current.chunks[chunkIndex + 1];
  if (next) playFrom(next.start);
  else finish();
});
audio.addEventListener('waiting', () => { if (audioKind === 'speech' && playing) setStatus('Buffering…'); });
audio.addEventListener('playing', () => { if (audioKind === 'speech' && $('status').textContent === 'Buffering…') setStatus(''); });
audio.addEventListener('error', () => {
  if (audioKind !== 'speech' || !playing || !current) return;
  // Drop the loaded passage and fetch it once more before giving up.
  const key = speechKey(chunkIndex);
  const entry = prepared.get(key);
  if (entry) { release(entry); prepared.delete(key); }
  chunkIndex = -1;
  if ((audioErrors += 1) <= 1) playFrom(cursor);
  else fail(new ApiError('That audio could not be played', 0, true));
});

$('play-btn').addEventListener('click', () => {
  if (!current || !current.starts.length) return;
  if (playing) { pause(); return; }
  const lastWord = current.starts[current.starts.length - 1];
  playFrom(chunkForOffset(cursor) < 0 || cursor >= lastWord ? 0 : cursor);
});
function skip(direction) {
  if (!current || !current.chunks.length) return;
  const found = chunkForOffset(cursor);
  const i = found < 0 ? current.chunks.length - 1 : found;
  const target = direction < 0
    ? (cursor - current.chunks[i].start > 40 ? current.chunks[i] : current.chunks[Math.max(0, i - 1)])
    : current.chunks[i + 1];
  if (!target) return;
  cursor = target.start;
  const wi = wordAt(cursor);
  markSpoken(wi);
  updateProgress(cursor);
  lastUserScroll = 0;
  if (playing) playFrom(cursor);
  else { scrollToSpan(spanFor(wi), false); savePosition(); }
}
$('back-btn').addEventListener('click', () => skip(-1));
$('fwd-btn').addEventListener('click', () => skip(1));

$('reader').addEventListener('click', (e) => {
  const span = e.target.closest?.('.w');
  if (!span || !current || !document.getSelection()?.isCollapsed) return;
  const wi = Number(span.dataset.w);
  cursor = current.starts[wi];
  markSpoken(wi);
  lastUserScroll = 0;
  playFrom(cursor);
});

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest('input, textarea, select, button, dialog')) return;
  if (e.code === 'Space') { e.preventDefault(); $('play-btn').click(); }
  else if (e.code === 'ArrowLeft') skip(-1);
  else if (e.code === 'ArrowRight') skip(1);
});

$('menu-btn').addEventListener('click', () => $('sidebar').classList.toggle('open'));
document.querySelector('.main').addEventListener('click', (e) => {
  if (!e.target.closest('#menu-btn')) $('sidebar').classList.remove('open');
}, true);

function updateMediaSession() {
  if (!('mediaSession' in navigator) || !current || typeof MediaMetadata !== 'function') return;
  navigator.mediaSession.metadata = new MediaMetadata({ title: current.doc.title, artist: 'Comprosody Lite' });
}
if ('mediaSession' in navigator) {
  const handle = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* unsupported action */ } };
  handle('play', () => { if (!playing) $('play-btn').click(); });
  handle('pause', () => { if (playing) pause(); });
  handle('previoustrack', () => skip(-1));
  handle('nexttrack', () => skip(1));
  handle('seekbackward', () => skip(-1));
  handle('seekforward', () => skip(1));
}

addEventListener('offline', () => setStatus('You are offline', true));
addEventListener('online', () => { if ($('status').textContent === 'You are offline') setStatus(''); });

// ---------- Boot ----------

async function start() {
  $('login').hidden = true;
  $('app').hidden = false;
  let hasVoice = true;
  try {
    [, hasVoice] = await Promise.all([loadLibrary(), loadVoices()]);
  } catch (err) {
    if (err.status !== 401) setStatus(err.message, true, { label: 'Try again', run: () => start() });
    return;
  }
  if (hasVoice === false) openSettings('', true);
  const last = store.get('lastDoc', '');
  if (last && docs.some((d) => d.id === last)) openDoc(last);
}

(async () => {
  let session = null;
  for (let attempt = 0; attempt < 3 && !session; attempt += 1) {
    session = await fetch('/api/session', { credentials: 'same-origin' }).then((r) => r.json()).catch(() => null);
    if (!session) await new Promise((r) => setTimeout(r, 800));
  }
  if (!session) {
    // The server did not answer. Show the app shell with a way to try again.
    $('app').hidden = false;
    setStatus('Could not reach the server', true, { label: 'Try again', run: () => location.reload() });
    return;
  }
  authRequired = Boolean(session.required);
  if (session.authenticated) start(); else showLogin();
})();

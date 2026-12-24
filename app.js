import { questionRequest, extractAnswer } from './prompts.js';
import { marked } from 'https://esm.sh/marked';
import DOMPurify from 'https://esm.sh/dompurify';

const API_BASE = '/api/openai';
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const POLL_INTERVAL_MS = 1500;
const POLL_MAX_ATTEMPTS = 60;

const state = {
  apiKey: '',
  store: null,
  lastResponseId: null,
  readyFiles: new Set(),
};

const el = {
  apiKey: document.getElementById('api-key'),
  toggleKey: document.getElementById('toggle-key'),
  rememberKey: document.getElementById('remember-key'),
  dropzone: document.getElementById('dropzone'),
  fileInput: document.getElementById('file-input'),
  fileList: document.getElementById('file-list'),
  statusPill: document.getElementById('status-pill'),
  chatLog: document.getElementById('chat-log'),
  chatForm: document.getElementById('chat-form'),
  chatInput: document.getElementById('chat-input'),
  sendBtn: document.getElementById('send-btn'),
};

init();

function init() {
  const savedKey = sessionStorage.getItem('syllabusbot_key');
  if (savedKey) {
    el.apiKey.value = savedKey;
    state.apiKey = savedKey;
    el.rememberKey.checked = true;
  }

  el.apiKey.addEventListener('input', () => {
    state.apiKey = el.apiKey.value.trim();
    if (el.rememberKey.checked) persistKey();
  });

  el.rememberKey.addEventListener('change', () => {
    if (el.rememberKey.checked) persistKey();
    else sessionStorage.removeItem('syllabusbot_key');
  });

  el.toggleKey.addEventListener('click', () => {
    const isHidden = el.apiKey.type === 'password';
    el.apiKey.type = isHidden ? 'text' : 'password';
    el.toggleKey.setAttribute('aria-label', isHidden ? 'Hide key' : 'Show key');
  });

  el.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      el.fileInput.click();
    }
  });
  el.dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    el.dropzone.classList.add('is-dragover');
  });
  el.dropzone.addEventListener('dragleave', () => el.dropzone.classList.remove('is-dragover'));
  el.dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    el.dropzone.classList.remove('is-dragover');
    handleFiles(e.dataTransfer.files);
  });
  el.fileInput.addEventListener('change', () => {
    handleFiles(el.fileInput.files);
    el.fileInput.value = '';
  });

  el.chatForm.addEventListener('submit', onSubmitMessage);
}

function persistKey() {
  sessionStorage.setItem('syllabusbot_key', state.apiKey);
}

function setStatusPill(text, mode) {
  el.statusPill.innerHTML = mode === 'busy' ? `<span class="shimmer">${escapeHtml(text)}</span>` : escapeHtml(text);
  el.statusPill.className = 'status-pill ' + (mode ? `is-${mode}` : '');
}

function setChatEnabled(enabled) {
  el.chatInput.disabled = !enabled;
  el.sendBtn.disabled = !enabled;
}

async function apiFetch(path, options = {}) {
  if (!state.apiKey) throw new Error('Enter your OpenAI account key first.');
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${state.apiKey}`,
      ...(options.headers || {}),
    },
  });
  if (!res.ok) throw new Error(await describeError(res));
  return res.json();
}

async function describeError(res) {
  const raw = await res.text();
  try {
    const parsed = JSON.parse(raw);
    return `${res.status}: ${parsed.error?.message || raw}`;
  } catch (_) {
    return `${res.status}: ${raw || res.statusText || 'request failed'}`;
  }
}

function ensureVectorStore() {
  // All simultaneous uploads wait for the same store. A failed creation can retry.
  state.store ??= apiFetch('/vector_stores', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `syllabus-bot-${Date.now()}` }),
  }).catch(err => {
    state.store = null;
    throw err;
  });
  return state.store;
}

function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  for (const file of files) {
    if (file.type !== 'application/pdf') {
      addFileRow(file.name, 'error', 'Not a PDF');
      continue;
    }
    if (file.size > MAX_FILE_BYTES) {
      addFileRow(file.name, 'error', 'Over the 4 MiB limit');
      continue;
    }
    ingestFile(file);
  }
}

function addFileRow(name, status, label) {
  const li = document.createElement('li');
  li.className = 'file-item';
  li.dataset.name = name;
  li.innerHTML = `<span class="file-name">${escapeHtml(name)}</span><span class="file-status is-${status}">${renderStatusLabel(status, label)}</span>`;
  el.fileList.appendChild(li);
  return li;
}

function updateFileRow(row, status, label) {
  const badge = row.querySelector('.file-status');
  badge.className = `file-status is-${status}`;
  badge.innerHTML = renderStatusLabel(status, label);
}

function renderStatusLabel(status, label) {
  const isInProgress = status === 'uploading' || status === 'indexing';
  return isInProgress ? `<span class="shimmer">${escapeHtml(label)}</span>` : escapeHtml(label);
}

async function ingestFile(file) {
  const row = addFileRow(file.name, 'uploading', 'Uploading');
  try {
    if (!state.apiKey) throw new Error('Enter your OpenAI account key first.');
    const { id: vectorStoreId } = await ensureVectorStore();

    const form = new FormData();
    form.append('file', file);
    form.append('purpose', 'assistants');
    const uploaded = await apiFetch('/files', { method: 'POST', body: form });

    updateFileRow(row, 'indexing', 'Preparing for search');
    await apiFetch(`/vector_stores/${vectorStoreId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_id: uploaded.id }),
    });

    await pollFileReady(vectorStoreId, uploaded.id);
    updateFileRow(row, 'ready', 'Ready');
    state.readyFiles.add(uploaded.id);
    setStatusPill('Ready', 'ready');
    setChatEnabled(true);
  } catch (err) {
    updateFileRow(row, 'error', 'Failed');
    setStatusPill('Error', 'error');
    appendChatMessage('error', `Couldn’t prepare "${file.name}" for search. ${err.message}`);
  }
}

async function pollFileReady(vectorStoreId, fileId) {
  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    const info = await apiFetch(`/vector_stores/${vectorStoreId}/files/${fileId}`);
    if (info.status === 'completed') return;
    if (info.status === 'failed' || info.status === 'cancelled') {
      throw new Error(`File preparation ${info.status}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error('The file took too long to prepare. Try again.');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function onSubmitMessage(e) {
  e.preventDefault();
  const question = el.chatInput.value.trim();
  if (!question) return;
  if (!state.readyFiles.size) {
    appendChatMessage('error', 'Upload a syllabus and wait for Ready before asking a question.');
    return;
  }

  el.chatInput.value = '';
  appendChatMessage('user', question);
  setChatEnabled(false);
  setStatusPill('Thinking…', 'busy');
  const bubble = appendChatMessage('pending', 'Thinking...');

  try {
    const store = await state.store;
    const payload = questionRequest(store.id, question);
    if (state.lastResponseId) payload.previous_response_id = state.lastResponseId;

    const response = await apiFetch('/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const { text, sources } = extractAnswer(response, state.readyFiles);
    state.lastResponseId = response.id;
    bubble.className = 'msg bot';
    bubble.innerHTML = renderMarkdown(text);
    appendSources(bubble, sources);
  } catch (err) {
    bubble.remove();
    appendChatMessage('error', err.message);
  } finally {
    setChatEnabled(true);
    setStatusPill('Ready', 'ready');
    el.chatInput.focus();
  }
}

function appendChatMessage(kind, text, sources) {
  const empty = el.chatLog.querySelector('.chat-empty');
  if (empty) empty.remove();

  const bubble = document.createElement('div');
  bubble.className = `msg ${kind}`;
  bubble.textContent = text;
  appendSources(bubble, sources);

  el.chatLog.appendChild(bubble);
  el.chatLog.scrollTop = el.chatLog.scrollHeight;
  return bubble;
}

function appendSources(bubble, sources) {
  if (!sources || !sources.length) return;
  const sourcesEl = document.createElement('div');
  sourcesEl.className = 'sources';
  for (const name of sources) {
    const chip = document.createElement('span');
    chip.className = 'source-chip';
    chip.textContent = name;
    sourcesEl.appendChild(chip);
  }
  bubble.appendChild(sourcesEl);
}

function renderMarkdown(text) {
  return DOMPurify.sanitize(marked.parse(text));
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

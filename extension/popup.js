const $ = id => document.getElementById(id);
let windowId;

function say(text, isError) {
  const el = $('status');
  el.textContent = text;
  el.style.color = isError ? 'var(--danger)' : '';
  clearTimeout(say.t);
  say.t = setTimeout(() => (el.textContent = ''), 3500);
}

// Sends an action to the background worker; only reports success if it really succeeded.
async function act(msg, onOk) {
  try {
    const res = await chrome.runtime.sendMessage({ ...msg, windowId });
    if (!res?.ok) { say(res?.error || 'Something went wrong. Try again.', true); return null; }
    say(onOk(res));
    return res;
  } catch (e) { say(e.message, true); return null; }
}

async function renderSessions() {
  const { sessions = [] } = await chrome.storage.local.get('sessions');
  const ul = $('list');
  ul.replaceChildren();
  if (!sessions.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No saved sessions yet. Save one to restore it later.';
    ul.append(li);
    return;
  }
  const restored = r => `Restored ${r.restored} tabs${r.skipped ? `, skipped ${r.skipped}` : ''}.`;
  for (const s of sessions) {
    const li = document.createElement('li');
    li.innerHTML = '<div class="meta"><div class="t"></div><div class="s"></div></div>' +
      '<button title="Open in a new window">Restore</button><button title="Add to this window">Merge</button><button aria-label="Delete session">&times;</button>';
    li.querySelector('.t').textContent = s.name;
    li.querySelector('.s').textContent = `${s.tabs.length} tabs, ${s.groups.length} groups${s.kind === 'auto' ? ', auto-saved' : ''}`;
    const [restore, merge, del] = li.querySelectorAll('button');
    restore.onclick = () => act({ type: 'restore', id: s.id, mode: 'new' }, restored);
    merge.onclick = () => act({ type: 'restore', id: s.id, mode: 'current' }, restored);
    del.onclick = async () => {
      const { sessions: fresh = [] } = await chrome.storage.local.get('sessions');
      await chrome.storage.local.set({ sessions: fresh.filter(x => x.id !== s.id) });
      renderSessions();
    };
    ul.append(li);
  }
}

function setMode(mode) {
  document.querySelectorAll('.seg button').forEach(b => b.setAttribute('aria-checked', b.dataset.mode === mode));
}

function toggleProviderFields(provider) {
  $('cfg-gemini').hidden = provider !== 'gemini';
  $('cfg-ollama').hidden = provider !== 'ollama';
}

let aiPort = null;
function startAiGrouping() {
  const btn = $('ai-group');
  const stopBtn = $('ai-stop');
  const streamEl = $('ai-stream');
  const metaEl = $('ai-meta');

  aiPort?.disconnect();
  streamEl.textContent = '';
  streamEl.hidden = false;
  metaEl.hidden = false;
  metaEl.style.color = '';
  metaEl.textContent = 'Connecting…';
  btn.disabled = true;
  stopBtn.hidden = false;

  aiPort = chrome.runtime.connect({ name: 'ai-stream' });
  aiPort.onMessage.addListener(msg => {
    if (msg.type === 'attempt') {
      if (msg.attempt > 1) streamEl.textContent += `\n\n--- Retry ${msg.attempt}/${msg.maxAttempts} ---\n`;
      metaEl.textContent = `Streaming (attempt ${msg.attempt}/${msg.maxAttempts})…`;
    } else if (msg.type === 'chunk') {
      streamEl.textContent += msg.text;
      streamEl.scrollTop = streamEl.scrollHeight;
    } else if (msg.type === 'retry') {
      streamEl.textContent += `\n\n[Validation failed: ${msg.errors.join(' | ')}]`;
      metaEl.textContent = 'Validation failed; retrying once with errors…';
    } else if (msg.type === 'done') {
      btn.disabled = false;
      stopBtn.hidden = true;
      if (msg.ok) {
        const toks = msg.usage && (msg.usage.promptTokens || msg.usage.completionTokens)
          ? `, ${msg.usage.promptTokens}+${msg.usage.completionTokens} tok`
          : '';
        metaEl.textContent = `Grouped ${msg.groupedTabs} tabs into ${msg.groupsApplied} groups (attempt ${msg.attempt}, first token ${msg.ttftMs ?? '?'}ms, total ${msg.latencyMs}ms${toks}). ${msg.summary}`;
        say('AI grouping complete.');
      } else {
        metaEl.style.color = 'var(--danger)';
        metaEl.textContent = `Failed after ${msg.attempt} attempts (${msg.latencyMs}ms): ${(msg.errors || []).join(' | ')}`;
        say('AI validation failed. No tabs changed.', true);
      }
      aiPort?.disconnect();
      aiPort = null;
    } else if (msg.type === 'error') {
      btn.disabled = false;
      stopBtn.hidden = true;
      metaEl.style.color = 'var(--danger)';
      metaEl.textContent = msg.error;
      say(msg.error, true);
      aiPort?.disconnect();
      aiPort = null;
    }
  });
  aiPort.onDisconnect.addListener(() => {
    btn.disabled = false;
    stopBtn.hidden = true;
  });

  aiPort.postMessage({
    type: 'ai-group',
    windowId,
    instruction: $('ai-instruction').value.trim()
  });
}

(async () => {
  windowId = (await chrome.windows.getCurrent()).id;
  const s = await chrome.storage.sync.get({
    mode: 'domain',
    auto: false,
    rules: '',
    aiProvider: 'gemini',
    geminiModel: 'gemini-3.5-flash-lite',
    ollamaUrl: 'http://localhost:11434',
    ollamaModel: 'llama3.2',
    aiConsent: false
  });
  const local = await chrome.storage.local.get({ geminiApiKey: '' });

  setMode(s.mode); $('auto').checked = s.auto; $('rules').value = s.rules;
  $('ai-provider').value = s.aiProvider;
  $('ai-consent').checked = s.aiConsent;
  $('gemini-model').value = s.geminiModel;
  $('gemini-key').value = local.geminiApiKey;
  $('ollama-url').value = s.ollamaUrl;
  $('ollama-model').value = s.ollamaModel;
  toggleProviderFields(s.aiProvider);

  document.querySelectorAll('.seg button').forEach(b => b.onclick = () => { setMode(b.dataset.mode); chrome.storage.sync.set({ mode: b.dataset.mode }); });
  $('auto').onchange = e => chrome.storage.sync.set({ auto: e.target.checked });
  $('rules').onchange = e => chrome.storage.sync.set({ rules: e.target.value });

  $('ai-provider').onchange = e => { toggleProviderFields(e.target.value); chrome.storage.sync.set({ aiProvider: e.target.value }); };
  $('gemini-model').onchange = e => chrome.storage.sync.set({ geminiModel: e.target.value.trim() || 'gemini-3.5-flash-lite' });
  $('ai-consent').onchange = e => chrome.storage.sync.set({ aiConsent: e.target.checked });
  $('gemini-key').onchange = e => chrome.storage.local.set({ geminiApiKey: e.target.value.trim() });
  $('ollama-url').onchange = e => chrome.storage.sync.set({ ollamaUrl: e.target.value.trim() || 'http://localhost:11434' });
  $('ollama-model').onchange = e => chrome.storage.sync.set({ ollamaModel: e.target.value.trim() || 'llama3.2' });

  $('ai-group').onclick = async () => {
    await Promise.all([
      chrome.storage.sync.set({
        rules: $('rules').value,
        aiProvider: $('ai-provider').value,
        aiConsent: $('ai-consent').checked,
        geminiModel: $('gemini-model').value.trim() || 'gemini-3.5-flash-lite',
        ollamaUrl: $('ollama-url').value.trim() || 'http://localhost:11434',
        ollamaModel: $('ollama-model').value.trim() || 'llama3.2'
      }),
      chrome.storage.local.set({ geminiApiKey: $('gemini-key').value.trim() })
    ]);
    startAiGrouping();
  };
  $('ai-stop').onclick = () => { aiPort?.postMessage({ type: 'abort' }); };

  $('group').onclick = async () => {
    await chrome.storage.sync.set({ rules: $('rules').value });
    act({ type: 'group' }, () => 'Tabs grouped.');
  };
  $('ungroup').onclick = () => act({ type: 'ungroup' }, () => 'Groups removed.');
  $('save').onclick = async () => {
    const r = await act({ type: 'save', name: $('name').value.trim() },
      r => r.saved ? `Saved ${r.saved} tabs${r.skipped ? ` (${r.skipped} browser pages skipped)` : ''}.` : 'No saveable tabs in this window.');
    if (r) { $('name').value = ''; renderSessions(); }
  };
  $('dedupe').onclick = async () => {
    const r = await act({ type: 'dedupe' }, r => r.closed ? `Closed ${r.closed} duplicate tabs. Undo from Sessions.` : 'No duplicate tabs found.');
    if (r?.closed) renderSessions();
  };
  $('stale').onclick = async () => {
    const days = Number($('days').value);
    const r = await act({ type: 'stale', days }, r => r.closed ? `Closed ${r.closed} tabs unused for ${days}+ days. Undo from Sessions.` : `No tabs unused for ${days}+ days.`);
    if (r?.closed) renderSessions();
  };
  renderSessions();
})();

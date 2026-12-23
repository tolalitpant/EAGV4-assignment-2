importScripts('ai.js');

const COLORS = ['blue','cyan','green','yellow','orange','red','pink','purple','grey'];
const DEFAULTS = { mode: 'domain', auto: false, rules: '' };
const MAX_AI_TABS = 150; // keeps prompts small and fast

// Built-in topics. 'github.com' matches github.com and any subdomain; 'amazon.*' matches amazon.com, amazon.in, amazon.co.uk...
const TOPICS = {
  Dev:      ['github.com','gitlab.com','stackoverflow.com','localhost','developer.mozilla.org','npmjs.com','codepen.io','vercel.com'],
  AI:       ['claude.ai','chatgpt.com','gemini.google.com','perplexity.ai','huggingface.co'],
  Docs:     ['docs.google.com','drive.google.com','notion.so','sheets.google.com','office.com','dropbox.com'],
  Mail:     ['mail.google.com','outlook.live.com','outlook.office.com','proton.me'],
  Social:   ['twitter.com','x.com','facebook.com','instagram.com','linkedin.com','reddit.com','threads.net'],
  Video:    ['youtube.com','netflix.com','twitch.tv','primevideo.com','hotstar.com'],
  Shopping: ['amazon.*','flipkart.com','ebay.*','myntra.com','etsy.com'],
  News:     ['news.ycombinator.com','bbc.*','nytimes.com','theguardian.com','medium.com']
};
const esc = s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
const LABELS = '[a-z0-9-]+(?:\\.[a-z0-9-]+)*'; // dot-separated labels: no leading, trailing, or doubled dots
const hostRe = p => new RegExp('(^|\\.)' + esc(p).replace(/\*/g, LABELS) + '$');
const TOPIC_RES = Object.entries(TOPICS).map(([name, hosts]) => [name, hosts.map(hostRe)]);
// Custom keywords match whole words/path segments, so "atlas" matches "atlas-launch" but not "atlases".
const kwRe = k => new RegExp('(^|[^a-z0-9])' + esc(k) + '(?![a-z0-9])');

const getSettings = async () => ({ ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) });
const restorable = u => /^https?:\/\//i.test(u || '');
const colorFor = s => COLORS[[...s].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

// One rule per line:  Project Atlas: atlas, jira.com/atlas
function parseRules(text) {
  return text.split('\n').map(l => l.split(':')).filter(p => p.length >= 2 && p[0].trim())
    .map(p => ({
      name: p[0].trim(),
      res: p.slice(1).join(':').split(',').map(k => k.trim().toLowerCase()).filter(Boolean).map(kwRe)
    }));
}

function bucketFor(tab, mode, rules) {
  const url = tab.url || tab.pendingUrl || '';
  const host = hostOf(url);
  if (!host) return null;
  if (mode === 'domain') return host;
  const hay = (url + ' ' + (tab.title || '')).toLowerCase();
  for (const r of rules) if (r.res.some(re => re.test(hay))) return r.name;
  for (const [name, res] of TOPIC_RES) if (res.some(re => re.test(host))) return name;
  return null; // leave unmatched tabs alone
}

async function groupWindow(windowId) {
  const { mode, rules } = await getSettings();
  const parsed = parseRules(rules);
  const tabs = await chrome.tabs.query({ windowId, pinned: false });
  const buckets = new Map();
  for (const t of tabs) {
    const b = bucketFor(t, mode, parsed);
    if (b) buckets.set(b, [...(buckets.get(b) || []), t]);
  }
  const existing = await chrome.tabGroups.query({ windowId });
  for (const [title, list] of buckets) {
    if (mode === 'domain' && list.length < 2) continue; // one-tab groups are noise
    try {
      const found = existing.find(g => g.title === title);
      const tabIds = list.map(t => t.id);
      const groupId = await chrome.tabs.group({ tabIds, ...(found ? { groupId: found.id } : { createProperties: { windowId } }) });
      if (!found) await chrome.tabGroups.update(groupId, { title, color: colorFor(title) });
    } catch (e) { console.warn('Could not group', title, e); } // e.g. a tab closed mid-operation
  }
}

async function ungroupWindow(windowId) {
  const tabs = await chrome.tabs.query({ windowId });
  const ids = tabs.filter(t => t.groupId !== -1).map(t => t.id);
  if (ids.length) await chrome.tabs.ungroup(ids);
}

// ---- Sessions ----
async function snapshot(windowId, name, kind = 'manual') {
  const [tabs, groups] = await Promise.all([chrome.tabs.query({ windowId }), chrome.tabGroups.query({ windowId })]);
  const kept = tabs.filter(t => restorable(t.url));
  const usedGroups = groups.filter(g => kept.some(t => t.groupId === g.id)); // drop groups with no restorable tabs
  const gIndex = new Map(usedGroups.map((g, i) => [g.id, i]));
  if (!kept.length) return { skipped: tabs.length };
  return {
    skipped: tabs.length - kept.length,
    session: {
      id: crypto.randomUUID(), kind, ts: Date.now(),
      name: name || new Date().toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }),
      groups: usedGroups.map(g => ({ title: g.title, color: g.color, collapsed: g.collapsed })),
      tabs: kept.map(t => ({ url: t.url, title: t.title, pinned: t.pinned, group: gIndex.get(t.groupId) ?? -1 }))
    }
  };
}

async function saveSession(windowId, name, kind) {
  const { session, skipped } = await snapshot(windowId, name, kind);
  if (!session) return { saved: 0, skipped };
  let { sessions = [] } = await chrome.storage.local.get('sessions');
  sessions.unshift(session);
  const drop = new Set(sessions.filter(x => x.kind === 'auto').slice(5).map(x => x.id)); // keep last 5 autosaves
  sessions = sessions.filter(x => !drop.has(x.id));
  await chrome.storage.local.set({ sessions });
  return { saved: session.tabs.length, skipped };
}

// mode: 'new' opens a new window, 'current' merges into windowId. Tabs are tracked by created ID,
// so a failed tab never shifts which tabs end up in which group.
async function restoreSession(id, mode, windowId) {
  const { sessions = [] } = await chrome.storage.local.get('sessions');
  const s = sessions.find(x => x.id === id);
  if (!s) throw new Error('Session not found.');
  let target = windowId, blankTabId = null;
  if (mode !== 'current') {
    const win = await chrome.windows.create({ focused: true });
    target = win.id;
    blankTabId = win.tabs?.[0]?.id ?? null;
  }
  const opened = [];
  let skipped = 0;
  for (const item of s.tabs) {
    if (!restorable(item.url)) { skipped++; continue; }
    try {
      const tab = await chrome.tabs.create({ windowId: target, url: item.url, pinned: item.pinned, active: false });
      opened.push({ id: tab.id, item });
    } catch { skipped++; }
  }
  for (let i = 0; i < s.groups.length; i++) {
    const tabIds = opened.filter(o => o.item.group === i && !o.item.pinned).map(o => o.id);
    if (!tabIds.length) continue;
    try {
      const gid = await chrome.tabs.group({ tabIds, createProperties: { windowId: target } });
      await chrome.tabGroups.update(gid, { title: s.groups[i].title, color: s.groups[i].color, collapsed: s.groups[i].collapsed });
    } catch (e) { console.warn('Could not rebuild group', s.groups[i].title, e); }
  }
  if (blankTabId !== null && opened.length) chrome.tabs.remove(blankTabId).catch(() => {});
  if (!opened.length) throw new Error('None of the tabs in this session could be reopened.');
  return { restored: opened.length, skipped };
}

// ---- Cleanup ----
const TRACKING = /^(utm_|fbclid$|gclid$|msclkid$|mc_eid$|igshid$|ref_src$)/i;
function normalize(url) {
  try {
    const u = new URL(url);
    if (!/[\/!]/.test(u.hash)) u.hash = ''; // keep hash-routed pages (#/inbox) distinct, drop plain anchors
    [...u.searchParams.keys()].forEach(k => TRACKING.test(k) && u.searchParams.delete(k));
    u.searchParams.sort();
    return u.toString().replace(/\/$/, '').toLowerCase();
  } catch { return url; }
}

async function closeTabs(windowId, ids, label) {
  if (!ids.length) return { closed: 0 };
  await saveSession(windowId, `Before ${label}`, 'auto'); // safety net: restore from Sessions if you close something you needed
  await chrome.tabs.remove(ids);
  return { closed: ids.length };
}

async function closeDuplicates(windowId) {
  const tabs = await chrome.tabs.query({ windowId });
  const rank = t => (t.pinned ? 2 : 0) + (t.active ? 1 : 0); // prefer keeping pinned, then active
  const better = (a, b) => rank(a) !== rank(b) ? rank(a) > rank(b) : (a.lastAccessed || 0) > (b.lastAccessed || 0); // tie: most recently used
  const seen = new Map(), close = [];
  for (const t of tabs) {
    if (!restorable(t.url)) continue;
    const key = normalize(t.url), keep = seen.get(key);
    if (!keep) seen.set(key, t);
    else if (better(t, keep)) { close.push(keep.id); seen.set(key, t); }
    else close.push(t.id);
  }
  return closeTabs(windowId, close, 'closing duplicates');
}

async function closeStale(windowId, days) {
  const cutoff = Date.now() - days * 86400000;
  const tabs = await chrome.tabs.query({ windowId });
  const ids = tabs.filter(t => !t.pinned && !t.active && !t.audible && t.lastAccessed && t.lastAccessed < cutoff).map(t => t.id);
  return closeTabs(windowId, ids, 'closing old tabs');
}

// ---- Wiring ----
const timers = new Map(); // one debounce timer per window
chrome.tabs.onUpdated.addListener((_id, info, tab) => {
  if (info.status !== 'complete' || tab.pinned) return;
  clearTimeout(timers.get(tab.windowId));
  timers.set(tab.windowId, setTimeout(async () => {
    timers.delete(tab.windowId);
    try { if ((await getSettings()).auto) await groupWindow(tab.windowId); } catch (e) { console.warn(e); }
  }, 800));
});
chrome.windows.onRemoved.addListener(id => { clearTimeout(timers.get(id)); timers.delete(id); });

async function ensureAlarm() {
  if (!(await chrome.alarms.get('autosave'))) chrome.alarms.create('autosave', { periodInMinutes: 10 });
}
chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);

chrome.alarms.onAlarm.addListener(async a => {
  if (a.name !== 'autosave') return;
  for (const w of await chrome.windows.getAll({ windowTypes: ['normal'] }))
    await saveSession(w.id, 'Auto-saved ' + new Date().toLocaleTimeString([], { timeStyle: 'short' }), 'auto');
});

function flashBadge(text) {
  chrome.action.setBadgeText({ text });
  setTimeout(() => chrome.action.setBadgeText({ text: '' }), 1500);
}
chrome.commands.onCommand.addListener(async cmd => {
  try {
    const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (cmd === 'group-tabs') await groupWindow(w.id);
    if (cmd === 'save-session') await saveSession(w.id, '', 'manual');
    flashBadge('OK');
  } catch (e) { console.warn(e); flashBadge('!'); }
});

async function applyGroupPlan(windowId, plan) {
  const [existing, open] = await Promise.all([chrome.tabGroups.query({ windowId }), chrome.tabs.query({ windowId })]);
  const openIds = new Set(open.map(t => t.id));
  let groupedTabs = 0;
  let groupsApplied = 0;
  for (const g of plan.groups) {
    const title = g.name.trim();
    const tabIds = g.tabIds.filter(id => openIds.has(id)); // a tab may have closed while the model was replying
    if (!tabIds.length) continue;
    try {
      const found = existing.find(x => x.title === title);
      const groupId = await chrome.tabs.group({
        tabIds,
        ...(found ? { groupId: found.id } : { createProperties: { windowId } })
      });
      if (!found) {
        const color = AI_COLORS.includes(g.color) ? g.color : colorFor(title);
        await chrome.tabGroups.update(groupId, { title, color });
        existing.push({ id: groupId, title }); // a later plan group with the same name joins this one
      }
      groupedTabs += tabIds.length;
      groupsApplied++;
    } catch (e) { console.warn('Could not apply AI group', title, e); }
  }
  return { groupedTabs, groupsApplied };
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'ai-stream') return;
  let controller = null;
  let running = false;
  let disconnected = false;
  port.onDisconnect.addListener(() => {
    disconnected = true;
    controller?.abort();
  });
  const send = payload => { if (!disconnected) port.postMessage(payload); };

  port.onMessage.addListener(async msg => {
    if (msg.type === 'abort') { controller?.abort(); return; }
    if (msg.type !== 'ai-group' || running) return;

    running = true;
    controller = new AbortController();
    try {
      const [tabs, syncCfg, localCfg] = await Promise.all([
        chrome.tabs.query({ windowId: msg.windowId, pinned: false }),
        chrome.storage.sync.get({ ...DEFAULTS, ...AI_DEFAULTS, aiConsent: false }),
        chrome.storage.local.get({ geminiApiKey: '' })
      ]);
      if (syncCfg.aiProvider !== 'ollama' && !syncCfg.aiConsent) {
        send({ type: 'error', error: 'Tick the consent box in AI settings first: Gemini receives your tab titles and URLs.' });
        return;
      }
      const allEligible = tabs.filter(t => restorable(t.url || t.pendingUrl));
      if (!allEligible.length) {
        send({ type: 'error', error: 'No unpinned web tabs to group in this window.' });
        return;
      }
      const eligible = allEligible.slice(0, MAX_AI_TABS);
      const notSent = allEligible.length - eligible.length;

      const planResult = await planTabGroupsWithAI({
        provider: syncCfg.aiProvider,
        apiKey: localCfg.geminiApiKey,
        geminiModel: syncCfg.geminiModel,
        ollamaUrl: syncCfg.ollamaUrl,
        ollamaModel: syncCfg.ollamaModel,
        tabs: eligible,
        customRules: syncCfg.rules,
        instruction: msg.instruction || '',
        topicNames: Object.keys(TOPICS),
        maxAttempts: 2,
        signal: controller.signal,
        onEvent: send
      });

      if (!planResult.ok) {
        send({
          type: 'done',
          ok: false,
          attempt: planResult.attempt,
          latencyMs: planResult.latencyMs,
          errors: planResult.errors
        });
        return;
      }

      const applied = await applyGroupPlan(msg.windowId, planResult.data);
      if (planResult.data.groups.length && !applied.groupsApplied) {
        send({ type: 'error', error: 'The reply was valid, but Chrome could not apply any group (tabs may have closed). No tabs changed.' });
        return;
      }
      send({
        type: 'done',
        ok: true,
        attempt: planResult.attempt,
        latencyMs: planResult.latencyMs,
        ttftMs: planResult.ttftMs,
        usage: planResult.usage,
        summary: planResult.data.summary + (notSent ? ` (${notSent} tabs were not sent: limit is ${MAX_AI_TABS}.)` : ''),
        ...applied
      });
    } catch (e) {
      if (e.name === 'AbortError') send({ type: 'error', error: 'Cancelled.' });
      else send({ type: 'error', error: e.message || String(e) });
    } finally {
      running = false;
    }
  });
});

chrome.runtime.onMessage.addListener((msg, _s, reply) => {
  const run = {
    group:   () => groupWindow(msg.windowId),
    ungroup: () => ungroupWindow(msg.windowId),
    save:    () => saveSession(msg.windowId, msg.name, 'manual'),
    restore: () => restoreSession(msg.id, msg.mode, msg.windowId),
    dedupe:  () => closeDuplicates(msg.windowId),
    stale:   () => closeStale(msg.windowId, Math.max(1, Number(msg.days) || 7))
  }[msg.type];
  if (!run) return false;
  run().then(r => reply({ ok: true, ...(r || {}) }), e => reply({ ok: false, error: e.message }));
  return true;
});

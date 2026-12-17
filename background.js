// Pin Saver – background service worker
importScripts('resolver.js');

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

const jobs = new Set();
const waiters = new Map(); // downloadId -> (ok: boolean) => void

/* ----- download history: pins that were already saved ----- */
const HISTORY_KEY = 'downloadedPins';
const HISTORY_LIMIT = 20000;
let historyCache = null;
let historyLoad = null;
let historyWrite = Promise.resolve();

async function getHistory() {
  if (historyCache) return historyCache;
  if (!historyLoad) {
    historyLoad = (async () => {
      let stored = {};
      try {
        const s = await chrome.storage.local.get({ [HISTORY_KEY]: {} });
        if (s[HISTORY_KEY] && typeof s[HISTORY_KEY] === 'object' && !Array.isArray(s[HISTORY_KEY])) {
          stored = s[HISTORY_KEY];
        }
      } catch (e) {}
      historyCache = stored;
      return historyCache;
    })();
  }
  return historyLoad;
}

function rememberDownloaded(id) {
  if (!historyCache) return;
  historyCache[id] = Date.now();
  const ids = Object.keys(historyCache);
  if (ids.length > HISTORY_LIMIT) {
    ids.sort((a, b) => historyCache[a] - historyCache[b]);
    ids.slice(0, ids.length - HISTORY_LIMIT).forEach((x) => delete historyCache[x]);
  }
  const snapshot = { ...historyCache };
  historyWrite = historyWrite
    .then(() => chrome.storage.local.set({ [HISTORY_KEY]: snapshot }))
    .catch(() => {});
}

async function clearHistory() {
  historyCache = {};
  historyLoad = null;
  await historyWrite.catch(() => {});
  await chrome.storage.local.set({ [HISTORY_KEY]: {} });
}

chrome.downloads.onChanged.addListener((d) => {
  const w = waiters.get(d.id);
  const s = d.state && d.state.current;
  if (w && (s === 'complete' || s === 'interrupted')) {
    waiters.delete(d.id);
    w(s === 'complete');
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms) => {
  let t;
  return Promise.race([
    p,
    new Promise((_, rej) => {
      t = setTimeout(() => rej(new Error('timeout')), ms);
    })
  ]).finally(() => clearTimeout(t));
};

const extOfUrl = (u) => {
  if (/\.mp4(\?|$)/i.test(u)) return 'mp4';
  if (/\.webm(\?|$)/i.test(u)) return 'webm';
  const m = u.match(/\.(jpe?g|png|gif|webp)(\?|$)/i);
  return m ? m[1].toLowerCase().replace('jpeg', 'jpg') : 'jpg';
};

const extFromContentType = (ct) => {
  if (ct.includes('video/mp4')) return 'mp4';
  if (ct.includes('video/webm')) return 'webm';
  if (ct.includes('image/png')) return 'png';
  if (ct.includes('image/webp')) return 'webp';
  if (ct.includes('image/gif')) return 'gif';
  if (ct.includes('image/jpeg') || ct.includes('image/jpg')) return 'jpg';
  return '';
};

const isPinHost = (u) => {
  try {
    const h = new URL(u).hostname;
    return /(^|\.)pinimg\.com$/i.test(h) || /(^|\.)pinterest\.[a-z.]+$/i.test(h);
  } catch (e) {
    return false;
  }
};

// Verify the candidate URL serves actual media (prevents 403/404 XML error files in Chrome downloads)
async function probeMediaUrl(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    let r = await fetch(url, { method: 'HEAD', credentials: 'omit', signal: ctrl.signal });
    if (r.status === 405 || r.status === 501) {
      r = await fetch(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        credentials: 'omit',
        signal: ctrl.signal
      });
      if (r.body) r.body.cancel().catch(() => {});
    }
    if (!r.ok) return { ok: false, reason: 'HTTP ' + r.status };
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if (/\b(xml|html|json)\b|^text\//i.test(ct)) {
      return { ok: false, reason: 'non-media response (' + (ct.split(';')[0] || 'xml') + ')' };
    }
    return { ok: true, ext: extFromContentType(ct) || extOfUrl(url) };
  } catch (e) {
    if (!isPinHost(url) && e && e.name !== 'AbortError') {
      return { ok: true, ext: extOfUrl(url) };
    }
    return { ok: false, reason: String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

function saveOne(url, filename, job) {
  return new Promise((resolve) => {
    let settled = false;
    let dlId = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (dlId != null) {
        waiters.delete(dlId);
        if (job) job.activeDownloads.delete(dlId);
      }
      resolve(ok);
    };

    const timer = setTimeout(() => {
      if (dlId != null) chrome.downloads.cancel(dlId, () => {});
      finish(false);
    }, 90000);

    chrome.downloads.download({ url, filename, conflictAction: 'uniquify' }, async (id) => {
      if (chrome.runtime.lastError || id == null) return finish(false);
      dlId = id;
      if (job && job.cancelled) {
        chrome.downloads.cancel(id, () => {});
        return finish(false);
      }
      if (job) job.activeDownloads.add(id);
      waiters.set(id, finish);
      try {
        const [it] = await chrome.downloads.search({ id });
        if (it && it.state === 'complete') finish(true);
        else if (it && it.state === 'interrupted') finish(false);
      } catch (e) {}
    });
  });
}

// Try every candidate URL: probe first so 403/XML errors never enter Chrome's download history
async function saveFirst(urls, base, job) {
  let lastReason = '';
  for (const u of urls) {
    if (job && job.cancelled) return { ok: false, reason: 'cancelled' };
    const probe = await probeMediaUrl(u);
    if (!probe.ok) {
      lastReason = probe.reason || lastReason;
      continue;
    }
    if (job && job.cancelled) return { ok: false, reason: 'cancelled' };
    if (await saveOne(u, base + '.' + probe.ext, job)) return { ok: true };
    lastReason = 'download was refused or interrupted';
  }
  return { ok: false, reason: lastReason || 'file unavailable on server' };
}

async function resolveMedia(id, tabId, tabOrigin) {
  if (!/^\d+$/.test(String(id || ''))) return { error: 'invalid pin id' };
  let tabErr = '';
  // 1) inside the Pinterest tab (real origin + cookies) – most reliable
  if (tabId != null) {
    try {
      const m = await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'resolve', id }), 25000);
      if (m && m.urls && m.urls.length) return m;
      if (m && m.error) tabErr = m.error;
    } catch (e) {}
  }
  // 2) fallback: from the service worker
  const sw = await withTimeout(PinResolver.resolve(id, tabOrigin || 'https://www.pinterest.com'), 25000).catch((e) => ({
    error: String((e && e.message) || e)
  }));
  if (sw && sw.urls && sw.urls.length) return sw;
  return { error: (sw && sw.error) || tabErr || 'could not read this pin' };
}

const toPanel = (m) => { try { chrome.runtime.sendMessage(m).catch(() => {}); } catch (e) {} };
const toTab = (tabId, m) => { if (tabId != null) chrome.tabs.sendMessage(tabId, m).catch(() => {}); };

async function getTabOrigin(tabId) {
  if (tabId == null) return 'https://www.pinterest.com';
  try {
    const t = await chrome.tabs.get(tabId);
    if (t && t.url) return new URL(t.url).origin;
  } catch (e) {}
  return 'https://www.pinterest.com';
}

async function runJob({ ids, mode, tabId, single, skipDownloaded }) {
  const cleanIds = (ids || []).filter((x) => /^\d+$/.test(String(x)));
  const job = { cancelled: false, tabId, activeDownloads: new Set() };
  jobs.add(job);
  const tabOrigin = await getTabOrigin(tabId);
  const total = cleanIds.length;
  const c = { total, done: 0, ok: 0, failed: 0, skipped: 0, already: 0 };
  const history = await getHistory();
  let skipSetting = skipDownloaded;
  if (skipSetting == null) {
    try {
      skipSetting = (await chrome.storage.local.get({ skipDownloaded: true })).skipDownloaded;
    } catch (e) { skipSetting = true; }
  }
  // A single explicit click on a pin always downloads, even if it was saved before.
  const shouldSkip = skipSetting !== false && !single;
  const failedIds = [];
  let firstError = '';
  const emit = (running, extra) => {
    if (single) return;
    const msg = { type: 'progress', tabId, ...c, running, ...(extra || {}) };
    toPanel(msg);
    toTab(tabId, msg);
  };
  emit(true);

  let next = 0;
  async function worker(offset) {
    await sleep(offset);
    while (!job.cancelled) {
      const i = next++;
      if (i >= total) return;
      const id = cleanIds[i];
      let status = 'failed';
      try {
        if (shouldSkip && history[id]) {
          status = 'already';
        } else {
        const m = await resolveMedia(id, tabId, tabOrigin);
        if (!m || !m.urls || !m.urls.length) {
          firstError = firstError || (m && m.error) || 'could not read this pin';
        } else if ((mode === 'images' && m.type === 'video') || (mode === 'videos' && m.type === 'image')) {
          status = 'skipped';
        } else {
          const res = await saveFirst(m.urls, 'Pinterest/' + id, job);
          status = res.ok ? 'ok' : 'failed';
          if (status === 'ok') rememberDownloaded(id);
          if (status === 'failed') firstError = firstError || res.reason;
        }
        }
      } catch (e) {
        firstError = firstError || String((e && e.message) || e);
      }
      if (job.cancelled && status === 'failed') return;
      c.done++;
      if (status === 'ok') c.ok++;
      else if (status === 'already') c.already++;
      else if (status === 'skipped') c.skipped++;
      else { c.failed++; failedIds.push(id); }
      toTab(tabId, { type: 'item', id, status });
      emit(true);
      await sleep(120);
    }
  }
  await Promise.all([worker(0), worker(250)]);
  emit(false, { cancelled: job.cancelled, failedIds, error: firstError });
  jobs.delete(job);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === 'download') {
    runJob({
      ids: msg.ids || [],
      mode: msg.mode || 'all',
      tabId: msg.tabId != null ? msg.tabId : sender.tab && sender.tab.id,
      single: !!sender.tab && !msg.bulk,
      skipDownloaded: msg.skipDownloaded
    });
    sendResponse({ ok: true });
  } else if (msg.type === 'clearHistory') {
    clearHistory().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  } else if (msg.type === 'cancel') {
    jobs.forEach((j) => {
      if (msg.tabId == null || j.tabId == null || j.tabId === msg.tabId) {
        j.cancelled = true;
        j.activeDownloads.forEach((id) => chrome.downloads.cancel(id, () => {}));
      }
    });
    sendResponse({ ok: true });
  }
});

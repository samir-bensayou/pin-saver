const $ = (s) => document.querySelector(s);
const el = {
  count: $('#count'), empty: $('#empty'), emptyTitle: $('#emptyTitle'), emptyText: $('#emptyText'), btnOpen: $('#btnOpen'),
  app: $('#app'), foot: $('#foot'), grid: $('#grid'), gridHint: $('#gridHint'), selText: $('#selText'),
  btnSelAll: $('#btnSelAll'), btnClear: $('#btnClear'), btnSel: $('#btnSel'), btnAll: $('#btnAll'), selHint: $('#selHint'),
  tabs: $('#tabs'), paneSel: $('#paneSel'), paneAll: $('#paneAll'),
  seg: $('#seg'), auto: $('#auto'), prog: $('#prog'), barFill: $('#barFill'), progText: $('#progText'),
  btnCancel: $('#btnCancel'), btnRetry: $('#btnRetry'), skip: $('#skip'), btnClearHistory: $('#btnClearHistory')
};

let tabId = null, pins = [], selected = new Set(), downloaded = new Set(), mode = 'all', tab = 'sel';
let scrolling = false, running = false, lastFailed = [], lastMode = 'all';
const tiles = new Map();
const TICK = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
const isPinterest = (u) => /^https:\/\/([\w-]+\.)*pinterest\.[a-z.]+\//i.test(u || '');
const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');

/* ----- talking to the page ----- */
async function toTab(msg) {
  if (tabId == null) return null;
  try { return await chrome.tabs.sendMessage(tabId, msg); }
  catch (e) {
    try {
      await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
      await chrome.scripting.executeScript({ target: { tabId }, files: ['resolver.js', 'content.js'] });
      return await chrome.tabs.sendMessage(tabId, msg);
    } catch (e2) { return null; }
  }
}

function showEmpty(kind) {
  el.app.hidden = true; el.foot.hidden = true; el.count.hidden = true; el.empty.hidden = false;
  if (kind === 'reload') {
    el.emptyTitle.textContent = 'Refresh the Pinterest tab';
    el.emptyText.textContent = 'Pin Saver could not reach this page yet. Reload it once and it will connect.';
    el.btnOpen.textContent = 'Reload tab';
    el.btnOpen.onclick = () => chrome.tabs.reload(tabId);
  } else {
    el.emptyTitle.textContent = 'Open Pinterest to start';
    el.emptyText.textContent = 'Pin Saver wakes up on pinterest.com. Browse any board, search or feed.';
    el.btnOpen.textContent = 'Open Pinterest';
    el.btnOpen.onclick = () => (tabId != null ? chrome.tabs.update(tabId, { url: 'https://www.pinterest.com/' }) : chrome.tabs.create({ url: 'https://www.pinterest.com/' }));
  }
}

async function refresh() {
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = t ? t.id : null;
  if (!t || !isPinterest(t.url)) return showEmpty();
  const st = await toTab({ type: 'getState' });
  if (!st) return showEmpty('reload');
  el.empty.hidden = true; el.app.hidden = false; el.foot.hidden = false;
  applyState(st);
}

function applyState(st) {
  pins = st.pins || [];
  selected = new Set(st.selected || []);
  render();
}

/* ----- rendering ----- */
function makeTile(p) {
  const t = document.createElement('div');
  t.className = 'tile'; t.tabIndex = 0; t.setAttribute('role', 'button');
  t.innerHTML = '<img loading="lazy" referrerpolicy="no-referrer" alt=""><span class="tick">' + TICK + '</span><span class="play">▶ VIDEO</span><span class="saved">Saved</span>';
  const im = t.querySelector('img');
  if (p.thumb) im.src = p.thumb; else im.hidden = true;
  const act = async () => {
    if (tab !== 'sel') setTab('sel');
    const st = await toTab({ type: 'toggle', id: p.id });
    if (st) applyState(st);
  };
  t.addEventListener('click', act);
  t.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); act(); } });
  return t;
}

function render() {
  const ids = new Set(pins.map((p) => p.id));
  for (const [id, t] of tiles) if (!ids.has(id)) { t.remove(); tiles.delete(id); }
  for (const p of pins) {
    let t = tiles.get(p.id);
    if (!t) { t = makeTile(p); tiles.set(p.id, t); el.grid.appendChild(t); }
    else { const im = t.querySelector('img'); if (p.thumb && !im.getAttribute('src')) { im.src = p.thumb; im.hidden = false; } }
    t.classList.toggle('sel', selected.has(p.id));
    t.classList.toggle('vid', !!p.video);
    t.classList.toggle('saved', downloaded.has(p.id));
    t.title = downloaded.has(p.id) ? 'Already downloaded' : '';
  }
  el.count.hidden = false;
  el.count.textContent = plural(pins.length, 'pin');
  el.gridHint.hidden = pins.length > 0;
  el.selText.textContent = selected.size + ' selected';
  updateButtons();
}

function updateButtons() {
  el.btnSel.disabled = running || scrolling || selected.size === 0;
  el.btnSel.textContent = selected.size ? 'Download selected (' + selected.size + ')' : 'Download selected';
  el.selHint.hidden = selected.size > 0;
  el.btnAll.disabled = running;
  el.btnAll.textContent = scrolling ? 'Stop scrolling · ' + plural(pins.length, 'pin') : 'Download all' + (pins.length ? ' (' + pins.length + ')' : '');
  el.btnSelAll.disabled = pins.length === 0;
  el.btnClear.disabled = selected.size === 0;
}

function setTab(t) {
  tab = t;
  el.tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
  el.paneSel.hidden = t !== 'sel';
  el.paneAll.hidden = t !== 'all';
  chrome.storage.local.set({ tab: t });
}

function showProgress(p) {
  running = !!p.running;
  el.prog.hidden = false;
  el.barFill.style.width = (p.total ? (p.done / p.total) * 100 : 0) + '%';
  const extra = [];
  if (p.failed) extra.push(p.failed + ' failed');
  if (p.already) extra.push(p.already + ' already downloaded');
  if (p.skipped) extra.push(p.skipped + ' skipped');
  if (p.running) {
    el.progText.textContent = 'Downloading ' + p.done + ' / ' + p.total + (extra.length ? ' · ' + extra.join(' · ') : '');
    el.btnCancel.hidden = false; el.btnRetry.hidden = true;
  } else {
    el.progText.textContent =
      (p.cancelled ? 'Cancelled · ' : 'Done · ') +
      p.ok + ' saved' +
      (extra.length ? ' · ' + extra.join(' · ') : '') +
      (p.failed && p.error ? ' (' + p.error + ')' : '');
    el.progText.title = p.error || '';
    el.btnCancel.hidden = true;
    lastFailed = p.failedIds || [];
    el.btnRetry.hidden = lastFailed.length === 0;
    if (lastFailed.length) el.btnRetry.title = p.error || '';
  }
  updateButtons();
}

/* ----- actions ----- */
async function start(ids, m) {
  if (!ids.length) return;
  lastMode = m;
  running = true;
  showProgress({ total: ids.length, done: 0, ok: 0, failed: 0, skipped: 0, running: true });
  const videoIds = ids.filter((id) => { const p = pins.find((x) => x.id === id); return p && p.video; });
  chrome.runtime.sendMessage({ type: 'download', ids, mode: m, tabId, videoIds, skipDownloaded: el.skip.checked });
}

async function downloadSelected() {
  // always read the selection straight from the page, so nothing is missed
  const st = await toTab({ type: 'getState' });
  if (st) applyState(st);
  start([...selected], 'all');
}

async function downloadAll() {
  if (scrolling) { toTab({ type: 'stopScroll' }); return; }
  if (running) return;
  if (el.auto.checked) {
    scrolling = true; updateButtons();
    await toTab({ type: 'autoScroll' });
    scrolling = false;
  }
  const st = await toTab({ type: 'getState' });
  if (st) applyState(st);
  if (!pins.length) { updateButtons(); return; }
  start(pins.map((p) => p.id), mode);
}

el.btnSel.onclick = downloadSelected;
el.btnAll.onclick = downloadAll;
el.btnSelAll.onclick = async () => { setTab('sel'); const st = await toTab({ type: 'selectAll' }); if (st) applyState(st); };
el.btnClear.onclick = async () => { const st = await toTab({ type: 'clearSel' }); if (st) applyState(st); };
el.btnCancel.onclick = () => chrome.runtime.sendMessage({ type: 'cancel', tabId });
el.skip.onchange = () => chrome.storage.local.set({ skipDownloaded: el.skip.checked });
function updateHistoryUI() {
  el.btnClearHistory.hidden = downloaded.size === 0;
  el.btnClearHistory.textContent = 'Clear history (' + downloaded.size + ')';
}
el.btnClearHistory.onclick = async () => {
  if (!confirm('Clear download history? Already saved pins will be downloaded again next time.')) return;
  await chrome.runtime.sendMessage({ type: 'clearHistory' }).catch(() => {});
  downloaded = new Set();
  updateHistoryUI();
  render();
};
el.btnRetry.onclick = () => start(lastFailed, lastMode);
el.tabs.addEventListener('click', (e) => { const b = e.target.closest('button[data-t]'); if (b) setTab(b.dataset.t); });
el.seg.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-m]');
  if (!b) return;
  mode = b.dataset.m;
  el.seg.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
  chrome.storage.local.set({ mode });
});
el.auto.addEventListener('change', () => chrome.storage.local.set({ auto: el.auto.checked }));

/* ----- events ----- */
chrome.runtime.onMessage.addListener((msg, sender) => {
  const fromTab = sender.tab && sender.tab.id === tabId;
  if (msg.type === 'pins' && fromTab) applyState(msg);
  else if (msg.type === 'scrollProgress' && fromTab) { el.count.textContent = plural(msg.count, 'pin'); el.btnAll.textContent = 'Stop scrolling · ' + plural(msg.count, 'pin'); }
  else if (msg.type === 'progress' && (msg.tabId == null || msg.tabId === tabId)) showProgress(msg);
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.downloadedPins) {
    downloaded = new Set(Object.keys(changes.downloadedPins.newValue || {}));
    updateHistoryUI();
    render();
  }
  if (changes.skipDownloaded) el.skip.checked = changes.skipDownloaded.newValue !== false;
});
chrome.tabs.onActivated.addListener(refresh);
chrome.tabs.onUpdated.addListener((id, info) => { if (id === tabId && (info.status === 'complete' || info.url)) setTimeout(refresh, 400); });

(async () => {
  const s = await chrome.storage.local.get({ mode: 'all', auto: true, tab: 'sel', skipDownloaded: true, downloadedPins: {} });
  mode = s.mode;
  el.auto.checked = s.auto;
  el.skip.checked = s.skipDownloaded !== false;
  downloaded = new Set(Object.keys(s.downloadedPins || {}));
  updateHistoryUI();
  el.seg.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.m === mode));
  setTab(s.tab);
  refresh();
})();

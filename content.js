// Pin Saver – content script (pinterest.com)
(() => {
  if (window.__pinSaverV2) return;
  window.__pinSaverV2 = true;

  const SEL = '[data-test-id="pin"],[data-test-id="pinWrapper"],[data-grid-item],[role="listitem"]';
  const known = new Map();   // id -> { id, thumb, video }  (kept even when Pinterest unmounts off-screen cards)
  const selected = new Set();
  let pathKey = location.pathname + location.search;
  let stopFlag = false;
  const bulk = { running: false, done: 0, total: 0, ok: 0, failed: 0, already: 0, doneUntil: 0 };
  let downloaded = new Set();

  const svg = (d, s) => '<svg viewBox="0 0 24 24" width="' + (s || 18) + '" height="' + (s || 18) + '" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">' + d + '</svg>';
  const P_DL = '<path d="M12 4v11"/><path d="m7 11 5 5 5-5"/><path d="M5 20h14"/>';
  const P_OK = '<path d="m5 12.5 4.5 4.5L19 7.5"/>';
  const P_ERR = '<path d="M12 7v6"/><path d="M12 17h.01"/>';
  const P_X = '<path d="M6 6l12 12"/><path d="M18 6 6 18"/>';
  const DL_ICONS = '<span class="i-dl">' + svg(P_DL) + '</span><span class="i-ok">' + svg(P_OK) + '</span><span class="i-err">' + svg(P_ERR) + '</span>';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = (m) => { try { chrome.runtime.sendMessage(m).catch(() => {}); } catch (e) {} };
  const pinIdOf = (a) => { const m = (a.getAttribute('href') || '').match(/\/pin\/(\d+)/); return m ? m[1] : null; };

  /* ---------- pin cards in the feed ---------- */
  function idsIn(el) {
    const s = new Set();
    el.querySelectorAll('a[href*="/pin/"]').forEach((a) => { const i = pinIdOf(a); if (i) s.add(i); });
    return s;
  }
  function cardFor(a) {
    let c = a.closest(SEL);
    if (c && c.querySelector('img,video') && idsIn(c).size <= 1) return c;
    c = a.parentElement;
    while (c && c !== document.body) {
      if (c.querySelector('img,video') && c.getBoundingClientRect().height > 80) {
        if (idsIn(c).size <= 1) return c;
        return a.querySelector('img,video') && a.getBoundingClientRect().height > 80 ? a : null;
      }
      c = c.parentElement;
    }
    return null;
  }
  function thumbOf(card) {
    let best = '', area = 0;
    card.querySelectorAll('img').forEach((img) => {
      const src = img.currentSrc || img.src || '';
      if (!/pinimg\.com/.test(src) || /\/(?:30|60|75)x(?:\d+)?\//.test(src)) return;
      const r = img.getBoundingClientRect();
      if (r.width * r.height > area) { area = r.width * r.height; best = src; }
    });
    return best;
  }
  const looksLikeVideo = (card) => !!card.querySelector('video,[data-test-id="video-snippet"],[data-test-id*="video-player"],[data-test-id*="VideoPlayer"],[data-test-id="video-pin-badge"]');

  /* ---------- state helpers ---------- */
  function paint(id) {
    const on = selected.has(id);
    document.querySelectorAll('.pinsaver-ui[data-id="' + id + '"],.pinsaver-mainui[data-id="' + id + '"]').forEach((ui) => {
      ui.classList.toggle('sel', on);
      const c = ui.querySelector('.pinsaver-check');
      if (c) c.classList.toggle('on', on);
    });
  }
  function setDl(id, state) {
    document.querySelectorAll('[data-ps-dl="' + id + '"]').forEach((b) => {
      b.classList.remove('busy', 'done', 'error');
      if (state === 'busy') { b.classList.add('busy'); b.title = 'Downloading…'; }
      else if (state === 'ok') { b.classList.add('done'); b.title = 'Saved'; }
    else if (state === 'already') { b.classList.add('done'); b.title = 'Already downloaded – click to download again'; }
      else if (state === 'failed') { b.classList.add('error'); b.title = 'Could not download – click to retry'; }
      else b.title = 'Download';
    });
  }
  const videoIdsOf = (ids) => ids.filter((id) => known.get(id) && known.get(id).video);
  function downloadOne(id) {
    setDl(id, 'busy');
    send({ type: 'download', ids: [id], mode: 'all', videoIds: videoIdsOf([id]) });
  }
  function afterSelectionChange() {
    document.documentElement.classList.toggle('pinsaver-selecting', selected.size > 0);
    updateHdr();
    notify();
  }
  function toggle(id) {
    if (selected.has(id)) selected.delete(id); else selected.add(id);
    paint(id);
    afterSelectionChange();
  }
  function clearSel() {
    const old = [...selected];
    selected.clear();
    old.forEach(paint);
    afterSelectionChange();
  }
  function selectAll() {
    known.forEach((_v, id) => { selected.add(id); paint(id); });
    afterSelectionChange();
  }

  function inject(id, card) {
    const scope = card.closest('[data-test-id="pin"],[data-grid-item],[role="listitem"]') || card;
    const scopedUi = scope.querySelector('.pinsaver-ui[data-id="' + id + '"]');
    if (scopedUi) return;
    const outer = card.parentElement && card.parentElement.closest('.pinsaver-card');
    if (outer) {
      const outerUi = outer.querySelector('.pinsaver-ui');
      if (outerUi && outerUi.dataset.id === id) return;
    }
    const existing = card.querySelectorAll('.pinsaver-ui');
    if (existing.length === 1 && existing[0].dataset.id === id) return;
    existing.forEach((n) => n.remove());
    card.querySelectorAll('.pinsaver-card').forEach((n) => {
      n.classList.remove('pinsaver-card');
      delete n.dataset.psId;
    });

    const ui = document.createElement('div');
    ui.className = 'pinsaver-ui';
    ui.dataset.id = id;
    ui.innerHTML =
      '<button type="button" class="pinsaver-btn pinsaver-check" title="Select" aria-label="Select pin">' + svg(P_OK) + '</button>' +
      '<button type="button" class="pinsaver-btn pinsaver-dl" data-ps-dl="' + id + '" title="Download" aria-label="Download pin">' + DL_ICONS + '</button>';
    ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart'].forEach((ev) => ui.addEventListener(ev, (e) => e.stopPropagation()));
    ui.querySelector('.pinsaver-check').addEventListener('click', (e) => { e.preventDefault(); toggle(id); });
    ui.querySelector('.pinsaver-dl').addEventListener('click', (e) => { e.preventDefault(); downloadOne(id); });
    if (getComputedStyle(card).position === 'static') card.style.position = 'relative';
    card.classList.add('pinsaver-card');
    card.dataset.psId = id;
    card.appendChild(ui);
    paint(id);
    if (downloaded.has(id)) setDl(id, 'already');
  }

  /* ---------- header button (next to the account pill) ---------- */
  let hdr = null, hdrBottom = 80;

  function headerGeom() {
    let hEl = null;
    outer: for (const x of [innerWidth - 30, innerWidth - 120]) {
      for (const e of document.elementsFromPoint(x, 34)) {
        if (e.closest('.pinsaver-hdr,.pinsaver-mainui,.pinsaver-ui')) continue;
        let c = e, found = null;
        while (c && c !== document.body && c !== document.documentElement) {
          const r = c.getBoundingClientRect();
          if (r.top <= 2 && r.width >= innerWidth * 0.85 && r.height >= 40 && r.height <= 140) found = c;
          c = c.parentElement;
        }
        if (found) { hEl = found; break outer; }
      }
    }
    if (!hEl) return { top: 16, right: 24, bottom: 76 };
    const hr = hEl.getBoundingClientRect();
    let left = Infinity;
    hEl.querySelectorAll('a,button,[role="button"],input,[tabindex]').forEach((n) => {
      const r = n.getBoundingClientRect();
      if (r.width > 0 && r.width < 340 && r.height >= 20 && r.left > innerWidth * 0.5 && r.bottom > hr.top && r.top < hr.bottom) left = Math.min(left, r.left);
    });
    return { top: hr.top + (hr.height - 44) / 2, right: isFinite(left) ? innerWidth - left + 12 : 24, bottom: hr.bottom };
  }

  function buildHdr() {
    const d = document.createElement('div');
    d.className = 'pinsaver-hdr';
    d.innerHTML =
      '<button type="button" class="ps-x" title="Clear selection" aria-label="Clear selection">' + svg(P_X, 18) + '</button>' +
      '<button type="button" class="ps-go"><span class="ps-ico">' + svg(P_DL, 18) + '</span><span class="ps-label">Download</span><span class="ps-count">0</span></button>';
    d.querySelector('.ps-x').addEventListener('click', clearSel);
    d.querySelector('.ps-go').addEventListener('click', () => {
      if (bulk.running || !selected.size) return;
      const ids = [...selected];
      Object.assign(bulk, { running: true, done: 0, total: ids.length, ok: 0, failed: 0, already: 0, doneUntil: 0 });
      updateHdr();
      send({ type: 'download', ids, mode: 'all', bulk: true, videoIds: videoIdsOf(ids) });
    });
    document.body.appendChild(d);
    return d;
  }

  function updateHdr() {
    const finished = !bulk.running && bulk.doneUntil > Date.now();
    const show = selected.size > 0 || bulk.running || finished;
    if (!show) { if (hdr) hdr.style.display = 'none'; return; }
    if (!hdr || !hdr.isConnected) hdr = buildHdr();
    hdr.style.display = 'flex';
    hdr.classList.toggle('busy', bulk.running);
    hdr.classList.toggle('done', finished);
    hdr.querySelector('.ps-label').textContent = bulk.running
      ? 'Downloading ' + bulk.done + '/' + bulk.total
      : finished ? 'Saved ' + bulk.ok + (bulk.already ? ' · ' + bulk.already + ' already' : '') + (bulk.failed ? ' · ' + bulk.failed + ' failed' : '') : 'Download';
    hdr.querySelector('.ps-count').textContent = String(selected.size);
    positionHdr();
  }

  function positionHdr() {
    if (!hdr || hdr.style.display === 'none') return;
    const g = headerGeom();
    hdrBottom = g.bottom;
    hdr.style.top = Math.max(4, g.top) + 'px';
    hdr.style.right = g.right + 'px';
  }

  /* ---------- the opened pin (video / post page) ---------- */
  let mainUI = null;

  function findMainMedia() {
    let best = null, area = 0;
    document.querySelectorAll('video,img').forEach((n) => {
      if (n.closest('a[href*="/pin/"],.pinsaver-card,.pinsaver-ui,.pinsaver-mainui,.pinsaver-hdr')) return;
      const r = n.getBoundingClientRect();
      if (r.width < 200 || r.height < 200 || r.left > innerWidth * 0.7) return;
      if (r.width * r.height > area) { area = r.width * r.height; best = n; }
    });
    return best;
  }

  function mainBox(media) {
    const r = media.getBoundingClientRect();
    let best = r, p = media.parentElement;
    for (let i = 0; i < 6 && p && p !== document.body; i++, p = p.parentElement) {
      const pr = p.getBoundingClientRect();
      if (pr.height > r.height + 8 || pr.width > innerWidth * 0.7) break;
      if (pr.width >= best.width - 1 && pr.left <= best.left + 1) best = pr;
    }
    return best;
  }

  function syncMain() {
    const m = location.pathname.match(/^\/pin\/(\d+)/);
    if (!m) { if (mainUI) { mainUI.remove(); mainUI = null; } return; }
    const id = m[1];
    const media = findMainMedia();
    if (media) {
      const prev = known.get(id) || { id, thumb: '', video: false };
      if (!prev.thumb) prev.thumb = media.poster || media.currentSrc || media.src || '';
      prev.video = prev.video || media.tagName === 'VIDEO';
      known.set(id, prev);
    }
    if (!mainUI || !mainUI.isConnected || mainUI.dataset.id !== id) {
      if (mainUI) mainUI.remove();
      mainUI = document.createElement('div');
      mainUI.className = 'pinsaver-mainui';
      mainUI.dataset.id = id;
      mainUI.innerHTML =
        '<button type="button" class="pinsaver-btn pinsaver-check" title="Select" aria-label="Select pin">' + svg(P_OK) + '</button>' +
        '<button type="button" class="pinsaver-btn pinsaver-dl" data-ps-dl="' + id + '" title="Download" aria-label="Download pin">' + DL_ICONS + '</button>';
      ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup'].forEach((ev) => mainUI.addEventListener(ev, (e) => e.stopPropagation()));
      mainUI.querySelector('.pinsaver-check').addEventListener('click', (e) => { e.preventDefault(); toggle(id); });
      mainUI.querySelector('.pinsaver-dl').addEventListener('click', (e) => { e.preventDefault(); downloadOne(id); });
      document.body.appendChild(mainUI);
      paint(id);
      if (downloaded.has(id)) setDl(id, 'already');
    }
    placeMain(media);
  }

  function placeMain(media) {
    if (!mainUI) return;
    let left = 24, top = hdrBottom + 16;
    if (media) {
      const box = mainBox(media);
      const w = mainUI.offsetWidth || 96;
      left = box.right - 12 - w;
      top = Math.max(box.top + 12, hdrBottom + 8);
      if (box.bottom < hdrBottom + 70 || box.top > innerHeight - 40 || top > box.bottom - 60) { mainUI.style.display = 'none'; return; }
    }
    mainUI.style.display = 'flex';
    mainUI.style.left = Math.max(0, left) + 'px';
    mainUI.style.top = top + 'px';
  }

  /* ---------- scanning ---------- */
  function scan() {
    const curKey = location.pathname + location.search;
    if (curKey !== pathKey) {
      pathKey = curKey;
      known.clear();
      selected.clear();
      document.documentElement.classList.remove('pinsaver-selecting');
      document.querySelectorAll('.pinsaver-ui').forEach((n) => n.remove());
      document.querySelectorAll('.pinsaver-card').forEach((n) => {
        n.classList.remove('pinsaver-card');
        delete n.dataset.psId;
      });
    }
    syncMain();
    const openMatch = location.pathname.match(/^\/pin\/(\d+)/);
    const openId = openMatch ? openMatch[1] : null;
    const mainM = openId ? findMainMedia() : null;

    // Process links that directly wrap media first so the UI attaches to the media wrapper rather than outer caption wrappers
    const links = [...document.querySelectorAll('a[href*="/pin/"]')];
    links.sort((x, y) => (y.querySelector('img,video') ? 1 : 0) - (x.querySelector('img,video') ? 1 : 0));

    for (const a of links) {
      const id = pinIdOf(a);
      if (!id) continue;
      const card = cardFor(a);
      if (!card) continue;
      const prev = known.get(id) || { id, thumb: '', video: false };
      if (!prev.thumb) prev.thumb = thumbOf(card);
      prev.video = prev.video || looksLikeVideo(card);
      known.set(id, prev);
      if (openId && id === openId && (mainM && card.contains(mainM) || card.getBoundingClientRect().width > 380)) continue;
      inject(id, card);
    }
    updateHdr();
  }

  const snapshot = () => ({ pathname: location.pathname, pins: [...known.values()], selected: [...selected] });
  let nTimer;
  const notify = () => { clearTimeout(nTimer); nTimer = setTimeout(() => send({ type: 'pins', ...snapshot() }), 200); };
  let sTimer;
  const schedule = () => { clearTimeout(sTimer); sTimer = setTimeout(() => { scan(); notify(); }, 300); };

  async function autoScroll() {
    stopFlag = false;
    let stale = 0, last = known.size;
    while (!stopFlag && stale < 5 && known.size < 1500) {
      window.scrollBy({ top: Math.round(window.innerHeight * 0.9) });
      await sleep(900);
      scan();
      if (known.size > last) { last = known.size; stale = 0; } else stale++;
      send({ type: 'scrollProgress', count: known.size });
    }
    window.scrollTo({ top: 0 });
    scan();
    return known.size;
  }

  /* ---------- messages ---------- */
  chrome.runtime.onMessage.addListener((msg, _s, sendResponse) => {
    switch (msg && msg.type) {
      case 'getState': scan(); sendResponse(snapshot()); break;
      case 'toggle': toggle(msg.id); sendResponse(snapshot()); break;
      case 'selectAll': selectAll(); sendResponse(snapshot()); break;
      case 'clearSel': clearSel(); sendResponse(snapshot()); break;
      case 'autoScroll': autoScroll().then((n) => sendResponse({ count: n })); return true;
      case 'stopScroll': stopFlag = true; sendResponse({ ok: true }); break;
      case 'resolve':
        PinResolver.resolve(msg.id, '').then(sendResponse).catch((e) => sendResponse({ error: String(e) }));
        return true;
      case 'item': setDl(msg.id, msg.status); break;
      case 'progress':
        Object.assign(bulk, { running: !!msg.running, done: msg.done, total: msg.total, ok: msg.ok, failed: msg.failed, already: msg.already || 0 });
        if (!msg.running) { bulk.doneUntil = Date.now() + 4500; setTimeout(updateHdr, 4600); }
        updateHdr();
        break;
    }
  });

  /* ----- already-downloaded marks ----- */
  function refreshDownloadedMarks() {
    document.querySelectorAll('[data-ps-dl]').forEach((b) => {
      if (b.classList.contains('busy')) return;
      if (downloaded.has(b.dataset.psDl)) setDl(b.dataset.psDl, 'already');
      else if (b.classList.contains('done')) setDl(b.dataset.psDl, '');
    });
  }
  try {
    chrome.storage.local.get({ downloadedPins: {} }, (s) => {
      downloaded = new Set(Object.keys((s && s.downloadedPins) || {}));
      refreshDownloadedMarks();
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.downloadedPins) return;
      downloaded = new Set(Object.keys(changes.downloadedPins.newValue || {}));
      refreshDownloadedMarks();
    });
  } catch (e) {}

  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  window.addEventListener('resize', () => { positionHdr(); syncMain(); });
  window.addEventListener('scroll', () => { if (mainUI) syncMain(); }, { passive: true });
  setInterval(() => { positionHdr(); if (mainUI || location.pathname.startsWith('/pin/')) syncMain(); }, 600);
  scan();
  notify();
})();

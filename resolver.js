// Pin Saver – shared resolver: pin id -> direct media URLs.
// Runs inside the Pinterest tab (same-origin, real cookies) and, as a fallback, in the service worker.
(function (g) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const decodeHtml = (s) =>
    s.replace(/\\u002F/gi, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&');
  const toOriginal = (u) => u.replace(/\/(?:\d+x\d*|originals)\//, '/originals/');
  const extOf = (u) => {
    const e = (u.match(/\.(jpe?g|png|gif|webp)(\?|$)/i) || [, 'jpg'])[1].toLowerCase();
    return e === 'jpeg' ? 'jpg' : e;
  };
  const unique = (arr) => [...new Set(arr.filter(Boolean))];

  function collectVideoEntries(list, mp4s, hls) {
    if (!list || typeof list !== 'object') return;
    for (const v of Object.values(list)) {
      if (!v || typeof v !== 'object' || !v.url) continue;
      if (/\.mp4(\?|$)/i.test(v.url)) {
        mp4s.push({ url: v.url, area: (v.width || 0) * (v.height || 0), h: v.height || 0 });
      } else if (/\.m3u8(\?|$)/i.test(v.url)) {
        hls.push(v.url);
      }
    }
  }

  function collectRelayVideoBlock(vd, mp4s, hls) {
    if (!vd || typeof vd !== 'object') return;
    for (const k of [
      'videoList720P',
      'videoListEXP7',
      'videoListEXP6',
      'videoListEXP5',
      'videoListEXP4',
      'videoListEXP3',
      'videoList',
      'videoListMobile',
      'video_list'
    ]) {
      if (vd[k]) collectVideoEntries(vd[k], mp4s, hls);
    }
    if (vd.v720P || vd.V_720P || vd.V_HLSV4 || vd.V_HLSV3_MOBILE) {
      collectVideoEntries(vd, mp4s, hls);
    }
  }

  function collectImages(map, out) {
    if (!map || typeof map !== 'object') return;
    if (map.orig && map.orig.url) out.push({ url: map.orig.url, area: Infinity });
    if (map.originals && map.originals.url) out.push({ url: map.originals.url, area: Infinity });
    const sized = Object.values(map)
      .filter((x) => x && typeof x === 'object' && x.url)
      .sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0));
    if (sized.length) {
      const top = sized[0].url;
      const origGuess = toOriginal(top);
      if (origGuess !== top) out.push({ url: origGuess, area: 1e12 });
      for (const s of sized) out.push({ url: s.url, area: (s.width || 0) * (s.height || 0) });
    }
  }

  function extractFromPinData(d) {
    if (!d || typeof d !== 'object') return null;
    const mp4s = [];
    const hls = [];
    const imgs = [];

    if (d.videos) {
      collectVideoEntries(d.videos.video_list, mp4s, hls);
      collectRelayVideoBlock(d.videos, mp4s, hls);
    }
    if (d.images) collectImages(d.images, imgs);
    // Relay flat image fields (images_orig, images_736x, ...)
    const relayImgs = {};
    for (const k of Object.keys(d)) {
      if (k.startsWith('images_') && d[k] && d[k].url) relayImgs[k.slice(7)] = d[k];
    }
    if (Object.keys(relayImgs).length) collectImages(relayImgs, imgs);

    const story = d.story_pin_data || d.storyPinData;
    for (const p of (story && story.pages) || []) {
      for (const b of p.blocks || []) {
        if (b.video) {
          collectVideoEntries(b.video.video_list, mp4s, hls);
          collectRelayVideoBlock(b.video, mp4s, hls);
        }
        if (b.videoDataV2) collectRelayVideoBlock(b.videoDataV2, mp4s, hls);
        if (b.image && b.image.images) collectImages(b.image.images, imgs);
        if (b.imageAdjusted && b.imageAdjusted.images) collectImages(b.imageAdjusted.images, imgs);
      }
      if (p.image && p.image.images) collectImages(p.image.images, imgs);
    }

    mp4s.sort((a, b) => b.h - a.h || b.area - a.area);
    imgs.sort((a, b) => b.area - a.area);

    const directMp4s = unique(mp4s.map((x) => x.url));
    const hlsUrls = unique(hls);
    const imageUrls = unique(imgs.map((x) => x.url));
    const hasVideo = !!(directMp4s.length || hlsUrls.length || d.isVideo || d.videos);

    if (!directMp4s.length && !hlsUrls.length && !imageUrls.length) return null;
    return { directMp4s, hlsUrls, imageUrls, hasVideo };
  }

  function findPinObj(node, id, depth, best) {
    depth = depth || 0;
    best = best || { score: -1, node: null };
    if (!node || typeof node !== 'object' || depth > 40) return best.node;
    const rawId = node.id != null ? String(node.id) : '';
    const isMatch = rawId === id || rawId === 'Pin:' + id;
    if (isMatch && (node.images || node.images_orig || node.videos || node.story_pin_data || node.storyPinData)) {
      const score = (node.videos || node.story_pin_data || node.storyPinData ? 10 : 0) + (node.images_orig || (node.images && node.images.orig) ? 5 : 1);
      if (score > best.score) {
        best.score = score;
        best.node = node;
      }
    }
    for (const k in node) {
      findPinObj(node[k], id, depth + 1, best);
    }
    return best.node;
  }

  async function hlsFallbackUrls(hlsUrls) {
    const out = [];
    for (const u of hlsUrls) {
      if (!/\/hls\//.test(u)) continue;
      // Try parsing the master .m3u8 playlist to discover exact _XXXw stream names (e.g. _540w, _720w)
      try {
        const r = await fetch(u, { credentials: 'omit' });
        if (r.ok) {
          const txt = await r.text();
          const lines = txt.split(/\r?\n/);
          const streams = [];
          let lastW = 0;
          for (const line of lines) {
            const rm = line.match(/RESOLUTION=(\d+)x(\d+)/i);
            if (rm) lastW = Math.max(Number(rm[1]), Number(rm[2]));
            const wm = line.trim().match(/([^/\s]+_(\d+w))\.m3u8/i);
            if (wm) {
              streams.push({ w: parseInt(wm[2], 10) || lastW, suffix: '_' + wm[2] + '.mp4' });
            }
          }
          streams.sort((a, b) => b.w - a.w);
          const expBase = u.replace('/hls/', '/expMp4/').replace(/\.m3u8.*$/i, '');
          for (const s of streams) out.push(expBase + s.suffix);
        }
      } catch (e) {}

      // Common expMp4 & legacy MP4 paths as ordered fallbacks
      const expBase = u.replace('/hls/', '/expMp4/').replace(/\.m3u8.*$/i, '');
      for (const suf of ['_1080w.mp4', '_720w.mp4', '_540w.mp4', '_480w.mp4', '_360w.mp4', '_240w.mp4']) {
        out.push(expBase + suf);
      }
      for (const q of ['720p', '480p', '360p']) {
        out.push(u.replace('/hls/', '/' + q + '/').replace(/\.m3u8.*$/i, '.mp4'));
      }
    }
    return unique(out);
  }

  async function fromApi(id, base) {
    const data = encodeURIComponent(
      JSON.stringify({ options: { id, field_set_key: 'unauth_react_main_pin', noCache: true }, context: {} })
    );
    const url =
      base + '/resource/PinResource/get/?source_url=' + encodeURIComponent('/pin/' + id + '/') + '&data=' + data;
    const headers = {
      Accept: 'application/json, text/javascript, */*, q=0.01',
      'X-Requested-With': 'XMLHttpRequest',
      'X-Pinterest-PWS-Handler': 'www/pin/[id].js',
      'X-Pinterest-Source-Url': '/pin/' + id + '/'
    };
    try {
      const m = typeof document !== 'undefined' && document.cookie.match(/csrftoken=([^;]+)/);
      if (m) headers['X-CSRFToken'] = m[1];
    } catch (e) {}
    const r = await fetch(url, { credentials: 'include', headers });
    if (!r.ok) {
      const err = new Error('api ' + r.status);
      err.status = r.status;
      throw err;
    }
    const j = await r.json();
    return extractFromPinData(j && j.resource_response && j.resource_response.data);
  }

  function parseMetaTag(html, prop) {
    const re = /<meta\b[^>]*>/gi;
    let m;
    while ((m = re.exec(html))) {
      const tag = m[0];
      const pm = tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i);
      if (!pm || pm[1].toLowerCase() !== prop) continue;
      const cm = tag.match(/\bcontent\s*=\s*["']([^"']+)["']/i);
      if (cm) return decodeHtml(cm[1]);
    }
    return '';
  }

  function mergeParsed(parts) {
    const directMp4s = unique(parts.flatMap((p) => (p && p.directMp4s) || []));
    const hlsUrls = unique(parts.flatMap((p) => (p && p.hlsUrls) || []));
    const imageUrls = unique(parts.flatMap((p) => (p && p.imageUrls) || []));
    const hasVideo = parts.some((p) => p && p.hasVideo);
    if (!directMp4s.length && !hlsUrls.length && !imageUrls.length) return null;
    return { directMp4s, hlsUrls, imageUrls, hasVideo };
  }

  async function fromHtml(id, base) {
    const r = await fetch(base + '/pin/' + id + '/', { credentials: 'include' });
    if (!r.ok) {
      const err = new Error('page ' + r.status);
      err.status = r.status;
      throw err;
    }
    const html = await r.text();
    const parts = [];

    // 1) Relay SSR hydration scripts (modern Pinterest)
    const relayRe = /__PWS_RELAY_REGISTER_COMPLETED_REQUEST__\(\s*"([^"]+)"\s*,\s*(\{[\s\S]*?\})\s*\)\s*;?\s*<\/script>/g;
    let rm;
    while ((rm = relayRe.exec(html))) {
      try {
        const meta = JSON.parse(decodeURIComponent(rm[1]));
        if (meta && meta.variables && meta.variables.pinId && String(meta.variables.pinId) !== id) continue;
        const payload = JSON.parse(rm[2]);
        const data = payload && payload.data;
        if (data) {
          for (const v of Object.values(data)) {
            if (v && v.data) {
              const p = extractFromPinData(v.data);
              if (p) parts.push(p);
            }
          }
          const found = findPinObj(data, id);
          if (found) parts.push(extractFromPinData(found));
        }
      } catch (e) {}
    }

    // 2) JSON-LD snippets (video-snippet / leaf-snippet)
    const vidSnip = html.match(/<script[^>]+id=["']video-snippet["'][^>]*>([\s\S]*?)<\/script>/i);
    if (vidSnip) {
      try {
        const j = JSON.parse(vidSnip[1]);
        const mp4 = j && j.contentUrl && /\.mp4(\?|$)/i.test(j.contentUrl) ? [decodeHtml(j.contentUrl)] : [];
        const thumb = j && j.thumbnailUrl ? [decodeHtml(j.thumbnailUrl)] : [];
        if (mp4.length || thumb.length) parts.push({ directMp4s: mp4, hlsUrls: [], imageUrls: thumb, hasVideo: true });
      } catch (e) {}
    }
    const leafSnip = html.match(/<script[^>]+id=["']leaf-snippet["'][^>]*>([\s\S]*?)<\/script>/i);
    if (leafSnip) {
      try {
        const j = JSON.parse(leafSnip[1]);
        const im = j && j.image ? (typeof j.image === 'string' ? j.image : j.image.url) : '';
        if (im) parts.push({ directMp4s: [], hlsUrls: [], imageUrls: [toOriginal(decodeHtml(im)), decodeHtml(im)], hasVideo: false });
      } catch (e) {}
    }

    // 3) Legacy PWS JSON blobs
    const pwsRe = /<script[^>]+id=["']__PWS_(?:INITIAL_PROPS|DATA)__["'][^>]*>([\s\S]*?)<\/script>/gi;
    let pm;
    while ((pm = pwsRe.exec(html))) {
      try {
        const found = findPinObj(JSON.parse(pm[1]), id);
        if (found) parts.push(extractFromPinData(found));
      } catch (e) {}
    }

    // 4) OpenGraph meta tags (attribute-order independent)
    const ogv = parseMetaTag(html, 'og:video:secure_url') || parseMetaTag(html, 'og:video:url') || parseMetaTag(html, 'og:video');
    if (ogv && /\.mp4(\?|$)/i.test(ogv)) {
      parts.push({ directMp4s: [ogv], hlsUrls: [], imageUrls: [], hasVideo: true });
    }
    const ogi = parseMetaTag(html, 'og:image');
    if (ogi) {
      parts.push({ directMp4s: [], hlsUrls: [], imageUrls: [toOriginal(ogi), ogi], hasVideo: false });
    }

    return mergeParsed(parts);
  }

  async function runWithRetry(fn, id, base, errs) {
    for (let i = 0; i < 2; i++) {
      try {
        return await fn(id, base);
      } catch (e) {
        errs.push(String((e && e.message) || e));
        if (e && (e.status === 404 || e.status === 403 || e.status === 401)) break;
        await sleep((e && e.status === 429 ? 1500 : 600) * (i + 1));
      }
    }
    return null;
  }

  async function resolve(id, base) {
    if (!/^\d+$/.test(String(id || ''))) return { error: 'invalid pin id' };
    base = base || '';
    const errs = [];
    const apiRes = await runWithRetry(fromApi, id, base, errs);

    // If API gave direct MP4s or a clean non-video image, return right away
    if (apiRes && apiRes.directMp4s.length) {
      return { type: 'video', urls: apiRes.directMp4s, ext: 'mp4' };
    }
    if (apiRes && !apiRes.hasVideo && apiRes.imageUrls.length) {
      return { type: 'image', urls: apiRes.imageUrls, ext: extOf(apiRes.imageUrls[0]) };
    }

    // Otherwise (API failed, or video only had .m3u8 without direct .mp4), fetch the HTML page too
    const htmlRes = await runWithRetry(fromHtml, id, base, errs);
    const merged = mergeParsed([htmlRes, apiRes]);
    if (!merged) return { error: errs.join(' | ') || 'not found' };

    if (merged.hasVideo || merged.directMp4s.length || merged.hlsUrls.length) {
      const hlsUrls = merged.hlsUrls.length ? await hlsFallbackUrls(merged.hlsUrls) : [];
      const vids = unique([...merged.directMp4s, ...hlsUrls]);
      if (vids.length) return { type: 'video', urls: vids, ext: 'mp4' };
      return { error: 'video link not found for this video pin' };
    }

    if (merged.imageUrls.length) {
      return { type: 'image', urls: merged.imageUrls, ext: extOf(merged.imageUrls[0]) };
    }
    return { error: errs.join(' | ') || 'not found' };
  }

  g.PinResolver = { resolve };
})(typeof self !== 'undefined' ? self : window);

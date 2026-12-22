/*
 * X-Ray content script (runs in the ISOLATED world on x.com / twitter.com).
 * Receives tweet metrics forwarded by page-hook.js and decorates feed cards.
 */
(() => {
  'use strict';
  if (window.__xrayContentLoaded) return;
  window.__xrayContentLoaded = true;

  const DEFAULTS = {
    compact: true, // one slim pill per post; turn off for the detailed chip row
    views: true,
    virality: true,
    velocity: true,
    followers: true,
    underdog: true,
    // Metric chips for counts X may hide later — off until you need them.
    likes: false,
    replies: false,
    reposts: false,
    bookmarks: false,
    radar: true
  };

  let settings = Object.assign({}, DEFAULTS);
  const metrics = new Map();   // tweet id -> record
  const followers = new Map(); // handle (lower) -> follower count
  window.__xrayFollowers = followers; // shared with coach.js (same isolated world)
  const texts = new Map();     // tweet id -> short text snippet from the DOM
  const radarData = new Map(); // tweet id -> reply-window info
  let hookInfo = { hook: false, seenTweets: 0, seenUsers: 0 };
  let decorateTimer = null;
  let radarTimer = null;
  let radarRoot = null;
  let radarOpen = false;

  // ---------- formatting ----------
  function fmt(n) {
    if (n === null || n === undefined || isNaN(n)) return '—';
    n = Number(n);
    const abs = Math.abs(n);
    const trim = (x) => (x >= 10 ? Math.round(x).toString() : x.toFixed(1).replace(/\.0$/, ''));
    if (abs >= 1e9) return trim(n / 1e9) + 'B';
    if (abs >= 1e6) return trim(n / 1e6) + 'M';
    if (abs >= 1000) return trim(n / 1000) + 'K';
    return Math.round(n).toString();
  }

  function parseDate(s) {
    if (!s) return null;
    const t = Date.parse(s);
    if (!isNaN(t)) return t;
    // "Mon Dec 22 10:00:00 +0000 2026" fallback
    try {
      const cleaned = s.replace(/^\w{3}\s+/, '').replace(/\s+\+\d{4}\s+/, ' ');
      const t2 = Date.parse(cleaned + ' UTC');
      return isNaN(t2) ? null : t2;
    } catch (e) { return null; }
  }

  // ---------- settings ----------
  function applySettings(next) {
    settings = Object.assign({}, DEFAULTS, next || {});
    // Remove existing badges so everything re-renders in the new mode.
    document.querySelectorAll('[data-xr-row="1"]').forEach((el) => el.remove());
    document.querySelectorAll('.xr-underdog').forEach((el) => el.classList.remove('xr-underdog'));
    document.querySelectorAll('article[data-xr-sig]').forEach((el) => el.removeAttribute('data-xr-sig'));
    if (settings.radar === false) radarData.clear();
    scheduleDecorate(50);
    scheduleRadar(220);
  }

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
    chrome.storage.sync.get(DEFAULTS, (res) => applySettings(res));
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync') return;
      const next = Object.assign({}, settings);
      let touched = false;
      Object.keys(changes).forEach((k) => {
        if (k in DEFAULTS) { next[k] = changes[k].newValue; touched = true; }
      });
      if (touched) applySettings(next);
    });
  } else {
    applySettings(DEFAULTS);
  }

  // ---------- data from page ----------
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || d.__xray !== true) return;
    if (d.kind === 'pong') {
      hookInfo = { hook: true, seenTweets: d.tweets || 0, seenUsers: d.users || 0 };
      return;
    }
    if (d.kind !== 'data') return;
    let changed = false;
    if (Array.isArray(d.tweets)) {
      for (const rec of d.tweets) {
        if (!rec || !rec.id) continue;
        const prev = metrics.get(rec.id);
        metrics.set(rec.id, rec);
        if (!prev || prev.views !== rec.views || prev.likes !== rec.likes) changed = true;
        if (rec.authorHandle && rec.authorFollowers !== null && rec.authorFollowers !== undefined) {
          followers.set(String(rec.authorHandle).toLowerCase(), rec.authorFollowers);
        }
      }
    }
    if (d.users && typeof d.users === 'object') {
      Object.keys(d.users).forEach((h) => {
        followers.set(String(h).toLowerCase(), d.users[h]);
        changed = true;
      });
    }
    if (changed) scheduleDecorate(60);
  });

  function pingHook() { try { window.postMessage({ __xray: true, kind: 'ping' }, '*'); } catch (e) {} }
  pingHook();

  // ---------- DOM helpers (classic X + new x-web / xds frontend) ----------
  function isNewCard(card) {
    return !!(card && card.matches && card.matches('[role="article"][data-href*="/status/"]'));
  }

  function getStatusId(article) {
    if (isNewCard(article)) {
      const m = (article.getAttribute('data-href') || '').match(/\/status\/(\d+)/);
      if (m) return m[1];
    }
    const timeEl = article.querySelector('time');
    if (timeEl) {
      const a = timeEl.closest('a');
      if (a) {
        const m = (a.getAttribute('href') || '').match(/\/status\/(\d+)/);
        if (m) return m[1];
      }
    }
    const links = article.querySelectorAll('a[href*="/status/"]');
    for (const a of links) {
      const m = (a.getAttribute('href') || '').match(/\/status\/(\d+)/);
      if (m) return m[1];
    }
    return null;
  }

  function getHandle(article) {
    const dh = article.getAttribute && article.getAttribute('data-href');
    if (dh) {
      const dm = dh.match(/^\/([A-Za-z0-9_]{1,15})\/status\//);
      if (dm) return dm[1].toLowerCase();
    }
    const box = article.querySelector('[id$="-author"]') || article.querySelector('[data-testid="User-Name"]') || article;
    const links = box.querySelectorAll('a[href^="/"]');
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      if (href.indexOf('/status/') !== -1) continue;
      const m = href.match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
      if (m) {
        const h = m[1].toLowerCase();
        if (h !== 'home' && h !== 'explore' && h !== 'notifications' && h !== 'messages' && h !== 'i') return h;
      }
    }
    return null;
  }

  function getTweetTextEl(article) {
    return article.querySelector('[data-testid="tweetText"]') || article.querySelector('[id$="-text"]');
  }

  function parseCountText(s) {
    if (s === null || s === undefined) return null;
    const m = String(s).match(/([\d.,]+)\s*([KMB])?/i);
    if (!m) return null;
    let n = parseFloat(m[1].replace(/,/g, ''));
    if (isNaN(n)) return null;
    const suf = (m[2] || '').toUpperCase();
    if (suf === 'K') n *= 1e3; else if (suf === 'M') n *= 1e6; else if (suf === 'B') n *= 1e9;
    return Math.round(n);
  }

  // New xds DOM renders counts in aria-labels: "1 reply, 8 likes, 54 views".
  function domCounts(card) {
    const counts = card.querySelector('[id$="-counts"]');
    if (!counts) return null;
    const label = counts.getAttribute('aria-label') || '';
    const grab = (re) => { const m = label.match(re); return m ? parseCountText(m[1]) : null; };
    const out = {
      views: grab(/([\d.,]+[KMB]?)\s+views?/i),
      likes: grab(/([\d.,]+[KMB]?)\s+likes?/i),
      replies: grab(/([\d.,]+[KMB]?)\s+repl(?:y|ies)/i),
      reposts: grab(/([\d.,]+[KMB]?)\s+reposts?/i),
      bookmarks: grab(/([\d.,]+[KMB]?)\s+bookmarks?/i)
    };
    counts.querySelectorAll('button[aria-label]').forEach((b) => {
      const l = b.getAttribute('aria-label') || '';
      if (out.replies === null && /\bReplies?\.\s*Reply/i.test(l)) out.replies = parseCountText(l);
      if (out.reposts === null && /\bReposts?\.\s*Repost/i.test(l)) out.reposts = parseCountText(l);
      if (out.likes === null && /\bLikes?\.\s*Like/i.test(l)) out.likes = parseCountText(l);
      if (out.views === null && /\bviews?\./i.test(l)) out.views = parseCountText(l);
    });
    if (out.views === null && out.likes === null && out.replies === null && out.reposts === null) return null;
    return out;
  }

  function findCards() {
    const out = [];
    const seen = new Set();
    const add = (el) => { if (el && !seen.has(el)) { seen.add(el); out.push(el); } };
    document.querySelectorAll('article[data-testid="tweet"]').forEach(add);
    document.querySelectorAll('[role="article"][data-href*="/status/"]').forEach((el) => {
      const outer = el.parentElement && el.parentElement.closest('[role="article"][data-href*="/status/"]');
      if (!outer) add(el);
    });
    if (!out.length) {
      document.querySelectorAll('article').forEach((el) => {
        if (el.querySelector('a[href*="/status/"]')) add(el);
      });
    }
    return out;
  }

  // Where to insert the pill row: right above the action bar.
  function getInsertAnchor(article) {
    const counts = article.querySelector('[id$="-counts"]');
    if (counts && counts.parentElement) return counts;
    const group = article.querySelector('div[role="group"]');
    if (group) {
      const textEl = getTweetTextEl(article);
      let node = group;
      for (let i = 0; i < 6 && node.parentElement && node.parentElement !== article; i++) {
        const parent = node.parentElement;
        if (textEl && parent.contains(textEl)) break;
        node = parent;
      }
      return node;
    }
    return null;
  }

  function findCardById(id) {
    const links = document.querySelectorAll('a[href*="/status/' + id + '"]');
    for (const a of links) {
      const c = a.closest('article[data-testid="tweet"], [role="article"][data-href*="/status/"]');
      if (c) return c;
    }
    return document.querySelector('[role="article"][data-href$="/status/' + id + '"]');
  }

  function getReplyButton(article) {
    return article.querySelector('[data-testid="reply"]') ||
      article.querySelector('[data-engagement-action="reply"] button') ||
      article.querySelector('button[aria-label$=". Reply"]') ||
      article.querySelector('button[aria-label*="Reply"]');
  }

  const EYE_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"></path><circle cx="12" cy="12" r="3"></circle></svg>';

  function makeChip(cls, html, title) {
    const el = document.createElement('span');
    el.className = 'xr-chip ' + cls;
    el.innerHTML = html;
    if (title) el.title = title;
    return el;
  }

  function decorateArticle(article) {
    const id = getStatusId(article);
    if (!id) return;
    const textEl = getTweetTextEl(article);
    if (textEl) texts.set(id, textEl.innerText.replace(/\s+/g, ' ').trim().slice(0, 150));
    let rec = metrics.get(id) || null;
    const dc = domCounts(article);
    if (dc) {
      const merged = Object.assign({ id }, rec || {});
      ['views', 'likes', 'replies', 'reposts', 'bookmarks'].forEach((k) => {
        if ((merged[k] === null || merged[k] === undefined) && dc[k] !== null) merged[k] = dc[k];
      });
      rec = merged;
    }
    const domHandle = getHandle(article);
    const handle = domHandle || (rec && rec.authorHandle) || null;
    const foll = handle && followers.has(handle) ? followers.get(handle)
      : (rec && rec.authorFollowers !== null && rec.authorFollowers !== undefined ? rec.authorFollowers : null);
    const views = rec && rec.views !== null && rec.views !== undefined ? rec.views : null;

    if (!rec && foll === null) return;

    let ageMs = null;
    if (rec && rec.createdAt) {
      const t = parseDate(rec.createdAt);
      if (t) ageMs = Date.now() - t;
    }
    const ratio = (views !== null && foll !== null && foll > 0) ? views / foll : null;
    const ageHours = ageMs !== null && ageMs > 0 ? ageMs / 3600000 : null;
    const vph = (views !== null && ageHours !== null && ageHours >= 0.05) ? views / ageHours : null;
    const isUnderdog = !!(settings.underdog && views !== null && foll !== null && foll < 5000 && views >= 10000);

    // Reply-window score: hot post per reply already on it.
    // Only fresh posts (< 6h), at least 500 views.
    let win = null;
    if (settings.radar && rec && views !== null && ageHours !== null && ageHours >= 0 && ageHours <= 6 && views >= 500) {
      const repliesCount = rec.replies !== null && rec.replies !== undefined ? rec.replies : null;
      if (repliesCount !== null) {
        const vphForScore = views / Math.max(ageHours, 0.25);
        const score = vphForScore / (repliesCount + 3);
        let tier = '';
        if (score >= 150) tier = 'hot';
        else if (score >= 60) tier = 'warm';
        win = { score, tier, vph: vphForScore, replies: repliesCount, ageHours };
        radarData.set(id, Object.assign({ id, handle, foll, views, text: texts.get(id) || '' }, win));
      }
    } else {
      radarData.delete(id);
    }

    const sig = [settings.compact, settings.views, settings.virality, settings.velocity, settings.followers, settings.underdog,
      settings.likes, settings.replies, settings.reposts, settings.bookmarks,
      views, foll, rec ? rec.likes : '', rec ? rec.replies : '', rec ? rec.reposts : '', rec ? rec.bookmarks : '',
      ratio !== null ? ratio.toFixed(2) : '', vph !== null ? Math.round(vph) : '',
      ageHours !== null ? Math.floor(ageHours) : '', isUnderdog ? 1 : 0, win ? win.tier : ''].join('|');
    if (article.dataset.xrSig === sig) return;

    const row = document.createElement('div');
    row.className = 'xr-row' + (settings.compact ? ' xr-row-compact' : '');
    row.dataset.xrRow = '1';

    const ratioLabel = ratio === null ? '' :
      (ratio >= 100 ? Math.round(ratio) + '×' : (ratio >= 10 ? ratio.toFixed(0) + '×' : ratio.toFixed(2).replace(/0$/, '') + '×'));
    const ratioCls = ratio === null ? '' : (ratio >= 2 ? 'xr-viral-hot' : (ratio >= 1 ? 'xr-viral-warm' : 'xr-viral-low'));
    const eng = [];
    if (rec && rec.likes !== null && rec.likes !== undefined) eng.push(fmt(rec.likes) + ' likes');
    if (rec && rec.replies !== null && rec.replies !== undefined) eng.push(fmt(rec.replies) + ' replies');
    if (rec && rec.reposts !== null && rec.reposts !== undefined) eng.push(fmt(rec.reposts) + ' reposts');
    if (rec && rec.bookmarks !== null && rec.bookmarks !== undefined) eng.push(fmt(rec.bookmarks) + ' bookmarks');

    if (settings.compact) {
      // Compact default: ONE slim pill — views + virality, plus a small 🔥
      // when the post is a hot reply window. All other numbers live in the
      // hover tooltip and in the Reply Radar panel.
      const tip = [];
      if (views !== null) tip.push(fmt(views) + ' views');
      if (foll !== null) tip.push('author: ' + fmt(foll) + ' followers');
      if (ratio !== null) tip.push('virality ' + ratio.toFixed(2) + '× (views ÷ followers)');
      if (vph !== null && ageHours !== null && ageHours <= 72) tip.push(fmt(vph) + '/hr since posting');
      if (eng.length) tip.push(eng.join(' · '));
      if (ageHours !== null) tip.push(Math.max(1, Math.round(ageHours * 60)) + 'm old');
      if (isUnderdog) tip.push('underdog: <5K followers, 10K+ views');
      if (win && win.tier) tip.push('reply-window score ' + Math.round(win.score));
      const parts = [];
      if (views !== null) parts.push(EYE_SVG + ' ' + fmt(views));
      if (ratio !== null) parts.push('<span class="xr-compact-ratio ' + ratioCls + '">⚡ ' + ratioLabel + '</span>');
      if (foll !== null && views === null) parts.push('👥 ' + fmt(foll));
      if (win && win.tier === 'hot') parts.push('<span class="xr-compact-fire">🔥</span>');
      if (parts.length) {
        const chip = makeChip('xr-compact', '<span>' + parts.join('<span class="xr-sep">·</span>') + '</span>', tip.join(' · '));
        if (win && win.tier) {
          chip.style.cursor = 'pointer';
          chip.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); focusReply(id, handle); });
        }
        row.appendChild(chip);
      }
    } else {

    if (settings.views && views !== null) {
      const bits = [fmt(views) + ' views'];
      const tip = bits[0] + (eng.length ? ' · ' + eng.join(' · ') : '') + ' (from X payload)';
      row.appendChild(makeChip('xr-views', EYE_SVG + '<span>' + bits[0] + '</span>', tip));
    }

    // Configurable metric chips: turn on any count you want X-Ray to show
    // (e.g. likes if X hides them from the feed). Off by default.
    const metricDefs = [
      ['likes', '♥', 'likes'],
      ['replies', '💬', 'replies'],
      ['reposts', '🔁', 'reposts'],
      ['bookmarks', '🔖', 'bookmarks']
    ];
    for (const [key, icon, label] of metricDefs) {
      if (settings[key] && rec && rec[key] !== null && rec[key] !== undefined) {
        row.appendChild(makeChip('xr-metric', '<span>' + icon + ' ' + fmt(rec[key]) + ' ' + label + '</span>',
          label.charAt(0).toUpperCase() + label.slice(1) + ' count from X payload'));
      }
    }

    if (settings.virality && ratio !== null) {
      const label = ratio >= 100 ? Math.round(ratio) + '×' : (ratio >= 10 ? ratio.toFixed(0) + '×' : ratio.toFixed(2).replace(/0$/, '') + '×');
      const cls = ratio >= 2 ? 'xr-viral-hot' : (ratio >= 1 ? 'xr-viral-warm' : 'xr-viral-low');
      row.appendChild(makeChip(cls, '<span>⚡ ' + label + '</span>',
        'Virality score: ' + fmt(views) + ' views ÷ ' + fmt(foll) + ' followers = ' + ratio.toFixed(2) + '× (avg views per follower)'));
    }

    if (settings.velocity && vph !== null && ageHours !== null && ageHours <= 72) {
      row.appendChild(makeChip('xr-velocity', '<span>' + fmt(vph) + '/hr</span>',
        'About ' + fmt(vph) + ' views per hour since posting (' + Math.round(ageHours * 60) + ' min ago)'));
    }

    if (settings.followers && foll !== null) {
      row.appendChild(makeChip('xr-followers', '<span>👥 ' + fmt(foll) + '</span>',
        'Author followers: ' + fmt(foll) + (handle ? ' (@' + handle + ')' : '')));
    }

    if (isUnderdog) {
      row.appendChild(makeChip('xr-underdog-chip', '<span>🐣 underdog</span>',
        'Under 5K followers and over 10K views — small account, big post'));
    }

    if (win && win.tier) {
      const chip = makeChip('xr-window ' + (win.tier === 'hot' ? 'xr-window-hot' : 'xr-window-warm'),
        '<span>🔥 ' + (win.tier === 'hot' ? 'reply now' : 'reply window') + '</span>',
        'Reply-window score ' + Math.round(win.score) + ' — ' + fmt(win.vph) + ' views/hr ÷ (' + win.replies + ' replies + 3). Click to reply.');
      chip.style.cursor = 'pointer';
      chip.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); focusReply(id, handle); });
      row.appendChild(chip);
    }

    } // end !compact (detailed chips)

    // Update existing row or insert above the action bar.
    const existing = article.querySelector('[data-xr-row="1"]');
    if (row.childElementCount === 0) {
      if (existing) existing.remove();
      article.classList.remove('xr-underdog');
    } else if (existing) {
      existing.replaceWith(row);
    } else {
      const anchor = getInsertAnchor(article);
      if (anchor && anchor.parentElement) anchor.parentElement.insertBefore(row, anchor);
      else article.appendChild(row);
    }
    if (isUnderdog) article.classList.add('xr-underdog'); else article.classList.remove('xr-underdog');
    article.dataset.xrSig = sig;
  }

  function decorateAll() {
    decorateTimer = null;
    const articles = findCards();
    for (const article of articles) {
      try { decorateArticle(article); } catch (e) { /* skip malformed card */ }
    }
    scheduleRadar(120);
  }

  function scheduleDecorate(delay) {
    if (decorateTimer) return;
    decorateTimer = setTimeout(decorateAll, delay === undefined ? 250 : delay);
  }

  // Observe feed re-renders (scrolling, new tweets, route changes).
  const mo = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.addedNodes && m.addedNodes.length) { scheduleDecorate(220); return; }
    }
  });
  try {
    mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
  } catch (e) {}
  setInterval(() => { scheduleDecorate(100); pingHook(); }, 2500);

  // ---------- Reply Radar panel ----------
  function focusReply(id, handle) {
    const article = findCardById(id);
    if (article) {
      article.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => {
        const btn = getReplyButton(article);
        if (btn) btn.click();
      }, 420);
    } else {
      window.open('https://x.com/' + (handle ? handle : 'i') + '/status/' + id, '_blank', 'noopener');
    }
  }

  function ensureRadarRoot() {
    if (radarRoot && document.body && document.body.contains(radarRoot)) return radarRoot;
    if (!document.body) return null;
    radarRoot = document.createElement('div');
    radarRoot.id = 'xr-radar-root';
    radarRoot.innerHTML = [
      '<button id="xr-radar-btn" class="xr-radar-btn" type="button">🎯 Reply Radar <span id="xr-radar-count" class="xr-radar-count">0</span></button>',
      '<div id="xr-radar-panel" class="xr-radar-panel" hidden>',
      '<div class="xr-radar-head"><span>Reply Radar — where to reply now</span><button id="xr-radar-close" class="xr-radar-close" type="button" aria-label="Close">×</button></div>',
      '<div id="xr-radar-list" class="xr-radar-list"></div>',
      '<div class="xr-radar-foot">Score = views/hr ÷ (replies + 3) · posts under 6h old · scroll your feed to feed it</div>',
      '</div>'
    ].join('');
    document.body.appendChild(radarRoot);
    const btn = radarRoot.querySelector('#xr-radar-btn');
    const panel = radarRoot.querySelector('#xr-radar-panel');
    btn.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); radarOpen = !radarOpen; panel.hidden = !radarOpen; renderRadar(); });
    radarRoot.querySelector('#xr-radar-close').addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); radarOpen = false; panel.hidden = true; });
    panel.addEventListener('click', (ev) => ev.stopPropagation());
    return radarRoot;
  }

  function renderRadar() {
    if (!settings.radar) { if (radarRoot) radarRoot.style.display = 'none'; return; }
    const root = ensureRadarRoot();
    if (!root) return;
    root.style.display = '';
    const items = Array.from(radarData.values())
      .filter((it) => it.tier)
      .sort((a, b) => b.score - a.score)
      .slice(0, 12);
    const countEl = root.querySelector('#xr-radar-count');
    if (countEl) {
      countEl.textContent = String(items.length);
      countEl.classList.toggle('xr-zero', items.length === 0);
    }
    const panel = root.querySelector('#xr-radar-panel');
    panel.hidden = !radarOpen;
    const list = root.querySelector('#xr-radar-list');
    list.textContent = '';
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'xr-radar-empty';
      empty.textContent = 'No hot reply windows right now. Scroll your home feed — fresh posts that are heating up will show up here.';
      list.appendChild(empty);
      return;
    }
    items.forEach((it, idx) => {
      const card = document.createElement('div');
      card.className = 'xr-radar-item' + (it.tier === 'hot' ? ' xr-radar-hot' : '');
      const head = document.createElement('div');
      head.className = 'xr-radar-item-head';
      const who = document.createElement('span');
      who.className = 'xr-radar-who';
      who.textContent = '#' + (idx + 1) + ' @' + (it.handle || '?') + (it.foll !== null && it.foll !== undefined ? ' · ' + fmt(it.foll) + ' followers' : '');
      const score = document.createElement('span');
      score.className = 'xr-radar-score' + (it.tier === 'hot' ? ' xr-radar-score-hot' : '');
      score.textContent = (it.tier === 'hot' ? '🔥 ' : '') + 'score ' + Math.round(it.score);
      head.appendChild(who);
      head.appendChild(score);
      card.appendChild(head);
      if (it.text) {
        const txt = document.createElement('div');
        txt.className = 'xr-radar-text';
        txt.textContent = it.text;
        card.appendChild(txt);
      }
      const stats = document.createElement('div');
      stats.className = 'xr-radar-stats';
      stats.textContent = fmt(it.views) + ' views · ' + fmt(it.vph) + '/hr · ' + fmt(it.replies) + ' replies · ' + Math.round(it.ageHours * 60) + 'm old';
      card.appendChild(stats);
      const actions = document.createElement('div');
      actions.className = 'xr-radar-actions';
      const replyBtn = document.createElement('button');
      replyBtn.type = 'button';
      replyBtn.className = 'xr-radar-act xr-radar-act-primary';
      replyBtn.textContent = 'Reply now';
      replyBtn.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); focusReply(it.id, it.handle); });
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'xr-radar-act';
      openBtn.textContent = 'Open';
      openBtn.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); window.open('https://x.com/' + (it.handle ? it.handle : 'i') + '/status/' + it.id, '_blank', 'noopener'); });
      actions.appendChild(replyBtn);
      actions.appendChild(openBtn);
      card.appendChild(actions);
      list.appendChild(card);
    });
  }

  function scheduleRadar(delay) {
    if (radarTimer) return;
    radarTimer = setTimeout(() => { radarTimer = null; renderRadar(); }, delay === undefined ? 350 : delay);
  }

  // ---------- popup stats ----------
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.type !== 'xray-stats') return;
      pingHook();
      sendResponse({
        ok: true,
        posts: metrics.size,
        authors: followers.size,
        badges: document.querySelectorAll('[data-xr-row="1"]').length,
        cards: findCards().length,
        hook: hookInfo,
        coach: window.__xrayCoachInfo || null,
        radar: Array.from(radarData.values()).filter((it) => it.tier).length,
        settings
      });
      return true;
    });
  }
})();

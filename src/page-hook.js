/*
 * X-Ray page hook (runs in the page's MAIN world at document_start).
 *
 * X's web app fetches timelines over GraphQL (fetch + XHR). Even when the UI
 * hides metrics on home-feed cards, the JSON payload still carries the tweet
 * objects: views, likes, replies, reposts, bookmarks and the author's follower
 * count. We passively read those responses and post compact records to the
 * isolated content script. No extra requests, nothing is modified in the page.
 */
(() => {
  'use strict';
  if (window.__xrayHooked) return;
  window.__xrayHooked = true;

  const seenTweetIds = new Set();
  const seenUsers = new Map(); // handleLower -> followers
  let flushTimer = null;
  const pendingTweets = new Map();
  const pendingUsers = new Map();

  const toInt = (v) => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'number' && isFinite(v)) return Math.round(v);
    if (typeof v === 'string') {
      const n = parseInt(v.replace(/[^0-9]/g, ''), 10);
      return isNaN(n) ? null : n;
    }
    return null;
  };

  function isRelevantUrl(url) {
    if (!url) return false;
    const s = String(url);
    return s.indexOf('/i/api/graphql/') !== -1 ||
      s.indexOf('/graphql/') !== -1 ||
      s.indexOf('graphql') !== -1 ||
      s.indexOf('/2/timeline') !== -1;
  }

  function firstInt() {
    for (let i = 0; i < arguments.length; i++) {
      const v = toInt(arguments[i]);
      if (v !== null) return v;
    }
    return null;
  }

  function pickTweet(obj) {
    // X has used a few shapes for user results; accept the common ones.
    // Some payloads (newer x-web responses) may omit `legacy` — keep going
    // if the object still carries a rest_id and at least one count object.
    const legacy = obj.legacy && typeof obj.legacy === 'object' ? obj.legacy : {};
    if (!obj.legacy && !obj.views && !obj.ext_views && !obj.core) return null;

    const authorResult = obj.core && obj.core.user_results && obj.core.user_results.result;
    let authorHandle = null;
    let authorFollowers = null;
    if (authorResult) {
      const aLegacy = authorResult.legacy || (authorResult.core && authorResult.core.legacy) || null;
      const aCore = authorResult.core || {};
      const screen = aCore.screen_name || (aLegacy && aLegacy.screen_name) || null;
      if (screen) authorHandle = String(screen).toLowerCase();
      if (aLegacy) authorFollowers = toInt(aLegacy.followers_count);
      if (authorFollowers === null && authorResult.followers_count !== undefined) {
        authorFollowers = toInt(authorResult.followers_count);
      }
    }

    // Views: field names have moved around; support the known shapes.
    let views = null;
    if (obj.views && typeof obj.views === 'object') views = toInt(obj.views.count);
    if (views === null && legacy.ext_views && typeof legacy.ext_views === 'object') {
      views = toInt(legacy.ext_views.count);
    }
    if (views === null && obj.ext_views && typeof obj.ext_views === 'object') {
      views = toInt(obj.ext_views.count);
    }
    if (views === null && obj.view_count !== undefined) views = toInt(obj.view_count);
    if (views === null && legacy.view_count !== undefined) views = toInt(legacy.view_count);

    const rec = {
      id: String(obj.rest_id),
      views,
      likes: firstInt(legacy.favorite_count, obj.favorite_count),
      replies: firstInt(legacy.reply_count, obj.reply_count),
      reposts: firstInt(legacy.retweet_count, obj.retweet_count),
      quotes: firstInt(legacy.quote_count, obj.quote_count),
      bookmarks: firstInt(legacy.bookmark_count, obj.bookmark_count),
      createdAt: legacy.created_at || obj.created_at || null,
      authorHandle,
      authorFollowers
    };
    if (rec.views === null && rec.likes === null && rec.replies === null) return null;
    return rec;
  }

  function walk(node, depth) {
    if (!node || typeof node !== 'object' || depth > 30) return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walk(node[i], depth + 1);
      return;
    }
    const keys = Object.keys(node);
    // A tweet result object. Accept objects with legacy OR a views/core shape.
    if (typeof node.rest_id === 'string' && (node.legacy || (node.core && node.views))) {
      const rec = pickTweet(node);
      if (rec) {
        pendingTweets.set(rec.id, rec);
        seenTweetIds.add(rec.id);
        if (rec.authorHandle && rec.authorFollowers !== null) {
          pendingUsers.set(rec.authorHandle, rec.authorFollowers);
          seenUsers.set(rec.authorHandle, rec.authorFollowers);
        }
      }
    }
    // Any user object (for follower counts from profile/hover responses).
    if (node.legacy && typeof node.legacy === 'object' && typeof node.legacy.screen_name === 'string' &&
        node.legacy.followers_count !== undefined && typeof node.rest_id === 'string' && !node.full_text) {
      const handle = node.legacy.screen_name.toLowerCase();
      const f = toInt(node.legacy.followers_count);
      if (f !== null) {
        pendingUsers.set(handle, f);
        seenUsers.set(handle, f);
      }
    }
    for (let i = 0; i < keys.length; i++) walk(node[keys[i]], depth + 1);
  }

  function flush() {
    flushTimer = null;
    if (!pendingTweets.size && !pendingUsers.size) return;
    const tweets = Array.from(pendingTweets.values());
    const users = {};
    pendingUsers.forEach((v, k) => { users[k] = v; });
    pendingTweets.clear();
    pendingUsers.clear();
    try {
      window.postMessage({ __xray: true, kind: 'data', tweets, users }, '*');
    } catch (e) { /* page messaging can fail during navigation */ }
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(flush, 80);
  }

  function handleJson(json) {
    try {
      walk(json, 0);
      scheduleFlush();
    } catch (e) { /* never break the page */ }
  }

  // ---- fetch hook ----
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      const p = origFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : (input && (input.url || input.href)) || '';
        if (isRelevantUrl(url)) {
          p.then((res) => {
            try {
              if (res && res.ok) res.clone().json().then(handleJson).catch(() => {});
            } catch (e) {}
          }).catch(() => {});
        }
      } catch (e) {}
      return p;
    };
  }

  // ---- XHR hook ----
  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const origOpen = XHR.prototype.open;
    const origSend = XHR.prototype.send;
    XHR.prototype.open = function (method, url) {
      try { this.__xrayUrl = url; } catch (e) {}
      return origOpen.apply(this, arguments);
    };
    XHR.prototype.send = function () {
      try {
        if (isRelevantUrl(this.__xrayUrl)) {
          this.addEventListener('load', () => {
            try {
              if (this.responseType === '' || this.responseType === 'text') {
                if (this.responseText && this.responseText.length > 2) {
                  handleJson(JSON.parse(this.responseText));
                }
              } else if (this.responseType === 'json' && this.response) {
                handleJson(this.response);
              }
            } catch (e) {}
          });
        }
      } catch (e) {}
      return origSend.apply(this, arguments);
    };
  }

  // Let the content script ask for a fresh flush (e.g. after it starts) and
  // reply with a tiny pong so it can show diagnostics in the popup.
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || d.__xray !== true) return;
    if (d.kind === 'ping') {
      scheduleFlush();
      try {
        window.postMessage({ __xray: true, kind: 'pong', tweets: seenTweetIds.size, users: seenUsers.size }, '*');
      } catch (e) {}
    }
  });
})();

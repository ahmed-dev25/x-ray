(() => {
  'use strict';
  const KEYS = ['compact', 'views', 'virality', 'velocity', 'followers', 'underdog', 'radar', 'coach', 'likes', 'replies', 'reposts', 'bookmarks'];
  const DEFAULTS = { compact: true, views: true, virality: true, velocity: true, followers: true, underdog: true, radar: true, coach: true, likes: false, replies: false, reposts: false, bookmarks: false };
  const COACH_DEFAULTS = {
    endpoint: 'https://opencode.ai/inference/go/v1/chat/completions',
    model: 'deepseek-v4.1-flash',
    apiKey: '',
    persona: "I'm Ahmed, a senior software engineer (10+ years) building AI products alone in public. I reply to add one concrete insight, share a real short experience, or ask a curious follow-up question. Plain words, casual and direct, no hype, no emojis, no hashtags, never mention my products or links."
  };
  const $ = (id) => document.getElementById(id);

  // Reply Coach settings live in chrome.storage.local (the API key never syncs).
  chrome.storage.local.get(COACH_DEFAULTS, (cfg) => {
    if ($('coachKey')) $('coachKey').value = cfg.apiKey || '';
    if ($('coachEndpoint')) $('coachEndpoint').value = cfg.endpoint || COACH_DEFAULTS.endpoint;
    if ($('coachModel')) $('coachModel').value = cfg.model || COACH_DEFAULTS.model;
    if ($('coachPersona')) $('coachPersona').value = cfg.persona || COACH_DEFAULTS.persona;
  });
  const localFields = { coachKey: 'apiKey', coachEndpoint: 'endpoint', coachModel: 'model', coachPersona: 'persona' };
  Object.keys(localFields).forEach((id) => {
    const el = $(id);
    if (!el) return;
    let t = null;
    el.addEventListener('input', () => {
      if (t) clearTimeout(t);
      t = setTimeout(() => {
        chrome.storage.local.set({ [localFields[id]]: el.value.trim() });
      }, 250);
    });
  });

  // Load settings into checkboxes.
  chrome.storage.sync.get(DEFAULTS, (res) => {
    for (const k of KEYS) {
      const el = $(k);
      if (el) el.checked = !!res[k];
    }
  });

  // Save on change.
  for (const k of KEYS) {
    const el = $(k);
    if (!el) continue;
    el.addEventListener('change', () => {
      chrome.storage.sync.set({ [k]: el.checked });
    });
  }

  // Ask the active tab's content script for live stats.
  function loadStats(attempt) {
    attempt = attempt || 0;
    if (!chrome.tabs || !chrome.tabs.query) return;
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (!tab || !tab.id) return;
      try {
        chrome.tabs.sendMessage(tab.id, { type: 'xray-stats' }, (resp) => {
          if (chrome.runtime.lastError || !resp || !resp.ok) {
            $('note').innerHTML = 'Open <b>x.com</b> (and reload the page once after installing) to activate.';
            if ($('diag')) $('diag').textContent = 'X-Ray is not running on this tab.';
            return;
          }
          $('posts').textContent = resp.posts;
          $('authors').textContent = resp.authors;
          $('badges').textContent = resp.badges;
          const h = resp.hook || {};
          if (!h.hook && attempt < 2) { setTimeout(() => loadStats(attempt + 1), 350); }
          if ($('diag')) {
            const parts = [];
            parts.push('tweet cards found: <b>' + (resp.cards || 0) + '</b>');
            parts.push('payload hook: ' + (h.hook ? '<b>on</b> (' + (h.seenTweets || 0) + ' tweets / ' + (h.seenUsers || 0) + ' authors)' : '<b>not seen</b>'));
            const c = resp.coach || {};
            parts.push('reply editors: <b>' + (c.editors || 0) + '</b>' + (c.editors && c.skip ? ' (' + c.skip + ')' : ''));
            $('diag').innerHTML = parts.join(' · ');
          }
          if (resp.settings) {
            for (const k of KEYS) if ($(k)) $(k).checked = !!resp.settings[k];
          }
        });
      } catch (e) { /* tab not scriptable */ }
    });
  }
  loadStats();
})();

/*
 * X-Ray Reply Coach (content script, ISOLATED world).
 * When the user opens a reply box on X, it pre-drafts ONE reply with the
 * user's own LLM endpoint and offers: Insert · Another · Send.
 * The human always decides: nothing is generated in the background for
 * posts the user didn't open, and nothing is sent unless they click Send.
 */
(() => {
  'use strict';
  if (window.__xrayCoachLoaded) return;
  window.__xrayCoachLoaded = true;

  const TONES = ['question', 'insight', 'story'];
  const settings = { coach: true };
  const drafts = new Map();   // `${id}|${tone}` -> text
  const busy = new Set();     // key currently loading
  const attached = new WeakMap(); // editor element -> { id, card }
  let sweepTimer = null;

  // ---------- settings ----------
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
    chrome.storage.sync.get({ coach: true }, (res) => {
      settings.coach = res.coach !== false;
      scheduleSweep(200);
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync') return;
      if (changes.coach) {
        settings.coach = changes.coach.newValue !== false;
        if (!settings.coach) removeAllCards(); else scheduleSweep(100);
      }
    });
  }

  function removeAllCards() {
    document.querySelectorAll('.xr-coach').forEach((el) => el.remove());
  }

  // ---------- DOM: find open reply editors ----------
  function findEditors() {
    return Array.from(document.querySelectorAll('[data-testid="tweetTextarea_0"]'));
  }

  function getStatusIdFromArticle(article) {
    const a = article.querySelector('a[href*="/status/"]');
    if (!a) return null;
    const m = (a.getAttribute('href') || '').match(/\/status\/(\d+)/);
    return m ? m[1] : null;
  }

  function getEditorContext(editor) {
    // Inline reply: the editor lives inside the tweet article being replied to.
    const inlineArticle = editor.closest('article[data-testid="tweet"]');
    if (inlineArticle) {
      const id = getStatusIdFromArticle(inlineArticle);
      const t = inlineArticle.querySelector('[data-testid="tweetText"]');
      const h = getHandleFromArticle(inlineArticle);
      if (id) return { id, text: t ? t.innerText.slice(0, 600) : '', handle: h, article: inlineArticle };
    }
    // Status page / modal: editor is outside the article; use the URL id.
    const m = (location.pathname || '').match(/\/status\/(\d+)/);
    if (m) {
      const id = m[1];
      const articles = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
      const art = articles.find((a) => {
        const link = a.querySelector('a[href*="/status/"]');
        return link && (link.getAttribute('href') || '').indexOf('/status/' + id) !== -1;
      }) || articles[0];
      if (art) {
        const t = art.querySelector('[data-testid="tweetText"]');
        return { id, text: t ? t.innerText.slice(0, 600) : '', handle: getHandleFromArticle(art), article: art };
      }
      return { id, text: '', handle: null, article: null };
    }
    return null;
  }

  function getHandleFromArticle(article) {
    const box = article.querySelector('[data-testid="User-Name"]') || article;
    const links = box.querySelectorAll('a[href^="/"]');
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      if (href.indexOf('/status/') !== -1) continue;
      const m = href.match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
      if (m) return m[1].toLowerCase();
    }
    return null;
  }

  function getFollowers(handle) {
    if (!handle) return null;
    try {
      if (window.__xrayFollowers && window.__xrayFollowers.has(handle)) return window.__xrayFollowers.get(handle);
    } catch (e) {}
    const article = Array.from(document.querySelectorAll('article[data-testid="tweet"]')).find((a) => getHandleFromArticle(a) === handle);
    if (!article) return null;
    const chip = article.querySelector('.xr-followers, .xr-compact');
    if (!chip) return null;
    const txt = chip.textContent || '';
    const m = txt.match(/👥\s*([\d.]+)\s*([KM])?/);
    if (!m) return null;
    let n = parseFloat(m[1]);
    if (m[2] === 'K') n *= 1000;
    if (m[2] === 'M') n *= 1000000;
    return Math.round(n);
  }

  // ---------- LLM call (through the background worker) ----------
  function requestDraft(ctx, tone) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({
          type: 'xray-coach-draft',
          tweetText: ctx.text,
          authorHandle: ctx.handle,
          authorFollowers: getFollowers(ctx.handle),
          tone
        }, (resp) => {
          if (chrome.runtime.lastError) { resolve({ ok: false, error: chrome.runtime.lastError.message }); return; }
          resolve(resp || { ok: false, error: 'no response' });
        });
      } catch (e) { resolve({ ok: false, error: String(e) }); }
    });
  }

  // ---------- UI ----------
  function findComposerBox(editor) {
    let box = editor.closest('[data-testid="tweetTextarea_0RichTextInputContainer"]') || editor;
    // Climb until we include the reply button (tweetButtonInline / tweetButton).
    let node = box;
    for (let i = 0; i < 7 && node.parentElement; i++) {
      if (node.querySelector('[data-testid="tweetButtonInline"], [data-testid="tweetButton"]')) return node;
      node = node.parentElement;
    }
    return box;
  }

  function insertDraft(editor, text) {
    try {
      editor.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, text);
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      return true;
    } catch (e) {
      try {
        editor.textContent = text;
        editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
        return true;
      } catch (e2) { return false; }
    }
  }

  function pressSend(box) {
    const btn = box.querySelector('[data-testid="tweetButtonInline"], [data-testid="tweetButton"]');
    if (!btn) return false;
    if (btn.getAttribute('aria-disabled') === 'true' || btn.disabled) return false;
    btn.click();
    return true;
  }

  function buildCard(ctx, editor, box) {
    const card = document.createElement('div');
    card.className = 'xr-coach';
    card.dataset.xrCoach = '1';

    const head = document.createElement('div');
    head.className = 'xr-coach-head';
    const title = document.createElement('span');
    title.className = 'xr-coach-title';
    title.textContent = 'Reply Coach';
    const hint = document.createElement('span');
    hint.className = 'xr-coach-hint';
    hint.textContent = 'draft only — you press Send';
    head.appendChild(title);
    head.appendChild(hint);
    card.appendChild(head);

    const tones = document.createElement('div');
    tones.className = 'xr-coach-tones';
    const toneBtns = {};
    TONES.forEach((t) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'xr-coach-tone';
      b.textContent = t.charAt(0).toUpperCase() + t.slice(1);
      b.dataset.tone = t;
      b.addEventListener('click', (ev) => {
        ev.preventDefault(); ev.stopPropagation();
        setTone(t, true);
      });
      toneBtns[t] = b;
      tones.appendChild(b);
    });
    card.appendChild(tones);

    const textEl = document.createElement('div');
    textEl.className = 'xr-coach-text';
    textEl.textContent = 'Drafting a reply…';
    card.appendChild(textEl);

    const actions = document.createElement('div');
    actions.className = 'xr-coach-actions';
    const insertBtn = document.createElement('button');
    insertBtn.type = 'button'; insertBtn.className = 'xr-coach-btn'; insertBtn.textContent = 'Insert';
    const anotherBtn = document.createElement('button');
    anotherBtn.type = 'button'; anotherBtn.className = 'xr-coach-btn'; anotherBtn.textContent = 'Another';
    const sendBtn = document.createElement('button');
    sendBtn.type = 'button'; sendBtn.className = 'xr-coach-btn xr-coach-send'; sendBtn.textContent = 'Send';
    actions.appendChild(insertBtn); actions.appendChild(anotherBtn); actions.appendChild(sendBtn);
    card.appendChild(actions);

    let currentTone = 'question';
    let currentText = '';
    let state = 'loading'; // loading | ready | error

    function setButtonsDisabled(disabled) {
      [insertBtn, anotherBtn, sendBtn].forEach((b) => { b.disabled = disabled; });
    }
    function paintTones() {
      Object.keys(toneBtns).forEach((t) => {
        toneBtns[t].classList.toggle('xr-coach-tone-active', t === currentTone);
      });
    }

    function showError(msg) {
      state = 'error';
      currentText = '';
      textEl.textContent = msg === 'missing_key'
        ? 'Add your OpenCode Go (or local Ollama) key in the X-Ray popup → Reply Coach.'
        : 'Could not draft: ' + msg;
      textEl.classList.add('xr-coach-err');
      setButtonsDisabled(true);
    }

    function load(force) {
      const key = ctx.id + '|' + currentTone;
      paintTones();
      textEl.classList.remove('xr-coach-err');
      if (!force && drafts.has(key)) {
        state = 'ready'; currentText = drafts.get(key);
        textEl.textContent = currentText;
        setButtonsDisabled(false);
        return;
      }
      if (busy.has(key)) return;
      busy.add(key);
      state = 'loading';
      textEl.textContent = 'Drafting a reply…';
      setButtonsDisabled(true);
      requestDraft(ctx, currentTone).then((resp) => {
        busy.delete(key);
        if (!resp || !resp.ok) { showError((resp && resp.error) || 'error'); return; }
        drafts.set(key, resp.text);
        state = 'ready'; currentText = resp.text;
        textEl.textContent = currentText;
        setButtonsDisabled(false);
        paintTones();
      });
    }

    function setTone(t, force) {
      currentTone = t;
      load(!!force);
    }

    insertBtn.addEventListener('click', (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      if (state !== 'ready' || !currentText) return;
      if (insertDraft(editor, currentText)) {
        hint.textContent = 'inserted — edit it, then send';
      }
    });
    anotherBtn.addEventListener('click', (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      if (state === 'loading') return;
      drafts.delete(ctx.id + '|' + currentTone);
      load(true);
    });
    sendBtn.addEventListener('click', (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      if (state !== 'ready' || !currentText) return;
      if (!insertDraft(editor, currentText)) { showError('could not insert'); return; }
      hint.textContent = 'sending…';
      setTimeout(() => {
        const ok = pressSend(box);
        if (ok) {
          card.remove();
          attached.delete(editor);
        } else {
          hint.textContent = 'draft inserted — press X\'s Reply button to send';
        }
      }, 700);
    });

    load(false);
    return card;
  }

  // ---------- sweep: attach a card to every open reply editor ----------
  function sweep() {
    sweepTimer = null;
    if (!settings.coach) return;
    const editors = findEditors();
    for (const editor of editors) {
      try {
        const existing = attached.get(editor);
        if (existing && document.contains(existing.card)) {
          // Keep the card near its editor if the editor was re-rendered.
          continue;
        }
        const ctx = getEditorContext(editor);
        if (!ctx || !ctx.id || !ctx.text) continue;
        // Remove stale cards for this same editor element.
        const box = findComposerBox(editor);
        const old = box.querySelector(':scope > .xr-coach');
        if (old) old.remove();
        const card = buildCard(ctx, editor, box);
        const anchor = editor.closest('[data-testid="tweetTextarea_0RichTextInputContainer"]') || editor;
        if (anchor.parentElement) anchor.parentElement.insertBefore(card, anchor);
        else box.insertBefore(card, box.firstChild);
        attached.set(editor, { id: ctx.id, card });
      } catch (e) { /* skip */ }
    }
  }

  function scheduleSweep(delay) {
    if (sweepTimer) return;
    sweepTimer = setTimeout(sweep, delay === undefined ? 300 : delay);
  }

  const mo = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.addedNodes && m.addedNodes.length) { scheduleSweep(350); return; }
    }
  });
  try { mo.observe(document.documentElement || document.body, { childList: true, subtree: true }); } catch (e) {}
  setInterval(() => scheduleSweep(1200), 3000);
  scheduleSweep(600);
})();

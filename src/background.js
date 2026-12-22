/*
 * X-Ray background service worker — Reply Coach.
 * Drafts a reply with the user's own OpenAI-compatible endpoint
 * (OpenCode Go by default, or local Ollama / custom).
 * Draft-only: this worker never talks to X, it only calls the LLM endpoint.
 */
const DEFAULTS = {
  endpoint: 'https://opencode.ai/inference/go/v1/chat/completions',
  model: 'deepseek-v4.1-flash',
  apiKey: '',
  persona: "I'm Ahmed, a senior software engineer (10+ years) building AI products alone in public. I reply to add one concrete insight, share a real short experience, or ask a curious follow-up question. Plain words, casual and direct, no hype, no emojis, no hashtags, never mention my products or links."
};

const TONE_RULES = {
  question: 'Write ONE short reply that adds a thoughtful follow-up question about the specific point in the post. One sentence, max 20 words.',
  insight: 'Write ONE short reply that adds one concrete, specific insight or useful detail related to the post. One or two sentences, max 25 words.',
  story: 'Write ONE short reply sharing a brief, specific personal experience related to the post, in the persona\'s voice. One or two sentences, max 25 words.'
};

// OpenCode Go requires a stable session header per conversation (since Sep 2026).
function isOpenCodeEndpoint(url) {
  try { return /(^|\.)opencode\.ai$/i.test(new URL(url).hostname); }
  catch (e) { return /opencode\.ai/i.test(String(url || '')); }
}

function getInstallSessionId() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get({ xraySessionId: '' }, (res) => {
        let sid = res && res.xraySessionId;
        if (!sid) {
          const rand = (typeof crypto !== 'undefined' && crypto.randomUUID)
            ? crypto.randomUUID()
            : (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12));
          sid = 'xray-' + rand;
          try { chrome.storage.local.set({ xraySessionId: sid }); } catch (e) {}
        }
        resolve(sid);
      });
    } catch (e) {
      resolve('xray-' + Date.now().toString(36));
    }
  });
}

function shortError(status, body) {
  let msg = '';
  try {
    const j = JSON.parse(body);
    if (j && j.error) msg = typeof j.error === 'string' ? j.error : (j.error.message || j.error.type || '');
    else if (j && j.message) msg = j.message;
  } catch (e) { msg = String(body || '').slice(0, 140); }
  return 'HTTP ' + status + (msg ? ': ' + String(msg).slice(0, 180) : '');
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'xray-coach-draft') return;
  chrome.storage.local.get(DEFAULTS, async (cfg) => {
    try {
      const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(cfg.endpoint || '');
      if (!cfg.apiKey && !isLocal) {
        sendResponse({ ok: false, error: 'missing_key' });
        return;
      }
      const tone = TONE_RULES[msg.tone] ? msg.tone : 'question';
      const handle = msg.authorHandle ? '@' + msg.authorHandle : 'someone';
      const foll = (msg.authorFollowers !== null && msg.authorFollowers !== undefined)
        ? ` (${msg.authorFollowers} followers${msg.authorFollowers < 5000 ? ', a small account — be supportive, not salesy' : ''})`
        : '';
      const system = (cfg.persona || DEFAULTS.persona) + '\n\nRules for every reply: sound like a real person, not an AI. Never start with "Great post", "Nice post", "This", "Well said", or "Couldn\'t agree more". No links. No hashtags. No emojis. No hype. Be specific to the post. Return only the reply text, no quotes, no explanation.';
      const user = `${TONE_RULES[tone]}\n\nPost by ${handle}${foll}:\n"""${msg.tweetText || ''}"""\n\nWrite the reply now.`;

      const headers = { 'Content-Type': 'application/json' };
      if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
      if (isOpenCodeEndpoint(cfg.endpoint)) {
        headers['x-opencode-session'] = msg.sessionId || await getInstallSessionId();
        headers['x-opencode-client'] = 'xray';
      }
      const res = await fetch(cfg.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: cfg.model || DEFAULTS.model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user }
          ],
          temperature: 0.9,
          max_tokens: 120
        })
      });
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        sendResponse({ ok: false, error: shortError(res.status, t) });
        return;
      }
      const j = await res.json();
      let text = '';
      if (j && j.choices && j.choices[0]) {
        const c = j.choices[0];
        text = (c.message && c.message.content) || c.text || '';
      } else if (j && j.response) {
        text = j.response; // raw Ollama /api/generate shape
      }
      text = String(text)
        .replace(/\r?\n+/g, ' ')
        .replace(/https?:\/\/\S+/g, '')
        .replace(/#[A-Za-z0-9_]+/g, '')
        .replace(/^["'“”\s]+|["'“”\s]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) { sendResponse({ ok: false, error: 'empty' }); return; }
      if (text.length > 270) text = text.slice(0, 267).trimEnd() + '…';
      sendResponse({ ok: true, text, tone });
    } catch (e) {
      sendResponse({ ok: false, error: String(e && e.message ? e.message : e) });
    }
  });
  return true;
});

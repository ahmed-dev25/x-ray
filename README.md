# X-Ray — Views, Reply Radar & Reply Coach for X

A Chrome extension (Manifest V3) that brings **view counts back to the X home feed** — and adds a **virality score**, an **underdog highlight**, **Reply Radar** (which fresh posts are heating up *before* the replies pile on), and **Reply Coach** (AI reply drafts you approve before sending).

> **v0.5.3** — Reply Coach sends OpenCode Go's required headers (`x-opencode-session` — stable per post, `x-opencode-client: xray`) so drafts work on `opencode.ai/inference/go`; error messages are shortened (no raw JSON in the card).

> **v0.5.2** — Reply Coach support for the new X frontend: finds reply boxes that are contenteditable OR `<textarea>` (with or without `role="textbox"`), fills them with the native value setter, and falls back to the first tweet text on post-detail pages. Popup diagnostics now also show `reply editors: N`.

> **v0.5.1** — supports X's new xds feed cards (`[role="article"][data-href]`) alongside classic `article[data-testid="tweet"]` cards, reads counts from `aria-label` as a fallback, and adds popup diagnostics (tweet cards found / payload hook on/off).

> X hid views on home-feed posts. Everyone trying to grow is flying blind. X-Ray puts the number back, plus context: **views ÷ author followers**, **views per hour**, **follower badge**, and a **Reply Radar** that finds posts where an early reply will actually be seen.

## 🤖 Reply Coach (AI drafts, you press Send) — v0.5.0

The moment you open a reply box (on any post, status page, or via Reply Radar → Reply now), X-Ray **pre-drafts one reply** using your own LLM endpoint and shows a **Reply Coach** card above the editor:

- **Question / Insight / Story** — three reply angles; one click regenerates in that tone. Drafts are cached per post so reopening is instant.
- **Insert** — puts the draft into X's reply editor so you can edit it.
- **Another** — asks for a different draft.
- **Send** — inserts the draft, waits for X's Reply button to enable, and clicks it for you. **Nothing is ever sent unless you click Send.** Nothing is generated for posts you didn't open.
- **Guardrails:** no links, no hashtags, no emojis, blocks generic "Great post" style text, 270-char cap, and the prompt is told to be supportive to small accounts.
- **Your key, your endpoint:** popup → Reply Coach → API key (OpenCode Go `oc_sk_…` by default), endpoint, model, and persona. For local: endpoint `http://localhost:11434/v1/chat/completions`, model `qwen3.5:9b`, key blank. Stored in `chrome.storage.local` (never synced, never sent anywhere except the endpoint you set).
- **Why it won't get you blocked:** the human opens the post, the human chooses, the human clicks Send. No bulk loops, no auto-follow, no background browsing. Drafting happens only on the post you opened.

## 🎯 Reply Radar (growth hack) — v0.3.0

- A floating **Reply Radar** button sits bottom-right on x.com with a count of open "reply windows".
- Click it → panel ranks the hottest fresh posts in your feed by **reply-window score = views/hr ÷ (replies + 3)**.
  - `🔥 hot` ≥ 150 · `warm` ≥ 60 · only posts **under 6h old** with ≥ 500 views, top 12.
- Each card shows: rank, `@handle · followers`, post snippet, `views · views/hr · replies · age`, and two buttons:
  - **Reply now** → scrolls to the post, opens its reply box
  - **Open** → opens the post in a new tab
- Flagged posts also get a **🔥 reply now / reply window** chip in their X-Ray row (click it to reply).
- Toggle it off in the popup if you want just the metrics.

## What it shows on each post

**Default mode is `compact`: one slim pill per post** — `👁 12.4K · ⚡ 6.2×` (plus a small 🔥 when the post is a hot reply window). Everything else is in the hover tooltip and the Reply Radar panel, so the feed stays clean. Turn **Compact mode** off in the popup to get the full chip row:

| Chip | Meaning |
|---|---|
| **👁 12.4K views** | The view count X hid — read from X's own GraphQL payload (no extra requests); compact pill shows it as `👁 12.4K` |
| **⚡ 6.2×** | Virality score = views ÷ author followers. Green ≥ 2×, gold ≥ 1× |
| **2.1K/hr** | Views per hour since posting (only for posts under 72h old) |
| **👥 420** | Author follower count, inline — no need to open the profile |
| **🐣 underdog** | Gold rail + chip when author has < 5K followers and the post has ≥ 10K views |
| **♥ 210 likes** · **💬 18 replies** · **🔁 9 reposts** · **🔖 40 bookmarks** | **Configurable metric chips (off by default)** — turn on any count X hides. Ready for when X hides likes from the feed: flip **Like counts** on in the popup. |

Hover any chip for a tooltip with counts (likes, replies, reposts, bookmarks, exact ratio, age).

## Install (Chrome / Edge / Brave / Arc) — 30 seconds

1. Download the latest release zip from **https://github.com/ahmed-dev25/x-ray/releases/latest** and extract it (or `git clone https://github.com/ahmed-dev25/x-ray`).
2. Open `chrome://extensions` (Edge: `edge://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the folder that contains `manifest.json`.
5. Open or reload **https://x.com** (home feed). Scroll once — the pill appears under posts.
6. Click the X-Ray toolbar icon to toggle features and, if you want Reply Coach, paste your own API key (stored locally on your device).

No build step, no X-Ray server, no login. Without Reply Coach, nothing leaves your browser.

## How it works

```
x.com page (MAIN world)                extension (ISOLATED world)
┌──────────────────────────┐           ┌─────────────────────────────┐
│ src/page-hook.js         │ postMsg   │ src/content.js              │
│ hooks fetch + XHR        │ ────────▶ │ Map<tweetId, metrics>       │
│ walks GraphQL JSON       │           │ Map<handle, followers>      │
│ extracts tweets + users  │           │ decorates article[data-     │
└──────────────────────────┘           │ testid="tweet"] cards       │
                                       └─────────────────────────────┘
```

- **`src/page-hook.js`** runs at `document_start` in the page's main world. It passively reads JSON responses from `/i/api/graphql/` calls (home timeline, tweet detail, search, user tweets) and recursively extracts any tweet result: `rest_id`, `views.count` (or `legacy.ext_views.count`), likes/replies/reposts/quotes/bookmarks, `created_at`, and the author's `screen_name` + `followers_count`. It posts compact batches to the content script. It never modifies requests or the page.
- **`src/content.js`** merges the data into maps, finds each feed card's status ID and author handle from the DOM, computes the chips, and inserts a row above the tweet's action bar. Re-renders are handled with a `MutationObserver` + a 2.5 s sweep; a signature check avoids redundant DOM writes.
- **`src/content.css`** — chip styles for light/dark, plus the underdog highlight.
- **`src/coach.js`** runs in the same isolated world. When a reply box opens it reads the post being replied to, builds a prompt (post text, author handle + follower count, your persona) and shows the Reply Coach card. It calls the background worker for drafts and inserts one with `execCommand('insertText')` + an `input` event only when you click Insert or Send.
- **`src/background.js`** — the service worker. The only thing in X-Ray that makes a network request: it POSTs the draft prompt to the OpenAI-compatible endpoint you configured (OpenCode Go by default, or Ollama/custom), strips links/hashtags, collapses whitespace and returns one reply. It never talks to X.
- **`popup.html` / `popup.js`** — live stats, feature toggles (synced via `chrome.storage.sync`) and Reply Coach settings (endpoint, model, persona, API key — kept in `chrome.storage.local` and never synced).

## Files

```
x-ray/
├─ manifest.json
├─ popup.html
├─ popup.js
├─ README.md
├─ LICENSE
├─ src/
│  ├─ page-hook.js     # MAIN world: reads X GraphQL payloads
│  ├─ content.js       # pill, underdog rail, Reply Radar
│  ├─ coach.js         # Reply Coach card in the reply box
│  ├─ background.js    # LLM draft call (your endpoint, your key)
│  └─ content.css
└─ test/
   └─ hook-test.mjs    # node test/hook-test.mjs
```

## Smoke test

```bash
node test/hook-test.mjs
# PASS: extracted {"id":"9000000000000000001","views":12400,...,"authorFollowers":420}
```

## If something doesn't show up

- **No chips at all:** reload x.com after loading the extension; scroll the feed once. If X's payload uses a different field for views, open DevTools → Network → filter `HomeTimeline` → look at a `Tweet` object and check where the view number lives (`views.count`, `legacy.ext_views.count`, or elsewhere). The extractor lives in `pickTweet()` in `src/page-hook.js` — add that path there.
- **Views chip missing on some posts:** that payload may omit view counts (e.g. promoted posts, some older posts). Other chips (followers, etc.) still render.
- **After X ships a redesign:** the selectors to check are `article[data-testid="tweet"]`, `time`, `div[role="group"]` in `src/content.js`.
- **Debugging:** on x.com open DevTools → Console; errors are isolated so the page never breaks. State is visible via the popup stats (posts seen / authors / badges).

## Roadmap ideas

- **Reply Radar:** hot reply-window panel with one-click Reply (shipped in v0.3.0).
- **Reply Coach:** in-reply-box AI drafts — Question / Insight / Story, insert/edit/send yourself (shipped in v0.5.0).
- **Underdog Radar:** panel listing small accounts (<5K followers) with 5×+ virality.
- **Score filters:** show only underdogs / high-virality posts in the feed.
- **Profile audit:** follower growth, best posting hours, top posts by virality.
- **Bookmark OS:** tag + export your bookmarks.
- **Clean feed:** hide promoted posts and suggestions.

## Privacy & safety

- Runs only on x.com / twitter.com.
- Reads the GraphQL responses the page already fetched; it makes no requests to X of its own.
- Works with both X web frontends: the classic feed cards (`article[data-testid="tweet"]`) and the newer xds cards (`[role="article"][data-href]`), where counts are also read from the `aria-label` on the action row as a fallback.
- Feature toggles live in `chrome.storage.sync`; Reply Coach settings (API key, endpoint, model, persona) live in `chrome.storage.local` and are never synced.
- Reply Coach is the only network call X-Ray makes, and it goes straight to the endpoint you configure. No X-Ray server, no analytics, no accounts.
- Nothing is sent to X unless you click **Send** on the card (which inserts the draft and clicks X's own Reply button). No auto-follow, no auto-reply, no background loops.

## License

MIT — see [LICENSE](LICENSE).

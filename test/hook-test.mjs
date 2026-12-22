// Offline smoke test for src/page-hook.js extraction.
// Run: node test/hook-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, 'src', 'page-hook.js'), 'utf8');

const mockResponse = {
  data: {
    home: {
      home_timeline_urt: {
        instructions: [{
          entries: [{
            content: {
              itemContent: {
                tweet_results: {
                  result: {
                    __typename: 'Tweet',
                    rest_id: '9000000000000000001',
                    views: { count: '12400', state: 'EnabledWithCount' },
                    legacy: {
                      favorite_count: 210,
                      reply_count: 18,
                      retweet_count: 9,
                      quote_count: 2,
                      bookmark_count: 40,
                      created_at: 'Mon Dec 22 10:00:00 +0000 2026',
                      ext_views: { count: '12400', state: 'EnabledWithCount' },
                      user_id_str: 'u1'
                    },
                    core: {
                      user_results: {
                        result: {
                          __typename: 'User',
                          rest_id: 'u1',
                          legacy: { screen_name: 'smallguy', followers_count: 420 }
                        }
                      }
                    }
                  }
                }
              }
            }
          }]
        }]
      }
    }
  }
};

const captured = [];
const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  Set,
  Map,
  Array,
  Object,
  String,
  Number,
  JSON,
  isNaN,
  isFinite,
  parseInt,
  Math,
  __result: null
};
sandbox.window = {
  __xrayHooked: false,
  addEventListener() {},
  postMessage(msg) { captured.push(msg); },
  XMLHttpRequest: function FakeXHR() {},
  fetch: async function fakeFetch() {
    return {
      ok: true,
      clone() { return { json: async () => mockResponse }; }
    };
  }
};
sandbox.globalThis = sandbox;

vm.createContext(sandbox);
vm.runInContext(src, sandbox);

(async () => {
  // Trigger the hook with a graphql URL.
  await sandbox.window.fetch('https://x.com/i/api/graphql/abc/HomeTimeline?variables=%7B%7D');
  await new Promise((r) => setTimeout(r, 250));
  const data = captured.find((m) => m && m.__xray && m.kind === 'data');
  if (!data) { console.error('FAIL: no data message captured'); process.exit(1); }
  const t = data.tweets.find((x) => x.id === '9000000000000000001');
  if (!t) { console.error('FAIL: tweet not extracted', JSON.stringify(data)); process.exit(1); }
  const checks = [
    ['views', t.views, 12400],
    ['likes', t.likes, 210],
    ['replies', t.replies, 18],
    ['reposts', t.reposts, 9],
    ['bookmarks', t.bookmarks, 40],
    ['authorHandle', t.authorHandle, 'smallguy'],
    ['authorFollowers', t.authorFollowers, 420]
  ];
  let ok = true;
  for (const [name, got, want] of checks) {
    if (got !== want) { console.error(`FAIL ${name}: got ${got}, want ${want}`); ok = false; }
  }
  if (data.users.smallguy !== 420) { console.error('FAIL users map'); ok = false; }
  if (!ok) process.exit(1);
  console.log('PASS: extracted', JSON.stringify(t));
})();

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const load = (name, globals = {}) => {
  const file = path.join(__dirname, '../src/app/plugins', name);
  const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, URL, ...globals });
  return exports;
};

const xPost = load('xPost.ts');
const { parseXPost, xPostId } = xPost;
const id = '2129500561070526734';
const video = 'https://video.twimg.com/ext_tw_video/123/pu/vid/clip.mp4';
const photo = 'https://pbs.twimg.com/media/frame.jpg?name=large';
const author = { name: 'Northwind Studio', screen_name: 'northwind' };
const payload = {
  code: 200,
  tweet: {
    id,
    text: 'First line\nSecond line',
    author,
    media: { photos: [{ type: 'photo', url: photo, altText: 'A greenhouse' }] },
    quote: {
      id: '124',
      text: 'The original clip',
      author,
      media: { all: [{ type: 'video', url: video, thumbnail_url: photo }] },
    },
  },
};

test('only status links on the supported hosts opt into FxTwitter', () => {
  for (const url of [
    `https://x.com/northwind/status/${id}?s=20`,
    `https://twitter.com/i/web/status/${id}`,
    `https://mobile.twitter.com/northwind/status/${id}/photo/1`,
    `https://www.fxtwitter.com/northwind/status/${id}`,
    `https://fixupx.com/i/status/${id}/`,
  ])
    assert.equal(xPostId(url), id, url);
  for (const url of [
    'https://x.com/northwind',
    `https://x.com.evil.example/northwind/status/${id}`,
    `https://guest@x.com/northwind/status/${id}`,
    `https://x.com:3000/northwind/status/${id}`,
    `https://x.com/northwind/status/${id}/likes`,
    'https://x.com/northwind/status/abcd',
  ])
    assert.equal(xPostId(url), undefined, url);
});

test('the card keeps text, photo alt text, and a quoted post with its video', () => {
  const post = parseXPost(payload, id);
  assert.equal(post.text, 'First line\nSecond line');
  assert.equal(post.media[0].alt, 'A greenhouse');
  assert.equal(post.quote.id, '124');
  assert.equal(post.quote.media[0].url, video);
  assert.equal(post.quote.media[0].poster, photo);
});

test('mismatched and private posts fall back and unexpected media origins are ignored', () => {
  assert.equal(parseXPost(payload, '125'), undefined);
  assert.equal(parseXPost({ ...payload, code: 401 }, id), undefined);
  const post = parseXPost(
    {
      ...payload,
      tweet: {
        ...payload.tweet,
        media: {
          all: [
            { type: 'photo', url: 'https://pbs.twimg.com.evil.example/photo.png' },
            { type: 'video', url: 'https://guest@video.twimg.com/clip.mp4' },
            { type: 'video', url: 'http://video.twimg.com/clip.mp4' },
          ],
        },
      },
    },
    id
  );
  assert.equal(post.media.length, 0);
});

test('fetches by ID alone, shares an in-flight request, and retries a failed request', async () => {
  const requests = [];
  const { fetchXPost } = load('linkEmbedFetch.ts', {
    AbortController,
    setTimeout,
    clearTimeout,
    require: (name) => (name === './xPost' ? xPost : {}),
    fetch: async (url, options) => {
      requests.push({ url, options });
      return { ok: requests.length > 1, json: async () => payload };
    },
  });
  const x = `https://x.com/northwind/status/${id}?s=20`;
  const twitter = `https://twitter.com/northwind/status/${id}`;
  assert.equal(await fetchXPost('https://example.com'), undefined);
  const first = fetchXPost(x);
  assert.equal(first, fetchXPost(twitter));
  assert.equal(await first, undefined);
  assert.equal((await fetchXPost(twitter)).id, id);
  assert.equal((await fetchXPost(x)).id, id);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, `https://api.fxtwitter.com/status/${id}`);
  assert.equal(requests[0].options.credentials, 'omit');
  assert.equal(requests[0].options.referrerPolicy, 'no-referrer');
});

// #285: X post previews read FxTwitter directly from the renderer, link cards go through the
// desktop shell. Both share the session cache in linkEmbedFetch.ts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const dir = path.join(__dirname, '../src/app/plugins');
const postId = '2129500561070526734';
const postUrl = `https://x.com/studio/status/${postId}`;

const compile = (name) =>
  ts.transpileModule(fs.readFileSync(path.join(dir, `${name}.ts`), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;

/** A fresh linkEmbedFetch with a stubbed shell and a fetch that answers with the requested post. */
const build = ({ canInvoke = true, invokeImpl, fetchImpl } = {}) => {
  const tauri = {
    canInvoke: () => canInvoke,
    invoke:
      invokeImpl ??
      (async () => '<html><head><meta property="og:title" content="T"></head></html>'),
  };
  const modules = {};
  const loadModule = (name) => {
    if (modules[name]) return modules[name];
    const mod = {};
    modules[name] = mod;
    vm.runInNewContext(compile(name), {
      exports: mod,
      URL,
      fetch: fetchImpl,
      AbortController,
      setTimeout,
      clearTimeout,
      require: (id) => (id === './tauri' ? tauri : loadModule(id.replace('./', ''))),
    });
    return mod;
  };
  return loadModule('linkEmbedFetch');
};

const fxtwitter = async (url) => {
  const id = url.split('/status/')[1];
  return {
    ok: true,
    json: async () => ({
      code: 200,
      tweet: { id, text: 'Hello', author: { screen_name: 'studio' } },
    }),
  };
};

test('the X post is fetched once per post and kept for the session', async () => {
  let calls = 0;
  const mod = build({
    fetchImpl: async (url) => {
      calls += 1;
      return fxtwitter(url);
    },
  });
  const [first, second] = await Promise.all([mod.fetchXPost(postUrl), mod.fetchXPost(postUrl)]);
  assert.equal(calls, 1);
  assert.equal(first?.id, postId);
  assert.equal(second, first);
});

test('a failed X post fetch is forgotten and tried again', async () => {
  let calls = 0;
  const mod = build({
    fetchImpl: async () => {
      calls += 1;
      return Promise.reject(new Error('network down'));
    },
  });
  assert.equal(await mod.fetchXPost(postUrl), undefined);
  assert.equal(await mod.fetchXPost(postUrl), undefined);
  assert.equal(calls, 2);
});

test('X posts are read directly, also without the desktop shell', async () => {
  let calls = 0;
  const mod = build({
    canInvoke: false,
    fetchImpl: async (url) => {
      calls += 1;
      return fxtwitter(url);
    },
  });
  const post = await mod.fetchXPost(postUrl);
  assert.equal(calls, 1);
  assert.equal(post?.id, postId);
});

test('the post cache forgets old entries once it is full', async () => {
  let calls = 0;
  const mod = build({
    fetchImpl: async (url) => {
      calls += 1;
      return fxtwitter(url);
    },
  });
  await mod.fetchXPost(postUrl);
  // Below MAX_SAFE_INTEGER, so every ID stays distinct.
  await Promise.all(
    Array.from({ length: 300 }, (_, i) =>
      mod.fetchXPost(`https://x.com/studio/status/${900000000000000 + i}`)
    )
  );
  await mod.fetchXPost(postUrl);
  assert.equal(calls, 302);
});

test('link cards are only read through the desktop shell', async () => {
  let invokes = 0;
  const mod = build({
    canInvoke: false,
    invokeImpl: async () => {
      invokes += 1;
      return '<html></html>';
    },
  });
  assert.equal(await mod.fetchLinkMeta('https://example.com/page'), undefined);
  assert.equal(invokes, 0);
});

test('link cards are fetched once per URL through the shell', async () => {
  let invokes = 0;
  const mod = build({
    invokeImpl: async () => {
      invokes += 1;
      return '<html><head><meta property="og:title" content="T"></head></html>';
    },
  });
  const [first, second] = await Promise.all([
    mod.fetchLinkMeta('https://example.com/a'),
    mod.fetchLinkMeta('https://example.com/a'),
  ]);
  assert.equal(invokes, 1);
  assert.equal(first?.title, 'T');
  assert.equal(second, first);
});

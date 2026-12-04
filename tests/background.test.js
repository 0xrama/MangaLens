'use strict';

// Integration test: loads background.js in a sandbox with a fake chrome API
// and a fake fetch, then drives it through its real message router.

const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

// Objects created inside the sandbox have a different Object.prototype, so
// deepStrictEqual would reject structurally identical plain objects.
const plain = value => JSON.parse(JSON.stringify(value));

function jsonResponse(data, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => headers[name.toLowerCase()] || null },
    text: async () => JSON.stringify(data),
    json: async () => data,
  };
}

function textResponse(body, { status = 400 } = {}) {
  return {
    ok: false,
    status,
    headers: { get: () => null },
    text: async () => body,
    json: async () => ({ error: body }),
  };
}

function fakeChrome(initialSettings, { offscreenReady = true } = {}) {
  const store = JSON.parse(JSON.stringify(initialSettings));
  const handlers = [];
  const sent = [];

  const chrome = {
    runtime: {
      onMessage: { addListener: fn => handlers.push(fn) },
      onInstalled: { addListener: () => {} },
      getURL: p => 'chrome-extension://test/' + p,
      getContexts: async () => (offscreenReady ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : []),
      sendMessage: async (msg) => {
        sent.push(msg);
        if (msg.action === 'builtinTranslate') {
          return { ok: true, translations: Object.fromEntries(msg.texts.map(t => [t, 'builtin:' + t])) };
        }
        return { ok: true };
      },
    },
    storage: {
      local: {
        get: async (keys) => {
          if (keys === null || keys === undefined) return JSON.parse(JSON.stringify(store));
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const key of list) if (key in store) out[key] = JSON.parse(JSON.stringify(store[key]));
          return out;
        },
        set: async (obj) => { Object.assign(store, JSON.parse(JSON.stringify(obj))); },
        remove: async (keys) => { for (const key of [].concat(keys)) delete store[key]; },
      },
    },
    offscreen: { createDocument: async () => {} },
    permissions: { request: async () => true, contains: async () => true },
  };

  return { chrome, store, handlers, sent };
}

function loadBackground({ settings, fetchImpl }) {
  const { chrome, store, handlers, sent } = fakeChrome(settings);
  const calls = [];

  const sandbox = {
    chrome,
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    AbortSignal,
    URL,
    TextEncoder,
    TextDecoder,
    clients: { matchAll: async () => [] },
    fetch: async (url, options) => {
      calls.push({ url: String(url), options, body: options && options.body ? JSON.parse(options.body) : null });
      return fetchImpl(url, options, calls);
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  vm.createContext(sandbox);
  const importScripts = (...files) => {
    for (const file of files) {
      const code = fs.readFileSync(path.join(ROOT, file), 'utf8');
      vm.runInContext(code, sandbox, { filename: file });
    }
  };
  sandbox.importScripts = importScripts;
  importScripts('background.js');

  assert.strictEqual(handlers.length, 1, 'background should register exactly one message listener');

  const send = (msg) => new Promise((resolve) => {
    const returned = handlers[0](msg, {}, resolve);
    if (returned !== true) resolve(undefined);
  });

  return { send, calls, store, sent, sandbox };
}

// ════════════════════════════════════════════════════════════════

test('dispatches an OpenAI-compatible batch and caches the result', async () => {
  const { send, calls, store } = loadBackground({
    settings: {
      provider: 'deepseek',
      sourceLang: 'ko',
      targetLang: 'en',
      providerConfig: { deepseek: { apiKey: 'sk-test', model: 'deepseek-chat' } },
      fallbacks: { builtin: false },
    },
    fetchImpl: async () => jsonResponse({
      choices: [{ message: { content: JSON.stringify({ translations: [{ id: '0', translation: 'Hello' }, { id: '1', translation: 'Bye' }] }) } }],
    }),
  });

  const res = await send({ action: 'translateBatch', texts: ['안녕', '잘가'], sourceLang: 'ko', targetLang: 'en' });

  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(plain(res.translations), { '안녕': 'Hello', '잘가': 'Bye' });
  assert.strictEqual(res.providerUsed, 'deepseek');

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'https://api.deepseek.com/v1/chat/completions');
  assert.strictEqual(calls[0].options.headers.Authorization, 'Bearer sk-test');
  assert.strictEqual(calls[0].body.model, 'deepseek-chat');
  assert.deepStrictEqual(plain(calls[0].body.thinking), { type: 'disabled' });
  assert.deepStrictEqual(plain(calls[0].body.response_format), { type: 'json_object' });

  const bucket = store['ml-tl-cache3:ko>en'];
  assert.deepStrictEqual(plain(bucket), { '안녕': 'Hello', '잘가': 'Bye' });
});

test('a cache hit costs zero requests', async () => {
  const { send, calls } = loadBackground({
    settings: {
      provider: 'deepseek',
      providerConfig: { deepseek: { apiKey: 'sk-test' } },
      fallbacks: { builtin: false },
      'ml-tl-cache3:ko>en': { '안녕': 'Hello' },
    },
    fetchImpl: async () => { throw new Error('should not be called'); },
  });

  const res = await send({ action: 'translateBatch', texts: ['안녕'], sourceLang: 'ko', targetLang: 'en' });
  assert.deepStrictEqual(plain(res.translations), { '안녕': 'Hello' });
  assert.strictEqual(res.providerUsed, 'cache');
  assert.strictEqual(calls.length, 0);
});

test('falls back to the next configured provider when the first fails', async () => {
  const { send } = loadBackground({
    settings: {
      provider: 'deepseek',
      sourceLang: 'ko',
      targetLang: 'en',
      providerConfig: {
        deepseek: { apiKey: 'sk-bad' },
        gemini: { apiKey: 'AIza-good' },
      },
      fallbacks: { builtin: false, gemini: true },
    },
    fetchImpl: async (url) => {
      if (String(url).includes('deepseek')) return textResponse('unauthorized', { status: 401 });
      return jsonResponse({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ translations: [{ id: '0', translation: 'Hello' }] }) }] } }],
      });
    },
  });

  const res = await send({ action: 'translateBatch', texts: ['안녕'], sourceLang: 'ko', targetLang: 'en' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.providerUsed, 'gemini');
  assert.deepStrictEqual(plain(res.translations), { '안녕': 'Hello' });
});

test('a provider that rejects response_format is retried without it', async () => {
  let attempt = 0;
  const { send, calls } = loadBackground({
    settings: {
      provider: 'openai',
      providerConfig: { openai: { apiKey: 'sk-1' } },
      fallbacks: { builtin: false },
    },
    fetchImpl: async () => {
      attempt++;
      if (attempt === 1) return textResponse('response_format is not supported', { status: 400 });
      return jsonResponse({ choices: [{ message: { content: '{"translations":[{"id":"0","translation":"Hi"}]}' } }] });
    },
  });

  const res = await send({ action: 'translateBatch', texts: ['안녕'], sourceLang: 'ko', targetLang: 'en' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(calls.length, 2);
  assert.ok(calls[0].body.response_format);
  assert.strictEqual(calls[1].body.response_format, undefined);
});

test('transient 429 is retried before giving up', async () => {
  let attempt = 0;
  const { send, calls } = loadBackground({
    settings: {
      provider: 'groq',
      providerConfig: { groq: { apiKey: 'gsk' } },
      fallbacks: { builtin: false },
    },
    fetchImpl: async () => {
      attempt++;
      if (attempt === 1) return textResponse('rate limited', { status: 429 });
      return jsonResponse({ choices: [{ message: { content: '{"translations":[{"id":"0","translation":"Hi"}]}' } }] });
    },
  });

  const res = await send({ action: 'translateBatch', texts: ['안녕'], sourceLang: 'ko', targetLang: 'en' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(calls.length, 2);
});

test('lines a model drops are left out instead of costing a second call', async () => {
  const { send, calls } = loadBackground({
    settings: {
      provider: 'openai',
      providerConfig: { openai: { apiKey: 'sk-1' } },
      fallbacks: { builtin: false },
    },
    fetchImpl: async (url, options) => {
      const items = JSON.parse(JSON.parse(options.body).messages[1].content).items;
      const translations = items.slice(0, -1).map(i => ({ id: i.id, translation: 'T:' + i.text }));
      return jsonResponse({ choices: [{ message: { content: JSON.stringify({ translations }) } }] });
    },
  });

  const res = await send({ action: 'translateBatch', texts: ['가', '나', '다'], sourceLang: 'ko', targetLang: 'en' });
  assert.strictEqual(res.ok, true);
  // The dropped line comes back as its own CJK source, which is treated as a
  // provider failure and never cached or overlaid.
  assert.deepStrictEqual(plain(res.translations), { '가': 'T:가', '나': 'T:나' });
  assert.strictEqual(calls.length, 1, 'exactly one request per batch');
});

test('the built-in provider goes through the offscreen document', async () => {
  const { send, sent, calls } = loadBackground({
    settings: { provider: 'builtin', sourceLang: 'ko', targetLang: 'en' },
    fetchImpl: async () => { throw new Error('builtin should never use fetch'); },
  });

  const res = await send({ action: 'translateBatch', texts: ['안녕'], sourceLang: 'ko', targetLang: 'en' });
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(plain(res.translations), { '안녕': 'builtin:안녕' });
  assert.strictEqual(calls.length, 0);
  assertEqualsLast(sent, 'builtinTranslate');
});

function assertEqualsLast(sent, action) {
  assert.ok(sent.length > 0, 'no message was relayed to the offscreen document');
  assert.strictEqual(sent[sent.length - 1].action, action);
}

test('a dead local provider is only tried when the user opts in', async () => {
  const { send, calls } = loadBackground({
    settings: {
      provider: 'openai',
      providerConfig: { openai: { apiKey: 'sk-1' } },
      // ollama is not enabled and not configured, so it must not be called.
      fallbacks: { builtin: false, openai: true },
    },
    fetchImpl: async () => jsonResponse({ choices: [{ message: { content: '{"translations":[{"id":"0","translation":"Hi"}]}' } }] }),
  });

  await send({ action: 'translateBatch', texts: ['안녕'], sourceLang: 'ko', targetLang: 'en' });
  assert.ok(calls.every(c => !c.url.includes('11434')), 'ollama should not be attempted');
});

test('anthropic gets its required browser headers', async () => {
  const { send, calls } = loadBackground({
    settings: {
      provider: 'anthropic',
      providerConfig: { anthropic: { apiKey: 'sk-ant' } },
      fallbacks: { builtin: false },
    },
    fetchImpl: async () => jsonResponse({
      content: [{ type: 'text', text: '{"translations":[{"id":"0","translation":"Hi"}]}' }],
    }),
  });

  await send({ action: 'translateBatch', texts: ['안녕'], sourceLang: 'ko', targetLang: 'en' });
  const headers = calls[0].options.headers;
  assert.strictEqual(headers['x-api-key'], 'sk-ant');
  assert.strictEqual(headers['anthropic-version'], '2023-06-01');
  assert.strictEqual(headers['anthropic-dangerous-direct-browser-access'], 'true');
  assert.strictEqual(calls[0].url, 'https://api.anthropic.com/v1/messages');
});

test('gemini puts its key in a header, not the URL', async () => {
  const { send, calls } = loadBackground({
    settings: {
      provider: 'gemini',
      providerConfig: { gemini: { apiKey: 'AIza-1', model: 'gemini-2.5-flash' } },
      fallbacks: { builtin: false },
    },
    fetchImpl: async () => jsonResponse({
      candidates: [{ content: { parts: [{ text: '{"translations":[{"id":"0","translation":"Hi"}]}' }] } }],
    }),
  });

  await send({ action: 'translateBatch', texts: ['안녕'], sourceLang: 'ko', targetLang: 'en' });
  assert.ok(calls[0].url.endsWith('/models/gemini-2.5-flash:generateContent'));
  assert.strictEqual(calls[0].options.headers['x-goog-api-key'], 'AIza-1');
});

test('a custom endpoint uses the user-supplied base URL', async () => {
  const { send, calls } = loadBackground({
    settings: {
      provider: 'custom',
      providerConfig: {
        custom: { baseUrl: 'https://my-proxy.example.com/v1', model: 'my-model', apiKey: 'tok' },
      },
      fallbacks: {},
    },
    fetchImpl: async () => jsonResponse({ choices: [{ message: { content: '{"translations":[{"id":"0","translation":"Hi"}]}' } }] }),
  });

  await send({ action: 'translateBatch', texts: ['안녕'], sourceLang: 'ko', targetLang: 'en' });
  assert.strictEqual(calls[0].url, 'https://my-proxy.example.com/v1/chat/completions');
  assert.strictEqual(calls[0].body.model, 'my-model');
  assert.strictEqual(calls[0].options.headers.Authorization, 'Bearer tok');
});

test('a full failure reports every provider that was tried', async () => {
  const { send } = loadBackground({
    settings: {
      provider: 'deepseek',
      providerConfig: { deepseek: { apiKey: 'sk-bad' }, gemini: { apiKey: 'bad' } },
      fallbacks: { builtin: false, gemini: true },
    },
    fetchImpl: async () => textResponse('nope', { status: 401 }),
  });

  const res = await send({ action: 'translateBatch', texts: ['안녕'], sourceLang: 'ko', targetLang: 'en' });
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /All providers failed/);
  assert.match(res.error, /DeepSeek/);
  assert.match(res.error, /Gemini/);
});

test('testProvider hits the endpoint and reports latency', async () => {
  const { send, calls } = loadBackground({
    settings: {
      provider: 'deepseek',
      providerConfig: { deepseek: { apiKey: 'sk-test', model: 'deepseek-chat' } },
      targetLang: 'en',
    },
    fetchImpl: async () => jsonResponse({ choices: [{ message: { content: '{"translations":[{"id":"0","translation":"Hello"}]}' } }] }),
  });

  const res = await send({ action: 'testProvider', providerId: 'deepseek' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.provider, 'deepseek');
  assert.strictEqual(res.sample, 'Hello');
  assert.strictEqual(typeof res.latencyMs, 'number');
  assert.strictEqual(calls.length, 1);
});

test('clearTranslationCache wipes every cache generation', async () => {
  const { send, store } = loadBackground({
    settings: {
      provider: 'builtin',
      'ml-tl-cache:ko>en': { a: 'b' },
      'ml-tl-cache2:ko>en': { a: 'b' },
      'ml-tl-cache3:ko>en': { a: 'b' },
      providerConfig: {},
    },
    fetchImpl: async () => jsonResponse({}),
  });

  const res = await send({ action: 'clearTranslationCache' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.cleared, 3);
  assert.deepStrictEqual(plain(Object.keys(store)).filter(k => k.startsWith('ml-tl-cache')), []);
});

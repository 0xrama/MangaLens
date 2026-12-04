// MangaLens background service worker — the translation brain.
// Owns: the offscreen document (OCR + built-in translator), the persistent
// translation cache, and provider dispatch.
//
// Providers live in providers.js (a registry) and the wire formats live in
// lib/core.js. This file only drives them: pick a provider for a batch, POST
// it, parse the reply, cache the result, fall back on failure. Adding a
// provider needs no changes here.

importScripts('providers.js', 'lib/core.js');

const {
  buildSystemPrompt,
  buildOpenAIBody,
  buildGeminiBody,
  buildAnthropicBody,
  extractOpenAIText,
  extractGeminiText,
  extractAnthropicText,
  parseTranslationJson,
  isUntranslated,
  cacheKeyFor,
  pruneBucket,
  CACHE_PREFIX,
} = MLCore;

const DEFAULT_TIMEOUT_MS = 60 * 1000;
const MAX_CACHE_ENTRIES = 6000;

let creatingOffscreen = null;

// ════════════════════════════════════════════════════════════════
//  Settings
// ════════════════════════════════════════════════════════════════

async function loadSettings() {
  return MLProviders.migrateSettings(
    await chrome.storage.local.get(MLProviders.SETTING_KEYS)
  );
}

// ════════════════════════════════════════════════════════════════
//  Offscreen document lifecycle
// ════════════════════════════════════════════════════════════════

async function ensureOffscreenDocument() {
  if (!chrome.offscreen || !chrome.offscreen.createDocument) return;

  const offscreenUrl = chrome.runtime.getURL('offscreen.html');
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [offscreenUrl],
  });
  if (contexts.length > 0) return;

  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['WORKERS'],
      justification: 'Local Tesseract.js OCR requires a worker context.',
    });
  }

  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

// ════════════════════════════════════════════════════════════════
//  Persistent translation cache — one bucket per language pair (+ style).
//  Buckets are read once into memory, written back through a serialized
//  queue (concurrent chunks used to clobber each other's read-modify-write)
//  and pruned so chrome.storage never balloons.
// ════════════════════════════════════════════════════════════════

const bucketMemory = new Map();
let writeChain = Promise.resolve();

async function loadCacheBucket(key) {
  if (bucketMemory.has(key)) return bucketMemory.get(key);
  const data = await chrome.storage.local.get(key);
  const bucket = data[key] || {};
  bucketMemory.set(key, bucket);
  return bucket;
}

function saveCacheEntries(key, entries) {
  const run = async () => {
    const bucket = await loadCacheBucket(key);
    Object.assign(bucket, entries);
    pruneBucket(bucket, MAX_CACHE_ENTRIES);
    await chrome.storage.local.set({ [key]: bucket });
  };
  writeChain = writeChain.then(run, run);
  return writeChain;
}

async function clearAllCaches() {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter(k => k.startsWith(CACHE_PREFIX));
  if (keys.length) await chrome.storage.local.remove(keys);
  bucketMemory.clear();
  return keys.length;
}

// ════════════════════════════════════════════════════════════════
//  HTTP — timeout + one retry on transient failures.
// ════════════════════════════════════════════════════════════════

class HttpError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isRetryable(status) {
  return status === 408 || status === 429 || status >= 500;
}

async function postJson({ url, headers, body, timeoutMs = DEFAULT_TIMEOUT_MS, label, retries = 1 }) {
  for (let attempt = 0; ; attempt++) {
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!resp.ok) {
        const text = (await resp.text().catch(() => '')).slice(0, 300);
        const err = new HttpError(`${label} error ${resp.status}: ${text}`, resp.status, text);
        if (attempt >= retries || !isRetryable(resp.status)) throw err;

        const retryAfter = Number(resp.headers.get('retry-after')) * 1000;
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter, 5000)
          : 700 * (attempt + 1));
        continue;
      }
      return await resp.json();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const timedOut = err.name === 'TimeoutError' || err.name === 'AbortError';
      // Retrying a timeout just doubles the wait; surface it instead.
      if (timedOut || attempt >= retries) {
        throw new Error(timedOut
          ? `${label} timed out after ${Math.round(timeoutMs / 1000)}s.`
          : `${label} request failed: ${err.message}`);
      }
      await sleep(500 * (attempt + 1));
    }
  }
}

// ════════════════════════════════════════════════════════════════
//  Provider adapters — three wire formats cover every provider.
// ════════════════════════════════════════════════════════════════

async function translateViaBuiltin(texts, sourceLang, targetLang) {
  await ensureOffscreenDocument();
  const response = await chrome.runtime.sendMessage({
    action: 'builtinTranslate',
    texts,
    sourceLang,
    targetLang,
  });
  if (!response || !response.ok) {
    throw new Error(response?.error || 'Built-in translator failed in offscreen document.');
  }
  return response.translations;
}

async function callProvider({ def, cfg, texts, sourceLang, targetLang, settings }) {
  const system = buildSystemPrompt({
    sourceLang,
    targetLang,
    style: settings.style,
    instructions: settings.instructions,
  });
  const model = cfg.model || def.defaultModel;
  const url = MLProviders.resolveEndpoint(def, cfg);
  const timeoutMs = def.timeoutMs || DEFAULT_TIMEOUT_MS;
  const jsonMode = def.jsonMode !== false;

  let headers = { 'Content-Type': 'application/json' };
  let body;

  if (def.kind === 'gemini') {
    headers['x-goog-api-key'] = cfg.apiKey || '';
    body = buildGeminiBody({ model, system, texts, jsonMode });
  } else if (def.kind === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    // Required for direct browser calls (CORS) without a backend proxy.
    headers['anthropic-dangerous-direct-browser-access'] = 'true';
    if (cfg.apiKey) headers['x-api-key'] = cfg.apiKey;
    body = buildAnthropicBody({ model, system, texts });
  } else {
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    if (def.id === 'openrouter') {
      headers['HTTP-Referer'] = 'https://github.com/mangalens';
      headers['X-Title'] = 'MangaLens';
    }
    body = buildOpenAIBody({ model, system, texts, jsonMode, extraBody: def.extraBody });
  }

  let data;
  try {
    data = await postJson({ url, headers, body, timeoutMs, label: def.label });
  } catch (err) {
    // Some OpenAI-compatible servers reject response_format outright. Retry
    // once without it — the prompt still asks for JSON and the parser is
    // lenient, so this recovers a batch that would otherwise fail.
    const rejectedJsonMode = err instanceof HttpError && err.status === 400 && jsonMode
      && /response_format|json_object|responseMimeType/i.test(err.body || '');
    if (!rejectedJsonMode) throw err;

    const bare = { ...def, jsonMode: false };
    return callProvider({ def: bare, cfg, texts, sourceLang, targetLang, settings });
  }

  const content = def.kind === 'gemini'
    ? extractGeminiText(data)
    : def.kind === 'anthropic'
      ? extractAnthropicText(data)
      : extractOpenAIText(data);

  return parseTranslationJson(content, texts).map;
}

async function runProvider(id, texts, sourceLang, targetLang, settings) {
  if (id === 'builtin') return translateViaBuiltin(texts, sourceLang, targetLang);

  const resolved = MLProviders.configFor(id, settings);
  if (!resolved) throw new Error(`Unknown provider "${id}".`);
  const { def, cfg } = resolved;

  if (def.needsKey && !cfg.apiKey) {
    throw new Error(`No ${def.label} API key set. Add one in MangaLens settings.`);
  }
  if (!cfg.baseUrl) throw new Error(`${def.label} has no endpoint URL configured.`);

  return callProvider({ def, cfg, texts, sourceLang, targetLang, settings });
}

// ════════════════════════════════════════════════════════════════
//  Fallback chain — chosen provider first, then everything eligible.
// ════════════════════════════════════════════════════════════════

async function translateWithFallback(texts, sourceLang, targetLang, settings) {
  const active = settings.provider || 'builtin';
  const candidates = [...new Set([active, ...MLProviders.fallbackCandidates(settings)])];
  const errors = [];

  for (const id of candidates) {
    const def = MLProviders.get(id);
    const label = def ? def.label : id;
    try {
      const translations = await runProvider(id, texts, sourceLang, targetLang, settings);
      return { translations, provider: id, label };
    } catch (err) {
      console.warn(`[MangaLens] Provider "${id}" failed:`, err.message);
      errors.push(`${label}: ${err.message}`);
    }
  }

  throw new Error('All providers failed — ' + errors.join(' | '));
}

// ════════════════════════════════════════════════════════════════
//  Batch handler — cache check, dedupe, dispatch, cache write-back
// ════════════════════════════════════════════════════════════════

async function handleTranslateBatch({ texts, sourceLang, targetLang }) {
  const settings = await loadSettings();
  sourceLang = sourceLang || settings.sourceLang;
  targetLang = targetLang || settings.targetLang;

  const cacheKey = cacheKeyFor(sourceLang, targetLang, settings.style);
  const bucket = await loadCacheBucket(cacheKey);

  const requested = [...new Set((texts || []).filter(t => typeof t === 'string' && t.trim()))];
  const fresh = requested.filter(text => !(text in bucket));

  let providerUsed = 'cache';
  let providerLabel = null;

  if (fresh.length > 0) {
    const result = await translateWithFallback(fresh, sourceLang, targetLang, settings);
    providerUsed = result.provider;
    providerLabel = result.label;

    // Only persist entries that actually translated. Identity results for
    // source-script text are provider failures — caching them would poison
    // every future run into skipping the provider entirely.
    const cacheable = {};
    for (const [text, translated] of Object.entries(result.translations || {})) {
      if (!isUntranslated(text, translated, sourceLang, targetLang)) cacheable[text] = translated;
    }
    if (Object.keys(cacheable).length > 0) {
      await saveCacheEntries(cacheKey, cacheable);
      Object.assign(bucket, cacheable);
    }
  }

  const translations = {};
  for (const text of requested) {
    const hit = bucket[text];
    if (hit === undefined || isUntranslated(text, hit, sourceLang, targetLang)) continue;
    translations[text] = hit;
  }

  return { translations, providerUsed, providerLabel };
}

// ════════════════════════════════════════════════════════════════
//  Provider self-test (settings page "Test" button)
// ════════════════════════════════════════════════════════════════

async function handleTestProvider({ providerId }) {
  const settings = await loadSettings();
  const id = providerId || settings.provider;
  const def = MLProviders.get(id);
  if (!def) return { ok: false, error: `Unknown provider "${id}".` };

  // A short CJK sample proves the model can see the source script and
  // round-trip it, without burning real chapter tokens.
  const sample = '안녕하세요!';
  const targetLang = settings.targetLang === 'ko' ? 'en' : settings.targetLang;

  const started = Date.now();

  if (def.kind === 'builtin') {
    const translations = await translateViaBuiltin([sample], 'ko', targetLang);
    return { ok: true, provider: id, latencyMs: Date.now() - started, sample: translations[sample] };
  }

  const { cfg } = MLProviders.configFor(id, settings);
  if (def.needsKey && !cfg.apiKey) return { ok: false, error: `No ${def.label} API key set.` };

  const translations = await callProvider({
    def, cfg, texts: [sample], sourceLang: 'ko', targetLang, settings,
  });
  return {
    ok: true,
    provider: id,
    latencyMs: Date.now() - started,
    sample: translations[sample],
    model: cfg.model || def.defaultModel,
  };
}

// ════════════════════════════════════════════════════════════════
//  Message router
//  Progress/complete/error messages from the content script go straight to
//  the popup via chrome.runtime.sendMessage — no relaying here.
// ════════════════════════════════════════════════════════════════

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.action) return;

  if (msg.action === 'ocrPanel') {
    ensureOffscreenDocument()
      .then(() => chrome.runtime.sendMessage(msg))
      .then(sendResponse)
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'translateBatch') {
    handleTranslateBatch(msg)
      .then(result => sendResponse({
        ok: true,
        translations: result.translations,
        providerUsed: result.providerUsed,
        providerLabel: result.providerLabel,
      }))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'testProvider') {
    handleTestProvider(msg)
      .then(sendResponse)
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.action === 'clearTranslationCache') {
    clearAllCaches()
      .then(cleared => sendResponse({ ok: true, cleared }))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});

// Import legacy settings once on install/update.
chrome.runtime.onInstalled.addListener(async () => {
  try {
    const migrated = await loadSettings();
    await chrome.storage.local.set({
      provider: migrated.provider,
      providerConfig: migrated.providerConfig,
    });
  } catch (err) {
    console.warn('[MangaLens] Settings migration skipped:', err.message);
  }
});

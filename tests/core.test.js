'use strict';

const test = require('node:test');
const assert = require('node:assert');

const core = require('../lib/core.js');
require('../providers.js');
const registry = globalThis.MLProviders;

// ════════════════════════════════════════════════════════════════
//  Registry integrity
// ════════════════════════════════════════════════════════════════

test('registry ids are unique and every entry is usable', () => {
  const ids = registry.list().map(p => p.id);
  assert.deepStrictEqual([...new Set(ids)], ids, 'duplicate provider id');

  for (const def of registry.list()) {
    assert.ok(def.label, `${def.id} needs a label`);
    if (def.kind === 'builtin') continue;
    assert.ok(def.baseUrl !== undefined, `${def.id} needs a baseUrl field`);
    if (def.id !== 'custom') assert.ok(def.baseUrl, `${def.id} needs a base URL`);
    assert.ok(def.kind === 'openai' || def.kind === 'gemini' || def.kind === 'anthropic');
    if (def.needsKey) assert.ok(def.keyUrl, `${def.id} should link to its key page`);
  }
});

test('every advertised provider is actually wired into the dispatch kinds', () => {
  const kinds = new Set(registry.list().map(p => p.kind));
  for (const kind of kinds) {
    assert.ok(['builtin', 'openai', 'gemini', 'anthropic'].includes(kind), `unhandled kind ${kind}`);
  }
  // The four headline providers must exist with stable ids (they key storage).
  for (const id of ['builtin', 'deepseek', 'gemini', 'moonshot', 'vibeproxy', 'custom']) {
    assert.ok(registry.get(id), `missing provider ${id}`);
  }
});

test('endpoint resolution handles base URLs and full endpoints', () => {
  const openai = registry.get('openai');
  assert.strictEqual(
    registry.resolveEndpoint(openai, { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' }),
    'https://api.openai.com/v1/chat/completions'
  );
  assert.strictEqual(
    registry.resolveEndpoint(openai, { baseUrl: 'https://api.openai.com/v1/', model: 'x' }),
    'https://api.openai.com/v1/chat/completions'
  );
  assert.strictEqual(
    registry.resolveEndpoint(openai, { baseUrl: 'https://api.openai.com/v1/chat/completions', model: 'x' }),
    'https://api.openai.com/v1/chat/completions'
  );

  const gemini = registry.get('gemini');
  assert.strictEqual(
    registry.resolveEndpoint(gemini, { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash' }),
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent'
  );

  const anthropic = registry.get('anthropic');
  assert.strictEqual(
    registry.resolveEndpoint(anthropic, { baseUrl: 'https://api.anthropic.com/v1/messages', model: 'x' }),
    'https://api.anthropic.com/v1/messages'
  );
});

test('isConfigured respects keys, endpoints and key-less providers', () => {
  const openai = registry.get('openai');
  assert.strictEqual(registry.isConfigured(openai, { apiKey: '', baseUrl: 'https://api.openai.com/v1' }), false);
  assert.strictEqual(registry.isConfigured(openai, { apiKey: 'sk-1', baseUrl: 'https://api.openai.com/v1' }), true);
  assert.strictEqual(registry.isConfigured(openai, { apiKey: 'sk-1', baseUrl: '' }), false);

  const ollama = registry.get('ollama');
  assert.strictEqual(registry.isConfigured(ollama, {}), true, 'local providers need no key');

  assert.strictEqual(registry.isConfigured(registry.get('builtin'), {}), true);
});

test('originPattern produces valid match patterns', () => {
  assert.strictEqual(registry.originPattern('https://api.openai.com/v1'), 'https://api.openai.com/*');
  assert.strictEqual(registry.originPattern('http://localhost:11434/v1'), 'http://localhost/*');
  assert.strictEqual(registry.originPattern('not a url'), null);
});

// ════════════════════════════════════════════════════════════════
//  Prompt
// ════════════════════════════════════════════════════════════════

test('prompt is stable for identical settings (provider prompt caching)', () => {
  const a = core.buildSystemPrompt({ sourceLang: 'ko', targetLang: 'en' });
  const b = core.buildSystemPrompt({ sourceLang: 'ko', targetLang: 'en' });
  assert.strictEqual(a, b);
});

test('prompt carries target language, style and glossary', () => {
  const prompt = core.buildSystemPrompt({
    sourceLang: 'ja', targetLang: 'es', style: 'casual', instructions: 'Kana → Kana-chan',
  });
  assert.match(prompt, /Spanish/);
  assert.match(prompt, /casual slang/i);
  assert.match(prompt, /Kana-chan/);
  assert.doesNotMatch(prompt, /return it unchanged.*English/);
});

test('glossary is capped so it cannot flood the prompt', () => {
  const prompt = core.buildSystemPrompt({ instructions: 'x'.repeat(5000) });
  assert.ok(prompt.length < 4000);
});

// ════════════════════════════════════════════════════════════════
//  Response parsing
// ════════════════════════════════════════════════════════════════

test('parses the documented JSON shape', () => {
  const content = JSON.stringify({ translations: [{ id: '0', translation: 'Hi' }, { id: '1', translation: 'Bye' }] });
  const { map, missing } = core.parseTranslationJson(content, ['안녕', '잘가']);
  assert.deepStrictEqual(map, { '안녕': 'Hi', '잘가': 'Bye' });
  assert.strictEqual(missing, 0);
});

test('accepts legacy/alternative field names and markdown fences', () => {
  const content = '```json\n{"translations":[{"id":"0","english":"Hi"},{"id":"1","text":"Bye"}]}\n```';
  const { map } = core.parseTranslationJson(content, ['a', 'b']);
  assert.deepStrictEqual(map, { a: 'Hi', b: 'Bye' });
});

test('parses a bare array and out-of-order ids', () => {
  const { map } = core.parseTranslationJson('[{"id":"1","translation":"B"},{"id":"0","translation":"A"}]', ['a', 'b']);
  assert.deepStrictEqual(map, { a: 'A', b: 'B' });
});

test('falls back to positional order when ids are missing', () => {
  const { map } = core.parseTranslationJson('{"translations":["A","B"]}', ['a', 'b']);
  assert.deepStrictEqual(map, { a: 'A', b: 'B' });
});

test('reports missing lines instead of inventing them', () => {
  const { map, missing } = core.parseTranslationJson('{"translations":[{"id":"0","translation":"A"}]}', ['a', 'b']);
  assert.strictEqual(map.a, 'A');
  assert.strictEqual(map.b, 'b');
  assert.strictEqual(missing, 1);
});

test('handles junk without throwing', () => {
  const { map, missing } = core.parseTranslationJson('the model refused', ['a']);
  assert.deepStrictEqual(map, { a: 'a' });
  assert.strictEqual(missing, 1);
});

test('extracts text from all three wire formats', () => {
  assert.strictEqual(core.extractOpenAIText({ choices: [{ message: { content: 'A' } }] }), 'A');
  assert.strictEqual(
    core.extractOpenAIText({ choices: [{ message: { content: [{ type: 'text', text: 'A' }] } }] }),
    'A'
  );
  assert.strictEqual(
    core.extractGeminiText({ candidates: [{ content: { parts: [{ text: 'A' }, { thought: true, text: 'HIDDEN' }] } }] }),
    'A'
  );
  assert.strictEqual(
    core.extractAnthropicText({ content: [{ type: 'thinking', text: 'HIDDEN' }, { type: 'text', text: 'A' }] }),
    'A'
  );
});

// ════════════════════════════════════════════════════════════════
//  Untranslated detection
// ════════════════════════════════════════════════════════════════

test('identity output is flagged only when the target script differs', () => {
  assert.strictEqual(core.isUntranslated('안녕', '안녕', 'ko', 'en'), true);
  assert.strictEqual(core.isUntranslated('こんにちは', 'こんにちは', 'ja', 'en'), true);
  assert.strictEqual(core.isUntranslated('안녕', '안녕', 'ko', 'ko'), false, 'ko→ko identity is correct');
  assert.strictEqual(core.isUntranslated('你好', '你好', 'auto', 'zh'), false, 'target uses the same script');
  assert.strictEqual(core.isUntranslated('OK', 'OK', 'en', 'es'), false, 'non-CJK identity is fine');
  assert.strictEqual(core.isUntranslated('안녕', 'Hello', 'ko', 'en'), false);
});

// ════════════════════════════════════════════════════════════════
//  Request bodies
// ════════════════════════════════════════════════════════════════

test('OpenAI body carries system prompt, JSON mode and token budget', () => {
  const body = core.buildOpenAIBody({ model: 'm', system: 'S', texts: ['a', 'b'] });
  assert.strictEqual(body.model, 'm');
  assert.strictEqual(body.messages[0].role, 'system');
  assert.deepStrictEqual(JSON.parse(body.messages[1].content).items.map(i => i.id), ['0', '1']);
  assert.deepStrictEqual(body.response_format, { type: 'json_object' });
  assert.ok(body.max_tokens >= 256);
});

test('JSON mode can be disabled and provider extras merged', () => {
  const body = core.buildOpenAIBody({
    model: 'm', system: 'S', texts: ['a'], jsonMode: false, extraBody: { thinking: { type: 'disabled' } },
  });
  assert.strictEqual(body.response_format, undefined);
  assert.deepStrictEqual(body.thinking, { type: 'disabled' });
});

test('Gemini and Anthropic bodies use their own wire shapes', () => {
  const gemini = core.buildGeminiBody({ system: 'S', texts: ['a'] });
  assert.strictEqual(gemini.generationConfig.responseMimeType, 'application/json');
  assert.strictEqual(gemini.systemInstruction.parts[0].text, 'S');

  const anthropic = core.buildAnthropicBody({ model: 'm', system: 'S', texts: ['a'] });
  assert.strictEqual(anthropic.system, 'S');
  assert.strictEqual(anthropic.max_tokens > 0, true);
});

// ════════════════════════════════════════════════════════════════
//  Cache
// ════════════════════════════════════════════════════════════════

test('cache keys separate language pairs and non-default styles', () => {
  assert.strictEqual(core.cacheKeyFor('ko', 'en'), 'ml-tl-cache3:ko>en');
  assert.strictEqual(core.cacheKeyFor('ko', 'en', 'natural'), 'ml-tl-cache3:ko>en');
  assert.strictEqual(core.cacheKeyFor('ko', 'en', 'casual'), 'ml-tl-cache3:ko>en#casual');
  assert.strictEqual(core.cacheKeyFor('ja', 'en', 'casual'), 'ml-tl-cache3:ja>en#casual');
});

test('every cache key starts with the shared base prefix', () => {
  for (const key of [core.cacheKeyFor('ko', 'en'), core.cacheKeyFor('ja', 'es', 'formal')]) {
    assert.ok(key.startsWith(core.CACHE_PREFIX), `${key} should be clearable via the base prefix`);
  }
});

test('pruning keeps the newest entries and bounds the bucket', () => {
  const bucket = {};
  for (let i = 0; i < 10; i++) bucket['line' + i] = 'x';
  const dropped = core.pruneBucket(bucket, 4);
  assert.strictEqual(dropped, 6);
  assert.deepStrictEqual(Object.keys(bucket), ['line6', 'line7', 'line8', 'line9']);
});

// ════════════════════════════════════════════════════════════════
//  Migration
// ════════════════════════════════════════════════════════════════

test('legacy flat keys migrate into providerConfig', () => {
  const migrated = registry.migrateSettings({
    provider: 'deepseek',
    apiKey: 'sk-deep',
    deepseekModel: 'deepseek-chat',
    geminiKey: 'AIza-x',
    moonshotModel: 'kimi-latest',
    vibeProxyModel: 'gpt-6-luna',
    targetLang: 'es',
  });

  assert.strictEqual(migrated.provider, 'deepseek');
  assert.strictEqual(migrated.providerConfig.deepseek.apiKey, 'sk-deep');
  assert.strictEqual(migrated.providerConfig.deepseek.model, 'deepseek-chat');
  assert.strictEqual(migrated.providerConfig.gemini.apiKey, 'AIza-x');
  assert.strictEqual(migrated.providerConfig.moonshot.model, 'kimi-latest');
  assert.strictEqual(migrated.providerConfig.vibeproxy.model, 'gpt-6-luna');
  assert.strictEqual(migrated.targetLang, 'es');
});

test('migration never overwrites newer providerConfig values', () => {
  const migrated = registry.migrateSettings({
    apiKey: 'old',
    providerConfig: { deepseek: { apiKey: 'new', model: 'deepseek-reasoner' } },
  });
  assert.strictEqual(migrated.providerConfig.deepseek.apiKey, 'new');
  assert.strictEqual(migrated.providerConfig.deepseek.model, 'deepseek-reasoner');
});

test('migration defaults are sane for a fresh install', () => {
  const migrated = registry.migrateSettings({});
  assert.strictEqual(migrated.provider, 'builtin');
  assert.strictEqual(migrated.sourceLang, 'auto');
  assert.strictEqual(migrated.targetLang, 'en');
  assert.strictEqual(migrated.style, 'natural');
  assert.strictEqual(migrated.batchSize, 8);
});

test('unknown provider ids fall back to builtin instead of breaking', () => {
  assert.strictEqual(registry.migrateSettings({ provider: 'gone-service' }).provider, 'builtin');
});

// ════════════════════════════════════════════════════════════════
//  Fallback eligibility (shared by worker, popup and settings UI)
// ════════════════════════════════════════════════════════════════

test('built-in is an implicit fallback, hosted providers need a key', () => {
  const settings = registry.migrateSettings({ provider: 'deepseek', providerConfig: {} });
  const candidates = registry.fallbackCandidates(settings);
  assert.ok(candidates.includes('builtin'));
  assert.ok(!candidates.includes('gemini'), 'no key -> not a fallback');
  assert.ok(!candidates.includes('deepseek'), 'the active provider is not its own fallback');
});

test('a configured hosted provider joins the chain automatically', () => {
  const settings = registry.migrateSettings({
    provider: 'deepseek',
    providerConfig: { deepseek: { apiKey: 'a' }, gemini: { apiKey: 'b' } },
  });
  assert.deepStrictEqual(registry.fallbackCandidates(settings), ['builtin', 'gemini']);
});

test('local and custom endpoints are opt-in only', () => {
  const base = registry.migrateSettings({ provider: 'deepseek', providerConfig: {} });
  assert.ok(!registry.fallbackCandidates(base).includes('ollama'));

  const opted = { ...base, fallbacks: { ollama: true, custom: true } };
  const candidates = registry.fallbackCandidates(opted);
  assert.ok(candidates.includes('ollama'));
  assert.ok(candidates.includes('custom'));
});

test('an explicit false keeps a configured provider out of the chain', () => {
  const settings = registry.migrateSettings({
    provider: 'deepseek',
    providerConfig: { gemini: { apiKey: 'b' } },
    fallbacks: { builtin: false, gemini: false },
  });
  assert.deepStrictEqual(registry.fallbackCandidates(settings), []);
});

test('configFor merges defaults without mutating stored settings', () => {
  const settings = registry.migrateSettings({
    provider: 'openai',
    providerConfig: { openai: { apiKey: 'sk-1' } },
  });
  const { def, cfg } = registry.configFor('openai', settings);
  assert.strictEqual(def.kind, 'openai');
  assert.strictEqual(cfg.model, 'gpt-4.1-mini');
  assert.strictEqual(cfg.baseUrl, 'https://api.openai.com/v1');
  assert.strictEqual(settings.providerConfig.openai.model, undefined, 'must not write defaults back');
  assert.strictEqual(registry.configFor('nope', settings), null);
});

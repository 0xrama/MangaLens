/* ══════════════════════════════════════════════════════════════════
   MangaLens provider registry — the single source of truth.

   Adding a provider = adding ONE object to PROVIDERS below. The settings
   UI, fallback list and popup are generated from this list, and the
   background worker dispatches on `kind`. OpenAI-compatible services
   (DeepSeek, Groq, OpenRouter, Ollama, …) share one adapter, so they only
   need a base URL, a default model and a few model suggestions.

     id             stable storage key (never rename — it keys settings)
     label          display name
     tag            short badge in the settings dropdown
     kind           'builtin' | 'openai' | 'gemini' | 'anthropic'
     baseUrl        API root or full endpoint; editable in settings
     needsKey       show/require an API key
     defaultModel   used when the user leaves the model field empty
     models         model-id suggestions (free text is always accepted)
     keyUrl         where to get a key
     local          runs on this machine; never used as an implicit fallback
     jsonMode       send a JSON response hint (default true)
     extraBody      provider-specific body fields (e.g. DeepSeek thinking)
   ══════════════════════════════════════════════════════════════════ */
(function (root) {
  'use strict';

  const PROVIDERS = [
    {
      id: 'builtin',
      label: 'Browser built-in',
      tag: 'FREE · ON-DEVICE',
      kind: 'builtin',
      note: 'Chrome 138+ on-device Translator. No key, no network, no cost.',
    },
    {
      id: 'deepseek',
      label: 'DeepSeek',
      tag: 'CHEAPEST API',
      kind: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      needsKey: true,
      keyUrl: 'https://platform.deepseek.com/api_keys',
      keyPlaceholder: 'sk-...',
      defaultModel: 'deepseek-chat',
      models: ['deepseek-chat', 'deepseek-reasoner'],
      // Thinking mode is on by default on newer models and is pure waste on
      // short dialogue lines.
      extraBody: { thinking: { type: 'disabled' } },
    },
    {
      id: 'gemini',
      label: 'Google Gemini',
      tag: 'FREE TIER',
      kind: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      needsKey: true,
      keyUrl: 'https://aistudio.google.com/apikey',
      keyPlaceholder: 'AIza...',
      defaultModel: 'gemini-2.5-flash-lite',
      models: ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash'],
    },
    {
      id: 'moonshot',
      label: 'Moonshot Kimi',
      tag: 'LONG CONTEXT',
      kind: 'openai',
      baseUrl: 'https://api.moonshot.ai/v1',
      needsKey: true,
      keyUrl: 'https://platform.kimi.ai/console/api-keys',
      keyPlaceholder: 'sk-...',
      defaultModel: 'kimi-k2-0905-preview',
      models: ['kimi-k2-0905-preview', 'kimi-latest', 'moonshot-v1-8k'],
    },
    {
      id: 'openai',
      label: 'OpenAI',
      kind: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      needsKey: true,
      keyUrl: 'https://platform.openai.com/api-keys',
      keyPlaceholder: 'sk-...',
      defaultModel: 'gpt-4.1-mini',
      models: ['gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4o-mini'],
    },
    {
      id: 'anthropic',
      label: 'Anthropic Claude',
      kind: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1/messages',
      needsKey: true,
      keyUrl: 'https://console.anthropic.com/settings/keys',
      keyPlaceholder: 'sk-ant-...',
      defaultModel: 'claude-3-5-haiku-latest',
      models: ['claude-3-5-haiku-latest', 'claude-sonnet-4-5'],
    },
    {
      id: 'openrouter',
      label: 'OpenRouter',
      tag: 'MANY MODELS',
      kind: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      needsKey: true,
      keyUrl: 'https://openrouter.ai/keys',
      keyPlaceholder: 'sk-or-...',
      defaultModel: 'google/gemini-2.5-flash',
      models: [
        'google/gemini-2.5-flash',
        'deepseek/deepseek-chat',
        'meta-llama/llama-3.3-70b-instruct',
        'qwen/qwen-2.5-72b-instruct',
      ],
      note: 'One key for hundreds of models — any id from openrouter.ai/models works.',
    },
    {
      id: 'groq',
      label: 'Groq',
      tag: 'FASTEST',
      kind: 'openai',
      baseUrl: 'https://api.groq.com/openai/v1',
      needsKey: true,
      keyUrl: 'https://console.groq.com/keys',
      keyPlaceholder: 'gsk_...',
      defaultModel: 'llama-3.3-70b-versatile',
      models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
    },
    {
      id: 'mistral',
      label: 'Mistral',
      kind: 'openai',
      baseUrl: 'https://api.mistral.ai/v1',
      needsKey: true,
      keyUrl: 'https://console.mistral.ai/api-keys',
      defaultModel: 'mistral-small-latest',
      models: ['mistral-small-latest', 'mistral-large-latest'],
    },
    {
      id: 'xai',
      label: 'xAI Grok',
      kind: 'openai',
      baseUrl: 'https://api.x.ai/v1',
      needsKey: true,
      keyUrl: 'https://console.x.ai',
      keyPlaceholder: 'xai-...',
      defaultModel: 'grok-3-mini',
      models: ['grok-3-mini', 'grok-3'],
    },
    {
      id: 'together',
      label: 'Together AI',
      kind: 'openai',
      baseUrl: 'https://api.together.xyz/v1',
      needsKey: true,
      keyUrl: 'https://api.together.ai/settings/api-keys',
      defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
      models: ['meta-llama/Llama-3.3-70B-Instruct-Turbo', 'Qwen/Qwen2.5-72B-Instruct-Turbo'],
    },
    {
      id: 'cerebras',
      label: 'Cerebras',
      tag: 'FASTEST',
      kind: 'openai',
      baseUrl: 'https://api.cerebras.ai/v1',
      needsKey: true,
      keyUrl: 'https://cloud.cerebras.ai',
      keyPlaceholder: 'csk-...',
      defaultModel: 'llama-3.3-70b',
      models: ['llama-3.3-70b', 'llama3.1-8b'],
    },
    {
      id: 'ollama',
      label: 'Ollama (local)',
      tag: 'LOCAL · FREE',
      kind: 'openai',
      baseUrl: 'http://localhost:11434/v1',
      needsKey: false,
      local: true,
      defaultModel: 'qwen2.5:7b',
      models: ['qwen2.5:7b', 'llama3.2:3b', 'gemma2:9b'],
      note: 'Nothing leaves your machine. Ollama must be running.',
    },
    {
      id: 'lmstudio',
      label: 'LM Studio (local)',
      tag: 'LOCAL · FREE',
      kind: 'openai',
      baseUrl: 'http://localhost:1234/v1',
      needsKey: false,
      local: true,
      defaultModel: 'local-model',
      models: ['local-model'],
      note: 'Start the server in LM Studio (Developer → Start Server).',
    },
    {
      id: 'vibeproxy',
      label: 'VibeProxy (local)',
      tag: 'LOCAL · PROXY',
      kind: 'openai',
      baseUrl: 'http://localhost:8317/v1',
      needsKey: false,
      local: true,
      defaultModel: 'gpt-6-luna',
      models: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-5.6-luna', 'gpt-5.6-terra'],
      note: 'Proxy must be running on port 8317.',
    },
    {
      id: 'custom',
      label: 'Custom endpoint',
      tag: 'BRING YOUR OWN',
      kind: 'openai',
      baseUrl: '',
      needsKey: false,
      defaultModel: '',
      models: [],
      note: 'Any OpenAI-compatible endpoint. Host access is requested when you save.',
    },
  ];

  const byId = new Map(PROVIDERS.map(p => [p.id, p]));

  function list() {
    return PROVIDERS.slice();
  }

  function get(id) {
    return byId.get(id) || null;
  }

  function trimSlash(url) {
    return String(url || '').trim().replace(/\/+$/, '');
  }

  // Accept both "https://host/v1" and "https://host/v1/chat/completions" so
  // users can paste whatever their provider's docs call the base URL.
  function resolveEndpoint(def, cfg) {
    const base = trimSlash(cfg.baseUrl || def.baseUrl);
    const model = cfg.model || def.defaultModel || '';

    if (def.kind === 'gemini') {
      if (/:(generateContent|streamGenerateContent)$/.test(base)) return base;
      if (/\/models\/[^/]+$/.test(base)) return base + ':generateContent';
      return `${base}/models/${encodeURIComponent(model)}:generateContent`;
    }
    if (def.kind === 'anthropic') {
      return /\/messages$/.test(base) ? base : `${base}/messages`;
    }
    return /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
  }

  // Host-permission match pattern for a URL ("https://api.foo.com/v1" →
  // "https://api.foo.com/*"). Ports are ignored by match patterns.
  function originPattern(url) {
    try {
      const u = new URL(url);
      return /^https?:$/.test(u.protocol) ? `${u.protocol}//${u.hostname}/*` : null;
    } catch {
      return null;
    }
  }

  function defaultConfig(def) {
    return {
      apiKey: '',
      model: def.defaultModel || '',
      baseUrl: def.baseUrl || '',
    };
  }

  function configFor(id, settings) {
    const def = get(id);
    if (!def) return null;
    const stored = (settings && settings.providerConfig && settings.providerConfig[id]) || {};
    return { def, cfg: { ...defaultConfig(def), ...stored } };
  }

  function isConfigured(def, cfg) {
    if (!def) return false;
    if (def.kind === 'builtin') return true;
    const merged = { ...defaultConfig(def), ...(cfg || {}) };
    return !!merged.baseUrl && (!def.needsKey || !!merged.apiKey);
  }

  // ── Fallback eligibility ─────────────────────────────────────────
  // One implementation, used by the worker (which provider to try), the
  // settings page (which checkboxes start checked) and the popup (is
  // anything usable at all).
  //
  // An explicit on/off wins; built-in is on by default; hosted providers
  // count once configured; local and custom endpoints are opt-in so a
  // stopped server never adds latency to a batch.
  function isFallbackEligible(id, settings) {
    const def = get(id);
    if (!def || id === settings.provider) return false;
    const flag = settings.fallbacks ? settings.fallbacks[id] : undefined;
    if (flag === false) return false;
    if (flag === true) return true;
    if (def.kind === 'builtin') return true;
    if (def.local || def.id === 'custom') return false;
    return isConfigured(def, configFor(id, settings).cfg);
  }

  function fallbackCandidates(settings) {
    return PROVIDERS.filter(def => isFallbackEligible(def.id, settings)).map(def => def.id);
  }

  // Everything the worker/page needs to resolve a provider. Deliberately
  // excludes cache buckets — those can be thousands of entries.
  // The legacy keys at the end are folded into providerConfig on first read.
  const SETTING_KEYS = [
    'provider', 'providerConfig', 'fallbacks',
    'sourceLang', 'targetLang', 'style', 'instructions', 'batchSize',
    'overlayStyle', 'fontSize',
    'apiKey', 'deepseekModel', 'geminiKey', 'geminiModel',
    'moonshotKey', 'moonshotModel', 'vibeProxyModel',
  ];

  // ── Settings migration ───────────────────────────────────────────
  // Old installs used flat keys (apiKey, geminiKey, moonshotModel, …).
  // Import them once into providerConfig so nothing is lost on upgrade.
  const LEGACY_MAP = {
    deepseek: { key: 'apiKey', model: 'deepseekModel' },
    gemini: { key: 'geminiKey', model: 'geminiModel' },
    moonshot: { key: 'moonshotKey', model: 'moonshotModel' },
    vibeproxy: { model: 'vibeProxyModel' },
  };

  function migrateSettings(raw) {
    const input = raw || {};
    const providerConfig = { ...(input.providerConfig || {}) };

    for (const [id, mapping] of Object.entries(LEGACY_MAP)) {
      const legacyKey = mapping.key && input[mapping.key];
      const legacyModel = mapping.model && input[mapping.model];
      if (!legacyKey && !legacyModel) continue;
      const current = providerConfig[id] || {};
      providerConfig[id] = {
        ...current,
        ...(current.apiKey || !legacyKey ? {} : { apiKey: legacyKey }),
        ...(current.model || !legacyModel ? {} : { model: legacyModel }),
      };
    }

    return {
      ...input,
      providerConfig,
      provider: get(input.provider) ? input.provider : 'builtin',
      sourceLang: input.sourceLang || 'auto',
      targetLang: input.targetLang || 'en',
      style: input.style || 'natural',
      instructions: input.instructions || '',
      batchSize: Number(input.batchSize) || 8,
      overlayStyle: input.overlayStyle || 'bubble',
      fontSize: input.fontSize || 'medium',
    };
  }

  root.MLProviders = {
    list,
    get,
    configFor,
    resolveEndpoint,
    originPattern,
    isConfigured,
    isFallbackEligible,
    fallbackCandidates,
    migrateSettings,
    SETTING_KEYS,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);

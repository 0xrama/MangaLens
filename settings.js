// MangaLens settings — the UI is generated from providers.js, so adding a
// provider there makes it appear (and persist) here with no changes below.

document.addEventListener('DOMContentLoaded', async () => {
  const registry = window.MLProviders;
  const core = window.MLCore;

  const providerSelect = document.getElementById('provider');
  const providerNote = document.getElementById('providerNote');
  const providerConfigEl = document.getElementById('providerConfig');
  const fallbackListEl = document.getElementById('fallbackList');
  const sourceLangSelect = document.getElementById('sourceLang');
  const targetLangSelect = document.getElementById('targetLang');
  const styleSelect = document.getElementById('style');
  const instructionsInput = document.getElementById('instructions');
  const batchSizeSelect = document.getElementById('batchSize');
  const overlayStyleSelect = document.getElementById('overlayStyle');
  const fontSizeSelect = document.getElementById('fontSize');
  const saveBtn = document.getElementById('saveBtn');
  const savedMsg = document.getElementById('savedMsg');
  const clearCacheBtn = document.getElementById('clearCacheBtn');
  const cacheStats = document.getElementById('cacheStats');

  let settings = registry.migrateSettings(await chrome.storage.local.get(null));

  // ════════════════════════════════════════════════════════════════
  //  Render: provider picker
  // ════════════════════════════════════════════════════════════════

  providerSelect.innerHTML = '';
  for (const def of registry.list()) {
    const option = document.createElement('option');
    option.value = def.id;
    option.textContent = def.tag ? `${def.label} — ${def.tag}` : def.label;
    providerSelect.appendChild(option);
  }
  providerSelect.value = settings.provider;

  // ════════════════════════════════════════════════════════════════
  //  Render: per-provider config blocks
  // ════════════════════════════════════════════════════════════════

  function field(labelText, control, hint) {
    const wrap = document.createElement('div');
    wrap.className = 'field';
    const label = document.createElement('label');
    label.textContent = labelText;
    wrap.appendChild(label);
    wrap.appendChild(control);
    if (hint) {
      const p = document.createElement('p');
      p.className = 'field-hint';
      if (typeof hint === 'string') p.textContent = hint;
      else p.appendChild(hint);
      wrap.appendChild(p);
    }
    return wrap;
  }

  function linkTo(url, text) {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noreferrer';
    a.textContent = text;
    return a;
  }

  function buildProviderBlock(def) {
    const block = document.createElement('div');
    block.className = 'provider-sub';
    block.dataset.provider = def.id;

    const cfg = registry.configFor(def.id, settings).cfg;

    if (def.kind === 'builtin') {
      const p = document.createElement('p');
      p.className = 'field-hint';
      p.textContent = def.note || 'Runs entirely on-device.';
      block.appendChild(p);
      return block;
    }

    if (def.needsKey) {
      const input = document.createElement('input');
      input.type = 'password';
      input.autocomplete = 'off';
      input.dataset.field = 'apiKey';
      input.placeholder = def.keyPlaceholder || 'API key';
      input.value = cfg.apiKey || '';
      const hint = document.createDocumentFragment();
      hint.appendChild(document.createTextNode('Stored locally in chrome.storage. '));
      if (def.keyUrl) {
        hint.appendChild(document.createTextNode('Get a key at '));
        hint.appendChild(linkTo(def.keyUrl, new URL(def.keyUrl).hostname.replace(/^www\./, '')));
      }
      block.appendChild(field(`${def.label} API Key`, input, hint));
    }

    const modelInput = document.createElement('input');
    modelInput.type = 'text';
    modelInput.autocomplete = 'off';
    modelInput.dataset.field = 'model';
    modelInput.placeholder = def.defaultModel || 'model id';
    modelInput.value = cfg.model || '';
    if (def.models && def.models.length > 0) {
      const listId = `ml-models-${def.id}`;
      modelInput.setAttribute('list', listId);
      const datalist = document.createElement('datalist');
      datalist.id = listId;
      for (const model of def.models) {
        const option = document.createElement('option');
        option.value = model;
        datalist.appendChild(option);
      }
      block.appendChild(datalist);
    }
    const modelHint = def.models && def.models.length > 0
      ? `Suggestions: ${def.models.join(' · ')}. Any model id works.`
      : 'Type any model id your endpoint serves.';
    block.appendChild(field('Model', modelInput, modelHint));

    // Endpoint under a collapsible "advanced" section — visible for custom
    // and local providers, tucked away for hosted APIs.
    const details = document.createElement('details');
    details.className = 'advanced';
    if (def.id === 'custom' || def.local) details.open = true;
    const summary = document.createElement('summary');
    summary.textContent = def.id === 'custom' ? 'Endpoint (required)' : 'Endpoint';
    details.appendChild(summary);

    const baseInput = document.createElement('input');
    baseInput.type = 'text';
    baseInput.autocomplete = 'off';
    baseInput.dataset.field = 'baseUrl';
    baseInput.placeholder = def.baseUrl || 'https://api.example.com/v1';
    baseInput.value = cfg.baseUrl || '';
    details.appendChild(field('Base URL', baseInput, 'Base URL or full endpoint — both work.'));
    block.appendChild(details);

    if (def.note) {
      const p = document.createElement('p');
      p.className = 'field-hint';
      p.textContent = def.note;
      block.appendChild(p);
    }

    const testRow = document.createElement('div');
    testRow.className = 'field test-row';
    const testBtn = document.createElement('button');
    testBtn.className = 'btn-ghost';
    testBtn.type = 'button';
    testBtn.textContent = 'Test Connection';
    const result = document.createElement('span');
    result.className = 'test-result';

    testBtn.addEventListener('click', async () => {
      result.className = 'test-result';
      result.textContent = 'Testing…';
      testBtn.disabled = true;

      // Host permission must be requested inside the click gesture, before
      // any await — then the form values are persisted so the test uses them.
      const baseUrl = String(baseInput.value || '').trim() || def.baseUrl;
      const permission = baseUrl ? requestOrigin(baseUrl) : Promise.resolve(true);
      await persist(true);
      await permission;

      try {
        const res = await chrome.runtime.sendMessage({ action: 'testProvider', providerId: def.id });
        if (res && res.ok) {
          result.className = 'test-result ok';
          result.textContent = `✓ ${res.model || def.label} · ${res.latencyMs}ms · "안녕하세요" → "${res.sample}"`;
        } else {
          result.className = 'test-result err';
          result.textContent = `✗ ${(res && res.error) || 'failed'}`;
        }
      } catch (err) {
        result.className = 'test-result err';
        result.textContent = `✗ ${err.message}`;
      } finally {
        testBtn.disabled = false;
      }
    });

    testRow.appendChild(testBtn);
    testRow.appendChild(result);
    block.appendChild(testRow);

    return block;
  }

  for (const def of registry.list()) {
    providerConfigEl.appendChild(buildProviderBlock(def));
  }

  // ════════════════════════════════════════════════════════════════
  //  Render: fallback chain
  // ════════════════════════════════════════════════════════════════

  // Defaults come from the same rule the worker uses, so the checkbox is
  // never lying about what will actually be tried.
  function fallbackDefault(id) {
    return registry.isFallbackEligible(id, { ...settings, provider: providerSelect.value });
  }

  function renderFallbacks() {
    fallbackListEl.innerHTML = '';
    for (const def of registry.list()) {
      if (def.id === providerSelect.value) continue;

      const row = document.createElement('label');
      row.className = 'fallback-row';
      if (def.local) row.classList.add('fb-local');

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.provider = def.id;
      checkbox.checked = typeof settings.fallbacks?.[def.id] === 'boolean'
        ? settings.fallbacks[def.id]
        : fallbackDefault(def.id);
      row.appendChild(checkbox);

      const name = document.createElement('span');
      name.textContent = def.label;
      row.appendChild(name);

      const model = document.createElement('span');
      model.className = 'fb-model';
      const cfg = settings.providerConfig[def.id] || {};
      model.textContent = def.kind === 'builtin' ? 'on-device' : (cfg.model || def.defaultModel || '');
      row.appendChild(model);

      const tag = document.createElement('span');
      tag.className = 'fb-tag';
      tag.textContent = def.tag || def.kind;
      row.appendChild(tag);

      fallbackListEl.appendChild(row);
    }
  }

  function syncProviderFields() {
    const active = providerSelect.value;
    for (const block of providerConfigEl.querySelectorAll('.provider-sub')) {
      block.classList.toggle('active', block.dataset.provider === active);
    }
    const def = registry.get(active);
    if (def) {
      providerNote.textContent = def.note
        || 'Failed batches fall back to any other configured provider automatically.';
    }
    renderFallbacks();
  }

  providerSelect.value = settings.provider;
  providerSelect.addEventListener('change', syncProviderFields);
  syncProviderFields();

  // ════════════════════════════════════════════════════════════════
  //  Load the non-provider fields
  // ════════════════════════════════════════════════════════════════

  sourceLangSelect.value = settings.sourceLang;
  targetLangSelect.value = settings.targetLang;
  styleSelect.value = settings.style;
  instructionsInput.value = settings.instructions;
  batchSizeSelect.value = String(settings.batchSize || 8);
  if (!batchSizeSelect.value) batchSizeSelect.value = '8';
  overlayStyleSelect.value = settings.overlayStyle;
  fontSizeSelect.value = settings.fontSize;

  // ════════════════════════════════════════════════════════════════
  //  Persist
  // ════════════════════════════════════════════════════════════════

  function collectProviderConfig() {
    const out = { ...settings.providerConfig };
    for (const block of providerConfigEl.querySelectorAll('.provider-sub')) {
      const id = block.dataset.provider;
      const def = registry.get(id);
      const values = {};
      for (const input of block.querySelectorAll('[data-field]')) {
        values[input.dataset.field] = String(input.value == null ? '' : input.value).trim();
      }
      if (def.kind === 'builtin') continue;
      // An empty key is a real value (it clears it); an empty model or
      // base URL just means "use the provider default".
      const next = {};
      if ('apiKey' in values) next.apiKey = values.apiKey;
      // Only persist what differs from the registry default, so a future
      // default model/endpoint change still reaches existing users.
      if (values.model && values.model !== def.defaultModel) next.model = values.model;
      if (values.baseUrl && values.baseUrl !== def.baseUrl) next.baseUrl = values.baseUrl;
      out[id] = next;
    }
    return out;
  }

  function collectFallbacks() {
    const out = {};
    for (const checkbox of fallbackListEl.querySelectorAll('input[type="checkbox"]')) {
      out[checkbox.dataset.provider] = checkbox.checked;
    }
    return out;
  }

  async function persist(silent) {
    const providerConfig = collectProviderConfig();
    const fallbacks = collectFallbacks();

    settings = {
      ...settings,
      provider: providerSelect.value,
      providerConfig,
      fallbacks,
      sourceLang: sourceLangSelect.value,
      targetLang: targetLangSelect.value,
      style: styleSelect.value,
      instructions: instructionsInput.value.trim(),
      batchSize: Number(batchSizeSelect.value) || 8,
      overlayStyle: overlayStyleSelect.value,
      fontSize: fontSizeSelect.value,
    };

    await chrome.storage.local.set({
      provider: settings.provider,
      providerConfig: settings.providerConfig,
      fallbacks: settings.fallbacks,
      sourceLang: settings.sourceLang,
      targetLang: settings.targetLang,
      style: settings.style,
      instructions: settings.instructions,
      batchSize: settings.batchSize,
      overlayStyle: settings.overlayStyle,
      fontSize: settings.fontSize,
    });

    if (!silent) {
      savedMsg.classList.add('show');
      setTimeout(() => savedMsg.classList.remove('show'), 2000);
    }
  }

  // Extensions can only fetch hosts they have permission for. Declared hosts
  // are already granted; custom endpoints need a runtime grant. request()
  // must run inside the click handler, so it is fired before any long await.
  async function requestOrigin(url) {
    if (!url || !chrome.permissions) return true;
    const pattern = registry.originPattern(url);
    if (!pattern) return true;
    try {
      return await chrome.permissions.request({ origins: [pattern] });
    } catch {
      // Host already covered by manifest host_permissions — nothing to ask.
      return true;
    }
  }

  // Shipped endpoints are covered by manifest host_permissions. Only a
  // custom base URL needs a runtime grant (custom providers, proxies).
  function enabledOrigins() {
    const config = collectProviderConfig();
    const fallbacks = collectFallbacks();
    const enabled = [providerSelect.value, ...Object.keys(fallbacks).filter(id => fallbacks[id])];
    const urls = [];
    for (const id of enabled) {
      const def = registry.get(id);
      const cfg = config[id] || {};
      if (!def || def.kind === 'builtin') continue;
      if (cfg.baseUrl && cfg.baseUrl !== def.baseUrl) urls.push(cfg.baseUrl);
    }
    return [...new Set(urls)];
  }

  saveBtn.addEventListener('click', () => {
    // Fire permission prompts while the user gesture is still valid.
    const urls = enabledOrigins();
    Promise.all(urls.map(requestOrigin)).catch(() => {});
    persist(false).catch(err => console.error('[MangaLens] Save failed:', err));
  });

  // ════════════════════════════════════════════════════════════════
  //  Cache stats + clearing
  // ════════════════════════════════════════════════════════════════

  const CACHE_PREFIX = core.CACHE_PREFIX;

  async function refreshCacheStats() {
    // Handles every cache generation (ml-tl-cache, …2, …3) so clearing also
    // wipes stale buckets from older versions.
    const all = await chrome.storage.local.get(null);
    let entries = 0;
    const pairs = [];
    for (const [key, value] of Object.entries(all)) {
      if (!key.startsWith(CACHE_PREFIX)) continue;
      const count = Object.keys(value || {}).length;
      entries += count;
      pairs.push(`${key.replace(/^ml-tl-cache\d*:/, '')}: ${count}`);
    }
    cacheStats.textContent = entries > 0
      ? `${entries} cached line${entries === 1 ? '' : 's'} (${pairs.join(', ')}) — rereads are free.`
      : 'Cache is empty. Translations are cached per language pair — rereading a chapter is free.';
  }
  refreshCacheStats();

  clearCacheBtn.addEventListener('click', async () => {
    let cleared = false;
    try {
      const res = await chrome.runtime.sendMessage({ action: 'clearTranslationCache' });
      cleared = !!(res && res.ok);
    } catch { /* service worker asleep — fall back to direct storage access */ }
    if (!cleared) {
      const all = await chrome.storage.local.get(null);
      await chrome.storage.local.remove(Object.keys(all).filter(k => k.startsWith(CACHE_PREFIX)));
    }
    refreshCacheStats();
  });
});

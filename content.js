// MangaLens Content Script — runs on webtoons.com viewer pages.
// Pipeline: local OCR (offscreen doc) → dedupe → ONE batched translation
// request via the background worker → overlays.
// Only extracted TEXT ever leaves the browser; images never do.

(function () {
  'use strict';

  // ── State ──────────────────────────────────────────────────────────
  let isTranslating = false;
  let translatedCount = 0;
  const processedImages = new Set();

  // A run is "stalled" if no pipeline step has completed for this long.
  // Long-but-healthy steps are bounded by the fetch timeout (60s) and the
  // sendMessage race (90s), so 100s without a heartbeat means the run
  // died (service worker killed, extension reloaded mid-run, …).
  const STALE_MS = 100 * 1000;
  let lastHeartbeat = 0;
  let runToken = 0; // increments per run — a zombie's finally() must not clobber a newer run
  let progress = null;

  function heartbeat() {
    lastHeartbeat = Date.now();
  }

  function runIsStalled() {
    return isTranslating && Date.now() - lastHeartbeat > STALE_MS;
  }

  // ── Helpers ────────────────────────────────────────────────────────

  function getAllPanelImages() {
    return Array.from(document.querySelectorAll('#_imageList img._images'));
  }

  function getRealImageSrc(img) {
    return img.getAttribute('data-url') || img.src;
  }

  function shouldProcess(img) {
    const w = parseFloat(img.getAttribute('width')) || img.naturalWidth || 0;
    const h = parseFloat(img.getAttribute('height')) || img.naturalHeight || 0;
    return w >= 400 && h >= 400;
  }

  function sendMessage(message) {
    // Race a hard timeout: if the service worker dies mid-request, the
    // callback never fires and the whole pipeline would hang forever.
    return Promise.race([
      new Promise((resolve) => {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(response);
          }
        });
      }),
      new Promise((resolve) =>
        setTimeout(() => resolve({ ok: false, error: 'Background request timed out.' }), 90 * 1000)
      ),
    ]);
  }

  // Run an async mapper over a list with bounded concurrency. Image fetch +
  // decode is I/O bound, so a few in flight at once is a straight win.
  async function mapLimit(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        try {
          results[index] = await fn(items[index], index);
        } catch (err) {
          results[index] = { error: err };
        }
      }
    });
    await Promise.all(workers);
    return results;
  }

  // ── Translation Overlay ────────────────────────────────────────────

  function ensureWrapper(img) {
    let wrapper = img.parentElement;
    if (wrapper && wrapper.classList.contains('ml-wrapper')) return wrapper;

    wrapper = document.createElement('div');
    wrapper.classList.add('ml-wrapper');
    wrapper.style.position = 'relative';
    wrapper.style.width = img.style.width || img.width + 'px';
    wrapper.style.maxWidth = '100%';
    img.parentNode.insertBefore(wrapper, img);
    wrapper.appendChild(img);
    return wrapper;
  }

  function createTranslationOverlay(img, translations, style) {
    if (!translations || translations.length === 0) return;

    const wrapper = ensureWrapper(img);
    wrapper.querySelectorAll('.ml-overlay').forEach(el => el.remove());

    const overlay = document.createElement('div');
    overlay.classList.add('ml-overlay');
    overlay.classList.add('ml-style-' + (style || 'bubble'));

    let unpositioned = 0;
    translations.forEach(t => {
      const el = document.createElement('div');
      el.classList.add('ml-text-block');
      el.textContent = t.text;

      if (t.position) {
        el.style.position = 'absolute';
        el.style.left = t.position.x + '%';
        el.style.top = t.position.y + '%';
        el.style.maxWidth = (t.position.width || 80) + '%';
      } else {
        // No bbox (OCR data unavailable) — stack below the panel rather
        // than piling every line at 0,0.
        el.style.position = 'absolute';
        el.style.left = '5%';
        el.style.top = `calc(100% + ${8 + unpositioned * 26}px)`;
        el.style.maxWidth = '90%';
        unpositioned++;
      }

      overlay.appendChild(el);
    });

    wrapper.appendChild(overlay);
  }

  // ── OCR (delegated to offscreen document) ───────────────────────────

  async function ocrPanel(blob, sourceLang) {
    const blobDataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });

    const response = await sendMessage({ action: 'ocrPanel', blobDataUrl, sourceLang });

    if (!response || !response.ok) {
      throw new Error(response?.error || 'OCR failed in offscreen document.');
    }

    return response.items || [];
  }

  // ── Translation (delegated to background: cache → provider) ────────

  async function translateTexts(texts, sourceLang, targetLang) {
    const response = await sendMessage({
      action: 'translateBatch',
      texts,
      sourceLang,
      targetLang,
    });

    if (!response || !response.ok) {
      throw new Error(response?.error || 'Translation request failed.');
    }

    return response; // { translations, providerUsed, providerLabel }
  }

  // ── Pipeline stages ────────────────────────────────────────────────

  // OCR one chunk of panels. Runs ahead of the previous chunk's translation
  // so the Tesseract worker and the network call overlap.
  async function ocrChunk(chunk, ctx) {
    const panelItems = [];

    await mapLimit(chunk, 3, async (img) => {
      const realSrc = getRealImageSrc(img);

      if (processedImages.has(realSrc)) {
        ctx.done++;
        reportProgress(ctx.done, ctx.total, ctx.overlaid);
        return null;
      }

      try {
        if (img.getAttribute('data-url') && img.src.includes('bg_transparency')) {
          img.src = realSrc;
          await new Promise(resolve => {
            img.onload = resolve;
            img.onerror = resolve;
          });
        }

        const resp = await fetch(realSrc);
        if (!resp.ok) throw new Error(`image fetch ${resp.status}`);
        const blob = await resp.blob();

        const items = await ocrPanel(blob, ctx.sourceLang);
        panelItems.push({ img, realSrc, items });
      } catch (err) {
        console.error('[MangaLens] OCR failed for a panel:', err);
        ctx.ocrFailed++;
        ctx.lastError = `OCR: ${err.message}`;
        reportError(ctx.lastError);
      }

      ctx.done++;
      reportProgress(ctx.done, ctx.total, ctx.overlaid);
      return null;
    });

    return panelItems;
  }

  // Translate a chunk's unique lines, then render every panel's overlay.
  async function translateAndRender(panelItems, ctx) {
    // Session-level dedupe: repeated SFX ("콰앙!", "THUD") are translated
    // once per run regardless of which panel they appear in.
    const pending = new Set();
    for (const { items } of panelItems) {
      for (const item of items) {
        const text = (item.text || '').trim();
        if (text && !ctx.sessionCache.has(text)) pending.add(text);
      }
    }

    if (pending.size > 0) {
      try {
        const resp = await translateTexts([...pending], ctx.sourceLang, ctx.targetLang);
        if (resp.providerUsed) ctx.providersUsed.add(resp.providerLabel || resp.providerUsed);
        for (const [text, translated] of Object.entries(resp.translations || {})) {
          ctx.sessionCache.set(text, translated);
        }
      } catch (err) {
        console.error('[MangaLens] Translation failed for chunk:', err);
        ctx.translateFailed++;
        ctx.lastError = `Translate: ${err.message}`;
        reportError(ctx.lastError);
      }
    }

    for (const { img, realSrc, items } of panelItems) {
      const overlays = items
        .map(item => {
          const text = (item.text || '').trim();
          return text ? { text: ctx.sessionCache.get(text), position: item.position } : null;
        })
        .filter(t => t && t.text);

      if (overlays.length > 0) {
        createTranslationOverlay(img, overlays, ctx.overlayStyle);
        ctx.overlaid++;
      }
      processedImages.add(realSrc);
    }

    reportProgress(ctx.done, ctx.total, ctx.overlaid);
  }

  // ── Main Translation Pipeline ──────────────────────────────────────

  async function startTranslation() {
    // A previous run can die without unwinding (extension reloaded
    // mid-pipeline, killed service worker). If it's stale, take over.
    if (isTranslating && !runIsStalled()) return;
    if (isTranslating) {
      console.warn('[MangaLens] Previous run stalled for >' + STALE_MS / 1000 + 's — restarting.');
    }

    const token = ++runToken;
    isTranslating = true;
    heartbeat();
    progress = { current: 0, total: 0, overlaid: 0 };

    // A single batch can legitimately take a minute (cold language pack,
    // slow provider). Tick the heartbeat while the pipeline is alive so the
    // stall detector only fires for genuinely dead runs.
    const heartbeatTimer = setInterval(heartbeat, 10 * 1000);

    try {
      const images = getAllPanelImages().filter(shouldProcess);
      const total = images.length;

      if (total === 0) {
        reportError('No eligible panel images found on this page.');
        reportComplete(0, { overlaid: 0, lastError: 'No eligible panel images found.' });
        return;
      }

      const settings = await chrome.storage.local.get([
        'sourceLang', 'targetLang', 'overlayStyle', 'fontSize', 'batchSize',
      ]);

      const ctx = {
        sourceLang: settings.sourceLang || 'auto',
        targetLang: settings.targetLang || 'en',
        overlayStyle: settings.overlayStyle || 'bubble',
        total,
        done: 0,
        overlaid: 0,
        ocrFailed: 0,
        translateFailed: 0,
        lastError: null,
        sessionCache: new Map(),
        providersUsed: new Set(),
      };

      const fontSize = settings.fontSize || 'medium';
      document.body.classList.remove('ml-font-small', 'ml-font-medium', 'ml-font-large');
      document.body.classList.add('ml-font-' + fontSize);

      // Panels per translation request. Batching amortizes the prompt across
      // panels; ~8 keeps overlays flowing progressively.
      const batchSize = Math.max(2, Math.min(20, Number(settings.batchSize) || 8));

      reportProgress(0, total, 0);

      // Two-stage pipeline: OCR chunk N+1 while chunk N is being translated.
      // Network latency is the long pole, so overlapping it with the (local,
      // CPU-bound) Tesseract pass is close to free wall-clock time.
      const chunks = [];
      for (let start = 0; start < images.length; start += batchSize) {
        chunks.push(images.slice(start, start + batchSize));
      }

      const safeOcr = chunk => ocrChunk(chunk, ctx).catch(err => {
        console.error('[MangaLens] OCR stage failed:', err);
        reportError('OCR: ' + err.message);
        return [];
      });

      let prefetch = safeOcr(chunks[0]);
      for (let i = 0; i < chunks.length; i++) {
        const panelItems = await prefetch;
        prefetch = i + 1 < chunks.length ? safeOcr(chunks[i + 1]) : null;

        await translateAndRender(panelItems, ctx);

        if (prefetch && i + 1 < chunks.length) {
          // Let the UI breathe between chunks.
          await new Promise(r => setTimeout(r, 120));
        }
      }
      if (prefetch) await prefetch;

      translatedCount = ctx.overlaid;
      reportComplete(total, {
        overlaid: ctx.overlaid,
        ocrFailed: ctx.ocrFailed,
        translateFailed: ctx.translateFailed,
        lastError: ctx.lastError,
        providers: [...ctx.providersUsed],
      });
    } catch (err) {
      // The pipeline itself must never wedge the flag — an unexpected
      // throw used to leave isTranslating=true forever ("Initializing…").
      console.error('[MangaLens] Pipeline crashed:', err);
      reportError('Crashed: ' + err.message);
      reportComplete(progress?.total || 0, { overlaid: 0, translateFailed: 1, lastError: err.message });
      translatedCount = 0;
    } finally {
      clearInterval(heartbeatTimer);
      // Only the newest run may clear the flag — a zombie unwinding after
      // a stale-restart must not mark a healthy run as idle.
      if (token === runToken) isTranslating = false;
    }
  }

  // ── Clear Translations ─────────────────────────────────────────────

  function clearTranslations() {
    document.querySelectorAll('.ml-overlay').forEach(el => el.remove());
    document.querySelectorAll('.ml-wrapper').forEach(wrapper => {
      const img = wrapper.querySelector('img');
      if (img) {
        wrapper.parentNode.insertBefore(img, wrapper);
        wrapper.remove();
      }
    });
    processedImages.clear();
    translatedCount = 0;
  }

  // ── Progress Reporting ─────────────────────────────────────────────

  function reportProgress(current, total, overlaid) {
    heartbeat();
    progress = { current, total, overlaid: overlaid || 0 };
    chrome.runtime.sendMessage({
      action: 'translationProgress',
      current,
      total,
      overlaid: overlaid || 0,
    }).catch(() => {});
  }

  function reportComplete(total, stats = {}) {
    chrome.runtime.sendMessage({
      action: 'translationComplete',
      total,
      overlaid: stats.overlaid ?? total,
      ocrFailed: stats.ocrFailed || 0,
      translateFailed: stats.translateFailed || 0,
      lastError: stats.lastError || null,
      providers: stats.providers || [],
    }).catch(() => {});
  }

  function reportError(error) {
    chrome.runtime.sendMessage({
      action: 'translationError',
      error,
    }).catch(() => {});
  }

  // ── Message Listener (from popup) ──────────────────────────────────

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.action) return;

    if (msg.action === 'startTranslation') {
      startTranslation();
      sendResponse({ ok: true });
      return;
    }
    if (msg.action === 'clearTranslations') {
      clearTranslations();
      sendResponse({ ok: true });
      return;
    }
    if (msg.action === 'getStatus') {
      const images = getAllPanelImages();
      sendResponse({
        imageCount: images.filter(shouldProcess).length,
        translatedCount,
        isTranslating,
        progress,
        stalled: runIsStalled(),
      });
    }
  });

  console.log('[MangaLens] Content script loaded on webtoons.com viewer');
})();

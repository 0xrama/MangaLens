document.addEventListener('DOMContentLoaded', async () => {
  const statusDot = document.getElementById('statusDot');
  const statusText = document.getElementById('statusText');
  const translateBtn = document.getElementById('translateBtn');
  const clearBtn = document.getElementById('clearBtn');
  const settingsBtn = document.getElementById('settingsBtn');
  const progressSection = document.getElementById('progressSection');
  const progressFill = document.getElementById('progressFill');
  const progressText = document.getElementById('progressText');
  const imageCountEl = document.getElementById('imageCount');
  const translatedCountEl = document.getElementById('translatedCount');

  // Check that at least one provider is usable — the built-in translator
  // needs no key at all.
  const { provider, apiKey, geminiKey, moonshotKey } = await chrome.storage.local.get(
    ['provider', 'apiKey', 'geminiKey', 'moonshotKey']
  );
  const active = provider || 'builtin';
  const usable =
    (active === 'builtin') ||
    (active === 'deepseek' && !!apiKey) ||
    (active === 'gemini' && !!geminiKey) ||
    (active === 'moonshot' && !!moonshotKey) ||
    !!apiKey || !!geminiKey || !!moonshotKey; // fallback providers configured

  if (active === 'builtin') {
    statusDot.classList.add('connected');
    statusText.textContent = 'Built-in translator · free';
    translateBtn.disabled = false;
  } else if (usable) {
    statusDot.classList.add('connected');
    statusText.textContent = `Provider: ${active}`;
    translateBtn.disabled = false;
  }

  // ── Run-health tracking & recovery ───────────────────────────
  // The old failure mode: a run dies (service worker killed, extension
  // reloaded mid-run) and the popup sits on "Initializing…" forever with
  // a disabled button. Now we detect it and offer a way out.
  let recoverMode = false; // content script orphaned — tab needs a reload first
  let translating = false;
  let lastTickAt = Date.now();

  const STALLED_MS = 100 * 1000; // mirrors content.js STALE_MS

  setInterval(() => {
    if (translating && Date.now() - lastTickAt > STALLED_MS) {
      translating = false;
      enterStalledMode();
    }
  }, 5000);

  function enterStalledMode() {
    translateBtn.disabled = false;
    translateBtn.textContent = '⚠ Stalled — Retry';
    progressSection.classList.add('active');
    progressText.classList.add('error');
    progressText.textContent = '⚠ Run stalled (no progress for 100s). Click Retry to restart it.';
  }

  function enterRecoverMode() {
    recoverMode = true;
    translating = false;
    translateBtn.disabled = false;
    translateBtn.textContent = '🔄 Reload Page & Translate';
    progressSection.classList.add('active');
    progressText.classList.add('error');
    progressText.textContent = '⚠ Lost contact with the page (extension was reloaded). Reload fixes it.';
  }

  function sendToTab(msg) {
    return new Promise((resolve) => {
      chrome.tabs.sendMessage(tab.id, msg, (res) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(res);
      });
    });
  }

  // Reload the tab, wait for the fresh content script to answer, then
  // start the run — one click, no manual F5 + re-click.
  async function reloadAndTranslate() {
    if (!tab) return;
    translateBtn.disabled = true;
    translateBtn.textContent = '🔄 Reloading page…';
    progressText.classList.remove('error');
    progressText.textContent = 'Reloading the chapter…';

    try { chrome.tabs.reload(tab.id); } catch { /* tab may already be gone */ }

    const deadline = Date.now() + 30000;
    await new Promise((resolve) => {
      (function poll() {
        setTimeout(async () => {
          if (await sendToTab({ action: 'getStatus' }) || Date.now() > deadline) resolve();
          else poll();
        }, 700);
      })();
    });

    const started = await sendToTab({ action: 'startTranslation' });
    if (!started) {
      enterRecoverMode();
      return;
    }
    recoverMode = false;
    translating = true;
    lastTickAt = Date.now();
    translateBtn.disabled = true;
    translateBtn.textContent = '⏳ Translating...';
    progressText.textContent = 'Starting translation...';
  }

  // Get current tab and count images
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.url && tab.url.includes('webtoons.com')) {
    chrome.tabs.sendMessage(tab.id, { action: 'getStatus' }, (res) => {
      if (chrome.runtime.lastError) {
        imageCountEl.textContent = 'N/A (not on viewer)';
        return;
      }
      if (res) {
        imageCountEl.textContent = res.imageCount ?? '—';
        translatedCountEl.textContent = res.translatedCount ?? '0';
        if (res.isTranslating) {
          progressSection.classList.add('active');
          if (res.stalled) {
            enterStalledMode();
          } else {
            translateBtn.disabled = true;
            translateBtn.textContent = '⏳ Translating...';
            translating = true;
            lastTickAt = Date.now();
          }
        }
        if (res.translatedCount > 0) {
          clearBtn.style.display = 'block';
        }
      }
    });
  } else {
    imageCountEl.textContent = 'N/A';
    translateBtn.disabled = true;
    translateBtn.textContent = '⚠️ Open a webtoon chapter first';
  }

  // Listen for progress updates
  let errorsSeen = 0;
  let lastErrMsg = null;

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.action === 'translationProgress') {
      translating = true;
      lastTickAt = Date.now();
      recoverMode = false;
      progressSection.classList.add('active');
      translateBtn.disabled = true;
      translateBtn.textContent = '⏳ Translating...';
      const pct = Math.round((msg.current / msg.total) * 100);
      progressFill.style.width = pct + '%';
      progressText.classList.remove('error');
      progressText.textContent = errorsSeen > 0
        ? `Panel ${msg.current} / ${msg.total} · ⚠ ${errorsSeen} error${errorsSeen === 1 ? '' : 's'} so far`
        : `Translating panel ${msg.current} / ${msg.total}...`;
      translatedCountEl.textContent = msg.overlaid ?? msg.current;
    }
    if (msg.action === 'translationComplete') {
      translating = false;
      translateBtn.disabled = false;
      translateBtn.textContent = '🔄 Translate This Chapter';
      translatedCountEl.textContent = msg.overlaid ?? msg.total;
      if ((msg.overlaid ?? msg.total) > 0) {
        clearBtn.style.display = 'block';
      }

      const via = msg.providers && msg.providers.length > 0
        ? ` · via ${msg.providers.join(' + ')}` : '';
      const failedBits = [];
      if (msg.ocrFailed) failedBits.push(`${msg.ocrFailed} OCR`);
      if (msg.translateFailed) failedBits.push(`${msg.translateFailed} translate`);

      if (failedBits.length > 0 || (msg.overlaid ?? 1) === 0) {
        // Keep the failure visible — it used to get wiped by the next
        // progress tick and the user just saw a green "104/104".
        progressSection.classList.add('active');
        progressText.classList.add('error');
        const detail = lastErrMsg || msg.lastError || 'no text extracted';
        progressText.textContent =
          `⚠ ${msg.overlaid}/${msg.total} panels overlaid${via} — ${failedBits.join(' + ') || 'zero'} failures — ${detail}`;
      } else {
        progressSection.classList.remove('active');
      }
    }
    if (msg.action === 'translationError') {
      errorsSeen++;
      lastErrMsg = msg.error;
      progressSection.classList.add('active');
      progressText.classList.add('error');
      progressText.textContent = `⚠ ${msg.error}`;
    }
  });

  // Translate button
  translateBtn.addEventListener('click', () => {
    if (!tab) return;
    if (recoverMode) {
      reloadAndTranslate();
      return;
    }
    progressSection.classList.add('active');
    translateBtn.disabled = true;
    translateBtn.textContent = '⏳ Translating...';
    progressText.textContent = 'Starting translation...';
    sendToTab({ action: 'startTranslation' }).then((res) => {
      if (!res) enterRecoverMode(); // orphaned content script after extension reload
    });
  });

  // Clear button
  clearBtn.addEventListener('click', () => {
    if (!tab) return;
    chrome.tabs.sendMessage(tab.id, { action: 'clearTranslations' }, () => {
      clearBtn.style.display = 'none';
      translatedCountEl.textContent = '0';
    });
  });

  // Settings button
  settingsBtn.addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });
});

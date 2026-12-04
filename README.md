# MangaLens — Webtoon Translator 📖

A Chrome extension that OCRs webtoon/manhua panels **locally in your browser** and translates the extracted text in-place on webtoons.com. Panels never leave your machine — only extracted text lines are sent to whichever translator you pick (or none at all, with the built-in on-device translator).

> ⚠️ **Beta** — Early release, expect rough edges. Will be updated frequently.

## Translation providers

Pick any of them in Settings; any model id can be typed in, so new models work the day they ship.

| Provider | Cost | Notes |
| --- | --- | --- |
| **Browser built-in** (default) | **Free** | Chrome 138+'s on-device Translator API. No key, no network. First use downloads a language pack. |
| **Gemini Flash-Lite** | Free tier | Google AI Studio key, generous free tier. |
| **DeepSeek** | ~**$0.001/chapter** | Thinking mode disabled, panels batched, repeated SFX deduped, byte-identical prompt reuses DeepSeek's prompt cache (30x cheaper input). |
| **Moonshot Kimi** | Pay-as-you-go | OpenAI-compatible, 256K context, strong on literary nuance. |
| **OpenAI** | Paid | `gpt-4.1-mini` is a good value pick. |
| **Anthropic Claude** | Paid | Calls go straight from the extension (browser-access header included). |
| **OpenRouter** | Varies | One key for hundreds of models, including free ones. |
| **Groq / Cerebras** | Paid | Fastest option; great for impatient rereading. |
| **Mistral / xAI / Together** | Paid | OpenAI-compatible, drop in any model id. |
| **Ollama** | **Free** | Fully local. `qwen2.5:7b` handles CJK well. |
| **LM Studio** | **Free** | Fully local, uses whatever model is loaded. |
| **VibeProxy** | Depends on proxy | Local endpoint `http://localhost:8317/v1/`; default model `gpt-6-luna`. |
| **Custom endpoint** | — | Any OpenAI-compatible URL; asks for host permission on save. |

### Fallback chain

If the selected provider errors (bad key, rate limit, dead local server), the
next **enabled** provider in the list is tried with the same batch. Configure
which providers qualify under *Settings → Fallback chain*. Local endpoints are
opt-in — a stopped localhost never adds latency to a batch you didn't ask it to
handle.

## Cost & speed engineering

- **Batching** — one API call per ~8 panels (adjustable 4–16), not one per panel
- **Dedupe** — repeated lines (SFX like 콰앙!) are translated once per run
- **Persistent cache** — translations stored per language pair in `chrome.storage.local`; rereading a chapter costs $0. Buckets are pruned to a bounded size so storage never balloons
- **Prompt cache** — the system prompt is byte-identical across requests so DeepSeek/OpenAI/Anthropic automatic caching applies
- **No thinking mode** — extended reasoning is wasted on dialogue lines, so it's switched off
- **Pipelined OCR** — the next panel batch is OCR'd while the current one is being translated, so local CPU work hides behind network latency
- **Bounded retries** — 429/5xx get one backoff retry; everything has a timeout so a hung request can't wedge a run

## Features

- In-browser OCR via Tesseract.js with canvas preprocessing (2x upscale, grayscale, contrast stretch, auto-invert for dark bubbles)
- 16 translation providers, free on-device default, automatic fallback
- Supports Chinese, Korean, Japanese, and English OCR data
- Translation style presets + a glossary field for character names and recurring terms
- Multiple overlay styles (speech bubble, pill badge, solid box)
- Non-destructive — clear translations anytime

## Quick Start

1. Open Chrome (138+) → `chrome://extensions/` → Enable **Developer mode** → **Load unpacked** → select this folder
2. Click the extension icon → **Translate This Chapter** — works immediately with the free built-in translator
3. Open **Settings** to pick a provider, paste a key, and hit **Test Connection**
4. Clear the translation cache in Settings if you want previously translated lines regenerated with a new model

> Note: Tesseract OCR is bundled locally, but stylized comic text can be imperfect. Panels with clean, high-resolution text will translate best.

## Adding a provider

Everything provider-specific lives in **`providers.js`**. Add one object and it
shows up in Settings, the fallback list, and the popup with no other changes:

```js
{
  id: 'my-provider',          // stable storage key
  label: 'My Provider',
  tag: 'FREE TIER',
  kind: 'openai',             // 'openai' | 'gemini' | 'anthropic' | 'builtin'
  baseUrl: 'https://api.example.com/v1',
  needsKey: true,
  keyUrl: 'https://example.com/keys',
  defaultModel: 'my-model',
  models: ['my-model', 'my-model-pro'],
}
```

Hosted endpoints also need a line in `manifest.json` → `host_permissions`;
endpoints the user types in (the *Custom endpoint* provider) are granted at
runtime from the optional host permissions.

Wire formats live in **`lib/core.js`** (prompt, request bodies, response
parsing), and the dispatch/cache/fallback logic lives in **`background.js`**.
OpenAI-compatible services never touch `background.js` at all.

## Tests

```bash
npm test
```

45 assertions covering the provider registry, fallback eligibility, endpoint
resolution, prompt stability, response parsing, cache keys/pruning, settings
migration, and a sandboxed run of the real background worker against a fake
`fetch` (dispatch, fallback, retries, headers, cache write-back).

## Project layout

```
providers.js     provider registry (the only file to edit to add one)
lib/core.js      prompt + wire formats + parsing + cache helpers (pure)
background.js    dispatch, fallback, cache, offscreen lifecycle
offscreen.js     Tesseract OCR + Chrome built-in Translator
content.js       page pipeline: OCR → translate → overlay
popup.*          status + one-click translate
settings.*       registry-driven settings UI
tests/           node --test suites
```

## Privacy

- OCR runs 100% locally (Tesseract WASM in an extension offscreen document)
- With the built-in provider, **nothing ever leaves your device**
- With a hosted provider, only extracted text lines are sent — never panel images
- API keys live in `chrome.storage.local` and are only used from extension contexts

## Roadmap

- PaddleOCR via onnxruntime-web for heavily stylized lettering (~15MB local model)
- Vertical tiling for very tall panels (OCR each strip at full 2x resolution)
- Off-peak scheduling toggle for DeepSeek (half-price windows)
- Per-chapter glossary auto-extraction

## Tech

- Chrome Extension (MV3)
- [Tesseract.js](https://github.com/naptha/tesseract.js) for local OCR
- [Chrome Translator API](https://developer.chrome.com/docs/ai/translator-api) plus OpenAI-, Gemini- and Anthropic-compatible HTTP APIs
- Supports `webtoons.com` viewer pages

## License

MIT

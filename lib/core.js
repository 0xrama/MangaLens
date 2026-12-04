/* ══════════════════════════════════════════════════════════════════
   MangaLens core — pure, side-effect-free logic shared by the service
   worker, the offscreen document and the Node test suite.

   Nothing here touches chrome.* or the network, so it can be required
   directly by tests/core.test.js (run: `npm test`).
   ══════════════════════════════════════════════════════════════════ */
(function (root, factory) {
  const api = factory();
  root.MLCore = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  'use strict';

  const LANG_NAMES = {
    en: 'English', zh: 'Chinese', ko: 'Korean', ja: 'Japanese',
    es: 'Spanish', fr: 'French', de: 'German', pt: 'Portuguese',
    it: 'Italian', ru: 'Russian', ar: 'Arabic', hi: 'Hindi',
    id: 'Indonesian', th: 'Thai', vi: 'Vietnamese', tr: 'Turkish',
    pl: 'Polish', nl: 'Dutch',
  };

  function langDisplayName(code) {
    return LANG_NAMES[code] || code || 'the target language';
  }

  // Scripts used by the source comics. Used to tell a real translation
  // apart from a provider echoing its input back.
  const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\u3130-\u318f]/;
  const SCRIPT_OF = {
    zh: /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/,
    ja: /[\u3040-\u30ff\u4e00-\u9fff]/,
    ko: /[\uac00-\ud7af\u3130-\u318f]/,
  };

  // An identity "translation" is only suspicious when the text is written in
  // a source script AND the target language does not use that script. Without
  // the target check, zh→zh or ja→ja would flag every correct result.
  function isUntranslated(text, translation, sourceLang, targetLang) {
    if (translation !== text || !CJK.test(String(text || ''))) return false;
    if (sourceLang && sourceLang !== 'auto' && sourceLang === targetLang) return false;
    const targetScript = SCRIPT_OF[targetLang];
    return !(targetScript && targetScript.test(text));
  }

  // ── Prompt ───────────────────────────────────────────────────────
  // Kept byte-identical for a given settings tuple so provider-side prompt
  // caching (DeepSeek, OpenAI, Anthropic) can hit.
  const STYLE_LINES = {
    natural: 'Translate naturally — casual, idiomatic dialogue that fits the scene.',
    literal: 'Stay close to the literal meaning. Do not embellish, merge or cut lines.',
    casual: 'Use modern casual slang, the way a good scanlation group would.',
    formal: 'Use polished, formal register suitable for narration and period pieces.',
  };

  function buildSystemPrompt(opts) {
    const { sourceLang = 'auto', targetLang = 'en', style = 'natural', instructions = '' } = opts || {};

    const sourceHint = sourceLang === 'auto'
      ? 'The text is OCR-extracted from a comic; detect whether it is Chinese, Korean or Japanese yourself.'
      : `The source language is ${langDisplayName(sourceLang)}.`;
    const target = langDisplayName(targetLang);

    let prompt = `You are an expert manga/webtoon translator. You receive OCR-extracted text lines from a webtoon panel as JSON: {"items":[{"id":"0","text":"..."}]}.
${sourceHint}
Translate each line to ${target}.

RULES:
- ${STYLE_LINES[style] || STYLE_LINES.natural}
- Preserve tone: anger, excitement, shyness, panic, etc.
- Keep it short — it must fit inside a speech bubble
- For sound effects (SFX), use ${target} onomatopoeia
- If a line is already ${target} or is untranslatable OCR noise, return it unchanged
- Never merge, split or reorder lines; every input id must appear exactly once
- Reply with ONLY a JSON object, no markdown: {"translations":[{"id":"0","translation":"..."}]}`;

    const notes = String(instructions || '').trim();
    if (notes) {
      // Cap it: a novel-length instruction block would eat the prompt cache
      // benefit and the model's attention for zero gain.
      prompt += `\n\nGLOSSARY / STYLE NOTES (follow these):\n${notes.slice(0, 1200)}`;
    }
    return prompt;
  }

  // ── Request building ─────────────────────────────────────────────
  function buildUserPayload(texts) {
    return JSON.stringify({ items: texts.map((text, i) => ({ id: String(i), text })) });
  }

  // ~96 tokens covers a typical translated line; scales with batch size.
  function estimateMaxTokens(count) {
    return Math.min(8192, Math.max(256, count * 96 + 256));
  }

  function buildOpenAIBody(opts) {
    const { model, system, texts, jsonMode = true, extraBody = {}, temperature = 0.2 } = opts;
    const body = {
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: buildUserPayload(texts) },
      ],
      max_tokens: estimateMaxTokens(texts.length),
      temperature,
      ...extraBody,
    };
    if (jsonMode) body.response_format = { type: 'json_object' };
    return body;
  }

  function buildGeminiBody(opts) {
    const { system, texts, jsonMode = true, temperature = 0.2 } = opts;
    return {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: buildUserPayload(texts) }] }],
      generationConfig: {
        ...(jsonMode ? { responseMimeType: 'application/json' } : {}),
        temperature,
        maxOutputTokens: estimateMaxTokens(texts.length),
      },
    };
  }

  function buildAnthropicBody(opts) {
    const { model, system, texts, temperature = 0.2 } = opts;
    return {
      model,
      max_tokens: estimateMaxTokens(texts.length),
      temperature,
      system,
      messages: [{ role: 'user', content: buildUserPayload(texts) }],
    };
  }

  // ── Response parsing ─────────────────────────────────────────────
  // Handles the documented shape plus the two things models actually do:
  // wrap it in a markdown fence, or add a sentence around the JSON.
  const TEXT_FIELDS = ['translation', 'text', 'english', 'translated'];

  function parseTranslationJson(content, texts) {
    let parsed = null;
    if (typeof content === 'string') {
      const body = content.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
      const candidates = [body];
      // Tolerate a stray sentence before the JSON object.
      const brace = body.indexOf('{');
      const bracket = body.indexOf('[');
      const start = brace === -1 ? bracket : (bracket === -1 ? brace : Math.min(brace, bracket));
      if (start > 0) candidates.push(body.slice(start));

      for (const candidate of candidates) {
        try {
          parsed = JSON.parse(candidate);
          break;
        } catch { /* try the next candidate */ }
      }
    }

    const list = Array.isArray(parsed)
      ? parsed
      : (parsed && (parsed.translations || parsed.items || parsed.results)) || [];

    const byId = new Map();
    const sequential = [];
    list.forEach((item, index) => {
      let text = null;
      if (typeof item === 'string') {
        text = item;
      } else if (item && typeof item === 'object') {
        for (const field of TEXT_FIELDS) {
          if (typeof item[field] === 'string') { text = item[field]; break; }
        }
      }
      if (item && item.id !== undefined && item.id !== null) byId.set(String(item.id), text);
      sequential[index] = text;
    });

    const map = {};
    let missing = 0;
    texts.forEach((text, index) => {
      let out = byId.get(String(index));
      if (out == null) out = sequential[index];
      if (out == null || String(out).trim() === '') {
        missing++;
        map[text] = text;
      } else {
        map[text] = String(out).trim();
      }
    });
    return { map, missing };
  }

  function contentToText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map(part => (typeof part === 'string' ? part : (part && part.text) || '')).join('');
    }
    return '';
  }

  function extractOpenAIText(data) {
    return contentToText(data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content);
  }

  function extractGeminiText(data) {
    const candidate = data && data.candidates && data.candidates[0];
    if (!candidate) return '';
    return (candidate.content?.parts || [])
      .filter(part => part && !part.thought)
      .map(part => contentToText(part.text))
      .join('');
  }

  function extractAnthropicText(data) {
    return (data && Array.isArray(data.content) ? data.content : [])
      .filter(block => block && block.type !== 'thinking')
      .map(block => contentToText(block.text))
      .join('');
  }

  // ── Cache keys ───────────────────────────────────────────────────
  // One base prefix for every generation, so clearing wipes old buckets too.
  const CACHE_PREFIX = 'ml-tl-cache';

  function cacheKeyFor(sourceLang, targetLang, style) {
    const variant = style && style !== 'natural' ? `#${style}` : '';
    return `${CACHE_PREFIX}3:${sourceLang}>${targetLang}${variant}`;
  }

  // Object key order is insertion order for non-numeric keys, so the oldest
  // entries are simply the first ones. Bounded cache = bounded storage.
  function pruneBucket(bucket, maxEntries) {
    const keys = Object.keys(bucket);
    const max = maxEntries || 6000;
    if (keys.length <= max) return 0;
    for (let i = 0; i < keys.length - max; i++) delete bucket[keys[i]];
    return keys.length - max;
  }

  return {
    isUntranslated,
    buildSystemPrompt,
    buildOpenAIBody,
    buildGeminiBody,
    buildAnthropicBody,
    extractOpenAIText,
    extractGeminiText,
    extractAnthropicText,
    parseTranslationJson,
    CACHE_PREFIX,
    cacheKeyFor,
    pruneBucket,
  };
});

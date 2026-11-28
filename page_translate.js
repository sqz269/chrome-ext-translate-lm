// Pure helpers for Track A full-page web text translation:
// language/script filtering, batching, JSON schema, and response parsing.
// Runs in content.js, background.js (via importScripts), and Node tests.
'use strict';

// Use globalThis assignment (not top-level const) so retro-injection on extension reload is idempotent.
globalThis.PageTranslate = (() => {
  const PAGE_BATCH_SCHEMA = {
    type: 'json_schema',
    json_schema: {
      name: 'page_translations',
      strict: true,
      schema: {
        type: 'object',
        properties: {
          translations: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'integer' },
                text: { type: 'string' }
              },
              required: ['id', 'text'],
              additionalProperties: false
            }
          }
        },
        required: ['translations'],
        additionalProperties: false
      }
    }
  };

  const NON_LATIN_SCRIPT = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Thai}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Devanagari}]/u;
  const URL_OR_HANDLE = /^(?:https?:\/\/\S+|www\.\S+|\S+@\S+\.\S+|[@#][\w.-]+)$/i;
  const NON_ASCII = /[^\t\n\r -~]/;

  function normalizeText(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
  }

  // Detect whether a page's main body is predominantly non-Latin (e.g. Japanese, Chinese, Korean, Cyrillic)
  // so short ASCII UI chrome ("Like", "Share", "Home") can be skipped when translating into English.
  function isPredominantlyNonLatin(texts, docLang = '') {
    if (/^(ja|zh|ko|ru|uk|ar|he|th|hi|el|bg|sr)\b/i.test(String(docLang || '').trim())) return true;
    const sample = texts.slice(0, 60).map(normalizeText).filter((s) => s.length >= 2);
    if (!sample.length) return false;
    const nonLatin = sample.filter((s) => NON_LATIN_SCRIPT.test(s)).length;
    return nonLatin / sample.length >= 0.3;
  }

  function needsTranslation(raw, { targetLang = 'English', nonLatinPage = false } = {}) {
    const s = normalizeText(raw);
    if (!s) return false;
    // Skip pure numbers, punctuation, symbols, emojis with no letters.
    if (!/\p{L}/u.test(s)) return false;
    if (URL_OR_HANDLE.test(s)) return false;
    const asciiOnly = !NON_ASCII.test(s);
    if (asciiOnly && s.length <= 2) return false;
    const targetEnglish = /^en(glish)?$/i.test(String(targetLang || '').trim());
    // On a Japanese/CJK/Cyrillic page translating into English, skip short ASCII UI chrome
    // while still translating long English passages if needed (or non-ASCII text of any length).
    if (targetEnglish && nonLatinPage && asciiOnly && s.length < 40) return false;
    return true;
  }

  function batchBlocks(items, { maxItems = 12, maxChars = 2200 } = {}) {
    const batches = [];
    let cur = [];
    let chars = 0;
    for (const item of items) {
      const len = String(item.text || '').length;
      if (cur.length && (cur.length >= maxItems || chars + len > maxChars)) {
        batches.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(item);
      chars += len;
    }
    if (cur.length) batches.push(cur);
    return batches;
  }

  function extractJsonObject(raw) {
    const text = String(raw || '').trim();
    try {
      return JSON.parse(text);
    } catch {
      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      if (start !== -1 && end > start) {
        return JSON.parse(text.slice(start, end + 1));
      }
      throw new Error('Page translation returned invalid JSON.');
    }
  }

  // Returns { map: Map<id, string>, missing: number[] }. Allows partial recovery if a model
  // drops one entry out of a batch rather than discarding all translations in that batch.
  function parseBatchTranslations(raw, expectedIds) {
    const parsed = extractJsonObject(raw);
    const list = Array.isArray(parsed?.translations) ? parsed.translations : null;
    if (!list) throw new Error('Page translation response missing translations array.');
    const expected = new Set(expectedIds);
    const map = new Map();
    for (const entry of list) {
      if (!entry || !Number.isInteger(entry.id) || !expected.has(entry.id)) continue;
      if (typeof entry.text !== 'string') continue;
      const cleaned = entry.text.trim();
      if (cleaned) map.set(entry.id, cleaned);
    }
    const missing = expectedIds.filter((id) => !map.has(id));
    if (!map.size && expectedIds.length) {
      throw new Error('Page translation returned no usable entries.');
    }
    return { map, missing };
  }

  return {
    PAGE_BATCH_SCHEMA,
    normalizeText,
    isPredominantlyNonLatin,
    needsTranslation,
    batchBlocks,
    parseBatchTranslations
  };
})();

if (typeof module !== 'undefined') module.exports = globalThis.PageTranslate;

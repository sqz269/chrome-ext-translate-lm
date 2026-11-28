// Full-page web text translation helper tests: node --test tests/page_translate.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const PT = require('../page_translate.js');

test('isPredominantlyNonLatin detects CJK/Cyrillic pages by lang attribute or content share', () => {
  assert.equal(PT.isPredominantlyNonLatin(['Hello', 'World'], 'ja-JP'), true);
  assert.equal(PT.isPredominantlyNonLatin(['こんにちは', '世界', 'Reply', 'Share'], ''), true);
  assert.equal(PT.isPredominantlyNonLatin(['Bonjour le monde', 'Article sur le web', 'Lire plus'], 'fr'), false);
});

test('needsTranslation skips noise and short ASCII chrome on Japanese pages while keeping French/Japanese text', () => {
  assert.equal(PT.needsTranslation('   '), false);
  assert.equal(PT.needsTranslation('12345'), false);
  assert.equal(PT.needsTranslation('https://example.com/page'), false);
  assert.equal(PT.needsTranslation('@username'), false);
  assert.equal(PT.needsTranslation('OK'), false);

  // On a Japanese page translating into English, short ASCII UI buttons are skipped, Japanese text is kept.
  assert.equal(PT.needsTranslation('Share', { targetLang: 'English', nonLatinPage: true }), false);
  assert.equal(PT.needsTranslation('次', { targetLang: 'English', nonLatinPage: true }), true);
  assert.equal(PT.needsTranslation('こんにちは世界', { targetLang: 'English', nonLatinPage: true }), true);

  // On a Latin-script page (e.g. French), ASCII text IS translated.
  assert.equal(PT.needsTranslation('Bonjour le monde', { targetLang: 'English', nonLatinPage: false }), true);
});

test('batchBlocks respects maxItems and maxChars without dropping oversized single blocks', () => {
  const items = [
    { id: 1, text: 'a'.repeat(100) },
    { id: 2, text: 'b'.repeat(100) },
    { id: 3, text: 'c'.repeat(100) },
    { id: 4, text: 'd'.repeat(500) },
    { id: 5, text: 'e'.repeat(50) }
  ];
  const batches = PT.batchBlocks(items, { maxItems: 2, maxChars: 250 });
  assert.deepEqual(batches.map((b) => b.map((x) => x.id)), [[1, 2], [3], [4], [5]]);
});

test('parseBatchTranslations extracts fenced/plain JSON and supports partial recovery', () => {
  const raw = '```json\n{"translations":[{"id":2,"text":"World"},{"id":1,"text":"Hello"},{"id":99,"text":"Ignored"}]}\n```';
  const { map, missing } = PT.parseBatchTranslations(raw, [1, 2, 3]);
  assert.equal(map.get(1), 'Hello');
  assert.equal(map.get(2), 'World');
  assert.equal(map.has(99), false);
  assert.deepEqual(missing, [3]);

  assert.throws(() => PT.parseBatchTranslations('not json', [1]), /invalid JSON/);
  assert.throws(() => PT.parseBatchTranslations('{"translations":[]}', [1]), /no usable entries/);
});

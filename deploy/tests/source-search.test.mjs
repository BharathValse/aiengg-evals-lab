import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { createSourceSearch } from '../mcp-servers/source-search.mjs';

const cards = JSON.parse(fs.readFileSync(new URL('../../samples/sanitized-source-cards.json', import.meta.url), 'utf8'));
const search = createSourceSearch(cards);

test('retrieval does not pad RAG results with passages matching only retrieval', () => {
  assert.deepEqual(search('retrieval augmented generation RAG definition workflow', 5).map(c => c.id), ['S01']);
});

test('DNS retrieval excludes semantic search despite the shared word query', () => {
  assert.deepEqual(search('DNS resolution recursive resolver root servers query delegation', 5).map(c => c.id), ['S10']);
});

test('generic words and unmatched topics produce no fabricated evidence', () => {
  assert.deepEqual(search('what is this and how does it work'), []);
  assert.deepEqual(search('photosynthesis chlorophyll sunlight'), []);
});

test('related evidence remains available for a multi-topic question and k remains an upper bound', () => {
  const hits = search('Apache Flink message queue stream processing', 5).map(c => c.id);
  assert.ok(hits.includes('S12'));
  assert.ok(hits.includes('S13'));
  assert.ok(!hits.includes('S15'));
  assert.equal(search('Apache Flink message queue stream processing', 1).length, 1);
});

test('search works with new source cards and treats plural words consistently', () => {
  const lookup = createSourceSearch([
    { id: 'a', title: 'Solar batteries', text: 'Batteries store energy from solar panels.' },
    { id: 'b', title: 'Energy markets', text: 'Markets trade energy contracts.' },
    { id: 'c', title: 'Ocean currents', text: 'Ocean currents transport water.' },
  ]);
  assert.deepEqual(lookup('solar battery panels', 3).map(c => c.id), ['a']);
  assert.deepEqual(createSourceSearch([])('solar battery'), []);
});

test('topic search terms let everyday wording find the card that covers it', () => {
  assert.ok(search('if everything is in the cache why keep a database').map(c => c.id).includes('S07'));
  assert.ok(search('vector compression with product quantization').map(c => c.id).includes('S04'));
});

test('word forms meet: compression, compresses and compress match each other', () => {
  const lookup = createSourceSearch([{ id: 'z', title: 'Zip', text: 'Zip compresses files.' }], {});
  assert.deepEqual(lookup('file compression').map(c => c.id), ['z']);
});

test('search terms are only searched, never returned as evidence', () => {
  for (const card of search('redis durability database', 5)) assert.equal(JSON.stringify(card), JSON.stringify(cards.find(c => c.id === card.id)));
});

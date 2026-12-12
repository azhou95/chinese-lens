/**
 * Data + segmentation tests. Run with: node tests/dict.test.mjs
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { toToneMarks, bucketFor } from '../tools/build-dict.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DICT_DIR = join(ROOT, 'data', 'dict');

// Load the browser-style classic script into a VM context.
const context = { console };
vm.createContext(context);
vm.runInContext(readFileSync(join(ROOT, 'src/shared/dict-core.js'), 'utf8'), context);
const DICT = context.ZH_READER.DICT;

const keysText = readFileSync(join(DICT_DIR, 'keys.txt'), 'utf8');
const keys = keysText.split('\n');
const keySet = new Set(keys);
const meta = JSON.parse(readFileSync(join(DICT_DIR, 'index.json'), 'utf8'));

console.log('Basic data checks…');
assert.equal(keys.length, meta.keys, 'key count matches index.json');
assert.equal(meta.buckets, 256);
assert.equal(keySet.size, keys.length, 'no duplicate keys');
assert.equal(bucketFor('你好'), DICT.bucketFor('你好'), 'bucketFor matches build script');
assert.ok(keys.every((k) => k.length <= meta.maxKeyLength), 'all hover keys within max length');

console.log('Tone marks…');
const toneCases = {
  'ni3 hao3': 'nǐ hǎo',
  'Zhong1 guo2': 'Zhōng guó',
  'lu:4 se4': 'lǜ sè',
  'lv4 se4': 'lǜ sè',
  'nu:3 er2': 'nǚ ér',
  'er4 shi2': 'èr shí',
  'ma5': 'ma',
  'Xi1 an1': 'Xī ān',
};
for (const [input, expected] of Object.entries(toneCases)) {
  assert.equal(toToneMarks(input), expected, `${input} → ${expected}`);
}

console.log('Every headword exists in its shard…');
const shards = readdirSync(DICT_DIR)
  .filter((f) => f.startsWith('shard-'))
  .map((f) => JSON.parse(readFileSync(join(DICT_DIR, f), 'utf8')));
assert.equal(shards.length, meta.buckets);
let checked = 0;
for (const shard of shards) {
  for (const word of Object.keys(shard)) {
    assert.ok(Array.isArray(shard[word]) && shard[word].length, `entries for ${word}`);
    assert.equal(DICT.bucketFor(word), shards.indexOf(shard), `shard bucket for ${word}`);
    assert.ok(keySet.has(word) || word.length > meta.maxKeyLength, `key present: ${word}`);
    checked++;
  }
}
assert.equal(checked, meta.headwords, 'all headwords found across shards');

console.log('Longest-match segmentation…');
const has = (w) => keySet.has(w);
const cases = [
  ['我喜欢学习中文', 0, '我'],
  ['我喜欢学习中文', 1, '喜欢'],
  ['我喜欢学习中文', 2, '喜欢'],
  ['我喜欢学习中文', 4, '学习'],
  ['我喜欢学习中文', 6, '中文'],
  ['你好世界', 0, '你好'],
  ['你好世界', 1, '你好'],
  ['我们明天去医院', 3, '明天'],
  ['我们明天去医院', 5, '医院'],
];
for (const [text, index, expected] of cases) {
  const hit = DICT.findWordAt(text, index, has);
  assert.ok(hit, `hit for ${text}@${index}`);
  assert.equal(hit.word, expected, `${text}@${index} → ${expected} (got ${hit.word})`);
  assert.ok(index >= hit.start && index < hit.start + hit.len, 'match covers hovered index');
}

// If a longer phrase covers the index, it should win.
for (const longWord of ['中华人民共和国', '中国共产党', '北京大学']) {
  if (!has(longWord)) continue;
  const hit = DICT.findWordAt(longWord, 1, has);
  assert.equal(hit.word, longWord, `${longWord} should win as longest match`);
}

console.log('Selection lookup…');
assert.equal(DICT.lookupSelection('你好，世界', has).word, '你好');
assert.equal(DICT.lookupSelection('  学习  ', has).word, '学习');
assert.equal(DICT.lookupSelection('!!!', has), null);

console.log('Pinyin tone classification…');
assert.equal(DICT.toneOfSyllable('nǐ'), 3);
assert.equal(DICT.toneOfSyllable('hǎo'), 3);
assert.equal(DICT.toneOfSyllable('zhōng'), 1);
assert.equal(DICT.toneOfSyllable('guó'), 2);
assert.equal(DICT.toneOfSyllable('shì'), 4);
assert.equal(DICT.toneOfSyllable('ma'), 5);

console.log(`\nAll tests passed — ${meta.headwords.toLocaleString()} headwords, ${meta.keys.toLocaleString()} hover keys.`);

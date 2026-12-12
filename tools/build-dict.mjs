#!/usr/bin/env node
/**
 * Build the bundled CC-CEDICT dictionary used for hover lookups.
 *
 * Input : data/cedict_ts.u8.gz  (downloaded from MDBG / CC-CEDICT)
 * Output: data/dict/keys.txt     (newline separated simplified headwords)
 *         data/dict/index.json   (metadata: buckets, maxLen, counts, attribution)
 *         data/dict/shard-XXX.json (definitions, sharded by a stable hash)
 *
 * The sharding keeps the initial payload tiny: a page only fetches the
 * ~100 KB shard that contains the word the reader is hovering.
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const IN = join(ROOT, 'data', 'cedict_ts.u8.gz');
const OUT = join(ROOT, 'data', 'dict');
const BUCKETS = 256;
const MAX_KEY_LEN = 12; // longest phrase considered during hover segmentation
const MAX_SENSES = 8;

const TONE_MARKS = {
  a: ['ā', 'á', 'ǎ', 'à'],
  e: ['ē', 'é', 'ě', 'è'],
  i: ['ī', 'í', 'ǐ', 'ì'],
  o: ['ō', 'ó', 'ǒ', 'ò'],
  u: ['ū', 'ú', 'ǔ', 'ù'],
  ü: ['ǖ', 'ǘ', 'ǚ', 'ǜ'],
};

/** Convert numbered pinyin (ni3 hao3) to tone-marked pinyin (nǐ hǎo). */
export function toToneMarks(pinyin) {
  return pinyin
    .split(/(\s+)/)
    .map((token) => {
      if (/^\s*$/.test(token)) return token;
      return token
        .replace(/([A-Za-züÜ:]+)([0-5])(?![0-9])/g, (whole, rawBase, toneDigit) => {
          let base = rawBase
            .replace(/u:/g, 'ü')
            .replace(/U:/g, 'Ü')
            .replace(/lv/g, 'lü')
            .replace(/LV/g, 'LÜ')
            .replace(/nv/g, 'nü')
            .replace(/NV/g, 'NÜ');
          const tone = Number(toneDigit);
          if (tone === 0 || tone === 5) return base;
          const lower = base.toLowerCase();
          let idx = -1;
          if (lower.includes('a')) idx = lower.lastIndexOf('a');
          else if (lower.includes('e')) idx = lower.lastIndexOf('e');
          else if (lower.includes('ou')) idx = lower.lastIndexOf('u');
          else {
            for (let i = lower.length - 1; i >= 0; i--) {
              if ('iouü'.includes(lower[i])) { idx = i; break; }
            }
          }
          if (idx < 0) return base;
          const ch = base[idx];
          const marks = TONE_MARKS[ch.toLowerCase()];
          if (!marks) return base;
          const marked = marks[tone - 1];
          return base.slice(0, idx) + (ch === ch.toLowerCase() ? marked : marked.toUpperCase()) + base.slice(idx + 1);
        });
    })
    .join('');
}

/** FNV-1a over code points — must match src/shared/common.js. */
export function bucketFor(word) {
  let h = 2166136261;
  for (const ch of word) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % BUCKETS;
}

function parseCedict(text) {
  const words = new Map();
  let lines = 0;
  const seen = new Set();
  for (const rawLine of text.split('\n')) {
    lines++;
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(\S+)\s+(\S+)\s+\[([^\]]*)\]\s+\/(.*)\/$/);
    if (!m) continue;
    const [, traditional, simplified, numberedPinyin, rawDefs] = m;
    const defs = rawDefs.split('/').map((d) => d.trim()).filter(Boolean);
    if (!simplified || defs.length === 0) continue;
    const pinyin = toToneMarks(numberedPinyin.trim());
    const key = `${simplified}\u0000${pinyin}\u0000${defs.join('\u0001')}`;
    if (seen.has(key)) continue;
    seen.add(key);

    let list = words.get(simplified);
    if (!list) words.set(simplified, (list = []));
    if (list.length >= MAX_SENSES) continue;
    list.push([traditional, pinyin, defs]);
  }
  return { words, lines };
}

function main() {
  console.log('Reading', IN);
  const { words, lines } = parseCedict(gunzipSync(readFileSync(IN)).toString('utf8'));

  const shards = Array.from({ length: BUCKETS }, () => ({}));
  const keys = [];
  let totalSenses = 0;
  let maxLen = 0;

  for (const [word, entries] of words) {
    totalSenses += entries.length;
    if (word.length > maxLen) maxLen = word.length;
    if (word.length <= MAX_KEY_LEN) keys.push(word);
    shards[bucketFor(word)][word] = entries;
  }

  keys.sort();
  mkdirSync(OUT, { recursive: true });
  for (const f of ['keys.txt', 'index.json']) {
    try { rmSync(join(OUT, f)); } catch {}
  }

  writeFileSync(join(OUT, 'keys.txt'), keys.join('\n'), 'utf8');
  shards.forEach((shard, i) => {
    const name = `shard-${String(i).padStart(3, '0')}.json`;
    writeFileSync(join(OUT, name), JSON.stringify(shard), 'utf8');
  });

  const inputHash = createHash('sha256').update(readFileSync(IN)).digest('hex').slice(0, 16);
  const meta = {
    format: 1,
    source: 'CC-CEDICT',
    sourceUrl: 'https://www.mdbg.net/chinese/dictionary?page=cc-cedict',
    license: 'CC BY-SA 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
    attribution: 'Dictionary data from CC-CEDICT, published by MDBG (mdbg.net).',
    generatedAt: new Date().toISOString(),
    sourceHash: inputHash,
    lines,
    headwords: words.size,
    senses: totalSenses,
    keys: keys.length,
    maxKeyLength: MAX_KEY_LEN,
    longestHeadword: maxLen,
    buckets: BUCKETS,
  };
  writeFileSync(join(OUT, 'index.json'), JSON.stringify(meta, null, 2), 'utf8');

  console.log(`Parsed ${lines.toLocaleString()} lines`);
  console.log(`Headwords: ${words.size.toLocaleString()}  senses: ${totalSenses.toLocaleString()}`);
  console.log(`Hover keys (<= ${MAX_KEY_LEN} chars): ${keys.length.toLocaleString()}`);
  console.log(`Longest headword: ${maxLen} chars`);
  console.log(`Wrote ${BUCKETS} shards to ${OUT}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

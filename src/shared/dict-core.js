/**
 * Pure dictionary helpers: shard hashing, longest-match segmentation, and
 * pinyin tone detection. No chrome.* or DOM dependencies, so this file is
 * easy to unit test.
 */
(() => {
  const NS = (globalThis.ZH_READER = globalThis.ZH_READER || {});

  const BUCKETS = 256;
  const MAX_KEY_LEN = 12;

  /** FNV-1a over code points — must match tools/build-dict.mjs. */
  function bucketFor(word) {
    let h = 2166136261;
    for (const ch of word) {
      h ^= ch.codePointAt(0);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) % BUCKETS;
  }

  function isHanChar(ch) {
    if (!ch) return false;
    const cp = ch.codePointAt(0);
    return (
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0x20000 && cp <= 0x2fa1f)
    );
  }

  /**
   * Find the best dictionary match covering `index` in `text`.
   * Prefers the longest word; ties go to the earliest start (the natural
   * beginning of the phrase).
   */
  function findWordAt(text, index, has, maxLen = MAX_KEY_LEN) {
    if (typeof text !== 'string' || !text.length || typeof has !== 'function') return null;
    let i = Number(index);
    if (!Number.isFinite(i)) return null;
    i = Math.max(0, Math.min(Math.floor(i), text.length - 1));
    if (!isHanChar(text[i])) {
      if (i > 0 && isHanChar(text[i - 1])) i -= 1;
      else return null;
    }

    let best = null;
    const startMin = Math.max(0, i - maxLen + 1);
    for (let start = startMin; start <= i; start++) {
      if (!isHanChar(text[start])) continue;
      const need = i - start + 1;
      const limit = Math.min(maxLen, text.length - start);
      for (let len = limit; len >= need; len--) {
        const word = text.slice(start, start + len);
        if (has(word)) {
          if (!best || len > best.len || (len === best.len && start < best.start)) {
            best = { start, len, word };
          }
          break;
        }
      }
    }
    return best;
  }

  /** Longest match beginning exactly at `start`, or null. */
  function findWordStartingAt(text, start, has, maxLen = MAX_KEY_LEN) {
    if (typeof text !== 'string' || start < 0 || start >= text.length) return null;
    if (!isHanChar(text[start])) return null;
    const limit = Math.min(maxLen, text.length - start);
    for (let len = limit; len >= 1; len--) {
      const word = text.slice(start, start + len);
      if (has(word)) return { start, len, word };
    }
    return null;
  }

  /** Best lookup for a selected string. */
  function lookupSelection(text, has, maxLen = MAX_KEY_LEN) {
    if (!text) return null;
    const trimmed = String(text).trim();
    if (!trimmed) return null;
    if (isHanChar(trimmed[0])) {
      const hit = findWordStartingAt(trimmed, 0, has, maxLen);
      if (hit) return hit;
    }
    return findWordAt(trimmed, 0, has, maxLen);
  }

  const TONE_MARKS = [
    { tone: 1, re: /[āēīōūǖĀĒĪŌŪǕ]/ },
    { tone: 2, re: /[áéíóúǘÁÉÍÓÚǗ]/ },
    { tone: 3, re: /[ǎěǐǒǔǚǍĚǏǑǓǙ]/ },
    { tone: 4, re: /[àèìòùǜÀÈÌÒÙǛ]/ },
  ];

  function toneOfSyllable(syllable) {
    for (const { tone, re } of TONE_MARKS) {
      if (re.test(syllable)) return tone;
    }
    return 5; // neutral tone / unknown
  }

  /** Split tone-marked pinyin into display syllables with a tone number. */
  function pinyinSyllables(pinyin) {
    if (!pinyin) return [];
    return String(pinyin)
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((text) => ({ text, tone: toneOfSyllable(text) }));
  }

  NS.DICT = {
    BUCKETS,
    MAX_KEY_LEN,
    bucketFor,
    isHanChar,
    findWordAt,
    findWordStartingAt,
    lookupSelection,
    toneOfSyllable,
    pinyinSyllables,
  };
})();

/**
 * Shared helpers for Chinese Lens.
 *
 * This file is loaded as a content script *and* as a classic <script> in the
 * extension pages, so it must not use ES module syntax.
 */
(() => {
  const NS = (globalThis.ZH_READER = globalThis.ZH_READER || {});

  const DEFAULTS = {
    // Translation
    autoTranslate: false,
    autoSites: [],
    sourceLang: 'auto',
    targetLang: 'zh',
    engine: 'auto', // 'auto' | 'builtin' | 'mymemory' | 'custom'
    customEndpoint: '',
    translateDynamic: true,

    // Hover dictionary
    hoverEnabled: true,
    hoverDelay: 140,
    lookupMode: 'word', // 'word' | 'character'
    showTraditional: true,
    charBreakdown: true,
    toneColors: true,
  };

  const ENGINE_LABELS = {
    auto: 'Automatic',
    builtin: 'On-device (Chrome)',
    mymemory: 'MyMemory (cloud)',
    custom: 'Custom endpoint',
    passthrough: 'Already Chinese',
  };

  function clampInt(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  function normalizeSettings(raw) {
    const s = { ...DEFAULTS, ...(raw || {}) };
    const engines = ['auto', 'builtin', 'mymemory', 'custom'];
    return {
      ...DEFAULTS,
      ...s,
      autoTranslate: Boolean(s.autoTranslate),
      autoSites: Array.isArray(s.autoSites)
        ? [...new Set(s.autoSites.filter((h) => typeof h === 'string' && h.trim()).map((h) => h.trim().toLowerCase()))]
        : [],
      sourceLang: typeof s.sourceLang === 'string' && s.sourceLang ? s.sourceLang : 'auto',
      targetLang: 'zh',
      engine: engines.includes(s.engine) ? s.engine : 'auto',
      customEndpoint: typeof s.customEndpoint === 'string' ? s.customEndpoint.trim() : '',
      translateDynamic: s.translateDynamic !== false,
      hoverEnabled: s.hoverEnabled !== false,
      hoverDelay: clampInt(s.hoverDelay, 0, 1200, DEFAULTS.hoverDelay),
      lookupMode: s.lookupMode === 'character' ? 'character' : 'word',
      showTraditional: s.showTraditional !== false,
      charBreakdown: s.charBreakdown !== false,
      toneColors: s.toneColors !== false,
    };
  }

  NS.DEFAULTS = DEFAULTS;
  NS.ENGINE_LABELS = ENGINE_LABELS;
  NS.normalizeSettings = normalizeSettings;
  NS.settingsKey = 'settings';

  // ---------------------------------------------------------------------------
  // Storage
  // ---------------------------------------------------------------------------

  NS.loadSettings = async function loadSettings() {
    let stored = {};
    try {
      stored = (await chrome.storage.sync.get(NS.settingsKey))[NS.settingsKey] || {};
    } catch {
      try {
        stored = (await chrome.storage.local.get(NS.settingsKey))[NS.settingsKey] || {};
      } catch {
        stored = {};
      }
    }
    return normalizeSettings(stored);
  };

  NS.saveSettings = async function saveSettings(partial) {
    const current = await NS.loadSettings();
    const next = normalizeSettings({ ...current, ...(partial || {}) });
    try {
      await chrome.storage.sync.set({ [NS.settingsKey]: next });
    } catch {
      await chrome.storage.local.set({ [NS.settingsKey]: next });
    }
    return next;
  };

  NS.onSettingsChanged = function onSettingsChanged(callback) {
    const listener = (changes, area) => {
      if ((area === 'sync' || area === 'local') && changes[NS.settingsKey]) {
        callback(normalizeSettings(changes[NS.settingsKey].newValue || {}));
      }
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  };

  // ---------------------------------------------------------------------------
  // DOM / text helpers
  // ---------------------------------------------------------------------------

  NS.hostMatches = function hostMatches(hostname, list) {
    if (!hostname || !Array.isArray(list)) return false;
    const host = hostname.toLowerCase();
    return list.some((entry) => {
      const e = String(entry).toLowerCase().replace(/^\*\./, '');
      return host === e || host.endsWith('.' + e);
    });
  };

  NS.hostOf = function hostOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch {
      return '';
    }
  };

  NS.isHan = function isHan(ch) {
    if (!ch) return false;
    const cp = ch.codePointAt(0);
    return (
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0x20000 && cp <= 0x2fa1f)
    );
  };

  NS.hasHan = function hasHan(text) {
    if (!text) return false;
    for (const ch of text) if (NS.isHan(ch)) return true;
    return false;
  };

  NS.hanRatio = function hanRatio(text) {
    if (!text) return 0;
    let han = 0;
    let total = 0;
    for (const ch of text) {
      if (/\s/.test(ch)) continue;
      total++;
      if (NS.isHan(ch)) han++;
    }
    return total ? han / total : 0;
  };

  NS.debounce = function debounce(fn, wait) {
    let timer = null;
    const wrapped = (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), wait);
    };
    wrapped.cancel = () => clearTimeout(timer);
    return wrapped;
  };

  NS.formatCount = function formatCount(n) {
    const num = Number(n) || 0;
    return num.toLocaleString('en-US');
  };

  NS.escapeHtml = function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[c]);
  };

  NS.clamp = function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  };

  NS.mdbgWordUrl = function mdbgWordUrl(word) {
    return 'https://www.mdbg.net/chinese/dictionary?page=worddict&wdrst=0&wdqb=' + encodeURIComponent(word);
  };

  // ---------------------------------------------------------------------------
  // Saved words
  // ---------------------------------------------------------------------------

  NS.SAVED_LIMIT = 800;

  NS.getSavedWords = async function getSavedWords() {
    try {
      const result = await chrome.storage.local.get('savedWords');
      return Array.isArray(result.savedWords) ? result.savedWords : [];
    } catch {
      return [];
    }
  };

  NS.setSavedWords = async function setSavedWords(words) {
    const list = Array.isArray(words) ? words.slice(0, NS.SAVED_LIMIT) : [];
    await chrome.storage.local.set({ savedWords: list });
    return list;
  };

  NS.savedWordKey = (entry) => (typeof entry === 'string' ? entry : entry && entry.w);

  NS.toCsv = function toCsv(words) {
    const esc = (v) => {
      const s = String(v == null ? '' : v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const rows = [['Word', 'Traditional', 'Pinyin', 'Definitions', 'Saved at', 'Source']];
    for (const w of words || []) {
      rows.push([
        w.w,
        w.t || '',
        w.p || '',
        Array.isArray(w.d) ? w.d.join('; ') : (w.d || ''),
        w.ts ? new Date(w.ts).toISOString() : '',
        w.url || '',
      ]);
    }
    return rows.map((row) => row.map(esc).join(',')).join('\n');
  };

  // Source-language guessing for pages that don't declare one.
  NS.guessLanguage = function guessLanguage(doc) {
    const htmlLang = (doc && doc.documentElement && doc.documentElement.lang) || '';
    const metaLang =
      (doc && doc.querySelector('meta[http-equiv="content-language" i]')?.getAttribute('content')) || '';
    const declared = (htmlLang || metaLang).trim().toLowerCase();
    if (declared) {
      const base = declared.split(/[-_,]/)[0];
      if (base === 'zh') return declared.includes('hant') || base === 'zh-tw' ? 'zh-Hant' : 'zh';
      return base;
    }
    const sample = ((doc && doc.body && doc.body.innerText) || '').slice(0, 2000);
    if (!sample.trim()) return 'en';
    if (NS.hanRatio(sample) > 0.08) return 'zh';
    if (/[\u3040-\u30ff]/.test(sample)) return 'ja';
    if (/[\uac00-\ud7af]/.test(sample)) return 'ko';
    if (/[\u0400-\u04ff]/.test(sample)) return 'ru';
    if (/[\u0600-\u06ff]/.test(sample)) return 'ar';
    if (/[\u0900-\u097f]/.test(sample)) return 'hi';
    if (/[\u0e00-\u0e7f]/.test(sample)) return 'th';
    if (/[ăâđêôơư]/i.test(sample)) return 'vi';
    return 'en';
  };
})();

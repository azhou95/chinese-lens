/**
 * Offscreen document: hosts the translation engines.
 *
 * Chrome's built-in Translator API is not available in service workers (and
 * needs a document context), so the service worker forwards every translation
 * request here. Order of preference:
 *   1. Chrome's on-device Translator API  (private, free, no key)
 *   2. MyMemory public API                (free fallback, quota limited)
 *   3. A user-configured LibreTranslate-compatible endpoint
 */

const TRANSLATOR_SUPPORTED = new Set([
  'ar', 'bg', 'bn', 'cs', 'da', 'de', 'el', 'en', 'es', 'fi', 'fr', 'he', 'hi',
  'hr', 'hu', 'id', 'it', 'ja', 'kn', 'ko', 'lt', 'mr', 'nl', 'no', 'pl', 'pt',
  'ro', 'ru', 'sk', 'sl', 'sv', 'ta', 'te', 'th', 'tr', 'uk', 'vi', 'zh', 'zh-Hant',
]);

const LANG_ALIASES = {
  'zh-cn': 'zh',
  'zh-sg': 'zh',
  'zh-hans': 'zh',
  'zh-hans-cn': 'zh',
  'zh-tw': 'zh-Hant',
  'zh-hk': 'zh-Hant',
  'zh-mo': 'zh-Hant',
  'zh-hant': 'zh-Hant',
  'pt-br': 'pt',
  'en-us': 'en',
  'en-gb': 'en',
  'no-nb': 'no',
  'nb': 'no',
};

function normalizeLang(lang) {
  const value = String(lang || '').trim().replace(/_/g, '-');
  if (!value || value.toLowerCase() === 'auto') return 'en';
  const lower = value.toLowerCase();
  if (LANG_ALIASES[lower]) return LANG_ALIASES[lower];
  const base = lower.split('-')[0];
  if (base === 'zh') return lower.includes('hant') || lower.includes('tw') || lower.includes('hk') ? 'zh-Hant' : 'zh';
  return base;
}

function codedError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function humanError(errors) {
  if (!errors.length) return 'Translation failed.';
  const last = errors[errors.length - 1];
  if (last.code === 'QUOTA') return 'The free cloud translation quota has been reached. Set up on-device translation in Settings.';
  if (last.code === 'OFFLINE') return 'You appear to be offline, and on-device translation is not ready.';
  return last.message || 'Translation failed.';
}

// ---------------------------------------------------------------------------
// Built-in Translator API
// ---------------------------------------------------------------------------

const availabilityCache = new Map();
const builtinCache = new Map();

async function getAvailability(sourceLanguage, targetLanguage) {
  if (!('Translator' in self)) return 'unavailable';
  const key = sourceLanguage + '>' + targetLanguage;
  const cached = availabilityCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  let value;
  try {
    value = await Translator.availability({ sourceLanguage, targetLanguage });
  } catch {
    value = 'unavailable';
  }
  availabilityCache.set(key, {
    value,
    expires: Date.now() + (value === 'unavailable' ? 30000 : 60 * 60 * 1000),
  });
  return value;
}

async function getBuiltinTranslator(sourceLanguage, targetLanguage) {
  if (!TRANSLATOR_SUPPORTED.has(sourceLanguage) || !TRANSLATOR_SUPPORTED.has(targetLanguage)) {
    throw codedError('UNAVAILABLE', `On-device translation does not support ${sourceLanguage} → ${targetLanguage}.`);
  }
  const availability = await getAvailability(sourceLanguage, targetLanguage);
  if (availability === 'unavailable') {
    throw codedError('UNAVAILABLE', `On-device translation is unavailable for ${sourceLanguage} → ${targetLanguage}.`);
  }

  const key = sourceLanguage + '>' + targetLanguage;
  const existing = builtinCache.get(key);
  if (existing) return existing;

  const promise = (async () => {
    try {
      return await Translator.create({ sourceLanguage, targetLanguage });
    } catch (error) {
      if (error && error.name === 'NotAllowedError') {
        throw codedError(
          'NEEDS_SETUP',
          'The on-device language pack needs to be downloaded from Settings (one click, then it works offline).'
        );
      }
      if (error && error.name === 'NotSupportedError') {
        throw codedError('UNAVAILABLE', 'On-device translation is not supported on this device.');
      }
      throw codedError((error && error.name) || 'BUILTIN_ERROR', (error && error.message) || 'On-device translation failed.');
    }
  })();

  builtinCache.set(key, promise);
  try {
    return await promise;
  } catch (error) {
    builtinCache.delete(key);
    throw error;
  }
}

function findSplitPoint(text, target) {
  const radius = Math.max(20, Math.floor(target * 0.35));
  for (const sep of ['\n', '. ', '! ', '? ', '; ', '。', '！', '？', '；', '，', '、', ' ']) {
    let idx = text.lastIndexOf(sep, target);
    if (idx > target - radius) return idx + sep.length;
    idx = text.indexOf(sep, target);
    if (idx !== -1 && idx < target + radius) return idx + sep.length;
  }
  return target;
}

async function translateWithQuota(translator, text, depth = 0) {
  try {
    return await translator.translate(text);
  } catch (error) {
    const quotaError = error && (error.name === 'QuotaExceededError' || /quota|too (long|large)/i.test(String(error.message)));
    if (quotaError && depth < 4 && text.length > 40) {
      const mid = findSplitPoint(text, Math.floor(text.length / 2));
      const first = text.slice(0, mid);
      const second = text.slice(mid);
      return (await translateWithQuota(translator, first, depth + 1)) +
        (await translateWithQuota(translator, second, depth + 1));
    }
    throw error;
  }
}

async function translateBuiltin(texts, sourceLanguage, targetLanguage) {
  const translator = await getBuiltinTranslator(sourceLanguage, targetLanguage);
  const out = [];
  for (const text of texts) {
    out.push(await translateWithQuota(translator, text));
  }
  return out;
}

// ---------------------------------------------------------------------------
// MyMemory fallback
// ---------------------------------------------------------------------------

function myMemoryCode(lang, isTarget) {
  if (lang === 'zh-Hant') return 'zh-TW';
  if (lang === 'zh') return 'zh-CN';
  return lang;
}

function splitForLimit(text, limit) {
  if (text.length <= limit) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = -1;
    let idx = rest.lastIndexOf('\n', limit);
    if (idx > limit * 0.3) {
      cut = idx + 1;
    } else {
      for (const sep of ['. ', '! ', '? ', '; ', '。', '！', '？', '；', '，', '、', '.', ' ']) {
        idx = rest.lastIndexOf(sep, limit);
        if (idx > limit * 0.45) {
          cut = idx + sep.length;
          break;
        }
      }
    }
    if (cut <= 0) cut = limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) parts.push(rest);
  return parts;
}

function decodeEntities(text) {
  try {
    return new DOMParser().parseFromString(String(text), 'text/html').documentElement.textContent || '';
  } catch {
    return String(text);
  }
}

async function fetchWithTimeout(url, options = {}, ms = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function translateMyMemory(texts, sourceLanguage, targetLanguage) {
  const source = myMemoryCode(sourceLanguage, false);
  const target = myMemoryCode(targetLanguage, true);
  const out = [];
  for (const text of texts) {
    const parts = splitForLimit(text, 450);
    let result = '';
    for (const part of parts) {
      if (!part.trim()) {
        result += part;
        continue;
      }
      const url =
        'https://api.mymemory.translated.net/get?q=' +
        encodeURIComponent(part) +
        '&langpair=' +
        encodeURIComponent(source + '|' + target);
      let response;
      try {
        response = await fetchWithTimeout(url);
      } catch (error) {
        throw codedError('OFFLINE', 'Could not reach the cloud translation service.');
      }
      if (!response.ok) {
        throw codedError('HTTP_' + response.status, `Translation service returned ${response.status}.`);
      }
      const data = await response.json().catch(() => null);
      if (!data) throw codedError('BAD_RESPONSE', 'The translation service returned an invalid response.');
      const translated = data.responseData && data.responseData.translatedText;
      if (data.quotaFinished || /quota/i.test(String(data.responseDetails || ''))) {
        throw codedError('QUOTA', 'The free cloud translation quota has been reached.');
      }
      if (typeof translated !== 'string' || !translated) {
        throw codedError('BAD_RESPONSE', data.responseDetails || 'The translation service returned no text.');
      }
      result += decodeEntities(translated);
    }
    out.push(result);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Custom LibreTranslate-compatible endpoint
// ---------------------------------------------------------------------------

async function translateCustom(texts, sourceLanguage, targetLanguage, endpoint) {
  if (!/^https?:\/\//i.test(endpoint)) {
    throw codedError('NO_ENDPOINT', 'No valid custom translation endpoint is configured.');
  }
  const target = targetLanguage === 'zh-Hant' ? 'zh-TW' : targetLanguage === 'zh' ? 'zh' : targetLanguage;
  const out = [];
  for (const text of texts) {
    let response;
    try {
      response = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: text, source: sourceLanguage, target, format: 'text' }),
      });
    } catch {
      throw codedError('OFFLINE', 'Could not reach the custom translation endpoint.');
    }
    if (!response.ok) {
      throw codedError('HTTP_' + response.status, `Custom endpoint returned ${response.status}.`);
    }
    const data = await response.json().catch(() => null);
    if (!data) throw codedError('BAD_RESPONSE', 'The custom endpoint returned an invalid response.');
    const translated =
      data.translatedText ??
      data.translation ??
      (Array.isArray(data.translations) ? data.translations[0] && (data.translations[0].text || data.translations[0].translatedText) : null) ??
      (Array.isArray(data) ? data[0] : null);
    if (typeof translated !== 'string' || !translated) {
      throw codedError('BAD_RESPONSE', data.error || 'The custom endpoint returned no text.');
    }
    out.push(translated);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

function engineOrder(engine, endpoint) {
  switch (engine) {
    case 'builtin':
      return ['builtin'];
    case 'mymemory':
      return ['mymemory'];
    case 'custom':
      return ['custom'];
    default:
      return endpoint ? ['builtin', 'mymemory', 'custom'] : ['builtin', 'mymemory'];
  }
}

async function translateWithEngine(engine, texts, source, target, endpoint) {
  switch (engine) {
    case 'builtin':
      return translateBuiltin(texts, source, target);
    case 'mymemory':
      return translateMyMemory(texts, source, target);
    case 'custom':
      return translateCustom(texts, source, target, endpoint);
    default:
      throw codedError('UNKNOWN_ENGINE', 'Unknown translation engine.');
  }
}

async function handleTranslate(message) {
  const source = normalizeLang(message.source || 'en');
  const target = normalizeLang(message.target || 'zh');
  const texts = (Array.isArray(message.texts) ? message.texts : []).map((t) => String(t));
  const endpoint = String(message.customEndpoint || '');
  const requestedEngine = message.engine || 'auto';

  if (!texts.length) return { ok: true, texts: [], engine: 'none', source, target };
  if (source === target || source.split('-')[0] === target.split('-')[0]) {
    return { ok: true, texts, engine: 'passthrough', source, target };
  }

  const errors = [];
  let needsSetup = false;

  for (const engine of engineOrder(requestedEngine, endpoint)) {
    try {
      const output = await translateWithEngine(engine, texts, source, target, endpoint);
      return {
        ok: true,
        engine,
        texts: output,
        source,
        target,
        needsSetup: needsSetup || undefined,
      };
    } catch (error) {
      const code = (error && error.code) || (error && error.name) || 'ERROR';
      if (code === 'NEEDS_SETUP') needsSetup = true;
      errors.push({
        engine,
        code,
        message: (error && error.message) || String(error),
      });
      // A cloud quota failure makes trying another cloud endpoint pointless,
      // but an unavailable on-device model should still fall through.
    }
  }

  return {
    ok: false,
    code: errors.length ? errors[errors.length - 1].code : 'TRANSLATE_FAILED',
    error: humanError(errors),
    errors,
    needsSetup,
    source,
    target,
  };
}

// ---------------------------------------------------------------------------
// Language detection (best effort — the page's lang attribute is used first)
// ---------------------------------------------------------------------------

let detectorPromise = null;

async function detectLanguage(text) {
  if (!('LanguageDetector' in self) || !text || text.trim().length < 12) {
    return { ok: false, language: null };
  }
  try {
    if (!detectorPromise) {
      detectorPromise = (async () => {
        const availability = await LanguageDetector.availability();
        if (availability === 'unavailable') return null;
        return LanguageDetector.create();
      })().catch(() => null);
    }
    const detector = await detectorPromise;
    if (!detector) return { ok: false, language: null };
    const results = await detector.detect(text);
    const best = Array.isArray(results) && results.length ? results[0] : null;
    if (!best || best.detectedLanguage === 'und') return { ok: false, language: null };
    return { ok: true, language: normalizeLang(best.detectedLanguage), confidence: best.confidence };
  } catch {
    return { ok: false, language: null };
  }
}

// ---------------------------------------------------------------------------
// Message handling
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.to !== 'offscreen') return;

  if (message.type === 'translate') {
    handleTranslate(message)
      .then(sendResponse)
      .catch((error) =>
        sendResponse({
          ok: false,
          code: (error && error.code) || 'TRANSLATE_FAILED',
          error: (error && error.message) || String(error),
        })
      );
    return true;
  }

  if (message.type === 'detect') {
    detectLanguage(message.text)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, language: null }));
    return true;
  }

  return;
});

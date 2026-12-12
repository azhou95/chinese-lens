/**
 * Service worker: routes translation work to the offscreen document (Chrome's
 * Translator API is unavailable in service workers), stores saved words, and
 * wires up the context menu and keyboard commands.
 */
const OFFSCREEN_URL = 'src/offscreen/offscreen.html';
const TRANSLATE_TIMEOUT_MS = 180000;

// ---------------------------------------------------------------------------
// Offscreen document management
// ---------------------------------------------------------------------------

let creatingOffscreen = null;

async function hasOffscreenDocument() {
  try {
    if (chrome.runtime.getContexts) {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
      });
      return contexts.length > 0;
    }
  } catch {
    // Fall through to the clients-based check.
  }
  try {
    const clients = await self.clients.matchAll();
    return clients.some((client) => client.url === chrome.runtime.getURL(OFFSCREEN_URL));
  } catch {
    return false;
  }
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ['WORKERS'],
        justification:
          'Runs the on-device translation model (not available in the service worker) and calls the cloud fallback.',
      })
      .catch((error) => {
        // Another context may have created it in the meantime.
        if (!/single offscreen|already exists/i.test(String(error && error.message))) {
          throw error;
        }
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function sendToOffscreen(message) {
  await ensureOffscreenDocument();
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await withTimeout(
        chrome.runtime.sendMessage({ ...message, to: 'offscreen' }),
        TRANSLATE_TIMEOUT_MS,
        'Translation'
      );
      if (!response) throw new Error('The translation engine did not respond.');
      return response;
    } catch (error) {
      lastError = error;
      const text = String((error && error.message) || error);
      if (!/Could not establish connection|message port closed|Receiving end does not exist|did not respond/i.test(text)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 120 * (attempt + 1)));
    }
  }
  throw lastError || new Error('The translation engine did not respond.');
}

// ---------------------------------------------------------------------------
// Saved words
// ---------------------------------------------------------------------------

async function toggleSavedWord(entry) {
  if (!entry || !entry.w) return { ok: false, error: 'Missing word' };
  const result = await chrome.storage.local.get('savedWords');
  const list = Array.isArray(result.savedWords) ? result.savedWords : [];
  const index = list.findIndex((item) => item && item.w === entry.w);
  let saved;
  if (index >= 0) {
    list.splice(index, 1);
    saved = false;
  } else {
    list.unshift({
      w: String(entry.w),
      t: entry.t ? String(entry.t) : '',
      p: entry.p ? String(entry.p) : '',
      d: Array.isArray(entry.d) ? entry.d.slice(0, 8).map(String) : [],
      url: entry.url ? String(entry.url) : '',
      ts: Date.now(),
    });
    if (list.length > 800) list.length = 800;
    saved = true;
  }
  await chrome.storage.local.set({ savedWords: list });
  return { ok: true, saved, count: list.length };
}

async function isSavedWord(word) {
  const result = await chrome.storage.local.get('savedWords');
  const list = Array.isArray(result.savedWords) ? result.savedWords : [];
  return list.some((item) => item && item.w === word);
}

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return;

  // Messages addressed to the offscreen document are handled there.
  if (message.to === 'offscreen') return;

  const respond = (promise) => {
    promise
      .then(sendResponse)
      .catch((error) =>
        sendResponse({
          ok: false,
          code: (error && error.code) || 'BACKGROUND_ERROR',
          error: (error && error.message) || String(error),
        })
      );
    return true;
  };

  switch (message.type) {
    case 'translateTexts':
      return respond(
        (async () => {
          if (!Array.isArray(message.texts) || message.texts.length === 0) {
            return { ok: true, texts: [], engine: 'none' };
          }
          const texts = message.texts.slice(0, 80).map((t) => String(t));
          const totalChars = texts.reduce((sum, t) => sum + t.length, 0);
          if (totalChars > 60000) {
            return { ok: false, code: 'TOO_LARGE', error: 'This chunk is too large to translate.' };
          }
          return sendToOffscreen({
            type: 'translate',
            texts,
            source: message.source || 'en',
            target: message.target || 'zh',
            engine: message.engine || 'auto',
            customEndpoint: message.customEndpoint || '',
          });
        })()
      );

    case 'detectLanguage':
      return respond(
        sendToOffscreen({
          type: 'detect',
          text: String(message.text || '').slice(0, 1200),
        }).catch(() => ({ ok: false, language: null }))
      );

    case 'toggleSavedWord':
      return respond(toggleSavedWord(message.entry));

    case 'isSavedWord':
      return respond(isSavedWord(String(message.word || '')).then((saved) => ({ ok: true, saved })));

    case 'setBadge':
      return respond(
        (async () => {
          const tabId = sender && sender.tab && sender.tab.id;
          if (typeof tabId !== 'number') return { ok: false };
          const text = message.active ? (message.translating ? '…' : '中') : '';
          await chrome.action.setBadgeText({ tabId, text });
          await chrome.action.setBadgeBackgroundColor({ tabId, color: '#b5342a' });
          return { ok: true };
        })()
      );

    case 'openOptions':
      return respond(
        (async () => {
          await chrome.runtime.openOptionsPage();
          return { ok: true };
        })()
      );

    default:
      return;
  }
});

// ---------------------------------------------------------------------------
// Context menu + commands
// ---------------------------------------------------------------------------

function createContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'zh-reader-translate-page',
      title: 'Translate page into Simplified Chinese',
      contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: 'zh-reader-lookup-selection',
      title: 'Look up “%s”',
      contexts: ['selection'],
    });
  });
}

chrome.runtime.onInstalled.addListener((details) => {
  createContextMenus();
  if (details.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('src/options/options.html#on-device') }).catch(() => {});
  }
});
chrome.runtime.onStartup.addListener(createContextMenus);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || typeof tab.id !== 'number') return;
  if (info.menuItemId === 'zh-reader-translate-page') {
    chrome.tabs.sendMessage(tab.id, { type: 'translatePage' }).catch(() => {});
  } else if (info.menuItemId === 'zh-reader-lookup-selection') {
    chrome.tabs
      .sendMessage(tab.id, { type: 'lookupText', text: String(info.selectionText || '') })
      .catch(() => {});
  }
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (!tab || typeof tab.id !== 'number') return;
  if (command === 'toggle-translation') {
    chrome.tabs.sendMessage(tab.id, { type: 'toggleTranslation' }).catch(() => {});
  } else if (command === 'toggle-hover') {
    chrome.tabs.sendMessage(tab.id, { type: 'toggleHover' }).catch(() => {});
  }
});

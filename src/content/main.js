/**
 * Content-script entry point: wires the translator and hover dictionary to the
 * popup, context menu, keyboard commands, and storage.
 */
(() => {
  const NS = (globalThis.ZH_READER = globalThis.ZH_READER || {});
  if (NS.__zhReaderStarted) return;
  NS.__zhReaderStarted = true;

  const engineLabels = NS.ENGINE_LABELS;
  let settings = NS.normalizeSettings({});
  let translator = null;
  let hover = null;
  let lastBadgeKey = '';

  function badgeFor(status) {
    if (status.running) return 'run';
    if (status.active) return 'on';
    return 'off';
  }

  function updateBadge(status) {
    const key = badgeFor(status);
    if (key === lastBadgeKey) return;
    lastBadgeKey = key;
    try {
      chrome.runtime
        .sendMessage({
          type: 'setBadge',
          active: status.running || status.active,
          translating: status.running,
        })
        .catch(() => {});
    } catch {}
  }

  function onTranslatorStatus(status) {
    updateBadge(status);
  }

  async function init() {
    settings = await NS.loadSettings();

    translator = NS.createPageTranslator({
      getSettings: () => NS.loadSettings(),
      onChange: onTranslatorStatus,
    });

    hover = NS.createHoverDictionary({
      getSettings: () => NS.loadSettings(),
    });
    hover.setSettings(settings);
    if (settings.hoverEnabled) hover.attach();
    else hover.detach();

    // Keep hover behaviour in sync with settings changed in the popup/options.
    NS.onSettingsChanged((next) => {
      settings = next;
      if (hover) hover.setSettings(next);
    });

    // Auto-translate this site?
    const shouldAuto = settings.autoTranslate || NS.hostMatches(location.hostname, settings.autoSites);
    if (shouldAuto && document.body) {
      setTimeout(() => {
        translator.translate().catch(() => {});
      }, 500);
    }

    // Debug/test hook (isolated world only — not visible to the page).
    NS.__debug = {
      translate: () => translator.translate(),
      restore: () => translator.restore(),
      status: () => translator.status(),
      lookup: (text) => hover.lookupText(text),
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return;

    switch (message.type) {
      case 'ping':
        sendResponse({ ok: true });
        return;

      case 'getStatus': {
        const status = translator ? translator.status() : {};
        sendResponse({
          ok: true,
          supported: true,
          host: location.hostname,
          engineLabel: engineLabels[status.engine] || (status.running ? 'Translating' : 'Not translated yet'),
          ...status,
        });
        return;
      }

      case 'translatePage':
        if (translator) {
          translator.translate().catch(() => {});
          sendResponse({ ok: true, started: true });
        } else {
          sendResponse({ ok: false, error: 'Translator is still loading.' });
        }
        return;

      case 'restorePage':
        if (translator) translator.restore();
        sendResponse({ ok: true });
        return;

      case 'toggleTranslation': {
        if (!translator) {
          sendResponse({ ok: false, error: 'Translator is still loading.' });
          return;
        }
        const status = translator.status();
        if (status.active || status.running) {
          translator.restore();
          sendResponse({ ok: true, active: false });
        } else {
          translator.translate().catch(() => {});
          sendResponse({ ok: true, active: true, started: true });
        }
        return;
      }

      case 'toggleHover':
        (async () => {
          const next = await NS.saveSettings({ hoverEnabled: !settings.hoverEnabled });
          settings = next;
          if (hover) hover.setSettings(next);
          sendResponse({ ok: true, hoverEnabled: next.hoverEnabled });
        })();
        return true;

      case 'lookupText':
        if (hover) {
          hover.lookupText(message.text).then((found) => sendResponse({ ok: true, found }));
          return true;
        }
        sendResponse({ ok: false });
        return;

      case 'hideDictionary':
        if (hover) hover.hide();
        sendResponse({ ok: true });
        return;

      default:
        return;
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init().catch(() => {});
  }
})();

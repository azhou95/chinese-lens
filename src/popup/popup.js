/* Popup logic: talks to the content script and renders the current tab state. */
(() => {
  const NS = globalThis.ZH_READER;
  const $ = (id) => document.getElementById(id);

  const els = {
    unsupported: $('unsupported'),
    unsupportedTitle: $('unsupportedTitle'),
    unsupportedText: $('unsupportedText'),
    reloadBtn: $('reloadBtn'),
    main: $('main'),
    statusDot: $('statusDot'),
    statusText: $('statusText'),
    engineText: $('engineText'),
    progress: $('progress'),
    translateBtn: $('translateBtn'),
    cancelBtn: $('cancelBtn'),
    autoSite: $('autoSite'),
    setupNotice: $('setupNotice'),
    setupBtn: $('setupBtn'),
    hoverToggle: $('hoverToggle'),
    dictMeta: $('dictMeta'),
    openOptions: $('openOptions'),
    openOptionsTop: $('openOptionsTop'),
    savedList: $('savedList'),
    savedCount: $('savedCount'),
    savedEmpty: $('savedEmpty'),
    exportBtn: $('exportBtn'),
  };

  let settings = NS.normalizeSettings({});
  let tab = null;
  let status = null;
  let refreshing = false;
  let pollTimer = null;
  let dictMeta = null;

  const ENGINE_SHORT = {
    auto: 'Auto engine',
    builtin: 'On-device',
    mymemory: 'MyMemory cloud',
    custom: 'Custom endpoint',
  };

  function isSupportedUrl(url) {
    return /^(https?|file):\/\//i.test(String(url || ''));
  }

  async function getActiveTab() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      return tabs && tabs[0] ? tabs[0] : null;
    } catch {
      return null;
    }
  }

  async function sendToTab(message) {
    if (!tab || typeof tab.id !== 'number') return null;
    try {
      return await chrome.tabs.sendMessage(tab.id, message);
    } catch {
      return null;
    }
  }

  function showUnsupported(title, text, { canReload = false } = {}) {
    els.main.hidden = true;
    els.unsupported.hidden = false;
    els.unsupportedTitle.textContent = title;
    els.unsupportedText.textContent = text;
    els.reloadBtn.hidden = !canReload;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  function showMain() {
    els.unsupported.hidden = true;
    els.main.hidden = false;
  }

  function renderStatus() {
    if (!status) return;
    const running = Boolean(status.running);
    const active = Boolean(status.active);
    const error = status.error;

    let dot = '';
    let text = 'Original page';
    if (running) {
      dot = 'busy';
      text = `翻译中 Translating… ${status.progress || 0}%`;
    } else if (failureShown) {
      dot = 'error';
      text = 'Translation failed';
    } else if (active) {
      dot = 'on';
      text = '中文 · Translated';
    }

    els.statusDot.className = 'dot ' + dot;
    els.statusText.textContent = text;
    els.statusText.title = error || '';

    const engineName = active || running
      ? status.engineLabel || 'Translation'
      : ENGINE_SHORT[settings.engine] || 'Auto engine';
    els.engineText.textContent = engineName;

    els.progress.hidden = !running;
    els.progress.querySelector('i').style.width = Math.max(2, Math.min(100, status.progress || 0)) + '%';

    els.translateBtn.disabled = running;
    if (running) {
      els.translateBtn.disabled = true;
      els.translateBtn.innerHTML = `翻译中 <span>${status.progress || 0}%</span>`;
    } else if (active) {
      els.translateBtn.disabled = false;
      els.translateBtn.innerHTML = '显示原文 <span>Show original</span>';
    } else {
      els.translateBtn.disabled = false;
      els.translateBtn.innerHTML = '翻译此页 <span>Translate page</span>';
    }

    els.cancelBtn.hidden = !running;

    const cloudFallback = active && status.engine === 'mymemory' && settings.engine !== 'mymemory';
    const needsSetup = Boolean(status.needsSetup);
    els.setupNotice.hidden = !(cloudFallback || needsSetup);

    els.autoSite.checked = Boolean(
      settings.autoTranslate || NS.hostMatches(status.host || NS.hostOf(tab && tab.url), settings.autoSites)
    );
    els.hoverToggle.checked = Boolean(settings.hoverEnabled);
  }

  function renderDictMeta() {
    if (!dictMeta) {
      els.dictMeta.textContent = 'CC-CEDICT · MDBG';
      return;
    }
    const count = NS.formatCount(dictMeta.keys || dictMeta.headwords || 0);
    els.dictMeta.textContent = `${count} phrases · CC-CEDICT`;
  }

  async function renderSaved() {
    const words = await NS.getSavedWords();
    els.savedCount.textContent = String(words.length);
    els.savedEmpty.hidden = words.length > 0;
    els.savedList.innerHTML = '';
    for (const word of words.slice(0, 60)) {
      const li = document.createElement('li');
      li.className = 'saved-item';

      const link = document.createElement('a');
      link.className = 'saved-word';
      link.textContent = word.w;
      link.href = NS.mdbgWordUrl(word.w);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.title = Array.isArray(word.d) ? word.d.join('; ') : '';
      li.appendChild(link);

      if (word.p) {
        const pinyin = document.createElement('span');
        pinyin.className = 'saved-pinyin';
        pinyin.textContent = word.p;
        li.appendChild(pinyin);
      }

      if (Array.isArray(word.d) && word.d.length) {
        const def = document.createElement('span');
        def.className = 'saved-def';
        def.textContent = word.d[0];
        li.appendChild(def);
      }

      const remove = document.createElement('button');
      remove.className = 'saved-remove';
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = 'Remove';
      remove.addEventListener('click', async () => {
        const current = await NS.getSavedWords();
        await NS.setSavedWords(current.filter((item) => item.w !== word.w));
        await renderSaved();
      });
      li.appendChild(remove);

      els.savedList.appendChild(li);
    }
    els.exportBtn.disabled = words.length === 0;
  }

  function exportCsv() {
    NS.getSavedWords().then((words) => {
      if (!words.length) return;
      const csv = '\ufeff' + NS.toCsv(words);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'chinese-lens-saved-words.csv';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    });
  }

  let failureShown = false;

  async function refresh({ initial = false } = {}) {
    if (refreshing || !tab) return;
    refreshing = true;
    try {
      const next = await sendToTab({ type: 'getStatus' });
      if (!next || next.ok === false) {
        if (initial) {
          showUnsupported(
            'Reload this page to activate Chinese Lens',
            'The extension was installed or updated after this page loaded. Reload it once, then open this popup again.',
            { canReload: true }
          );
        }
        return;
      }
      status = next;
      failureShown = Boolean(next.error) && !next.running;
      showMain();
      renderStatus();
    } finally {
      refreshing = false;
    }
  }

  async function init() {
    settings = await NS.loadSettings();
    tab = await getActiveTab();

    els.hoverToggle.checked = settings.hoverEnabled;
    renderSaved();
    renderDictMeta();

    // Dictionary metadata (nice credibility detail + offline check).
    try {
      const response = await fetch(chrome.runtime.getURL('data/dict/index.json'));
      if (response.ok) {
        dictMeta = await response.json();
        renderDictMeta();
      }
    } catch {}

    if (!tab) {
      showUnsupported(
        'This page can’t be translated',
        'Chrome doesn’t allow extensions to read internal pages, the Web Store, or PDF viewers. Open a normal website.'
      );
      return;
    }

    if (tab.url && !isSupportedUrl(tab.url)) {
      showUnsupported(
        'This page can’t be translated',
        'Chrome doesn’t allow extensions to read internal pages, the Web Store, or PDF viewers. Open a normal website.'
      );
      return;
    }

    showMain();
    await refresh({ initial: true });
    pollTimer = setInterval(() => refresh(), 700);
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  els.translateBtn.addEventListener('click', async () => {
    if (!status) return;
    els.translateBtn.disabled = true;
    if (status.active) {
      await sendToTab({ type: 'restorePage' });
    } else {
      const response = await sendToTab({ type: 'translatePage' });
      if (!response || !response.ok) failureShown = true;
    }
    setTimeout(() => refresh(), 150);
  });

  els.cancelBtn.addEventListener('click', async () => {
    await sendToTab({ type: 'restorePage' });
    setTimeout(() => refresh(), 150);
  });

  els.autoSite.addEventListener('change', async () => {
    const host = status && status.host ? status.host.replace(/^www\./, '') : NS.hostOf(tab && tab.url);
    if (!host) return;
    const list = new Set(settings.autoSites || []);
    if (els.autoSite.checked) {
      list.add(host);
    } else {
      list.delete(host);
    }
    settings = await NS.saveSettings({
      autoSites: [...list],
      ...(els.autoSite.checked ? {} : { autoTranslate: false }),
    });
    renderStatus();
  });

  els.hoverToggle.addEventListener('change', async () => {
    settings = await NS.saveSettings({ hoverEnabled: els.hoverToggle.checked });
  });

  els.exportBtn.addEventListener('click', exportCsv);

  const openOptions = (hash = '') => {
    const url = chrome.runtime.getURL('src/options/options.html' + hash);
    chrome.tabs.create({ url });
  };
  els.openOptions.addEventListener('click', () => openOptions());
  els.openOptionsTop.addEventListener('click', () => openOptions());
  els.setupBtn.addEventListener('click', () => openOptions('#on-device'));

  els.reloadBtn.addEventListener('click', async () => {
    if (!tab) return;
    try {
      await chrome.tabs.reload(tab.id);
    } catch {}
    window.close();
  });

  window.addEventListener('unload', () => {
    if (pollTimer) clearInterval(pollTimer);
  });

  init().catch(() => {
    showUnsupported('Something went wrong', 'Try closing and reopening the popup, or reload the page.');
  });
})();

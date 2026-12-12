/* Preferences page logic. */
(() => {
  const NS = globalThis.ZH_READER;
  const $ = (id) => document.getElementById(id);

  const els = {
    builtinBadge: $('builtinBadge'),
    setupSource: $('setupSource'),
    downloadPack: $('downloadPack'),
    packProgress: $('packProgress'),
    packStatus: $('packStatus'),
    packUnsupported: $('packUnsupported'),
    engineList: $('engineList'),
    sourceLang: $('sourceLang'),
    customEndpoint: $('customEndpoint'),
    testEndpoint: $('testEndpoint'),
    endpointStatus: $('endpointStatus'),
    autoTranslate: $('autoTranslate'),
    autoSitesList: $('autoSitesList'),
    autoSitesCount: $('autoSitesCount'),
    newSite: $('newSite'),
    addSite: $('addSite'),
    hoverEnabled: $('hoverEnabled'),
    lookupMode: $('lookupMode'),
    hoverDelay: $('hoverDelay'),
    hoverDelayOut: $('hoverDelayOut'),
    showTraditional: $('showTraditional'),
    charBreakdown: $('charBreakdown'),
    toneColors: $('toneColors'),
    savedCount: $('savedCount'),
    savedList: $('savedList'),
    savedEmpty: $('savedEmpty'),
    exportSaved: $('exportSaved'),
    clearSaved: $('clearSaved'),
    dictName: $('dictName'),
    dictCount: $('dictCount'),
    dictDate: $('dictDate'),
    version: $('version'),
  };

  const PACK_LANGS = [
    ['en', 'English'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'],
    ['it', 'Italian'], ['pt', 'Portuguese'], ['nl', 'Dutch'], ['sv', 'Swedish'],
    ['da', 'Danish'], ['no', 'Norwegian'], ['fi', 'Finnish'], ['pl', 'Polish'],
    ['cs', 'Czech'], ['sk', 'Slovak'], ['sl', 'Slovenian'], ['hr', 'Croatian'],
    ['ro', 'Romanian'], ['hu', 'Hungarian'], ['el', 'Greek'], ['bg', 'Bulgarian'],
    ['ru', 'Russian'], ['uk', 'Ukrainian'], ['lt', 'Lithuanian'], ['tr', 'Turkish'],
    ['ar', 'Arabic'], ['he', 'Hebrew'], ['hi', 'Hindi'], ['bn', 'Bengali'],
    ['mr', 'Marathi'], ['ta', 'Tamil'], ['te', 'Telugu'], ['kn', 'Kannada'],
    ['th', 'Thai'], ['vi', 'Vietnamese'], ['id', 'Indonesian'], ['ja', 'Japanese'],
    ['ko', 'Korean'],
  ];

  let settings = NS.normalizeSettings({});
  let meta = null;

  // -------------------------------------------------------------------------
  // Rendering helpers
  // -------------------------------------------------------------------------

  function setBadge(text, cls = '') {
    els.builtinBadge.textContent = text;
    els.builtinBadge.className = 'badge ' + cls;
  }

  function setPackStatus(text, kind = '') {
    els.packStatus.textContent = text;
    els.packStatus.className = 'status-note ' + kind;
  }

  function setEndpointStatus(text, kind = '') {
    els.endpointStatus.textContent = text;
    els.endpointStatus.className = 'status-note ' + kind;
  }

  function populateSetupLanguages() {
    els.setupSource.innerHTML = '';
    for (const [code, label] of PACK_LANGS) {
      const option = document.createElement('option');
      option.value = code;
      option.textContent = label;
      els.setupSource.appendChild(option);
    }
    const wanted = settings.sourceLang === 'auto' ? 'en' : settings.sourceLang;
    if ([...els.setupSource.options].some((o) => o.value === wanted)) {
      els.setupSource.value = wanted;
    }
  }

  function renderEngine() {
    const input = els.engineList.querySelector(`input[value="${settings.engine}"]`);
    if (input) input.checked = true;
  }

  function renderSources() {
    els.sourceLang.value = settings.sourceLang;
    els.autoTranslate.checked = settings.autoTranslate;
    els.hoverEnabled.checked = settings.hoverEnabled;
    els.lookupMode.value = settings.lookupMode;
    els.hoverDelay.value = String(settings.hoverDelay);
    els.hoverDelayOut.value = `${settings.hoverDelay} ms`;
    els.showTraditional.checked = settings.showTraditional;
    els.charBreakdown.checked = settings.charBreakdown;
    els.toneColors.checked = settings.toneColors;
    els.customEndpoint.value = settings.customEndpoint;
  }

  function renderAutoSites() {
    els.autoSitesList.innerHTML = '';
    els.autoSitesCount.textContent = String(settings.autoSites.length);
    if (!settings.autoSites.length) {
      const empty = document.createElement('span');
      empty.className = 'empty-chip';
      empty.textContent = 'No sites yet — enable “Auto-translate this site” from the popup.';
      els.autoSitesList.appendChild(empty);
      return;
    }
    for (const site of settings.autoSites) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.append(document.createTextNode(site));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = 'Remove';
      remove.addEventListener('click', async () => {
        settings = await NS.saveSettings({ autoSites: settings.autoSites.filter((s) => s !== site) });
        renderAutoSites();
      });
      chip.appendChild(remove);
      els.autoSitesList.appendChild(chip);
    }
  }

  async function renderSaved() {
    const words = await NS.getSavedWords();
    els.savedCount.textContent = String(words.length);
    els.savedEmpty.hidden = words.length > 0;
    els.savedList.innerHTML = '';
    for (const word of words) {
      const li = document.createElement('li');
      li.className = 'saved-item';

      const link = document.createElement('a');
      link.className = 'saved-word';
      link.textContent = word.w;
      link.href = NS.mdbgWordUrl(word.w);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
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
        def.textContent = word.d.join('; ');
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
    els.exportSaved.disabled = words.length === 0;
    els.clearSaved.disabled = words.length === 0;
  }

  async function renderMeta() {
    els.version.textContent = chrome.runtime.getManifest().version;
    if (!meta) return;
    els.dictCount.textContent = NS.formatCount(meta.headwords || 0) + ' headwords';
    try {
      const date = new Date(meta.generatedAt);
      els.dictDate.textContent = date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    } catch {
      els.dictDate.textContent = '—';
    }
  }

  // -------------------------------------------------------------------------
  // On-device translation
  // -------------------------------------------------------------------------

  function translatorSupported() {
    return typeof Translator !== 'undefined' && typeof Translator.availability === 'function';
  }

  async function checkPackAvailability() {
    if (!translatorSupported()) {
      setBadge('Unsupported', 'bad');
      els.downloadPack.disabled = true;
      els.packUnsupported.hidden = false;
      setPackStatus('This browser does not expose Chrome’s built-in translator.', 'warn');
      return;
    }
    els.packUnsupported.hidden = true;
    const source = els.setupSource.value || 'en';
    setBadge('Checking…');
    els.downloadPack.disabled = true;
    try {
      const availability = await Translator.availability({ sourceLanguage: source, targetLanguage: 'zh' });
      if (availability === 'available') {
        setBadge('Ready', 'ok');
        els.downloadPack.disabled = true;
        els.downloadPack.textContent = 'Language pack ready';
        setPackStatus('On-device translation is ready and works offline. Page text never leaves your browser.', 'ok');
      } else if (availability === 'downloadable' || availability === 'downloading') {
        setBadge(availability === 'downloading' ? 'Downloading…' : 'Not downloaded', 'warn');
        els.downloadPack.disabled = false;
        els.downloadPack.textContent = 'Download language pack';
        setPackStatus('Download the language pack once, then translation works offline.', '');
      } else {
        setBadge('Unavailable', 'bad');
        els.downloadPack.disabled = true;
        els.downloadPack.textContent = 'Unavailable';
        setPackStatus('On-device translation is unavailable for this language pair or device.', 'warn');
      }
    } catch {
      setBadge('Unavailable', 'bad');
      els.downloadPack.disabled = true;
      setPackStatus('Could not check the on-device translator. Use the cloud fallback below.', 'warn');
    }
  }

  async function downloadLanguagePack() {
    if (!translatorSupported()) return;
    const source = els.setupSource.value || 'en';
    els.downloadPack.disabled = true;
    els.downloadPack.textContent = 'Downloading…';
    els.packProgress.hidden = false;
    els.packProgress.querySelector('i').style.width = '2%';
    setBadge('Downloading…', 'warn');
    setPackStatus('Downloading the language pack… keep this tab open.', '');

    try {
      const translator = await Translator.create({
        sourceLanguage: source,
        targetLanguage: 'zh',
        monitor(monitor) {
          monitor.addEventListener('downloadprogress', (event) => {
            const pct = Math.max(1, Math.round((event.loaded || 0) * 100));
            els.packProgress.querySelector('i').style.width = pct + '%';
            setPackStatus(`Downloading the language pack… ${pct}%`, '');
          });
        },
      });
      setPackStatus('Verifying the language pack…', '');
      await translator.translate('Hello, world.');
      els.packProgress.querySelector('i').style.width = '100%';
      setBadge('Ready', 'ok');
      els.downloadPack.textContent = 'Language pack ready';
      setPackStatus('Ready! On-device translation is installed and works offline.', 'ok');
      setTimeout(() => { els.packProgress.hidden = true; }, 1200);
      // Prefer the local engine now that it is available.
      settings = await NS.saveSettings({ engine: 'auto' });
      renderEngine();
    } catch (error) {
      els.packProgress.hidden = true;
      setBadge('Download failed', 'bad');
      els.downloadPack.disabled = false;
      els.downloadPack.textContent = 'Try again';
      const message = error && error.message ? error.message : 'Unknown error';
      setPackStatus('Could not download the language pack: ' + message, 'bad');
    }
  }

  // -------------------------------------------------------------------------
  // Custom endpoint
  // -------------------------------------------------------------------------

  async function saveAndTestEndpoint() {
    const url = els.customEndpoint.value.trim();
    if (!url) {
      settings = await NS.saveSettings({ customEndpoint: '' });
      setEndpointStatus('Endpoint cleared. Choose another engine to translate.', '');
      return;
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      setEndpointStatus('That is not a valid URL.', 'bad');
      return;
    }
    if (!/^https?:$/.test(parsed.protocol)) {
      setEndpointStatus('The endpoint must use http or https.', 'bad');
      return;
    }

    setEndpointStatus('Requesting permission…', '');
    // Chrome match patterns cannot include a port, so request the host only.
    const originPattern = `${parsed.protocol}//${parsed.hostname}/*`;
    let granted = false;
    try {
      granted = await chrome.permissions.contains({ origins: [originPattern] });
    } catch {
      granted = false;
    }
    if (!granted) {
      try {
        granted = await chrome.permissions.request({ origins: [originPattern] });
      } catch {
        granted = false;
      }
    }
    if (!granted) {
      setEndpointStatus('Permission for this host was not granted, so the endpoint cannot be used.', 'bad');
      return;
    }

    settings = await NS.saveSettings({ customEndpoint: url, engine: 'custom' });
    renderEngine();
    setEndpointStatus('Testing endpoint…', '');

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: 'Hello, world.', source: 'en', target: 'zh', format: 'text' }),
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      const translated =
        data.translatedText ||
        data.translation ||
        (Array.isArray(data.translations) && data.translations[0] && (data.translations[0].text || data.translations[0].translatedText)) ||
        (Array.isArray(data) ? data[0] : '');
      if (!translated) throw new Error('No translatedText in the response');
      setEndpointStatus('Connected. “Hello, world.” → ' + translated, 'ok');
    } catch (error) {
      setEndpointStatus('Endpoint saved, but the test failed: ' + (error && error.message), 'bad');
    }
  }

  // -------------------------------------------------------------------------
  // Saved words
  // -------------------------------------------------------------------------

  function exportSaved() {
    NS.getSavedWords().then((words) => {
      if (!words.length) return;
      const blob = new Blob(['\ufeff' + NS.toCsv(words)], { type: 'text/csv;charset=utf-8' });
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

  // -------------------------------------------------------------------------
  // Wiring
  // -------------------------------------------------------------------------

  function bind() {
    els.engineList.addEventListener('change', async (event) => {
      const value = event.target.value;
      settings = await NS.saveSettings({ engine: value });
      renderEngine();
    });

    els.sourceLang.addEventListener('change', async () => {
      settings = await NS.saveSettings({ sourceLang: els.sourceLang.value });
      if (els.sourceLang.value !== 'auto') {
        els.setupSource.value = els.sourceLang.value;
        checkPackAvailability();
      }
    });

    els.setupSource.addEventListener('change', async () => {
      settings = await NS.saveSettings({ sourceLang: els.setupSource.value });
      renderSources();
      checkPackAvailability();
    });

    els.downloadPack.addEventListener('click', downloadLanguagePack);

    els.autoTranslate.addEventListener('change', async () => {
      settings = await NS.saveSettings({ autoTranslate: els.autoTranslate.checked });
    });

    els.addSite.addEventListener('click', addSite);
    els.newSite.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') addSite();
    });

    els.hoverEnabled.addEventListener('change', async () => {
      settings = await NS.saveSettings({ hoverEnabled: els.hoverEnabled.checked });
    });
    els.lookupMode.addEventListener('change', async () => {
      settings = await NS.saveSettings({ lookupMode: els.lookupMode.value });
    });
    els.hoverDelay.addEventListener('input', () => {
      els.hoverDelayOut.value = `${els.hoverDelay.value} ms`;
    });
    els.hoverDelay.addEventListener('change', async () => {
      settings = await NS.saveSettings({ hoverDelay: Number(els.hoverDelay.value) });
    });
    els.showTraditional.addEventListener('change', async () => {
      settings = await NS.saveSettings({ showTraditional: els.showTraditional.checked });
    });
    els.charBreakdown.addEventListener('change', async () => {
      settings = await NS.saveSettings({ charBreakdown: els.charBreakdown.checked });
    });
    els.toneColors.addEventListener('change', async () => {
      settings = await NS.saveSettings({ toneColors: els.toneColors.checked });
    });

    els.customEndpoint.addEventListener('change', async () => {
      settings = await NS.saveSettings({ customEndpoint: els.customEndpoint.value.trim() });
    });
    els.testEndpoint.addEventListener('click', saveAndTestEndpoint);

    els.exportSaved.addEventListener('click', exportSaved);
    els.clearSaved.addEventListener('click', async () => {
      if (!confirm('Delete all saved words? This cannot be undone.')) return;
      await NS.setSavedWords([]);
      await renderSaved();
    });
  }

  async function addSite() {
    const raw = els.newSite.value.trim().toLowerCase();
    if (!raw) return;
    let host = raw;
    try {
      host = new URL(raw.includes('://') ? raw : 'https://' + raw).hostname.replace(/^www\./, '');
    } catch {
      return;
    }
    if (!host || !host.includes('.')) return;
    if (!settings.autoSites.includes(host)) {
      settings = await NS.saveSettings({ autoSites: [...settings.autoSites, host] });
    }
    els.newSite.value = '';
    renderAutoSites();
  }

  async function init() {
    settings = await NS.loadSettings();
    populateSetupLanguages();
    renderEngine();
    renderSources();
    renderAutoSites();
    await renderSaved();

    try {
      const response = await fetch(chrome.runtime.getURL('data/dict/index.json'));
      if (response.ok) meta = await response.json();
    } catch {}
    await renderMeta();

    bind();
    await checkPackAvailability();

    if (location.hash === '#on-device') {
      const target = $('on-device');
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      target.classList.add('highlight-target');
      setTimeout(() => target.classList.remove('highlight-target'), 2000);
    }
  }

  init().catch(() => {});
})();

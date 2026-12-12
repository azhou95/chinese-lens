/**
 * Page translation: collects text nodes, batches them, sends them through the
 * background service worker (→ offscreen document), and swaps the results in
 * while preserving whitespace and inline markup. Supports cancellation,
 * restoring the original text, and translating dynamically added content.
 */
(() => {
  const NS = (globalThis.ZH_READER = globalThis.ZH_READER || {});
  const MAX_CHUNK_CHARS = 420;
  const MAX_UNITS_PER_CHUNK = 60;
  const MIN_TEXT_LENGTH = 2;

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'CODE', 'PRE', 'KBD', 'SAMP',
    'VAR', 'SVG', 'MATH', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'VIDEO',
    'AUDIO', 'TEXTAREA', 'INPUT', 'HEAD', 'META', 'LINK', 'TITLE',
  ]);

  const SKIP_SELECTOR =
    '[translate="no"], .notranslate, [contenteditable=""], [contenteditable="true"], [data-zh-reader-ui], #zh-reader-root, svg, canvas, [aria-hidden="true"]';

  const HAS_LETTERS = /[A-Za-z\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff\u0590-\u05ff\u0600-\u06ff\u0900-\u097f\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/;

  const ENGINE_LABEL = {
    builtin: 'On-device translation',
    mymemory: 'Cloud translation (MyMemory)',
    custom: 'Custom translation endpoint',
    passthrough: 'Already Chinese',
    none: 'Translation',
  };

  function isVisibleEnough(node) {
    const parent = node.parentElement;
    if (!parent) return false;
    if (parent.closest('[hidden], [aria-hidden="true"]')) return false;
    return true;
  }

  function shouldSkipTextNode(node) {
    const parent = node.parentElement;
    if (!parent) return true;
    if (SKIP_TAGS.has(parent.tagName)) return true;
    if (parent.closest(SKIP_SELECTOR)) return true;
    if (!isVisibleEnough(node)) return true;
    const text = node.nodeValue;
    if (!text || !text.trim()) return true;
    const trimmed = text.trim();
    if (trimmed.length < MIN_TEXT_LENGTH) return true;
    if (!HAS_LETTERS.test(trimmed)) return true;
    // Leave text that is already predominantly Chinese alone.
    if (NS.hanRatio(trimmed) > 0.5) return true;
    return false;
  }

  function stripWhitespace(text) {
    const leadMatch = text.match(/^\s+/);
    const trailMatch = text.match(/\s+$/);
    const lead = leadMatch ? leadMatch[0] : '';
    const trail = trailMatch ? trailMatch[0] : '';
    const core = text.slice(lead.length, text.length - trail.length);
    return { lead, trail, core };
  }

  function chunkUnits(units) {
    const chunks = [];
    let current = [];
    let size = 0;
    for (const unit of units) {
      if (current.length && (size + unit.text.length + 1 > MAX_CHUNK_CHARS || current.length >= MAX_UNITS_PER_CHUNK)) {
        chunks.push(current);
        current = [];
        size = 0;
      }
      current.push(unit);
      size += unit.text.length + 1;
    }
    if (current.length) chunks.push(current);
    return chunks;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  NS.createPageTranslator = function createPageTranslator(options) {
    const getSettings = options.getSettings;
    const onChange = options.onChange || (() => {});

    const state = {
      active: false,
      running: false,
      progress: 0,
      engine: null,
      source: null,
      error: null,
      needsSetup: false,
      translatedCount: 0,
      pageLanguage: null,
    };

    const originals = new Map(); // Text node -> original text
    let translatedSet = new WeakSet();
    let runToken = 0;
    let observer = null;
    let dynamicTimer = null;
    let applying = false;
    let originalTitle = null;
    let statusHost = null;
    let statusShadow = null;
    let statusHideTimer = null;

    function status() {
      return {
        active: state.active,
        running: state.running,
        progress: state.progress,
        engine: state.engine,
        source: state.source,
        error: state.error,
        needsSetup: state.needsSetup,
        translatedCount: state.translatedCount,
        pageLanguage: state.pageLanguage,
      };
    }

    function emit() {
      onChange(status());
    }

    // -----------------------------------------------------------------------
    // Status card (shadow DOM so page styles cannot interfere)
    // -----------------------------------------------------------------------

    function ensureStatusHost() {
      if (statusHost && statusHost.isConnected) return;
      statusHost = document.createElement('div');
      statusHost.id = 'zh-reader-root';
      statusHost.setAttribute('data-zh-reader-ui', '');
      Object.assign(statusHost.style, {
        position: 'fixed',
        right: '18px',
        bottom: '18px',
        zIndex: '2147483646',
        pointerEvents: 'none',
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
      });
      statusShadow = statusHost.attachShadow({ mode: 'open' });
      statusShadow.innerHTML = `
        <style>
          :host { all: initial; }
          .card {
            pointer-events: auto;
            box-sizing: border-box;
            width: 300px;
            max-width: calc(100vw - 36px);
            background: #1f1a17;
            color: #f6efe5;
            border: 1px solid rgba(255,255,255,.14);
            border-radius: 14px;
            box-shadow: 0 12px 40px rgba(0,0,0,.35);
            padding: 12px 14px;
            font-size: 13px;
            line-height: 1.45;
            display: none;
          }
          .card.visible { display: block; }
          .row { display: flex; gap: 10px; align-items: center; }
          .spinner {
            width: 16px; height: 16px; flex: 0 0 16px; border-radius: 50%;
            border: 2px solid rgba(255,255,255,.25); border-top-color: #e8b96b;
            animation: spin .8s linear infinite;
          }
          @keyframes spin { to { transform: rotate(360deg); } }
          .check { color: #8fd3a8; font-size: 16px; line-height: 1; }
          .warn { color: #e8b96b; font-size: 15px; line-height: 1; }
          .title { font-weight: 600; letter-spacing: .01em; }
          .sub { color: #b9aa98; font-size: 11.5px; margin-top: 2px; }
          .bar { height: 4px; background: rgba(255,255,255,.12); border-radius: 999px; margin-top: 10px; overflow: hidden; }
          .bar > i { display: block; height: 100%; width: 0%; background: linear-gradient(90deg, #c8452f, #e8b96b); border-radius: 999px; transition: width .25s ease; }
          .actions { margin-left: auto; display: flex; gap: 8px; align-items: center; }
          button {
            all: unset; cursor: pointer; color: #d8cbbd; font-size: 11.5px;
            border: 1px solid rgba(255,255,255,.18); border-radius: 999px; padding: 3px 9px;
          }
          button:hover { color: #fff; border-color: rgba(255,255,255,.4); }
          .msg { margin-top: 4px; color: #efe3d4; }
        </style>
        <div class="card" role="status" aria-live="polite">
          <div class="row">
            <div class="icon"></div>
            <div class="text">
              <div class="title"></div>
              <div class="sub"></div>
            </div>
            <div class="actions"></div>
          </div>
          <div class="bar"><i></i></div>
          <div class="msg"></div>
        </div>`;
      (document.documentElement || document.body).appendChild(statusHost);
      statusShadow.querySelector('.actions').addEventListener('click', (event) => {
        const button = event.target.closest('button');
        if (!button) return;
        if (button.dataset.action === 'cancel') cancel();
        if (button.dataset.action === 'settings') {
          chrome.runtime.sendMessage({ type: 'openOptions' }).catch(() => {});
        }
      });
    }

    function showStatusCard({ icon, title, sub, progress, message, actions = [] }) {
      ensureStatusHost();
      clearTimeout(statusHideTimer);
      const card = statusShadow.querySelector('.card');
      const iconEl = statusShadow.querySelector('.icon');
      const titleEl = statusShadow.querySelector('.title');
      const subEl = statusShadow.querySelector('.sub');
      const bar = statusShadow.querySelector('.bar');
      const msg = statusShadow.querySelector('.msg');
      const actionsEl = statusShadow.querySelector('.actions');

      card.classList.add('visible');
      iconEl.className = 'icon ' + (icon || '');
      iconEl.textContent = icon === 'spinner' ? '' : icon === 'check' ? '✓' : icon === 'warn' ? '!' : '';
      titleEl.textContent = title || '';
      subEl.textContent = sub || '';
      subEl.style.display = sub ? '' : 'none';
      if (typeof progress === 'number') {
        bar.style.display = '';
        bar.querySelector('i').style.width = Math.max(2, Math.min(100, progress)) + '%';
      } else {
        bar.style.display = 'none';
      }
      msg.textContent = message || '';
      msg.style.display = message ? '' : 'none';

      actionsEl.textContent = '';
      for (const action of actions) {
        const button = document.createElement('button');
        button.textContent = action.label;
        button.dataset.action = action.action;
        actionsEl.appendChild(button);
      }
    }

    function hideStatusCard(delay = 0) {
      clearTimeout(statusHideTimer);
      statusHideTimer = setTimeout(() => {
        if (statusShadow) statusShadow.querySelector('.card')?.classList.remove('visible');
      }, delay);
    }

    // -----------------------------------------------------------------------
    // Collection
    // -----------------------------------------------------------------------

    function collectUnits() {
      const units = [];
      if (!document.body) return units;
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (translatedSet.has(node)) return NodeFilter.FILTER_REJECT;
          if (shouldSkipTextNode(node)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      let node;
      while ((node = walker.nextNode())) {
        const text = node.nodeValue;
        if (!text) continue;
        const { lead, trail, core } = stripWhitespace(text);
        if (!core.trim()) continue;
        units.push({
          node,
          text: core.trim(),
          lead,
          trail,
          index: units.length,
        });
      }
      return units;
    }

    function applyUnit(unit, translated) {
      const node = unit.node;
      let value = translated == null ? unit.text : String(translated).trim();
      if (!value) value = unit.text;
      const text = unit.lead + value + unit.trail;
      if (!originals.has(node)) originals.set(node, node.nodeValue);
      applying = true;
      node.nodeValue = text;
      applying = false;
      translatedSet.add(node);
      state.translatedCount++;
    }

    // -----------------------------------------------------------------------
    // Source detection
    // -----------------------------------------------------------------------

    async function resolveSourceLanguage(settings) {
      if (settings.sourceLang && settings.sourceLang !== 'auto') return settings.sourceLang;
      const declared = ((document.documentElement && document.documentElement.lang) || '').trim();
      if (declared) {
        const base = NS.guessLanguage(document);
        if (base) return base;
      }
      const guessed = NS.guessLanguage(document);
      if (guessed && guessed !== 'en') return guessed;
      const sample = ((document.body && document.body.innerText) || '').slice(0, 1200);
      if (sample.trim().length > 60) {
        try {
          const detected = await chrome.runtime.sendMessage({ type: 'detectLanguage', text: sample });
          if (detected && detected.ok && detected.language) return detected.language;
        } catch {
          // Ignore detection failures and keep the heuristic result.
        }
      }
      return guessed || 'en';
    }

    // -----------------------------------------------------------------------
    // Translation requests
    // -----------------------------------------------------------------------

    async function requestTranslation(texts, source, settings) {
      const payload = {
        type: 'translateTexts',
        texts,
        source,
        target: 'zh',
        engine: settings.engine,
        customEndpoint: settings.customEndpoint,
      };
      let result;
      try {
        result = await chrome.runtime.sendMessage(payload);
      } catch (error) {
        result = { ok: false, code: 'CONNECTION', error: (error && error.message) || 'Could not reach the extension.' };
      }
      if (!result) result = { ok: false, code: 'NO_RESPONSE', error: 'No response from the translation engine.' };
      if (!result.ok && /timed out|connection|no response/i.test(String(result.error || ''))) {
        await sleep(700);
        try {
          result = await chrome.runtime.sendMessage(payload);
        } catch {
          // Keep the original error.
        }
      }
      return result;
    }

    async function translateChunk(units, source, settings, token) {
      const texts = units.map((unit) => unit.text);
      let result = await requestTranslation(texts, source, settings);
      if (token !== runToken) throw Object.assign(new Error('cancelled'), { cancelled: true });
      if (!result.ok) {
        throw Object.assign(new Error(result.error || 'Translation failed.'), {
          code: result.code,
          needsSetup: result.needsSetup,
        });
      }
      if (result.engine && result.engine !== 'none') state.engine = result.engine;
      if (result.needsSetup) state.needsSetup = true;

      let translated = result.texts || [];
      if (translated.length !== units.length) {
        // The engine changed the line structure. Fall back to one request per
        // text node so every node gets the right translation.
        translated = [];
        for (const unit of units) {
          if (token !== runToken) throw Object.assign(new Error('cancelled'), { cancelled: true });
          const single = await requestTranslation([unit.text], source, settings);
          if (!single.ok) {
            throw Object.assign(new Error(single.error || 'Translation failed.'), {
              code: single.code,
              needsSetup: single.needsSetup,
            });
          }
          translated.push((single.texts && single.texts[0]) || unit.text);
        }
      }
      return translated;
    }

    // -----------------------------------------------------------------------
    // Observer
    // -----------------------------------------------------------------------

    function stopObserver() {
      if (observer) observer.disconnect();
      observer = null;
      clearTimeout(dynamicTimer);
    }

    function startObserver() {
      if (observer || !document.body) return;
      observer = new MutationObserver((mutations) => {
        if (!state.active || applying) return;
        let hasNew = false;
        for (const mutation of mutations) {
          if (mutation.type === 'childList' && mutation.addedNodes && mutation.addedNodes.length) {
            hasNew = true;
            break;
          }
        }
        if (!hasNew) return;
        clearTimeout(dynamicTimer);
        dynamicTimer = setTimeout(() => translateDynamicContent().catch(() => {}), 700);
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }

    async function translateDynamicContent() {
      if (!state.active) return;
      const settings = await getSettings();
      if (!settings.translateDynamic) return;
      const units = collectUnits();
      if (!units.length) return;
      const source = state.source || (await resolveSourceLanguage(settings));
      const chunks = chunkUnits(units);
      const token = runToken;
      for (const chunk of chunks) {
        if (token !== runToken) return;
        let translated;
        try {
          translated = await translateChunk(chunk, source, settings, token);
        } catch {
          return;
        }
        if (token !== runToken) return;
        chunk.forEach((unit, i) => applyUnit(unit, translated[i]));
      }
    }

    // -----------------------------------------------------------------------
    // Public operations
    // -----------------------------------------------------------------------

    function restoreInternal(notify = true) {
      stopObserver();
      for (const [node, original] of originals) {
        try {
          if (node.isConnected) node.nodeValue = original;
        } catch {
          // Node may be gone.
        }
      }
      originals.clear();
      translatedSet = new WeakSet();
      if (originalTitle != null) {
        try {
          document.title = originalTitle;
        } catch {}
        originalTitle = null;
      }
      state.active = false;
      state.running = false;
      state.progress = 0;
      state.engine = null;
      state.error = null;
      state.needsSetup = false;
      state.translatedCount = 0;
      if (notify) {
        emit();
        hideStatusCard();
      }
    }

    function cancel() {
      runToken++;
      if (state.running || state.active) {
        restoreInternal(true);
        showStatusCard({
          icon: 'warn',
          title: '已取消 Translation cancelled',
          sub: 'Your page was restored.',
        });
        hideStatusCard(2500);
      }
    }

    async function translate() {
      if (state.running) return { ok: false, code: 'BUSY' };
      if (state.active) {
        // Already translated. Translate any dynamically added content.
        translateDynamicContent().catch(() => {});
        return { ok: true, alreadyActive: true };
      }

      const token = ++runToken;
      state.running = true;
      state.error = null;
      state.needsSetup = false;
      state.progress = 0;
      state.engine = null;
      state.translatedCount = 0;
      emit();

      const settings = await getSettings();
      showStatusCard({
        icon: 'spinner',
        title: '翻译中 Translating…',
        sub: 'Finding text on the page',
        progress: 1,
        actions: [{ action: 'cancel', label: 'Cancel' }],
      });

      let source;
      try {
        source = await resolveSourceLanguage(settings);
      } catch {
        source = 'en';
      }
      state.source = source;
      state.pageLanguage = source;
      emit();

      if (source.split('-')[0] === 'zh') {
        state.running = false;
        state.active = false;
        state.progress = 0;
        showStatusCard({
          icon: 'check',
          title: '这个页面已经是中文',
          sub: 'Hover any character for pinyin and English definitions.',
        });
        hideStatusCard(4200);
        emit();
        return { ok: true, alreadyChinese: true };
      }

      const units = collectUnits();
      if (!units.length) {
        state.running = false;
        emit();
        showStatusCard({
          icon: 'check',
          title: 'Nothing to translate',
          sub: 'No readable text was found on this page. Hovering still works on Chinese text.',
        });
        hideStatusCard(4000);
        return { ok: true, empty: true };
      }

      const chunks = chunkUnits(units);
      let done = 0;

      try {
        for (const chunk of chunks) {
          if (token !== runToken) throw Object.assign(new Error('cancelled'), { cancelled: true });
          const translated = await translateChunk(chunk, source, settings, token);
          if (token !== runToken) throw Object.assign(new Error('cancelled'), { cancelled: true });
          chunk.forEach((unit, i) => applyUnit(unit, translated[i]));
          done += chunk.length;
          state.progress = Math.min(99, Math.round((done / units.length) * 100));
          emit();
          showStatusCard({
            icon: 'spinner',
            title: '翻译中 Translating…',
            sub: `${state.progress}% · ${ENGINE_LABEL[state.engine] || 'Translation'}`,
            progress: state.progress,
            actions: [{ action: 'cancel', label: 'Cancel' }],
          });
        }

        // Translate the tab title too (best effort).
        if (document.title && document.title.trim() && NS.hasHan(document.title) === false) {
          const titleText = document.title.trim();
          const titleResult = await requestTranslation([titleText], source, settings).catch(() => null);
          if (titleResult && titleResult.ok && titleResult.texts && titleResult.texts[0]) {
            originalTitle = document.title;
            document.title = String(titleResult.texts[0]).trim();
          }
        }

        state.active = true;
        state.running = false;
        state.progress = 100;
        emit();
        startObserver();

        const engineLabel = ENGINE_LABEL[state.engine] || 'Translation';
        const sub = state.needsSetup
          ? `${engineLabel} · on-device setup available in Settings`
          : engineLabel;
        showStatusCard({
          icon: 'check',
          title: '翻译完成 Translated',
          sub: `${sub} · Hover any character to look it up`,
        });
        hideStatusCard(5200);
        return { ok: true, engine: state.engine, units: units.length };
      } catch (error) {
        if (error && error.cancelled) {
          state.running = false;
          return { ok: false, cancelled: true };
        }
        state.error = (error && error.message) || 'Translation failed.';
        state.needsSetup = Boolean(error && error.needsSetup);
        state.engine = null;
        restoreInternal(false);
        state.running = false;
        state.error = (error && error.message) || state.error;
        state.needsSetup = Boolean(error && error.needsSetup);
        emit();
        showStatusCard({
          icon: 'warn',
          title: '翻译失败 Translation failed',
          message: state.error,
          actions: state.needsSetup ? [{ action: 'settings', label: 'Set up on-device' }] : [],
        });
        hideStatusCard(9000);
        return { ok: false, error: state.error, needsSetup: state.needsSetup };
      }
    }

    function destroy() {
      cancel();
      stopObserver();
      if (statusHost) statusHost.remove();
      statusHost = null;
      statusShadow = null;
    }

    return {
      translate,
      restore: () => {
        restoreInternal(true);
        showStatusCard({ icon: 'check', title: '已恢复原文 Original page', sub: 'Translation turned off for this page.' });
        hideStatusCard(2600);
      },
      cancel,
      destroy,
      status,
      isActive: () => state.active,
      isRunning: () => state.running,
    };
  };
})();

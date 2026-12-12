/**
 * Hover dictionary: looks up the longest CC-CEDICT word under the cursor and
 * renders pinyin + English definitions in a shadow-DOM tooltip. Works on both
 * translated pages and pages that were already Chinese.
 */
(() => {
  const NS = (globalThis.ZH_READER = globalThis.ZH_READER || {});

  const HIGHLIGHT_NAME = 'zh-reader-hover';
  const MAX_BREAKDOWN_CHARS = 8;

  NS.createHoverDictionary = function createHoverDictionary(options) {
    const getSettings = options.getSettings;
    let settings = NS.normalizeSettings({});

    let indexSet = null;
    let indexPromise = null;
    const shardCache = new Map();
    let savedSet = new Set();
    let savedLoaded = false;

    let host = null;
    let shadow = null;
    let styleEl = null;
    let cardEl = null;
    let attached = false;
    let enabled = true;

    let currentRequest = 0;
    let currentWord = null;
    let currentRange = null;
    let currentAnchor = { x: 0, y: 0 };
    let lastMouse = { x: 0, y: 0 };
    let showTimer = null;
    let hideTimer = null;
    let pendingHit = null;
    let rafPending = false;
    let hoverDelay = 140;
    let mode = 'word';
    let savedListenerAdded = false;

    // -----------------------------------------------------------------------
    // Dictionary loading
    // -----------------------------------------------------------------------

    function indexUrl() {
      return chrome.runtime.getURL('data/dict/keys.txt');
    }

    function shardUrl(bucket) {
      return chrome.runtime.getURL(`data/dict/shard-${String(bucket).padStart(3, '0')}.json`);
    }

    async function ensureIndex() {
      if (indexSet) return indexSet;
      if (!indexPromise) {
        indexPromise = fetch(indexUrl())
          .then((response) => {
            if (!response.ok) throw new Error('Dictionary index failed to load');
            return response.text();
          })
          .then((text) => {
            indexSet = new Set(text.split('\n'));
            return indexSet;
          })
          .catch(() => {
            indexPromise = null;
            return null;
          });
      }
      return indexPromise;
    }

    async function getShard(bucket) {
      if (!shardCache.has(bucket)) {
        const promise = fetch(shardUrl(bucket))
          .then((response) => {
            if (!response.ok) throw new Error('Dictionary shard failed to load');
            return response.json();
          })
          .catch(() => null);
        shardCache.set(bucket, promise);
        if (shardCache.size > 64) {
          const oldest = shardCache.keys().next().value;
          shardCache.delete(oldest);
        }
      }
      return shardCache.get(bucket);
    }

    async function getEntries(word) {
      const data = await getShard(NS.DICT.bucketFor(word));
      if (!data) return null;
      return Array.isArray(data[word]) ? data[word] : null;
    }

    const hasWord = (word) => Boolean(indexSet && indexSet.has(word));

    // -----------------------------------------------------------------------
    // Saved words
    // -----------------------------------------------------------------------

    async function ensureSaved() {
      if (savedLoaded) return;
      savedLoaded = true;
      try {
        const words = await NS.getSavedWords();
        savedSet = new Set(words.map((w) => w.w));
        if (currentWord) updateStar();
      } catch {
        // Ignore.
      }
    }

    function updateStar() {
      if (!cardEl) return;
      const star = cardEl.querySelector('.star');
      if (!star) return;
      const saved = savedSet.has(currentWord);
      star.textContent = saved ? '★' : '☆';
      star.setAttribute('aria-label', saved ? 'Remove from saved words' : 'Save word');
      star.title = saved ? 'Saved — click to remove' : 'Save this word';
      star.classList.toggle('saved', saved);
    }

    async function toggleSave() {
      if (!currentWord) return;
      const entries = await getEntries(currentWord);
      if (!entries || !entries.length) return;
      const [traditional, pinyin, defs] = entries[0];
      try {
        const response = await chrome.runtime.sendMessage({
          type: 'toggleSavedWord',
          entry: {
            w: currentWord,
            t: traditional,
            p: pinyin,
            d: defs,
            url: location.href,
          },
        });
        if (response && response.ok) {
          if (response.saved) savedSet.add(currentWord);
          else savedSet.delete(currentWord);
          updateStar();
        }
      } catch {
        // Ignore.
      }
    }

    // -----------------------------------------------------------------------
    // Highlighting
    // -----------------------------------------------------------------------

    function ensureHighlightStyle() {
      if (document.getElementById('zh-reader-highlight-style')) return;
      const style = document.createElement('style');
      style.id = 'zh-reader-highlight-style';
      style.textContent = `::highlight(${HIGHLIGHT_NAME}) { background-color: rgba(232, 185, 107, 0.62); color: inherit; }`;
      (document.documentElement || document.head).appendChild(style);
    }

    function supportsHighlight() {
      return typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight !== 'undefined';
    }

    function setHighlightRange(range) {
      if (!supportsHighlight()) return;
      try {
        CSS.highlights.set(HIGHLIGHT_NAME, new Highlight(range));
        ensureHighlightStyle();
      } catch {
        // Ignore unsupported ranges.
      }
    }

    function clearHighlight() {
      if (supportsHighlight()) {
        try {
          CSS.highlights.delete(HIGHLIGHT_NAME);
        } catch {}
      }
    }

    // -----------------------------------------------------------------------
    // Tooltip
    // -----------------------------------------------------------------------

    const TOOLTIP_CSS = `
      :host { all: initial; }
      .card {
        box-sizing: border-box;
        width: 348px;
        max-width: calc(100vw - 24px);
        background: #fffdf8;
        color: #241f1c;
        border: 1px solid rgba(50, 38, 30, .14);
        border-radius: 14px;
        box-shadow: 0 18px 48px rgba(38, 26, 18, .22), 0 2px 6px rgba(38, 26, 18, .12);
        padding: 13px 15px 11px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
        font-size: 13px;
        line-height: 1.45;
        animation: zhreader-in .12s ease-out;
      }
      @keyframes zhreader-in { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; transform: none; } }
      .head { display: flex; align-items: flex-start; gap: 10px; }
      .wordline { display: flex; align-items: baseline; gap: 9px; flex-wrap: wrap; min-width: 0; }
      .word {
        font-family: "Songti SC", "Noto Serif SC", "Source Han Serif SC", "STSong", "SimSun", serif;
        font-size: 30px;
        line-height: 1.1;
        font-weight: 600;
        letter-spacing: .01em;
      }
      .trad {
        font-family: "Songti SC", "Noto Serif SC", "STSong", "SimSun", serif;
        font-size: 15px;
        color: #8f8175;
      }
      .star {
        all: unset;
        cursor: pointer;
        margin-left: auto;
        font-size: 19px;
        line-height: 1;
        color: #b3a495;
        padding: 2px 4px;
        border-radius: 6px;
      }
      .star:hover { color: #b5342a; background: rgba(181, 52, 42, .08); }
      .star.saved { color: #c8912c; }
      .entry { margin-top: 7px; }
      .pinyin {
        font-size: 14px;
        letter-spacing: .015em;
        font-family: "Charis SIL", "Doulos SIL", "Gentium Plus", "Times New Roman", serif;
      }
      .pinyin .sep { color: #c9bbae; margin: 0 2px; }
      .tone-1 { color: #c0392b; }
      .tone-2 { color: #b9770e; }
      .tone-3 { color: #2e7d32; }
      .tone-4 { color: #2c6aa0; }
      .tone-5 { color: #8a7f74; }
      .senses { list-style: none; margin: 4px 0 0; padding: 0; }
      .senses li {
        position: relative;
        padding-left: 11px;
        margin: 2px 0;
        color: #3a322c;
      }
      .senses li::before {
        content: "";
        position: absolute;
        left: 0;
        top: .58em;
        width: 4px; height: 4px;
        border-radius: 50%;
        background: #c9a15e;
      }
      .more { color: #9a8c7e; font-size: 11.5px; margin-top: 2px; }
      .divider { height: 1px; background: rgba(50,38,30,.10); margin: 11px 0 9px; }
      .bd-title {
        font-size: 10.5px;
        text-transform: uppercase;
        letter-spacing: .09em;
        color: #a29486;
        margin-bottom: 5px;
      }
      .bd-row { display: flex; align-items: baseline; gap: 8px; padding: 2px 0; }
      .bd-char {
        font-family: "Songti SC", "Noto Serif SC", "STSong", "SimSun", serif;
        font-size: 19px;
        width: 24px;
        flex: 0 0 24px;
      }
      .bd-pinyin { font-size: 12px; flex: 0 0 auto; min-width: 54px; }
      .bd-def {
        font-size: 12px;
        color: #6f6256;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .bd-empty { color: #b3a495; font-size: 12px; }
      .foot {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-top: 10px;
        font-size: 10.5px;
        color: #a29486;
      }
      .foot a {
        color: #9a5b3f;
        text-decoration: none;
        border-bottom: 1px solid rgba(154, 91, 63, .3);
      }
      .foot a:hover { color: #b5342a; }
      .credit { margin-left: auto; }
      .loading { color: #8a7f74; font-size: 12.5px; margin-top: 6px; }
    `;

    function createHost() {
      if (host && host.isConnected) return;
      host = document.createElement('div');
      host.id = 'zh-reader-tooltip-host';
      host.setAttribute('data-zh-reader-ui', '');
      Object.assign(host.style, {
        position: 'fixed',
        left: '0px',
        top: '0px',
        zIndex: '2147483647',
        display: 'none',
        pointerEvents: 'auto',
      });
      shadow = host.attachShadow({ mode: 'open' });
      styleEl = document.createElement('style');
      styleEl.textContent = TOOLTIP_CSS;
      shadow.appendChild(styleEl);
      host.addEventListener('pointerenter', () => clearTimeout(hideTimer));
      host.addEventListener('pointerleave', () => scheduleHide(240));
      (document.documentElement || document.body).appendChild(host);
    }

    function el(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text != null) node.textContent = text;
      return node;
    }

    function pinyinEl(pinyin, className = 'pinyin') {
      const container = el('div', className);
      const syllables = NS.DICT.pinyinSyllables(pinyin);
      syllables.forEach((syllable, index) => {
        if (index) container.appendChild(el('span', 'sep', ' '));
        const span = el('span', settings.toneColors ? `tone-${syllable.tone}` : '', syllable.text);
        container.appendChild(span);
      });
      return container;
    }

    function placeTooltip(anchor) {
      if (!host) return;
      const margin = 12;
      const rect = host.getBoundingClientRect();
      let left = anchor.x + 16;
      let top = anchor.y + 20;
      if (left + rect.width > window.innerWidth - margin) left = anchor.x - rect.width - 16;
      if (top + rect.height > window.innerHeight - margin) top = anchor.y - rect.height - 18;
      left = NS.clamp(left, margin, Math.max(margin, window.innerWidth - rect.width - margin));
      top = NS.clamp(top, margin, Math.max(margin, window.innerHeight - rect.height - margin));
      host.style.left = Math.round(left) + 'px';
      host.style.top = Math.round(top) + 'px';
    }

    function showTooltip() {
      if (!host) return;
      host.style.display = 'block';
      placeTooltip(currentAnchor);
    }

    function buildCard(word, entries) {
      const card = el('div', 'card');
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-live', 'polite');

      const head = el('div', 'head');
      const wordline = el('div', 'wordline');
      wordline.appendChild(el('span', 'word', word));
      const traditional = entries[0] && entries[0][0];
      if (settings.showTraditional && traditional && traditional !== word) {
        wordline.appendChild(el('span', 'trad', traditional));
      }
      head.appendChild(wordline);

      const star = el('button', 'star', savedSet.has(word) ? '★' : '☆');
      star.type = 'button';
      star.title = savedSet.has(word) ? 'Saved — click to remove' : 'Save this word';
      star.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        toggleSave();
      });
      head.appendChild(star);
      card.appendChild(head);

      const visibleEntries = entries.slice(0, 4);
      visibleEntries.forEach(([trad, pinyin, defs]) => {
        const entry = el('div', 'entry');
        entry.appendChild(pinyinEl(pinyin));
        const list = el('ul', 'senses');
        const shown = defs.slice(0, 6);
        for (const def of shown) list.appendChild(el('li', '', def));
        entry.appendChild(list);
        if (defs.length > shown.length) {
          entry.appendChild(el('div', 'more', `+${defs.length - shown.length} more sense${defs.length - shown.length > 1 ? 's' : ''}`));
        }
        card.appendChild(entry);
      });
      if (entries.length > visibleEntries.length) {
        card.appendChild(el('div', 'more', `+${entries.length - visibleEntries.length} more reading${entries.length - visibleEntries.length > 1 ? 's' : ''}`));
      }

      let breakdownEl = null;
      if (settings.charBreakdown && Array.from(word).length > 1) {
        card.appendChild(el('div', 'divider'));
        const breakdown = el('div', 'breakdown');
        breakdown.appendChild(el('div', 'bd-title', 'Characters'));
        breakdownEl = el('div', 'bd-rows', '');
        breakdown.appendChild(breakdownEl);
        card.appendChild(breakdown);
      }

      const foot = el('div', 'foot');
      const link = el('a', '', 'MDBG ↗');
      link.href = NS.mdbgWordUrl(word);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      foot.appendChild(link);
      foot.appendChild(el('span', 'credit', 'CC-CEDICT'));
      card.appendChild(foot);

      cardEl = card;
      return { card, breakdownEl };
    }

    async function fillBreakdown(container, word, requestId) {
      const chars = [...new Set(Array.from(word))].slice(0, MAX_BREAKDOWN_CHARS);
      const results = await Promise.all(chars.map((ch) => getEntries(ch).catch(() => null)));
      if (requestId !== currentRequest || !container.isConnected) return;
      container.textContent = '';
      chars.forEach((ch, index) => {
        const entries = results[index];
        const row = el('div', 'bd-row');
        row.appendChild(el('span', 'bd-char', ch));
        if (entries && entries.length) {
          const [, pinyin, defs] = entries[0];
          const pinyinWrap = pinyinEl(pinyin, 'bd-pinyin');
          row.appendChild(pinyinWrap);
          const def = (defs[0] || '').replace(/\s+/g, ' ').trim();
          row.appendChild(el('span', 'bd-def', def.length > 44 ? def.slice(0, 43) + '…' : def));
          row.title = entries.map(([, p, d]) => `${p} — ${d.join('; ')}`).join('\n');
        } else {
          row.appendChild(el('span', 'bd-empty', 'no entry'));
        }
        container.appendChild(row);
      });
    }

    async function showWord(word, anchor, range) {
      const requestId = ++currentRequest;
      currentWord = word;
      currentAnchor = anchor;
      currentRange = range || null;
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
      ensureSaved();

      createHost();
      host.style.display = 'block';

      if (range) setHighlightRange(range);

      const entries = await getEntries(word);
      if (requestId !== currentRequest) return;
      if (!entries || !entries.length) {
        const card = el('div', 'card');
        card.appendChild(el('div', 'word', word));
        card.appendChild(el('div', 'loading', 'No CC-CEDICT entry found for this word.'));
        const foot = el('div', 'foot');
        const link = el('a', '', 'Search MDBG ↗');
        link.href = NS.mdbgWordUrl(word);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        foot.appendChild(link);
        card.appendChild(foot);
        cardEl = card;
        shadow.replaceChildren(styleEl, card);
        showTooltip();
        return;
      }

      const { card, breakdownEl } = buildCard(word, entries);
      shadow.replaceChildren(styleEl, card);
      showTooltip();
      if (breakdownEl) {
        fillBreakdown(breakdownEl, word, requestId).then(() => {
          if (requestId === currentRequest && host && host.style.display !== 'none') {
            placeTooltip(currentAnchor);
          }
        });
      }
    }

    // -----------------------------------------------------------------------
    // Hit testing
    // -----------------------------------------------------------------------

    function lookupAtPoint(x, y) {
      if (!indexSet) return null;
      let range = null;
      if (document.caretRangeFromPoint) {
        range = document.caretRangeFromPoint(x, y);
      } else if (document.caretPositionFromPoint) {
        const pos = document.caretPositionFromPoint(x, y);
        if (pos) {
          range = document.createRange();
          range.setStart(pos.offsetNode, pos.offset);
          range.collapse(true);
        }
      }
      if (!range || !range.startContainer || range.startContainer.nodeType !== Node.TEXT_NODE) return null;
      const node = range.startContainer;
      if (!node.isConnected) return null;
      const parent = node.parentElement;
      if (parent && parent.closest('[data-zh-reader-ui]')) return null;
      const text = node.nodeValue;
      if (!text) return null;
      const offset = range.startOffset;

      if (mode === 'character') {
        let i = Math.max(0, Math.min(offset, text.length - 1));
        if (!NS.DICT.isHanChar(text[i])) {
          if (i > 0 && NS.DICT.isHanChar(text[i - 1])) i -= 1;
          else return null;
        }
        const word = text[i];
        if (!hasWord(word)) return null;
        const charRange = document.createRange();
        charRange.setStart(node, i);
        charRange.setEnd(node, i + 1);
        return { word, node, start: i, len: 1, range: charRange };
      }

      const hit = NS.DICT.findWordAt(text, offset, hasWord, NS.DICT.MAX_KEY_LEN);
      if (!hit) return null;
      const wordRange = document.createRange();
      wordRange.setStart(node, hit.start);
      wordRange.setEnd(node, hit.start + hit.len);
      return { ...hit, node, range: wordRange };
    }

    // -----------------------------------------------------------------------
    // Event handling
    // -----------------------------------------------------------------------

    function isInsideTooltip(event) {
      if (!host) return false;
      if (event.target === host) return true;
      try {
        return typeof event.composedPath === 'function' && event.composedPath().includes(host);
      } catch {
        return false;
      }
    }

    function scheduleHide(delay = 160) {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => hideNow(), delay);
    }

    function hideNow() {
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
      pendingHit = null;
      currentRequest++;
      currentWord = null;
      currentRange = null;
      clearHighlight();
      if (host) host.style.display = 'none';
    }

    function processMove() {
      rafPending = false;
      if (!enabled) return;
      if (!indexSet) {
        ensureIndex().then((set) => {
          if (set) processMove();
        });
        return;
      }
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) {
        scheduleHide(120);
        return;
      }
      const hit = lookupAtPoint(lastMouse.x, lastMouse.y);
      if (!hit) {
        scheduleHide(180);
        return;
      }
      if (host && host.style.display !== 'none' && currentWord === hit.word && currentRange) {
        clearTimeout(hideTimer);
        return;
      }
      clearTimeout(showTimer);
      pendingHit = hit;
      const anchor = { x: lastMouse.x, y: lastMouse.y };
      showTimer = setTimeout(() => {
        if (pendingHit !== hit) return;
        showWord(hit.word, anchor, hit.range);
      }, hoverDelay);
    }

    function onMouseMove(event) {
      if (isInsideTooltip(event)) {
        clearTimeout(hideTimer);
        return;
      }
      lastMouse = { x: event.clientX, y: event.clientY };
      if (!enabled) return;
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(processMove);
    }

    function onKeyDown(event) {
      if (event.key === 'Escape') hideNow();
    }

    function attach() {
      if (attached) return;
      attached = true;
      enabled = settings.hoverEnabled;
      hoverDelay = settings.hoverDelay;
      mode = settings.lookupMode;
      document.addEventListener('mousemove', onMouseMove, { passive: true });
      document.addEventListener('keydown', onKeyDown, true);
      document.addEventListener('mouseleave', hideNow);
      window.addEventListener('scroll', hideNow, { passive: true });
      window.addEventListener('resize', hideNow);
      if ('requestIdleCallback' in window) {
        requestIdleCallback(() => ensureIndex(), { timeout: 2500 });
      } else {
        setTimeout(() => ensureIndex(), 1200);
      }
      ensureSaved();
      if (!savedListenerAdded) {
        savedListenerAdded = true;
        chrome.storage.onChanged.addListener((changes, area) => {
          if ((area === 'local' || area === 'sync') && changes.savedWords) {
            const list = Array.isArray(changes.savedWords.newValue) ? changes.savedWords.newValue : [];
            savedSet = new Set(list.map((w) => w.w));
            updateStar();
          }
        });
      }
    }

    function detach() {
      if (!attached) return;
      attached = false;
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mouseleave', hideNow);
      window.removeEventListener('scroll', hideNow);
      window.removeEventListener('resize', hideNow);
      hideNow();
    }

    function setSettings(next) {
      settings = NS.normalizeSettings(next);
      hoverDelay = settings.hoverDelay;
      mode = settings.lookupMode;
      enabled = settings.hoverEnabled;
      if (enabled) attach();
      else {
        detach();
        attached = false;
      }
      if (!settings.hoverEnabled) hideNow();
    }

    async function lookupText(rawText) {
      const text = String(rawText || '').trim();
      if (!text) return false;
      const ready = await ensureIndex();
      if (!ready) return false;
      const hit = NS.DICT.lookupSelection(text, hasWord, NS.DICT.MAX_KEY_LEN);
      if (!hit) {
        hideNow();
        return false;
      }

      let anchor = { ...lastMouse };
      let range = null;
      try {
        const selection = window.getSelection();
        if (selection && selection.rangeCount && !selection.isCollapsed) {
          const rect = selection.getRangeAt(0).getBoundingClientRect();
          if (rect && (rect.width || rect.height)) {
            anchor = { x: rect.left + Math.min(60, rect.width / 2), y: rect.bottom };
          }
          range = selection.getRangeAt(0).cloneRange();
          if (range.collapsed) range = null;
        }
      } catch {
        range = null;
      }

      setSettings(await getSettings());
      showWord(hit.word, anchor, range);
      return true;
    }

    return {
      attach,
      detach,
      setSettings,
      lookupText,
      hide: hideNow,
      preload: ensureIndex,
      isEnabled: () => enabled,
    };
  };
})();

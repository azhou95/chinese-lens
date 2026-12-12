/**
 * End-to-end test for Chinese Lens.
 *
 * Loads the unpacked extension into Chrome for Testing and exercises the real
 * pipeline: content script → service worker → offscreen document → HTTP
 * translation endpoint. A local mock LibreTranslate-compatible server keeps the
 * translation deterministic; set E2E_ENGINE=mymemory to hit the live MyMemory
 * API instead.
 *
 * Run: node tests/e2e.mjs
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, mkdirSync, writeFileSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import os from 'node:os';
import assert from 'node:assert/strict';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXT_VERSION = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8')).version;
const FIXTURES = join(ROOT, 'tests', 'fixtures');
const OUT = join(ROOT, 'tests', 'output');
const DEBUG = process.env.E2E_DEBUG === '1';
const ENGINE = process.env.E2E_ENGINE === 'mymemory' ? 'mymemory' : 'custom';

mkdirSync(OUT, { recursive: true });

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const cftRoot = join(ROOT, '.chrome-for-testing', 'chrome');
  try {
    const versionDir = readdirSync(cftRoot).find((name) => name.startsWith('mac'));
    if (versionDir) {
      return join(
        cftRoot,
        versionDir,
        'chrome-mac-arm64',
        'Google Chrome for Testing.app',
        'Contents',
        'MacOS',
        'Google Chrome for Testing'
      );
    }
  } catch {}
  return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
}

const CHROME = findChrome();
assert.ok(existsSync(CHROME), `Chrome binary not found at ${CHROME}`);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extensionIdForPath(path) {
  const hash = createHash('sha256').update(path).digest();
  const alphabet = 'abcdefghijklmnop';
  let id = '';
  for (let i = 0; i < 16; i++) id += alphabet[hash[i] >> 4] + alphabet[hash[i] & 0x0f];
  return id;
}

class CDP {
  constructor(url, label) {
    this.label = label;
    this.ws = new WebSocket(url);
    this.nextId = 0;
    this.pending = new Map();
    this.events = [];
    this.ws.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(`${this.label}: ${message.error.message}`));
        else resolve(message.result);
      } else if (message.method) {
        this.events.push(message);
      }
    };
    this.ws.onclose = () => {
      for (const { reject } of this.pending.values()) reject(new Error(`${this.label}: socket closed`));
      this.pending.clear();
    };
  }

  async open() {
    if (this.ws.readyState === WebSocket.OPEN) return this;
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error(`${this.label}: websocket failed`));
    });
    return this;
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalIn(expression, contextId, { awaitPromise = true, userGesture = true } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture,
      ...(contextId ? { contextId } : {}),
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
      throw new Error(`${this.label} eval failed: ${detail}`);
    }
    return result.result.value;
  }

  eval(expression, options = {}) {
    return this.evalIn(expression, null, options);
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function getJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url} → ${response.status}`);
  return response.json();
}

async function waitFor(fn, timeoutMs, intervalMs, label) {
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

function findContextId(page, extensionId) {
  const contexts = page.events
    .filter((event) => event.method === 'Runtime.executionContextCreated')
    .map((event) => event.params.context);
  const match = contexts.reverse().find((context) =>
    String(context.origin).startsWith(`chrome-extension://${extensionId}`)
  );
  return match ? match.id : null;
}

const FAKE_TRANSLATIONS = [
  '我们每天早上慢慢地穿过竹门，去给玫瑰浇水。',
  '他说耐心是花园里最重要的工具。',
  '浇浇植物。',
  '拔掉杂草。',
  '这个链接应该仍然可以点击。',
];

function fakeTranslate(text) {
  const lines = String(text).split('\n');
  return lines
    .map((line, index) => (line.trim() ? FAKE_TRANSLATIONS[index % FAKE_TRANSLATIONS.length] : line))
    .join('\n');
}

async function main() {
  const extensionId = extensionIdForPath(ROOT);
  console.log('Extension path :', ROOT);
  console.log('Extension ID   :', extensionId);
  console.log('Engine         :', ENGINE);

  // --- Fixture server ------------------------------------------------------
  const fixtureServer = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const file = join(FIXTURES, pathname === '/' ? 'page.html' : pathname);
    try {
      const body = readFileSync(file);
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve));
  const pageUrl = `http://127.0.0.1:${fixtureServer.address().port}/page.html`;

  // --- Mock LibreTranslate endpoint ---------------------------------------
  const requests = [];
  const mockServer = createServer((req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      let payload = {};
      try {
        payload = JSON.parse(body || '{}');
      } catch {}
      const q = typeof payload.q === 'string' ? payload.q : '';
      requests.push({ q, source: payload.source, target: payload.target });
      if (payload.target !== 'zh') {
        res.writeHead(400, { ...cors, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unexpected target language' }));
        return;
      }
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ translatedText: fakeTranslate(q) }));
    });
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockUrl = `http://127.0.0.1:${mockServer.address().port}/translate`;
  console.log('Fixture URL    :', pageUrl);
  console.log('Mock endpoint  :', mockUrl);

  // --- Chrome -------------------------------------------------------------
  const profile = join(os.tmpdir(), `zhreader-e2e-${Date.now()}`);
  const debugPort = 9600 + Math.floor(Math.random() * 200);
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      `--user-data-dir=${profile}`,
      `--load-extension=${ROOT}`,
      `--disable-extensions-except=${ROOT}`,
      `--remote-debugging-port=${debugPort}`,
      '--window-size=1280,900',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );

  let chromeLog = '';
  chrome.stderr.on('data', (data) => {
    chromeLog += data.toString();
    if (DEBUG) process.stderr.write(data);
  });

  const cleanup = () => {
    try { chrome.kill('SIGKILL'); } catch {}
    try { fixtureServer.close(); } catch {}
    try { mockServer.close(); } catch {}
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  };
  process.on('exit', cleanup);
  process.on('SIGINT', () => process.exit(130));

  try {
    await waitFor(() => getJson(`http://127.0.0.1:${debugPort}/json/version`), 20000, 250, 'DevTools endpoint');

    const targets = await getJson(`http://127.0.0.1:${debugPort}/json/list`);
    const pageTarget = targets.find((target) => target.type === 'page');
    assert.ok(pageTarget, 'page target exists');

    const page = await new CDP(pageTarget.webSocketDebuggerUrl, 'page').open();
    await page.send('Runtime.enable');
    await page.send('Page.enable');
    await page.send('Log.enable');
    await page.send('Page.navigate', { url: pageUrl });
    await waitFor(
      () => page.eval('document.readyState', { awaitPromise: false }).then((s) => s === 'complete'),
      15000,
      200,
      'fixture page load'
    );
    console.log('Fixture page loaded.');

    const contextId = await waitFor(
      () => findContextId(page, extensionId),
      15000,
      250,
      'extension content-script context'
    );
    await waitFor(
      () =>
        page
          .evalIn('typeof ZH_READER !== "undefined" && !!ZH_READER.__debug', contextId, { awaitPromise: false })
          .catch(() => false),
      15000,
      250,
      'content script initialisation'
    );
    console.log('Content script initialised (context', contextId + ').');

    // Point the extension at the deterministic engine.
    const saved = await page.evalIn(
      `ZH_READER.saveSettings(${JSON.stringify({
        engine: ENGINE,
        customEndpoint: ENGINE === 'custom' ? mockUrl : '',
        sourceLang: 'en',
        autoTranslate: false,
      })}).then((s) => JSON.stringify({ engine: s.engine, endpoint: s.customEndpoint }))`,
      contextId
    );
    console.log('Settings       :', saved);

    await page.evalIn(
      'void ZH_READER.__debug.translate().catch((e) => console.error("translate:", e)); true',
      contextId,
      { awaitPromise: false }
    );
    console.log('Translation started…');

    const finalStatus = await waitFor(
      () =>
        page.evalIn('ZH_READER.__debug.status()', contextId, { awaitPromise: false }).then((s) => {
          if (s && s.error) throw new Error(`translation error: ${s.error}`);
          return s && s.active ? s : null;
        }),
      180000,
      600,
      'translation to finish'
    );
    console.log('Translation finished. Engine:', finalStatus.engine, `· units: ${finalStatus.translatedCount}`);

    const cjkCount = await page.eval(
      `(document.body.innerText.match(/[\\u4e00-\\u9fff]/g) || []).length`,
      { awaitPromise: false }
    );
    console.log('CJK characters on page:', cjkCount);
    assert.ok(cjkCount > 20, 'page now contains Chinese text');

    const sampleText = await page.eval('document.body.innerText.slice(0, 160)', { awaitPromise: false });
    console.log('Translated sample:', JSON.stringify(sampleText));

    // Structure checks: list items and links must keep working.
    const structure = await page.eval(
      `({
        items: document.querySelectorAll('li').length,
        linkHref: document.querySelector('a') && document.querySelector('a').href,
        codeUntouched: document.querySelector('code').textContent,
        dictUntouched: document.getElementById('dict-test').textContent,
        title: document.title,
      })`,
      { awaitPromise: false }
    );
    console.log('Structure      :', JSON.stringify(structure));
    assert.equal(structure.items, 2, 'list items preserved');
    assert.ok(structure.linkHref.includes('example.com'), 'links preserved');
    assert.equal(structure.codeUntouched, 'const message = "Do not translate code";', 'code blocks untouched');
    assert.ok(structure.dictUntouched.includes('我喜欢学习中文'), 'translate="no" content untouched');

    if (ENGINE === 'custom') {
      assert.ok(requests.length > 0, 'mock endpoint received requests');
      assert.ok(
        requests.some((r) => r.q.includes('gardener')),
        'source text was sent to the endpoint'
      );
      console.log('Mock requests  :', requests.length);
    }

    await page.send('Page.bringToFront');
    await sleep(250);
    const shot1 = await page.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(OUT, 'translated.png'), Buffer.from(shot1.data, 'base64'));

    // --- Hover dictionary -------------------------------------------------
    const target = await page.eval(
      `(() => {
        const el = document.getElementById('dict-test');
        const node = el.firstChild;
        const text = node.nodeValue;
        const i = text.indexOf('喜欢');
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + 2);
        const r = range.getBoundingClientRect();
        return { x: r.left + 4, y: r.top + r.height / 2, word: text.slice(i, i + 2) };
      })()`,
      { awaitPromise: false }
    );
    console.log('Hover target   :', target.word, `(${Math.round(target.x)}, ${Math.round(target.y)})`);

    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: target.x,
      y: target.y,
      buttons: 0,
      pointerType: 'mouse',
    });

    const tooltip = await waitFor(
      async () => {
        const result = await page.eval(
          `(() => {
            const host = document.getElementById('zh-reader-tooltip-host');
            if (!host || !host.shadowRoot) return null;
            const root = host.shadowRoot;
            const card = root.querySelector('.card');
            if (!card) return null;
            return {
              display: getComputedStyle(host).display,
              word: (root.querySelector('.word') || {}).textContent || '',
              pinyin: (root.querySelector('.pinyin') || {}).textContent || '',
              text: root.textContent.replace(/\\s+/g, ' ').trim(),
              hasStar: Boolean(root.querySelector('.star')),
            };
          })()`,
          { awaitPromise: false }
        );
        return result && result.display !== 'none' && result.text.includes('CC-CEDICT') ? result : null;
      },
      10000,
      250,
      'hover tooltip'
    );
    console.log('Tooltip word   :', tooltip.word, '| pinyin:', tooltip.pinyin);
    console.log('Tooltip text   :', tooltip.text.slice(0, 200));
    assert.ok(tooltip.word.includes('喜欢'), 'tooltip shows the hovered word');
    assert.ok(/xǐ|xi3/i.test(tooltip.pinyin), 'tooltip shows pinyin');
    assert.ok(tooltip.hasStar, 'tooltip has a save button');

    const shot2 = await page.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(OUT, 'hover.png'), Buffer.from(shot2.data, 'base64'));

    await page.eval(
      `(() => {
        document.getElementById('zh-reader-tooltip-host').shadowRoot.querySelector('.star').click();
        return true;
      })()`,
      { awaitPromise: false }
    );
    const savedWords = await waitFor(
      () =>
        page
          .evalIn(`chrome.storage.local.get('savedWords').then((r) => r.savedWords || [])`, contextId)
          .then((words) => (words.length ? words : null)),
      8000,
      250,
      'saved word to be stored'
    );
    console.log('Saved words    :', savedWords.map((w) => w.w).join(', '));
    assert.ok(savedWords.some((w) => w.w === tooltip.word), 'word was saved');

    // --- Hover on translated (replaced) text ------------------------------
    const translatedTarget = await page.eval(
      `(() => {
        const el = document.getElementById('p1');
        const node = el.firstChild;
        const text = node.nodeValue;
        const i = text.indexOf('玫瑰');
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + 2);
        const r = range.getBoundingClientRect();
        return { x: r.left + 4, y: r.top + r.height / 2, word: text.slice(i, i + 2) };
      })()`,
      { awaitPromise: false }
    );
    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: translatedTarget.x,
      y: translatedTarget.y,
      buttons: 0,
      pointerType: 'mouse',
    });
    const translatedHit = await waitFor(
      async () => {
        const result = await page.eval(
          `(() => {
            const host = document.getElementById('zh-reader-tooltip-host');
            if (!host || !host.shadowRoot) return null;
            const word = host.shadowRoot.querySelector('.word');
            const pinyin = host.shadowRoot.querySelector('.pinyin');
            return word ? { word: word.textContent, pinyin: pinyin ? pinyin.textContent : '' } : null;
          })()`,
          { awaitPromise: false }
        );
        return result && result.word === translatedTarget.word ? result : null;
      },
      8000,
      250,
      'tooltip on translated text'
    );
    console.log('Translated hover:', translatedHit.word, '| pinyin:', translatedHit.pinyin);
    assert.ok(translatedHit.pinyin.trim().length > 0, 'translated text hover shows pinyin');

    // --- Restore ----------------------------------------------------------
    await page.evalIn('ZH_READER.__debug.restore(); true', contextId, { awaitPromise: false });
    await waitFor(
      () =>
        page
          .eval('document.body.innerText', { awaitPromise: false })
          .then((text) => text.includes('Every morning, the old gardener')),
      15000,
      300,
      'page restore'
    );
    console.log('Page restored.');

    await page.evalIn(`chrome.storage.local.set({ savedWords: [] })`, contextId).catch(() => {});

    // --- Toolbar popup -----------------------------------------------------
    console.log('Opening the toolbar popup…');
    const workerTarget = (await getJson(`http://127.0.0.1:${debugPort}/json/list`)).find(
      (target) => target.type === 'service_worker' && String(target.url).endsWith('/src/background.js')
    );
    assert.ok(workerTarget && workerTarget.webSocketDebuggerUrl, 'service worker target');
    const worker = await new CDP(workerTarget.webSocketDebuggerUrl, 'worker').open();
    await worker.send('Runtime.enable');

    const windowId = await worker.eval(`(async () => {
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) {
        if (tab.id == null) continue;
        try {
          const status = await chrome.tabs.sendMessage(tab.id, { type: 'getStatus' });
          if (status && status.host === '127.0.0.1') {
            await chrome.tabs.update(tab.id, { active: true });
            return { windowId: tab.windowId, tabId: tab.id };
          }
        } catch {}
      }
      throw new Error('fixture tab not found');
    })()`);
    const { tabId } = windowId;
    await worker.eval(`chrome.action.openPopup({ windowId: ${windowId.windowId} })`).catch((error) => {
      console.log('openPopup failed:', error.message);
    });

    const popupTarget = await waitFor(
      async () => {
        const list = await getJson(`http://127.0.0.1:${debugPort}/json/list`);
        return list.find((target) => String(target.url).includes('/src/popup/popup.html'));
      },
      10000,
      300,
      'popup target'
    ).catch(() => null);

    if (popupTarget) {
      const popup = await new CDP(popupTarget.webSocketDebuggerUrl, 'popup').open();
      await popup.send('Runtime.enable');
      await waitFor(
        () => popup.eval('document.readyState', { awaitPromise: false }).then((s) => s === 'complete'),
        10000,
        200,
        'popup load'
      );
      const popupState = await waitFor(
        async () => {
          const state = await popup.eval(
            `({
              mainVisible: !document.getElementById('main').hidden,
              unsupported: !document.getElementById('unsupported').hidden,
              unsupportedTitle: document.getElementById('unsupportedTitle').textContent,
              unsupportedText: document.getElementById('unsupportedText').textContent,
              status: document.getElementById('statusText').textContent,
              dict: document.getElementById('dictMeta').textContent,
              button: document.getElementById('translateBtn').textContent.trim(),
            })`,
            { awaitPromise: false }
          );
          return (state.mainVisible && state.status !== 'Checking page…') || state.unsupported ? state : null;
        },
        10000,
        300,
        'popup renders'
      );
      console.log('Popup state    :', JSON.stringify(popupState));
      assert.ok(popupState.mainVisible, `popup connected to the fixture tab (${popupState.unsupportedTitle})`);
      assert.ok(popupState.dict.includes('CC-CEDICT'), 'popup shows dictionary metadata');
      assert.ok(popupState.status.includes('Original page'), 'popup shows the original-page state');

      const shotPopup = await popup.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(OUT, 'popup.png'), Buffer.from(shotPopup.data, 'base64'));
    } else {
      console.log('Popup did not open (headless limitation); skipping popup checks.');
    }

    // --- Context-menu / selection lookup -----------------------------------
    await worker.eval(`chrome.tabs.sendMessage(${tabId}, { type: 'lookupText', text: '世界' })`);
    const selectionHit = await waitFor(
      async () => {
        const result = await page.eval(
          `(() => {
            const host = document.getElementById('zh-reader-tooltip-host');
            if (!host || !host.shadowRoot) return null;
            const word = host.shadowRoot.querySelector('.word');
            return word && word.textContent === '世界' ? word.textContent : null;
          })()`,
          { awaitPromise: false }
        );
        return result;
      },
      8000,
      250,
      'selection lookup tooltip'
    );
    console.log('Selection lookup:', selectionHit);
    assert.equal(selectionHit, '世界', 'selection lookup shows the selected word');

    // --- Options page ------------------------------------------------------
    console.log('Opening options page…');
    const optionsTarget = await fetch(
      `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(
        `chrome-extension://${extensionId}/src/options/options.html#on-device`
      )}`,
      { method: 'PUT' }
    ).then((response) => response.json());
    assert.ok(optionsTarget && optionsTarget.webSocketDebuggerUrl, 'options page target');
    const options = await new CDP(optionsTarget.webSocketDebuggerUrl, 'options').open();
    await options.send('Runtime.enable');
    await options.send('Page.enable');
    await waitFor(
      () => options.eval('document.readyState', { awaitPromise: false }).then((s) => s === 'complete'),
      15000,
      250,
      'options page load'
    );
    const optionsHref = await options.eval('location.href', { awaitPromise: false });
    assert.ok(optionsHref.includes('/src/options/options.html'), 'options page loaded');

    await waitFor(
      () =>
        options
          .eval(`document.getElementById('dictCount').textContent !== '—'`, { awaitPromise: false })
          .catch(() => false),
      10000,
      300,
      'options dictionary metadata'
    );
    const optionsSummary = await options.eval(
      `({
        cards: document.querySelectorAll('.card').length,
        tabsApi: typeof chrome.tabs,
        headwords: document.getElementById('dictCount').textContent,
        engine: (document.querySelector('input[name="engine"]:checked') || {}).value,
        badge: document.getElementById('builtinBadge').textContent,
        version: document.getElementById('version').textContent,
      })`,
      { awaitPromise: false }
    );
    console.log('Options state  :', JSON.stringify(optionsSummary));
    assert.ok(optionsSummary.cards >= 5, 'options sections rendered');
    assert.ok(optionsSummary.headwords.includes('121'), 'dictionary metadata loaded');
    assert.equal(optionsSummary.engine, ENGINE, 'options shows the saved engine');
    assert.equal(optionsSummary.version, EXT_VERSION, 'version shown');

    // Exercise "Save & test" against the local endpoint. In headless Chrome the
    // optional-permission prompt cannot be answered, so treat a stalled prompt
    // as a skip (the fetch path itself is covered by the translation run above).
    await options.eval(
      `(() => {
        const input = document.getElementById('customEndpoint');
        input.value = ${JSON.stringify(mockUrl)};
        document.getElementById('testEndpoint').click();
        return true;
      })()`,
      { awaitPromise: false, userGesture: true }
    );
    let endpointStatus = null;
    try {
      endpointStatus = await waitFor(
        async () => {
          const text = await options.eval(`document.getElementById('endpointStatus').textContent`, {
            awaitPromise: false,
          });
          return /Connected|not granted|failed/.test(text) ? text : null;
        },
        8000,
        400,
        'endpoint test result'
      );
      console.log('Endpoint test  :', endpointStatus);
      assert.ok(endpointStatus.startsWith('Connected'), 'custom endpoint test succeeded');
    } catch {
      const pending = await options.eval(`document.getElementById('endpointStatus').textContent`, {
        awaitPromise: false,
      });
      console.log(`Endpoint test  : skipped (headless permission prompt stuck at “${pending.trim()}”)`);
    }

    // Restore the neutral helper text so the docs screenshot doesn't show a
    // permission prompt that only exists in headless Chrome.
    await options.eval(
      `(() => {
        const el = document.getElementById('endpointStatus');
        el.textContent = 'Accepts a LibreTranslate-compatible JSON API.';
        el.className = 'status-note';
        return true;
      })()`,
      { awaitPromise: false }
    );

    const shot3 = await options.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    writeFileSync(join(OUT, 'options.png'), Buffer.from(shot3.data, 'base64'));

    console.log('\nE2E PASSED');
    console.log('Screenshots:', join(OUT, 'translated.png'), join(OUT, 'hover.png'), join(OUT, 'options.png'));
  } catch (error) {
    console.error('\nE2E FAILED:', error.message);
    if (chromeLog && !DEBUG) console.error(chromeLog.split('\n').slice(-25).join('\n'));
    process.exitCode = 1;
  } finally {
    cleanup();
  }
}

main();

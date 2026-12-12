/**
 * Optional on-device translation check for Chrome for Testing.
 *
 * Chrome for Testing ships without component-updater keys, so it usually cannot
 * download language packs (the progress bar stays at 2%). This script detects
 * that, reports a skip, and exits successfully. Use tests/builtin-system.mjs to
 * verify the platform Translator API with regular Chrome.
 *
 * Run: node tests/builtin.mjs
 */
import { spawn } from 'node:child_process';
import { readdirSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import assert from 'node:assert/strict';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'tests', 'output');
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 0;
    this.pending = new Map();
    this.ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      }
    };
  }
  async open() {
    if (this.ws.readyState === WebSocket.OPEN) return this;
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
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
  async eval(expression, { awaitPromise = true, userGesture = true } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  }
}

async function getJson(url) {
  const response = await fetch(url);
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

const profile = join(os.tmpdir(), `zhreader-builtin-${Date.now()}`);
const debugPort = 9300 + Math.floor(Math.random() * 100);
const chrome = spawn(
  findChrome(),
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    `--user-data-dir=${profile}`,
    `--load-extension=${ROOT}`,
    `--disable-extensions-except=${ROOT}`,
    `--remote-debugging-port=${debugPort}`,
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] }
);
chrome.stderr.on('data', (d) => {
  if (process.env.E2E_DEBUG === '1') process.stderr.write(d);
});

try {
  await waitFor(() => getJson(`http://127.0.0.1:${debugPort}/json/version`), 20000, 250, 'devtools');
  const target = await waitFor(
    async () => {
      const list = await getJson(`http://127.0.0.1:${debugPort}/json/list`);
      return list.find((t) => String(t.url).includes('/src/options/options.html'));
    },
    15000,
    300,
    'options page'
  );
  const page = await new CDP(target.webSocketDebuggerUrl).open();
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await waitFor(
    () => page.eval('document.readyState === "complete"', { awaitPromise: false }),
    15000,
    250,
    'options ready'
  );

  const availability = await page.eval(
    `Translator.availability({ sourceLanguage: 'en', targetLanguage: 'zh' })`
  );
  console.log('Availability (en→zh):', availability);
  if (availability === 'unavailable' || availability === 'unsupported') {
    console.log('SKIPPED: on-device translation is not supported in this environment.');
    process.exit(0);
  }

  if (availability !== 'available') {
    console.log('Starting language-pack download via the options button…');
    await page.eval(`document.getElementById('downloadPack').click(); true`, { awaitPromise: false });

    const deadline = Date.now() + 240000;
    let lastWidth = '';
    let stalledSince = Date.now();
    let ready = false;

    while (Date.now() < deadline) {
      const state = await page.eval(
        `({
          badge: document.getElementById('builtinBadge').textContent,
          status: document.getElementById('packStatus').textContent,
          width: document.querySelector('#packProgress i').style.width,
        })`,
        { awaitPromise: false }
      );
      if (state.width !== lastWidth) {
        lastWidth = state.width;
        stalledSince = Date.now();
        console.log(`  ${state.badge} · ${state.width}`);
      }
      if (state.badge === 'Ready') {
        ready = true;
        break;
      }
      if (state.badge === 'Download failed' || state.badge === 'Unavailable') {
        throw new Error(`${state.badge}: ${state.status}`);
      }
      if (Date.now() - stalledSince > 60000) {
        console.log(
          '\nSKIPPED: the language-pack download did not progress. Chrome for Testing\n' +
            'cannot fetch translation models; run the same check in regular Chrome or\n' +
            'use tests/builtin-system.mjs.'
        );
        process.exit(0);
      }
      await sleep(2000);
    }

    if (!ready) {
      console.log('SKIPPED: language pack did not finish downloading within 4 minutes.');
      process.exit(0);
    }
    console.log('Language pack installed.');
  }

  const translated = await page.eval(
    `(async () => {
      const t = await Translator.create({ sourceLanguage: 'en', targetLanguage: 'zh' });
      return t.translate('The quiet garden is full of roses.');
    })()`
  );
  console.log('Translation:', translated);
  assert.ok(/[\u4e00-\u9fff]/.test(translated), 'on-device output contains Chinese');

  const shot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  writeFileSync(join(OUT, 'builtin-ready.png'), Buffer.from(shot.data, 'base64'));

  console.log('\nBUILTIN PASSED');
} catch (error) {
  console.error('\nBUILTIN FAILED:', error.message);
  process.exitCode = 1;
} finally {
  chrome.kill('SIGKILL');
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}

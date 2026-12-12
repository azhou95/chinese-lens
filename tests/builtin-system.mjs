/**
 * Platform check for Chrome's built-in Translator API using regular Chrome
 * (Chrome for Testing cannot download language packs because it has no
 * component-updater keys).
 *
 * Run: node tests/builtin-system.mjs
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';

const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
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
  async eval(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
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
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {}
    await sleep(intervalMs);
  }
  throw new Error('Timeout: ' + label);
}

const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><title>Translator test</title><p>Hello.</p>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

const profile = join(os.tmpdir(), `zhreader-translator-${Date.now()}`);
const port = 9200 + Math.floor(Math.random() * 100);
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] }
);
if (process.env.E2E_DEBUG === '1') chrome.stderr.on('data', (d) => process.stderr.write(d));

try {
  await waitFor(() => getJson(`http://127.0.0.1:${port}/json/version`), 20000, 300, 'devtools');
  const targets = await getJson(`http://127.0.0.1:${port}/json/list`);
  const pageTarget = targets.find((t) => t.type === 'page');
  const page = await new CDP(pageTarget.webSocketDebuggerUrl).open();
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await page.send('Page.navigate', { url });
  await waitFor(async () => (await page.eval('document.readyState')) === 'complete', 15000, 250, 'load');

  const availability = await page.eval(
    `typeof Translator === 'undefined' ? 'no-api' : Translator.availability({ sourceLanguage: 'en', targetLanguage: 'zh' })`
  );
  console.log('Availability (en→zh):', availability);
  if (availability === 'unavailable' || availability === 'no-api') {
    console.log('Translator API unavailable in this Chrome. Skipping.');
    process.exit(0);
  }

  const start = Date.now();
  const result = await page.eval(`(async () => {
    const translator = await Translator.create({
      sourceLanguage: 'en',
      targetLanguage: 'zh',
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => {
          self.__progress = Math.round((e.loaded || 0) * 100);
        });
      },
    });
    const text = await translator.translate('Every morning, the old gardener waters the roses.');
    return { text, progress: self.__progress };
  })()`);
  console.log(`Ready in ${Math.round((Date.now() - start) / 1000)}s (progress ${result.progress}%)`);
  console.log('Translation:', result.text);
  if (!/[\u4e00-\u9fff]/.test(result.text)) throw new Error('No Chinese in output');
  console.log('\nSYSTEM TRANSLATOR PASSED');
} catch (error) {
  console.error('\nSYSTEM TRANSLATOR FAILED:', error.message);
  process.exitCode = 1;
} finally {
  chrome.kill('SIGKILL');
  server.close();
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}

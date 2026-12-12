# Chinese Lens

**Read the web in Chinese.** Chinese Lens translates any page into **Simplified Chinese**, then turns every character and phrase into a dictionary entry you can inspect with your cursor — pinyin, English definitions, tone colours, and a character breakdown. Built for learners who want more Chinese in their day.

The dictionary is **CC-CEDICT** — the same open dictionary used by MDBG — bundled inside the extension, so hover lookups are completely offline.

![A translated article](docs/screenshot-translated.png)
![Hovering a word](docs/screenshot-hover.png)

> **Status: 0.1, early prototype.** Everything in “Now” below works and is covered by an end-to-end browser test. Expect rough edges; the [roadmap](#roadmap) explains where it is going.

---

## Features

- **Page translation → 简体中文** using Chrome's built-in on-device translator, with cloud fallbacks.
- **Hover dictionary** with longest-match lookup (up to 12 characters), pinyin, multiple senses, and a character-by-character breakdown.
- **Tone-coloured pinyin**, traditional-form hints, and an MDBG link for every entry.
- **Save words** with ☆ and export them as CSV.
- **Per-site auto-translate**, keyboard shortcuts, context-menu lookup, and a right-click "look up selection".
- **Dynamic pages**: new content is translated as it appears.
- Hovering also works on pages that are already Chinese — no translation needed.

## Install (unpacked)

1. Use **Chrome 138 or newer** on desktop (Windows, macOS, or Linux).
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select this folder (the one containing `manifest.json`).
4. The preferences page opens automatically. Under **On-device translation**, click **Download language pack** (one time, ~a minute). After that, translation is private and works offline.
   - Prefer not to download a model? Choose **MyMemory cloud** instead; nothing else is required.
5. Open any English page and click the Chinese Lens icon → **翻译此页 Translate page**.

> If the extension was installed after a page loaded, reload that page once so the content script can attach.

## Using it

| Action | How |
| --- | --- |
| Translate / restore this page | Toolbar icon → **翻译此页**, or <kbd>Alt</kbd>+<kbd>T</kbd> |
| Hover lookup | Move the mouse over Chinese text; the longest CC-CEDICT match is underlined and shown |
| Save a word | Click **☆** in the tooltip |
| Toggle the hover dictionary | <kbd>Alt</kbd>+<kbd>H</kbd> |
| Look up a selection | Select text → right-click → **Look up “…”** |
| Auto-translate a site | Popup → **Auto-translate this site** |
| Change shortcut keys | `chrome://extensions/shortcuts` |

![Toolbar popup](docs/screenshot-popup.png)

## Translation engines

| Engine | Privacy | Notes |
| --- | --- | --- |
| **Chrome on-device** (recommended) | Text never leaves the machine | Needs Chrome 138+ and a one-time language-pack download. Free. |
| **MyMemory** | Text is sent to `api.mymemory.translated.net` | Free public API, ~500 characters per request, daily quota. Good fallback. |
| **Custom endpoint** | Text is sent to your server | Any LibreTranslate-compatible JSON API. The extension asks for host permission when you add it. |

`Automatic` (the default) tries on-device first, then MyMemory, and finally your custom endpoint if one is configured.

## The hover dictionary

- **121,800 headwords**, 121,743 hover keys, from the CC-CEDICT release dated 2026-12-11.
- Data is split into 256 shards (~40 KB each) plus a 1 MB `keys.txt` index, so a lookup fetches one shard instead of the whole 12 MB dictionary.
- Lookup is **longest-match**: hovering 喜欢 in 我喜欢学习中文 gives 喜欢, not 喜 or 欢. If no multi-character entry exists, single characters are used.
- Hovering a character shows its own entry plus a breakdown of the whole word.
- Everything is local: the extension never queries MDBG or any dictionary server.

## Privacy

- No analytics, no tracking, no accounts.
- **On-device engine**: page text stays in the browser.
- **Cloud engines**: only the text being translated is sent (MyMemory, or the endpoint you configure).
- Settings live in `chrome.storage.sync`; saved words live in `chrome.storage.local`. Both can be cleared from the preferences page or by removing the extension.
- The extension reads pages only to find and replace text nodes. It skips `<script>`, `<style>`, `<code>`, `<pre>`, form fields, `translate="no"`, and `contenteditable` regions.

## Permissions

| Permission | Why |
| --- | --- |
| `storage` | Settings and saved words |
| `contextMenus` | Right-click translate / look up |
| `offscreen` | Chrome's Translator API is unavailable in service workers, so it runs in an offscreen document |
| `activeTab` | Lets the popup talk to the current tab after you click the icon |
| Host: `api.mymemory.translated.net` | The free cloud fallback |
| Optional hosts (`http://*/*`, `https://*/*`) | Only requested when you add a custom translation endpoint |

---

## Roadmap

A small, deliberately narrow tool. The goal is not to become a full language-learning platform — it is to make Chinese reading on the web effortless, then add the few things that make it stick.

### Now — 0.1 (this release)

- [x] Translate a page into Simplified Chinese (on-device, MyMemory, or custom LibreTranslate-compatible endpoint).
- [x] Hover dictionary with longest-match segmentation, pinyin, senses, tone colours, traditional forms, and character breakdown.
- [x] Save words + CSV export.
- [x] Per-site auto-translate, keyboard shortcuts, context menu, dynamic-content observation.
- [x] Fully offline dictionary; no account, no telemetry.
- [x] End-to-end browser test suite and an unpacked build.

### Next — 0.2 (polish and retention)

- [ ] **Click-to-reveal pinyin** — hide pinyin until tapped, turning hover into a self-test.
- [ ] **Audio pronunciation** for the hovered word via the Web Speech API.
- [ ] **Sentence context on save** — store the surrounding sentence, not just the word.
- [ ] **Anki-ready export** — word, pinyin, definition, sentence, source URL.
- [ ] **Original-text peek** — click a translated sentence to see the English source inline.
- [ ] Better handling of long pages (progress, cancel, resume) and single-page-app route changes.

### Later — learning layer (the real differentiator)

- [ ] **HSK level tagging** for every headword (HSK 1–9), with a user-set level.
- [ ] **“You know X% of this page”** — comprehensibility score computed locally from known + HSK-tagged words.
- [ ] **Known-word tracking** — hovering a word you already know counts it; enables i+1 highlighting.
- [ ] **Frequency-aware segmentation** — prefer the higher-frequency reading on ambiguous splits (e.g. 中国银行).
- [ ] **Radical / component breakdown** for individual characters.
- [ ] **Reading stats** kept entirely on-device (words met, pages read, known-word growth).

### Exploring (not committed)

- [ ] Image OCR (translate and hover text inside images).
- [ ] Japanese / Korean support. The naming is language-neutral on purpose, but segmentation and romanisation would be new modules, not a config flag.
- [ ] Firefox port (the WebExtensions APIs are close; the offscreen Translator path is not).

### Not planned

- **Mobile** — Pleco and friends own that space.
- **A full SRS** — integrate with Anki instead of replacing it.
- **Competing on translation quality** — the translation is a scaffold; the dictionary and learning layer are the product.

Ideas and issues are welcome. If you want to contribute, the “Next” list is the easiest place to start; open an issue before a large change so we can keep the scope tight.

---

## Build it yourself

```bash
npm run data     # rebuild data/dict from data/cedict_ts.u8.gz
npm run icons    # regenerate icons/icon-{16,32,48,128}.png
npm test         # dictionary unit tests + end-to-end browser test
npm run zip      # dist/chinese-lens-<version>.zip
```

### Dictionary data

`data/cedict_ts.u8.gz` is the raw CC-CEDICT download (2026-12-11). To refresh it:

1. Download `cedict_ts.u8` from <https://www.mdbg.net/chinese/dictionary?page=cc-cedict>.
2. Replace `data/cedict_ts.u8.gz` (or point `tools/build-dict.mjs` at the new file).
3. Run `npm run data`.

The build converts numbered pinyin to tone marks, writes `data/dict/keys.txt`, `index.json`, and 256 shards. `tests/dict.test.mjs` verifies shard/bucket parity and segmentation behaviour.

### Tests

- `npm run test:dict` — data integrity, tone conversion, longest-match segmentation (no browser needed).
- `npm run test:e2e` — loads the unpacked extension in Chrome for Testing, translates a fixture page through a local mock LibreTranslate endpoint, hovers a word, saves it, restores the page, checks the popup and preferences page, and writes screenshots to `tests/output/`.
- `E2E_ENGINE=mymemory npm run test:e2e` — same flow against the live MyMemory API.
- `npm run test:api` — verifies Chrome's Translator API itself with regular Chrome (downloads the language pack once).
- `npm run test:builtin` — checks the on-device path inside the extension. Chrome for Testing usually cannot download models, so this test reports a skip there.

Install Chrome for Testing (used by the E2E test):

```bash
npx --yes @puppeteer/browsers install chrome@stable --path .chrome-for-testing
```

## Project layout

```
manifest.json              MV3 manifest
src/background.js          Service worker: offscreen routing, menus, saved words, badge
src/offscreen/             Translation engines (on-device, MyMemory, custom)
src/content/translate.js   Page collection, batching, dynamic content, restore
src/content/hover.js       Tooltip, shard loading, highlighting, saving
src/content/main.js        Content-script entry and messaging
src/shared/common.js       Settings, storage, CSV, helpers
src/shared/dict-core.js    Bucket hashing, longest-match segmentation, tone helpers
src/popup/                 Toolbar popup
src/options/               Preferences page
data/dict/                 Bundled CC-CEDICT shards + index
tools/                     Dictionary build, icon renderer, packager
tests/                     Unit, E2E, and platform tests
```

## Known limitations

- **Chrome 138+** is required for on-device translation. Older browsers can still use MyMemory.
- Chrome for Testing cannot download language packs (no component-updater keys). Use regular Chrome for the on-device engine.
- MyMemory has a per-request size limit and a daily quota; long articles may be split into several requests, and heavy use can hit the quota.
- Only the top frame is translated. Cross-origin iframes, PDFs, `chrome://` pages, and the Web Store are off-limits to extensions.
- Text inside `code`, `pre`, form fields, and `translate="no"` elements is intentionally left alone.
- New content is translated ~0.7 s after it appears; single-page apps that keep the page alive may need **Translate** pressed again after big route changes.
- Segmentation is dictionary-driven. Names or compounds not in CC-CEDICT are shown one character at a time.
- Translation quality is machine translation: it is a reading scaffold, not a substitute for native text.

## License

- **Code:** [MIT](LICENSE) © 2026 Andrew Zhou.
- **Dictionary data:** [CC-CEDICT](https://www.mdbg.net/chinese/dictionary?page=cc-cedict), published by MDBG, licensed **CC BY-SA 4.0**. The bundled files in `data/dict/` are a derived redistribution under the same license. See [NOTICE](NOTICE) for details.

## Credits

- Dictionary data: [CC-CEDICT](https://www.mdbg.net/chinese/dictionary?page=cc-cedict), published by MDBG.
- Translation: Chrome's built-in Translator API, [MyMemory](https://mymemory.translated.net/), and [LibreTranslate](https://libretranslate.com/)-compatible servers.
- This project is not affiliated with MDBG or Google.

![Preferences](docs/screenshot-options.png)

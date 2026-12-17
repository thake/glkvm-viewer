const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PRELOAD_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'preload.js'),
  'utf8'
);

function loadPreloadKeymapHelpers({ configuredKeymap = '', layoutEntries = null, uiLang = 'en', navLang = 'en-US' } = {}) {
  const layoutMap = layoutEntries ? new Map(Object.entries(layoutEntries)) : null;

  const fakeElectron = {
    contextBridge: { exposeInMainWorld() {} },
    webFrame: { executeJavaScript: () => Promise.resolve() },
    ipcRenderer: {
      on() {},
      removeListener() {},
      invoke(channel) {
        if (channel === 'glkvm:get-keymap') return Promise.resolve(configuredKeymap);
        return Promise.resolve(null);
      },
      send() {},
    },
  };

  const sandbox = {
    require(mod) {
      if (mod === 'electron') return fakeElectron;
      throw new Error(`Unexpected require: ${mod}`);
    },
    window: {
      location: { protocol: 'https:', href: 'https://glkvm.local/' },
      addEventListener() {},
      removeEventListener() {},
    },
    document: {
      readyState: 'loading',
      body: null,
      documentElement: { classList: { toggle() {}, add() {}, remove() {} } },
      getElementById() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      removeEventListener() {},
    },
    navigator: {
      language: navLang,
      keyboard: layoutMap
        ? { getLayoutMap: () => Promise.resolve(layoutMap) }
        : undefined,
    },
    localStorage: {
      getItem(k) {
        return k === 'gl-kvm-language-key' ? uiLang : null;
      },
    },
    KeyboardEvent: class {},
    setTimeout,
    clearTimeout,
    setInterval() { return 0; },
    clearInterval() {},
    console,
    Map,
    Set,
    Promise,
  };

  vm.runInNewContext(
    `${PRELOAD_SRC}\n;globalThis.__exports = { detectKeymapFromLayoutMap, resolveGlkvmKeymap };`,
    sandbox,
    { filename: 'src/preload.js' }
  );

  return sandbox.__exports;
}

test('detects German QWERTZ even when UI and OS locales are English', async () => {
  const { resolveGlkvmKeymap } = loadPreloadKeymapHelpers({
    uiLang: 'en',
    navLang: 'en-US',
    layoutEntries: {
      KeyQ: 'q',
      KeyW: 'w',
      KeyY: 'z',
      KeyZ: 'y',
      BracketLeft: 'ü',
      BracketRight: '+',
      Semicolon: 'ö',
      Quote: 'ä',
    },
  });
  assert.equal(await resolveGlkvmKeymap(), 'de');
});

test('distinguishes Swiss German (de-ch), French AZERTY, Spanish, UK, and US layouts', () => {
  const { detectKeymapFromLayoutMap } = loadPreloadKeymapHelpers();

  assert.equal(
    detectKeymapFromLayoutMap(
      new Map([
        ['KeyQ', 'q'],
        ['KeyW', 'w'],
        ['KeyY', 'z'],
        ['KeyZ', 'y'],
        ['BracketLeft', 'ü'],
        ['BracketRight', '¨'],
        ['Semicolon', 'ö'],
      ])
    ),
    'de-ch'
  );

  assert.equal(
    detectKeymapFromLayoutMap(
      new Map([
        ['KeyQ', 'a'],
        ['KeyW', 'z'],
      ])
    ),
    'fr'
  );

  assert.equal(
    detectKeymapFromLayoutMap(
      new Map([
        ['KeyQ', 'q'],
        ['KeyW', 'w'],
        ['Semicolon', 'ñ'],
      ])
    ),
    'es'
  );

  assert.equal(
    detectKeymapFromLayoutMap(
      new Map([
        ['KeyQ', 'q'],
        ['KeyW', 'w'],
        ['Backslash', '#'],
      ])
    ),
    'en-gb'
  );

  assert.equal(
    detectKeymapFromLayoutMap(
      new Map([
        ['KeyQ', 'q'],
        ['KeyW', 'w'],
        ['Backslash', '\\'],
      ])
    ),
    'en-us'
  );
});

test('explicit Settings keymap overrides OS keyboard layout detection', async () => {
  const { resolveGlkvmKeymap } = loadPreloadKeymapHelpers({
    configuredKeymap: 'en-us',
    layoutEntries: {
      KeyY: 'z',
      KeyZ: 'y',
      BracketLeft: 'ü',
      BracketRight: '+',
    },
  });
  assert.equal(await resolveGlkvmKeymap(), 'en-us');
});

test('falls back to language heuristic when getLayoutMap is unavailable', async () => {
  const { resolveGlkvmKeymap } = loadPreloadKeymapHelpers({
    uiLang: '',
    navLang: 'de-DE',
    layoutEntries: null,
  });
  assert.equal(await resolveGlkvmKeymap(), 'de');
});

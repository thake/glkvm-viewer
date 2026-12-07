const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PRELOAD_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'preload.js'),
  'utf8'
);

function createPreloadHarness() {
  let now = 0;
  let nextTimerId = 1;
  const timers = new Map();

  function fakeSetTimeout(fn, delay = 0) {
    const id = nextTimerId++;
    timers.set(id, { fn, runAt: now + Math.max(0, Number(delay) || 0) });
    return id;
  }

  function fakeClearTimeout(id) {
    timers.delete(id);
  }

  function advanceTimersBy(ms) {
    const target = now + ms;
    while (true) {
      let earliestId = null;
      let earliest = null;
      for (const [id, entry] of timers.entries()) {
        if (entry.runAt <= target && (!earliest || entry.runAt < earliest.runAt)) {
          earliest = entry;
          earliestId = id;
        }
      }
      if (!earliest) break;
      timers.delete(earliestId);
      now = earliest.runAt;
      earliest.fn();
    }
    now = target;
  }

  const dispatched = [];
  const streamBox = {
    id: 'stream-box',
    dispatchEvent(evt) {
      dispatched.push({
        time: now,
        type: evt.type,
        code: evt.code,
        key: evt.key,
      });
      return true;
    },
  };

  const windowListeners = new Map();
  const ipcListeners = new Map();

  const fakeWindow = {
    location: { protocol: 'https:', href: 'https://glkvm.local/' },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = windowListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    emit(type, evt = {}) {
      for (const fn of [...(windowListeners.get(type) || [])]) {
        fn(evt);
      }
    },
  };

  const fakeDocument = {
    readyState: 'loading',
    body: null,
    documentElement: { classList: { toggle() {}, add() {}, remove() {} } },
    activeElement: null,
    getElementById(id) {
      return id === 'stream-box' ? streamBox : null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener() {},
    removeEventListener() {},
  };

  class FakeKeyboardEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.code = init.code || '';
      this.key = init.key || '';
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.composed = Boolean(init.composed);
    }
  }

  const fakeElectron = {
    contextBridge: {
      exposeInMainWorld() {},
    },
    webFrame: {
      executeJavaScript() {
        return Promise.resolve();
      },
    },
    ipcRenderer: {
      on(channel, fn) {
        if (!ipcListeners.has(channel)) ipcListeners.set(channel, []);
        ipcListeners.get(channel).push(fn);
      },
      removeListener(channel, fn) {
        const list = ipcListeners.get(channel);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx !== -1) list.splice(idx, 1);
      },
      invoke() {
        return Promise.resolve(null);
      },
      send() {},
    },
  };

  const sandbox = {
    require(mod) {
      if (mod === 'electron') return fakeElectron;
      throw new Error(`Unexpected require in sandboxed preload: ${mod}`);
    },
    window: fakeWindow,
    document: fakeDocument,
    KeyboardEvent: FakeKeyboardEvent,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval() {
      return 0;
    },
    clearInterval() {},
    console,
    Map,
    Set,
    Promise,
  };

  vm.runInNewContext(PRELOAD_SRC, sandbox, { filename: 'src/preload.js' });

  function emitShortcut(payload) {
    for (const fn of ipcListeners.get('glkvm:shortcut') || []) {
      fn({}, payload);
    }
  }

  function emitDomKey(type, init = {}) {
    let prevented = false;
    let stopped = false;
    const evt = {
      type,
      code: init.code || '',
      key: init.key || init.code || '',
      ctrlKey: Boolean(init.ctrlKey),
      altKey: Boolean(init.altKey),
      shiftKey: Boolean(init.shiftKey),
      metaKey: Boolean(init.metaKey),
      isTrusted: init.isTrusted !== false,
      preventDefault() {
        prevented = true;
      },
      stopImmediatePropagation() {
        stopped = true;
      },
    };
    fakeWindow.emit(type, evt);
    return { prevented, stopped };
  }

  return {
    dispatched,
    emitShortcut,
    emitDomKey,
    emitBlur: () => fakeWindow.emit('blur'),
    advanceTimersBy,
  };
}

test('alt-tab-step resets all host modifiers before pressing AltLeft and Tab, then releases Alt on alt-tab-end', () => {
  const h = createPreloadHarness();

  h.emitShortcut({ action: 'alt-tab-step', reverse: false });

  // At t=0: all host modifiers (including Ctrl and Alt) are released; neither AltLeft down nor Tab is sent yet.
  const atZero = h.dispatched.filter((e) => e.time === 0);
  assert.ok(atZero.some((e) => e.code === 'ControlLeft' && e.type === 'keyup'));
  assert.ok(atZero.some((e) => e.code === 'AltLeft' && e.type === 'keyup'));
  assert.ok(atZero.some((e) => e.code === 'AltRight' && e.type === 'keyup'));
  assert.equal(atZero.some((e) => e.type === 'keydown'), false);

  // At t=40ms: clean AltLeft keydown (no Ctrl history).
  h.advanceTimersBy(40);
  assert.ok(h.dispatched.some((e) => e.time === 40 && e.code === 'AltLeft' && e.type === 'keydown'));
  assert.equal(h.dispatched.some((e) => e.code === 'Tab'), false);

  // At t=65ms: Tab pressed.
  h.advanceTimersBy(25);
  assert.ok(h.dispatched.some((e) => e.time === 65 && e.code === 'Tab' && e.type === 'keydown'));
  assert.equal(h.dispatched.some((e) => e.code === 'Tab' && e.type === 'keyup'), false);

  // At t=100ms: Tab released, AltLeft still held (switcher stays open).
  h.advanceTimersBy(35);
  assert.ok(h.dispatched.some((e) => e.time === 100 && e.code === 'Tab' && e.type === 'keyup'));
  assert.equal(h.dispatched.some((e) => e.time > 0 && e.code === 'AltLeft' && e.type === 'keyup'), false);

  // Releasing Ctrl/Alt triggers alt-tab-end -> AltLeft & AltRight released immediately.
  h.emitShortcut({ action: 'alt-tab-end' });
  const endEvents = h.dispatched.filter((e) => e.time === 100 && e.type === 'keyup');
  assert.ok(endEvents.some((e) => e.code === 'AltLeft'));
  assert.ok(endEvents.some((e) => e.code === 'AltRight'));
});

test('repeated alt-tab-step taps cycle immediately and support reverse Shift+Tab', () => {
  const h = createPreloadHarness();

  h.emitShortcut({ action: 'alt-tab-step', reverse: false });
  h.advanceTimersBy(110);
  const countBeforeSecond = h.dispatched.length;

  // Second tap with reverse: true fires immediately with ShiftLeft wrapping Tab.
  h.emitShortcut({ action: 'alt-tab-step', reverse: true });
  const immediate = h.dispatched.slice(countBeforeSecond);
  assert.deepEqual(
    immediate.map((e) => `${e.type}:${e.code}`),
    ['keydown:ShiftLeft', 'keydown:Tab']
  );

  h.advanceTimersBy(35);
  const afterTap = h.dispatched.slice(countBeforeSecond + 2);
  assert.deepEqual(
    afterTap.map((e) => `${e.type}:${e.code}`),
    ['keyup:Tab', 'keyup:ShiftLeft']
  );

  h.emitShortcut({ action: 'alt-tab-end' });
  const finalEvents = h.dispatched.slice(-2);
  assert.deepEqual(
    finalEvents.map((e) => `${e.type}:${e.code}`),
    ['keyup:AltLeft', 'keyup:AltRight']
  );
});

test('fast tap-and-release finishes Tab tap before releasing AltLeft', () => {
  const h = createPreloadHarness();

  h.emitShortcut({ action: 'alt-tab-step', reverse: false });
  // User releases Ctrl+Alt 10ms later, before the 40ms+25ms settle completes.
  h.advanceTimersBy(10);
  h.emitShortcut({ action: 'alt-tab-end' });

  // AltLeft must NOT be released at t=10ms while Tab hasn't been tapped yet.
  assert.equal(h.dispatched.some((e) => e.time === 10 && e.code === 'AltLeft' && e.type === 'keyup'), false);

  // At t=40ms AltLeft down, t=65ms Tab down, t=100ms Tab up and AltLeft up right after.
  h.advanceTimersBy(100);
  const altDownIdx = h.dispatched.findIndex((e) => e.code === 'AltLeft' && e.type === 'keydown');
  const tabDownIdx = h.dispatched.findIndex((e) => e.code === 'Tab' && e.type === 'keydown');
  const tabUpIdx = h.dispatched.findIndex((e) => e.code === 'Tab' && e.type === 'keyup');
  const altUpIdx = h.dispatched.findIndex((e, idx) => idx > tabUpIdx && e.code === 'AltLeft' && e.type === 'keyup');

  assert.ok(altDownIdx !== -1 && tabDownIdx > altDownIdx && tabUpIdx > tabDownIdx && altUpIdx > tabUpIdx);
});

test('window blur during active Alt+Tab immediately releases Alt and cancels pending Tab', () => {
  const h = createPreloadHarness();

  h.emitShortcut({ action: 'alt-tab-step', reverse: false });
  h.advanceTimersBy(10);
  h.emitBlur();

  assert.ok(h.dispatched.some((e) => e.time === 10 && e.code === 'AltLeft' && e.type === 'keyup'));
  assert.ok(h.dispatched.some((e) => e.time === 10 && e.code === 'AltRight' && e.type === 'keyup'));

  // Advancing past the original settle window must not send a stray Tab.
  h.advanceTimersBy(100);
  assert.equal(h.dispatched.some((e) => e.code === 'Tab'), false);
});

test('one-shot shortcut releases host modifiers, waits 25ms, presses keys, then releases in reverse', () => {
  const h = createPreloadHarness();

  h.emitShortcut({ action: 'one-shot', keys: ['AltLeft', 'F4'], label: 'Remote Alt+F4' });

  assert.ok(h.dispatched.some((e) => e.time === 0 && e.code === 'ControlLeft' && e.type === 'keyup'));
  assert.equal(h.dispatched.some((e) => e.code === 'F4'), false);

  h.advanceTimersBy(25);
  const pressed = h.dispatched.filter((e) => e.time === 25);
  assert.deepEqual(
    pressed.map((e) => `${e.type}:${e.code}`),
    ['keydown:AltLeft', 'keydown:F4']
  );

  h.advanceTimersBy(45);
  const released = h.dispatched.filter((e) => e.time === 70);
  assert.deepEqual(
    released.map((e) => `${e.type}:${e.code}`),
    ['keyup:F4', 'keyup:AltLeft']
  );
});

test('capture-phase DOM listener intercepts Ctrl+Alt+Backquote and releases Alt on modifier keyup', () => {
  const h = createPreloadHarness();

  // Ctrl+Alt+Backquote keydown is intercepted and stopped from reaching GLKVM.
  const downRes = h.emitDomKey('keydown', {
    code: 'Backquote',
    key: '^',
    ctrlKey: true,
    altKey: true,
  });
  assert.equal(downRes.prevented, true);
  assert.equal(downRes.stopped, true);

  // Modifier key-repeats while active are also blocked.
  const repeatRes = h.emitDomKey('keydown', {
    code: 'ControlLeft',
    ctrlKey: true,
    altKey: true,
  });
  assert.equal(repeatRes.prevented, true);
  assert.equal(repeatRes.stopped, true);

  // Backquote keyup is suppressed without ending Alt+Tab.
  const bqUpRes = h.emitDomKey('keyup', {
    code: 'Backquote',
    ctrlKey: true,
    altKey: true,
  });
  assert.equal(bqUpRes.prevented, true);
  assert.equal(bqUpRes.stopped, true);

  h.advanceTimersBy(110);
  assert.ok(h.dispatched.some((e) => e.code === 'Tab' && e.type === 'keydown'));
  assert.ok(h.dispatched.some((e) => e.code === 'Tab' && e.type === 'keyup'));
  assert.equal(h.dispatched.some((e) => e.time > 0 && e.code === 'AltLeft' && e.type === 'keyup'), false);

  // Releasing ControlLeft ends the Alt+Tab session and releases AltLeft & AltRight.
  const ctrlUpRes = h.emitDomKey('keyup', {
    code: 'ControlLeft',
    ctrlKey: false,
    altKey: true,
  });
  assert.equal(ctrlUpRes.prevented, true);
  assert.equal(ctrlUpRes.stopped, true);
  assert.ok(h.dispatched.some((e) => e.time === 110 && e.code === 'AltLeft' && e.type === 'keyup'));
  assert.ok(h.dispatched.some((e) => e.time === 110 && e.code === 'AltRight' && e.type === 'keyup'));
});

test('capture-phase DOM listener ignores synthetic (untrusted) key events', () => {
  const h = createPreloadHarness();

  const res = h.emitDomKey('keydown', {
    code: 'Backquote',
    ctrlKey: true,
    altKey: true,
    isTrusted: false,
  });
  assert.equal(res.prevented, false);
  assert.equal(res.stopped, false);
  assert.equal(h.dispatched.length, 0);
});

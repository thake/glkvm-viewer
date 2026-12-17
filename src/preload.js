const { contextBridge, ipcRenderer, webFrame } = require('electron');

// Patch main-world VideoDecoder.prototype.configure before any page script runs.
// GLKVM's H.264 stream omits VUI colorimetry flags, causing Chromium to default
// to transfer="bt709" and lift dark sRGB grays (e.g. #191a1c -> #1e2022).
if (
  webFrame &&
  typeof webFrame.executeJavaScript === 'function' &&
  (window.location?.protocol === 'http:' || window.location?.protocol === 'https:')
) {
  webFrame
    .executeJavaScript(
      `(() => {
        if (window.__glkvmSrgbDecoderPatched || typeof VideoDecoder === 'undefined') return;
        window.__glkvmSrgbDecoderPatched = true;
        const origConfigure = VideoDecoder.prototype.configure;
        VideoDecoder.prototype.configure = function (config) {
          if (config && typeof config === 'object' && !config.colorSpace) {
            return origConfigure.call(this, {
              ...config,
              colorSpace: {
                primaries: 'bt709',
                transfer: 'iec61966-2-1',
                matrix: 'bt709',
                fullRange: false,
              },
            });
          }
          return origConfigure.call(this, config);
        };
      })();`
    )
    .catch(() => {});
}

const HEADERBAR_HEIGHT = 38;
const HEADERBAR_ID = 'glkvm-viewer-headerbar';
const ADAPT_BTN_CLASS = 'glkvm-viewer-adapt-edid-btn';
const MINIMAL_BTN_CLASS = 'glkvm-viewer-minimal-ui-btn';

const KEY_NAME_MAP = {
  AltLeft: 'Alt',
  AltRight: 'Alt',
  ControlLeft: 'Control',
  ControlRight: 'Control',
  ShiftLeft: 'Shift',
  ShiftRight: 'Shift',
  MetaLeft: 'Meta',
  MetaRight: 'Meta',
  Tab: 'Tab',
  Delete: 'Delete',
  F4: 'F4',
  Escape: 'Escape',
};

const HOST_MODIFIERS = [
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'MetaLeft',
  'MetaRight',
];

function getKvmEventTarget() {
  return (
    document.getElementById('stream-box') ||
    document.querySelector('video') ||
    document.querySelector('canvas') ||
    document.activeElement ||
    document.body ||
    window
  );
}

function dispatchKey(code, pressed) {
  const target = getKvmEventTarget();
  const event = new KeyboardEvent(pressed ? 'keydown' : 'keyup', {
    code,
    key: KEY_NAME_MAP[code] || code,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  target.dispatchEvent(event);
}

function releaseModifiers(codes) {
  for (const code of codes) {
    dispatchKey(code, false);
  }
}

let toastEl = null;
let toastTimer = null;

function showToast(message) {
  if (!document.body) return;
  if (!toastEl) {
    toastEl = document.createElement('div');
    Object.assign(toastEl.style, {
      position: 'fixed',
      bottom: '16px',
      right: '16px',
      zIndex: '2147483647',
      padding: '6px 12px',
      borderRadius: '8px',
      background: 'rgba(20, 20, 24, 0.88)',
      color: '#f3f4f6',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '12px',
      fontWeight: '500',
      letterSpacing: '0.01em',
      border: '1px solid rgba(255, 255, 255, 0.14)',
      boxShadow: '0 4px 16px rgba(0, 0, 0, 0.35)',
      pointerEvents: 'none',
      transition: 'opacity 180ms ease',
      opacity: '0',
    });
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = message;
  toastEl.style.opacity = '1';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (toastEl) toastEl.style.opacity = '0';
  }, 1800);
}

// Stateful Alt+Tab session for windowed mode.
const DEFAULT_ALT_TAB_CHORD = {
  code: 'Backquote',
  control: true,
  alt: true,
  shift: false,
  meta: false,
};

let altTabHeld = false;
let altTabSettled = false;
let altTabEndPending = false;
let altTabSettleTimer = null;
let altTabAltTimer = null;
let altTabActiveTaps = 0;
const altTabPendingSteps = [];
const suppressedAltTabKeyUps = new Set();

function getActiveAltTabChord() {
  return currentShortcuts?.altTabChord || DEFAULT_ALT_TAB_CHORD;
}

function getAltTabModifierCodes(chord) {
  if (!chord) return [];
  const codes = [];
  if (chord.control) codes.push('ControlLeft', 'ControlRight');
  if (chord.alt) codes.push('AltLeft', 'AltRight');
  if (chord.shift) codes.push('ShiftLeft', 'ShiftRight');
  if (chord.meta) codes.push('MetaLeft', 'MetaRight');
  return codes;
}

function matchesDomAltTabChord(event, chord) {
  if (!event || !chord || !chord.code) return false;
  return (
    event.code === chord.code &&
    Boolean(event.ctrlKey) === Boolean(chord.control) &&
    Boolean(event.altKey) === Boolean(chord.alt) &&
    Boolean(event.metaKey) === Boolean(chord.meta)
  );
}

function finishAltTab() {
  clearTimeout(altTabSettleTimer);
  altTabSettleTimer = null;
  clearTimeout(altTabAltTimer);
  altTabAltTimer = null;
  altTabHeld = false;
  altTabSettled = false;
  altTabEndPending = false;
  altTabPendingSteps.length = 0;
  suppressedAltTabKeyUps.clear();
  dispatchKey('AltLeft', false);
  dispatchKey('AltRight', false);
}

function sendAltTabTap(reverse) {
  altTabActiveTaps += 1;
  if (reverse) {
    dispatchKey('ShiftLeft', true);
  }
  dispatchKey('Tab', true);
  setTimeout(() => {
    dispatchKey('Tab', false);
    if (reverse) {
      dispatchKey('ShiftLeft', false);
    }
    altTabActiveTaps = Math.max(0, altTabActiveTaps - 1);
    if (altTabEndPending && altTabActiveTaps === 0 && altTabPendingSteps.length === 0) {
      finishAltTab();
    }
  }, 35);
}

window.addEventListener('blur', () => {
  if (altTabHeld) {
    finishAltTab();
  }
});

// Capture-phase DOM interception for windowed stateful Alt+Tab.
// Keeping this in the DOM instead of Electron's before-input-event avoids a
// Chromium/Electron bug where preventDefault() on keyDown drops subsequent
// modifier keyUp events (ControlLeft/AltLeft).
window.addEventListener(
  'keydown',
  (event) => {
    if (!event.isTrusted) return;
    if (typeof settingsBackdropEl !== 'undefined' && settingsBackdropEl?.classList?.contains('is-open')) {
      return;
    }
    const chord = getActiveAltTabChord();
    const chordModifiers = getAltTabModifierCodes(chord);

    if (altTabHeld && chordModifiers.includes(event.code)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }

    if (matchesDomAltTabChord(event, chord)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      suppressedAltTabKeyUps.add(event.code);
      handleShortcut({ action: 'alt-tab-step', reverse: Boolean(event.shiftKey) });
      if (chordModifiers.length === 0) {
        setTimeout(() => handleShortcut({ action: 'alt-tab-end' }), 120);
      }
    }
  },
  true
);

window.addEventListener(
  'keyup',
  (event) => {
    if (!event.isTrusted) return;

    if (suppressedAltTabKeyUps.has(event.code)) {
      suppressedAltTabKeyUps.delete(event.code);
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }

    if (altTabHeld) {
      const chordModifiers = getAltTabModifierCodes(getActiveAltTabChord());
      if (chordModifiers.includes(event.code)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        handleShortcut({ action: 'alt-tab-end' });
      }
    }
  },
  true
);

function handleShortcut(payload) {
  if (!payload || !payload.action) return;

  if (payload.action === 'alt-tab-step') {
    if (!altTabHeld) {
      altTabHeld = true;
      altTabSettled = false;
      altTabEndPending = false;
      altTabPendingSteps.length = 0;
      // Fully reset all host modifiers (including Alt) before starting a clean
      // AltLeft+Tab sequence. On Windows, transitioning directly from Ctrl+Alt
      // into Tab can trigger the sticky Ctrl+Alt+Tab switcher instead of normal Alt+Tab.
      releaseModifiers(HOST_MODIFIERS);
      altTabPendingSteps.push({ reverse: Boolean(payload.reverse) });
      altTabAltTimer = setTimeout(() => {
        altTabAltTimer = null;
        if (!altTabHeld) return;
        dispatchKey('AltLeft', true);
        altTabSettleTimer = setTimeout(() => {
          altTabSettleTimer = null;
          if (!altTabHeld) return;
          altTabSettled = true;
          const steps = altTabPendingSteps.splice(0);
          for (const step of steps) {
            sendAltTabTap(step.reverse);
          }
        }, 25);
      }, 40);
      return;
    }
    if (!altTabSettled) {
      altTabPendingSteps.push({ reverse: Boolean(payload.reverse) });
      return;
    }
    sendAltTabTap(Boolean(payload.reverse));
    return;
  }

  if (payload.action === 'alt-tab-end') {
    if (!altTabHeld) return;
    if (!altTabSettled || altTabActiveTaps > 0) {
      altTabEndPending = true;
      return;
    }
    finishAltTab();
    return;
  }

  if (payload.action === 'one-shot' && Array.isArray(payload.keys)) {
    releaseModifiers(HOST_MODIFIERS);
    const keys = [...payload.keys];
    setTimeout(() => {
      for (const code of keys) {
        dispatchKey(code, true);
      }
      setTimeout(() => {
        for (const code of [...keys].reverse()) {
          dispatchKey(code, false);
        }
      }, 45);
    }, 25);
    if (payload.label) {
      showToast(`Sent ${payload.label}`);
    }
  }
}

// ---------------------------------------------------------------------------
// GNOME-style Client-Side HeaderBar + Popover Menu
// ---------------------------------------------------------------------------

let minimalUiActive = false;
let borderlessActive = false;
let hideCursorInShareMode = true;
let preBorderlessSize = null;
let autoFitWindowEnabled = true;
let autoAdaptFullscreenEnabled = true;
let currentShortcuts = null;
let edidBusy = false;
let isWindowMaximized = false;
let headerTitleEl = null;
let menuPopoverEl = null;
let menuMinimalCheckEl = null;
let menuBorderlessCheckEl = null;
let menuAutoFitCheckEl = null;
let menuAutoAdaptFsCheckEl = null;
let headerMinimalBtnEl = null;
let headerBorderlessBtnEl = null;
let headerAdaptBtnEl = null;
let headerFsBtnEl = null;
let headerMaxBtnEl = null;
let cornerMaxBtnEl = null;
let fsExitBtnEl = null;
const menuAccelEls = new Map();

function getShortcutHint(id, fallback) {
  if (!currentShortcuts) return fallback;
  if (id === 'altTab') {
    return formatChordLabel(currentShortcuts.altTabChord) || fallback;
  }
  if (currentShortcuts.host && currentShortcuts.host[id]) {
    return formatChordLabel(currentShortcuts.host[id]) || fallback;
  }
  return fallback;
}

function isSetupPage() {
  return window.location.protocol === 'file:';
}

function getEffectiveHeaderHeight() {
  return document.fullscreenElement || borderlessActive ? 0 : HEADERBAR_HEIGHT;
}

function isMinimalViewportActive() {
  return minimalUiActive || borderlessActive;
}

function closeMenu() {
  if (menuPopoverEl) {
    menuPopoverEl.classList.remove('is-open', 'is-fullscreen-anchor');
  }
}

function clickGlkvmHeaderAction(iconHref) {
  const header = document.querySelector('.header-box');
  if (!header) {
    showToast('GLKVM controls are available after login');
    return false;
  }
  const useEl = [...header.querySelectorAll('use')].find(
    (u) => u.getAttribute('href') === iconHref || u.getAttribute('xlink:href') === iconHref
  );
  if (!useEl) {
    showToast('Control not available in current GLKVM view');
    return false;
  }
  const target =
    useEl.closest('.ant-dropdown-trigger, .action-item, .pointer, button') ||
    useEl.parentElement;
  if (!target) return false;
  target.click();
  return true;
}

function updateMaximizeIcon() {
  const title = isWindowMaximized ? 'Restore' : 'Maximize';
  const svg = isWindowMaximized
    ? `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="3.2" y="1.5" width="7.2" height="7.2" rx="1"/><rect x="1.5" y="3.3" width="7.2" height="7.2" rx="1" fill="#242424"/></svg>`
    : `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="2" width="8" height="8" rx="1"/></svg>`;
  for (const btn of [headerMaxBtnEl, cornerMaxBtnEl]) {
    if (!btn) continue;
    btn.title = title;
    btn.innerHTML = svg;
  }
}

function updateMinimalUiIndicators() {
  if (menuMinimalCheckEl) {
    menuMinimalCheckEl.textContent = minimalUiActive ? '✓' : '';
  }
  if (menuBorderlessCheckEl) {
    menuBorderlessCheckEl.textContent = borderlessActive ? '✓' : '';
  }
  if (menuAutoFitCheckEl) {
    menuAutoFitCheckEl.textContent = autoFitWindowEnabled ? '✓' : '';
  }
  if (menuAutoAdaptFsCheckEl) {
    menuAutoAdaptFsCheckEl.textContent = autoAdaptFullscreenEnabled ? '✓' : '';
  }
  if (headerMinimalBtnEl) {
    const hHint = getShortcutHint('toggleMinimalUi', 'Ctrl+Alt+Shift+H');
    headerMinimalBtnEl.classList.toggle('is-active', minimalUiActive);
    headerMinimalBtnEl.title = minimalUiActive
      ? `Show GLKVM toolbar & status bar (${hHint})`
      : `Minimal UI — hide GLKVM toolbar & status bar (${hHint})`;
  }
  if (headerBorderlessBtnEl) {
    const bHint = getShortcutHint('toggleBorderless', 'Ctrl+Alt+Shift+B');
    headerBorderlessBtnEl.classList.toggle('is-active', borderlessActive);
    headerBorderlessBtnEl.title = `Borderless / Share Mode — hide window frame (${bHint})`;
  }
  if (headerAdaptBtnEl) {
    headerAdaptBtnEl.title = `Adapt remote resolution to window (${getShortcutHint('adaptResolution', 'Ctrl+Alt+Shift+A')})`;
  }
  if (headerFsBtnEl) {
    headerFsBtnEl.title = `Fullscreen (${getShortcutHint('toggleFullscreen', 'Ctrl+Alt+Shift+F')})`;
  }
  if (fsExitBtnEl) {
    if (document.fullscreenElement) {
      fsExitBtnEl.textContent = 'Exit Fullscreen';
      fsExitBtnEl.title = `Exit Fullscreen (${getShortcutHint('toggleFullscreen', 'Ctrl+Alt+Shift+F')})`;
    } else {
      fsExitBtnEl.textContent = 'Exit Share Mode';
      fsExitBtnEl.title = `Show window frame (${getShortcutHint('toggleBorderless', 'Ctrl+Alt+Shift+B')})`;
    }
  }
}

function ensureHeaderBar() {
  if (!document.body || document.getElementById(HEADERBAR_ID)) return;
  if (!isSetupPage()) {
    document.documentElement.classList.add('glkvm-has-headerbar');
  }

  const bar = document.createElement('div');
  bar.id = HEADERBAR_ID;

  const left = document.createElement('div');
  left.className = 'glkvm-hb-left';

  if (!isSetupPage()) {
    const menuBtn = document.createElement('button');
    menuBtn.type = 'button';
    menuBtn.className = 'glkvm-hb-btn';
    menuBtn.title = 'Menu';
    menuBtn.setAttribute('aria-label', 'Open menu');
    menuBtn.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg>`;
    menuBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      menuBtn.blur();
      if (menuPopoverEl) {
        menuPopoverEl.classList.toggle('is-open');
      }
    });
    left.appendChild(menuBtn);

    headerMinimalBtnEl = document.createElement('button');
    headerMinimalBtnEl.type = 'button';
    headerMinimalBtnEl.className = 'glkvm-hb-btn';
    headerMinimalBtnEl.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18" stroke-dasharray="2 2"/></svg>`;
    headerMinimalBtnEl.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      headerMinimalBtnEl.blur();
      closeMenu();
      ipcRenderer.invoke('glkvm:toggle-minimal-ui');
    });
    left.appendChild(headerMinimalBtnEl);

    headerBorderlessBtnEl = document.createElement('button');
    headerBorderlessBtnEl.type = 'button';
    headerBorderlessBtnEl.className = 'glkvm-hb-btn';
    headerBorderlessBtnEl.setAttribute('aria-label', 'Toggle Borderless Share Mode');
    headerBorderlessBtnEl.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M12 15V9m0 0l-3 3m3-3l3 3"/></svg>`;
    headerBorderlessBtnEl.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      headerBorderlessBtnEl.blur();
      closeMenu();
      ipcRenderer.invoke('glkvm:toggle-borderless');
    });
    left.appendChild(headerBorderlessBtnEl);

    headerAdaptBtnEl = document.createElement('button');
    headerAdaptBtnEl.type = 'button';
    headerAdaptBtnEl.className = `glkvm-hb-btn ${ADAPT_BTN_CLASS}`;
    headerAdaptBtnEl.title = 'Adapt remote resolution to window (Ctrl+Alt+Shift+A)';
    headerAdaptBtnEl.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4M9 12L6 9m0 0h3m-3 0v3M15 8l3 3m0 0h-3m3 0V8"/></svg>`;
    headerAdaptBtnEl.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      headerAdaptBtnEl.blur();
      closeMenu();
      adaptResolutionToWindow();
    });
    left.appendChild(headerAdaptBtnEl);

    headerFsBtnEl = document.createElement('button');
    headerFsBtnEl.type = 'button';
    headerFsBtnEl.className = 'glkvm-hb-btn';
    headerFsBtnEl.title = `Fullscreen (${getShortcutHint('toggleFullscreen', 'Ctrl+Alt+Shift+F')})`;
    headerFsBtnEl.setAttribute('aria-label', 'Toggle fullscreen');
    headerFsBtnEl.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>`;
    headerFsBtnEl.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      headerFsBtnEl.blur();
      closeMenu();
      ipcRenderer.invoke('glkvm:host-action', 'fullscreen');
    });
    left.appendChild(headerFsBtnEl);
  }

  headerTitleEl = document.createElement('div');
  headerTitleEl.className = 'glkvm-hb-title';
  headerTitleEl.textContent = isSetupPage()
    ? document.title || 'GLKVM Viewer'
    : 'GLKVM Viewer';

  const right = document.createElement('div');
  right.className = 'glkvm-hb-right';

  const minBtn = document.createElement('button');
  minBtn.type = 'button';
  minBtn.className = 'glkvm-hb-winbtn';
  minBtn.title = 'Minimize';
  minBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2.5 6.5h7"/></svg>`;
  minBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    minBtn.blur();
    ipcRenderer.invoke('glkvm:window-control', 'minimize');
  });

  headerMaxBtnEl = document.createElement('button');
  headerMaxBtnEl.type = 'button';
  headerMaxBtnEl.className = 'glkvm-hb-winbtn';
  headerMaxBtnEl.addEventListener('click', (e) => {
    e.stopPropagation();
    headerMaxBtnEl.blur();
    ipcRenderer.invoke('glkvm:window-control', 'toggle-maximize');
  });
  updateMaximizeIcon();

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'glkvm-hb-winbtn is-close';
  closeBtn.title = 'Close';
  closeBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 3l6 6M9 3l-6 6"/></svg>`;
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    ipcRenderer.invoke('glkvm:window-control', 'close');
  });

  right.append(minBtn, headerMaxBtnEl, closeBtn);
  bar.append(left, headerTitleEl, right);
  document.body.appendChild(bar);

  if (!isSetupPage()) {
    menuPopoverEl = document.createElement('div');
    menuPopoverEl.id = 'glkvm-viewer-menu-popover';

    menuAccelEls.clear();

    const addItem = ({ label, accel, accelId, checkRef, onClick }) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'glkvm-menu-item';
      const labelWrap = document.createElement('span');
      labelWrap.className = 'glkvm-menu-label';
      if (checkRef) {
        const checkEl = document.createElement('span');
        checkEl.className = 'glkvm-menu-check';
        checkRef(checkEl);
        labelWrap.appendChild(checkEl);
      }
      const text = document.createElement('span');
      text.textContent = label;
      labelWrap.appendChild(text);
      item.appendChild(labelWrap);

      if (accel || accelId) {
        const accelEl = document.createElement('span');
        accelEl.className = 'glkvm-menu-accel';
        accelEl.textContent = accel || '';
        if (accelId) menuAccelEls.set(accelId, accelEl);
        item.appendChild(accelEl);
      }

      item.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        item.blur();
        closeMenu();
        onClick();
      });
      menuPopoverEl.appendChild(item);
    };

    const addSection = (title) => {
      const sec = document.createElement('div');
      sec.className = 'glkvm-menu-section';
      sec.textContent = title;
      menuPopoverEl.appendChild(sec);
    };

    const addSep = () => {
      const sep = document.createElement('div');
      sep.className = 'glkvm-menu-sep';
      menuPopoverEl.appendChild(sep);
    };

    addSection('GLKVM');
    addItem({
      label: 'Session',
      accel: 'Video · Audio · Mouse',
      onClick: () => clickGlkvmHeaderAction('#gl-kvm-session'),
    });
    addItem({
      label: 'Toolbox',
      accel: 'Clipboard · Keys',
      onClick: () => clickGlkvmHeaderAction('#gl-kvm-toolbox'),
    });
    addItem({
      label: 'Accessories',
      onClick: () => clickGlkvmHeaderAction('#gl-kvm-external-device'),
    });
    addItem({
      label: 'Virtual Media',
      onClick: () => clickGlkvmHeaderAction('#gl-kvm-storage'),
    });
    addItem({
      label: 'Apps Center',
      onClick: () => clickGlkvmHeaderAction('#gl-kvm-apps-center'),
    });
    addItem({
      label: 'Settings',
      onClick: () => clickGlkvmHeaderAction('#gl-kvm-settings'),
    });
    addItem({
      label: 'Help',
      onClick: () => clickGlkvmHeaderAction('#gl-kvm-help'),
    });
    addItem({
      label: 'Logout',
      onClick: () => clickGlkvmHeaderAction('#gl-kvm-logout'),
    });

    addSep();
    addSection('Viewer');
    addItem({
      label: 'Paste Clipboard',
      accel: 'Ctrl+Alt+Shift+V',
      accelId: 'pasteClipboard',
      onClick: () => pasteClipboardToRemote(),
    });
    addItem({
      label: 'Adapt Resolution',
      accel: 'Ctrl+Alt+Shift+A',
      accelId: 'adaptResolution',
      onClick: () => adaptResolutionToWindow(),
    });

    // Expandable common resolution presets (applies EDID + adapts window size).
    const resToggleBtn = document.createElement('button');
    resToggleBtn.type = 'button';
    resToggleBtn.className = 'glkvm-menu-item';
    resToggleBtn.innerHTML =
      '<span class="glkvm-menu-label"><span>Set Resolution</span></span><span class="glkvm-menu-accel">▸</span>';
    const resSubmenu = document.createElement('div');
    resSubmenu.className = 'glkvm-menu-submenu';
    resToggleBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      resToggleBtn.blur();
      const open = resSubmenu.classList.toggle('is-open');
      const arrow = resToggleBtn.querySelector('.glkvm-menu-accel');
      if (arrow) arrow.textContent = open ? '▾' : '▸';
    });
    menuPopoverEl.append(resToggleBtn, resSubmenu);

    ipcRenderer.invoke('glkvm:get-common-resolutions').then((presets) => {
      if (!Array.isArray(presets)) return;
      for (const preset of presets) {
        const subBtn = document.createElement('button');
        subBtn.type = 'button';
        subBtn.className = 'glkvm-menu-subitem';
        const lbl = document.createElement('span');
        lbl.textContent = preset.label;
        const tag = document.createElement('span');
        tag.className = 'glkvm-menu-subtag';
        tag.textContent = preset.tag || '';
        subBtn.append(lbl, tag);
        subBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          subBtn.blur();
          closeMenu();
          setPresetResolution(preset.width, preset.height);
        });
        resSubmenu.appendChild(subBtn);
      }
    });

    addItem({
      label: 'Reset EDID (1080p)',
      onClick: () => resetEdidToDefault(),
    });
    addItem({
      label: 'Fullscreen',
      accel: 'Ctrl+Alt+Shift+F',
      accelId: 'toggleFullscreen',
      onClick: () => ipcRenderer.invoke('glkvm:host-action', 'fullscreen'),
    });
    addItem({
      label: 'Borderless / Share Mode',
      accel: 'Ctrl+Alt+Shift+B',
      accelId: 'toggleBorderless',
      checkRef: (el) => {
        menuBorderlessCheckEl = el;
      },
      onClick: () => ipcRenderer.invoke('glkvm:toggle-borderless'),
    });
    addItem({
      label: 'Auto-fit Window to EDID',
      checkRef: (el) => {
        menuAutoFitCheckEl = el;
      },
      onClick: () => ipcRenderer.invoke('glkvm:toggle-auto-fit-window'),
    });
    addItem({
      label: 'Auto-adapt EDID in Fullscreen',
      checkRef: (el) => {
        menuAutoAdaptFsCheckEl = el;
      },
      onClick: () => ipcRenderer.invoke('glkvm:toggle-auto-adapt-fullscreen'),
    });
    addItem({
      label: 'Minimal UI',
      accel: 'Ctrl+Alt+Shift+H',
      accelId: 'toggleMinimalUi',
      checkRef: (el) => {
        menuMinimalCheckEl = el;
      },
      onClick: () => ipcRenderer.invoke('glkvm:toggle-minimal-ui'),
    });
    addSep();
    addItem({
      label: 'Shortcuts & Settings…',
      onClick: () => openShortcutsDialog(),
    });
    addItem({
      label: 'Change GLKVM URL…',
      accel: 'Ctrl+Alt+Shift+U',
      accelId: 'changeUrl',
      onClick: () => ipcRenderer.invoke('glkvm:host-action', 'change-url'),
    });
    addItem({
      label: 'Reload',
      accel: 'Ctrl+Alt+Shift+R',
      accelId: 'reload',
      onClick: () => ipcRenderer.invoke('glkvm:host-action', 'reload'),
    });
    addItem({
      label: 'Toggle DevTools',
      accel: 'Ctrl+Alt+Shift+I',
      accelId: 'toggleDevTools',
      onClick: () => ipcRenderer.invoke('glkvm:host-action', 'devtools'),
    });
    addSep();
    addItem({
      label: 'Quit',
      accel: 'Ctrl+Alt+Shift+Q',
      accelId: 'quit',
      onClick: () => ipcRenderer.invoke('glkvm:host-action', 'quit'),
    });

    document.body.appendChild(menuPopoverEl);
    document.addEventListener('mousedown', (e) => {
      const fsBarEl = document.getElementById('glkvm-fs-floating-bar');
      if (
        menuPopoverEl &&
        menuPopoverEl.classList.contains('is-open') &&
        !menuPopoverEl.contains(e.target) &&
        !bar.contains(e.target) &&
        !(fsBarEl && fsBarEl.contains(e.target))
      ) {
        closeMenu();
      }
    });

    // Top-center hover reveal bar for Fullscreen + Minimal UI mode.
    const fsTrigger = document.createElement('div');
    fsTrigger.id = 'glkvm-fs-edge-trigger';

    const fsBar = document.createElement('div');
    fsBar.id = 'glkvm-fs-floating-bar';

    let fsHideTimer = null;
    const showFsBar = () => {
      clearTimeout(fsHideTimer);
      fsBar.classList.add('is-visible');
    };
    const scheduleHideFsBar = () => {
      clearTimeout(fsHideTimer);
      fsHideTimer = setTimeout(() => {
        if (!menuPopoverEl || !menuPopoverEl.classList.contains('is-open')) {
          fsBar.classList.remove('is-visible');
        }
      }, 550);
    };

    fsTrigger.addEventListener('mouseenter', showFsBar);
    fsTrigger.addEventListener('mouseleave', scheduleHideFsBar);
    fsBar.addEventListener('mouseenter', showFsBar);
    fsBar.addEventListener('mouseleave', scheduleHideFsBar);

    const makeFsBtn = (label, title, onClick, keepBarOpen = false) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.title = title;
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        b.blur();
        if (!keepBarOpen) {
          fsBar.classList.remove('is-visible');
        }
        onClick();
      });
      return b;
    };

    fsExitBtnEl = makeFsBtn('Exit Fullscreen', 'Exit Fullscreen (Ctrl+Alt+Shift+F)', () => {
      if (document.fullscreenElement) {
        ipcRenderer.invoke('glkvm:host-action', 'fullscreen');
      } else if (borderlessActive) {
        ipcRenderer.invoke('glkvm:toggle-borderless', false);
      }
    });

    fsBar.append(
      makeFsBtn(
        '☰ Menu',
        'Open GLKVM & Viewer menu',
        () => {
          if (!menuPopoverEl) return;
          const opening = !menuPopoverEl.classList.contains('is-open');
          menuPopoverEl.classList.toggle('is-fullscreen-anchor', opening);
          menuPopoverEl.classList.toggle('is-open', opening);
        },
        true
      ),
      makeFsBtn('Adapt Resolution', 'Adapt remote resolution (Ctrl+Alt+Shift+A)', () =>
        adaptResolutionToWindow()
      ),
      fsExitBtnEl
    );

    document.body.append(fsTrigger, fsBar);

    // Top-right hover reveal window controls for Borderless / Share Mode.
    const cornerTrigger = document.createElement('div');
    cornerTrigger.id = 'glkvm-corner-edge-trigger';

    const cornerBar = document.createElement('div');
    cornerBar.id = 'glkvm-corner-winbar';

    let cornerHideTimer = null;
    const showCornerBar = () => {
      clearTimeout(cornerHideTimer);
      cornerBar.classList.add('is-visible');
    };
    const scheduleHideCornerBar = () => {
      clearTimeout(cornerHideTimer);
      cornerHideTimer = setTimeout(() => {
        cornerBar.classList.remove('is-visible');
      }, 550);
    };

    cornerTrigger.addEventListener('mouseenter', showCornerBar);
    cornerTrigger.addEventListener('mouseleave', scheduleHideCornerBar);
    cornerBar.addEventListener('mouseenter', showCornerBar);
    cornerBar.addEventListener('mouseleave', scheduleHideCornerBar);

    const cornerMinBtn = document.createElement('button');
    cornerMinBtn.type = 'button';
    cornerMinBtn.className = 'glkvm-hb-winbtn';
    cornerMinBtn.title = 'Minimize';
    cornerMinBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2.5 6.5h7"/></svg>`;
    cornerMinBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      cornerMinBtn.blur();
      cornerBar.classList.remove('is-visible');
      ipcRenderer.invoke('glkvm:window-control', 'minimize');
    });

    cornerMaxBtnEl = document.createElement('button');
    cornerMaxBtnEl.type = 'button';
    cornerMaxBtnEl.className = 'glkvm-hb-winbtn';
    cornerMaxBtnEl.addEventListener('click', (e) => {
      e.stopPropagation();
      cornerMaxBtnEl.blur();
      cornerBar.classList.remove('is-visible');
      ipcRenderer.invoke('glkvm:window-control', 'toggle-maximize');
    });

    const cornerCloseBtn = document.createElement('button');
    cornerCloseBtn.type = 'button';
    cornerCloseBtn.className = 'glkvm-hb-winbtn is-close';
    cornerCloseBtn.title = 'Close';
    cornerCloseBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 3l6 6M9 3l-6 6"/></svg>`;
    cornerCloseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      ipcRenderer.invoke('glkvm:window-control', 'close');
    });

    cornerBar.append(cornerMinBtn, cornerMaxBtnEl, cornerCloseBtn);
    updateMaximizeIcon();
    document.body.append(cornerTrigger, cornerBar);
  }

  updateMinimalUiIndicators();
  ipcRenderer.invoke('glkvm:window-control', 'is-maximized').then((max) => {
    isWindowMaximized = Boolean(max);
    updateMaximizeIcon();
  });
}

// ---------------------------------------------------------------------------
// Minimal UI stream container sizing (supports both Direct <canvas> and WebRTC <video>)
// ---------------------------------------------------------------------------

let videoContainerObserver = null;
let observedContainerEl = null;
let playerOuterObserver = null;
let observedPlayerOuterEl = null;
let applyingVideoFit = false;

function getStreamMedia() {
  const canvas =
    document.getElementById('stream-canvas') || document.querySelector('#stream-box canvas');
  if (canvas && canvas.width > 0 && canvas.height > 0) {
    return { el: canvas, width: canvas.width, height: canvas.height, kind: 'canvas' };
  }
  const video =
    document.getElementById('stream-video') ||
    document.querySelector('#stream-box video') ||
    document.querySelector('video');
  if (video && video.videoWidth > 0 && video.videoHeight > 0) {
    return { el: video, width: video.videoWidth, height: video.videoHeight, kind: 'video' };
  }
  return null;
}

function findSizedVideoContainer() {
  const direct = document.getElementById('stream-window');
  if (direct) return direct;
  const media = getStreamMedia();
  if (!media) return null;
  let el = media.el.parentElement;
  for (let i = 0; i < 5 && el; i++) {
    if (el.style && (el.style.width || el.style.height)) {
      return el;
    }
    el = el.parentElement;
  }
  return media.el.parentElement;
}

function fitVideoToMinimalViewport() {
  if (!isMinimalViewportActive() || isSetupPage() || applyingVideoFit) return null;
  const media = getStreamMedia();
  const container = findSizedVideoContainer();
  if (!media || !container) return null;

  // Use .player-outer dimensions when available so opening GLKVM's left/right
  // side panels (Session, Toolbox, Settings) in Minimal UI never overlaps the stream.
  const playerOuter = document.querySelector('.player-outer');
  const availW =
    playerOuter && playerOuter.clientWidth > 100 ? playerOuter.clientWidth : window.innerWidth;
  const availH =
    playerOuter && playerOuter.clientHeight > 100
      ? playerOuter.clientHeight
      : Math.max(100, window.innerHeight - getEffectiveHeaderHeight());
  const ratio = media.width / media.height;

  let fitW;
  let fitH;
  if (ratio < availW / availH) {
    fitH = availH;
    fitW = Math.round(availH * ratio);
  } else {
    fitW = availW;
    fitH = Math.round(availW / ratio);
  }

  const nextCss = `width: ${fitW}px !important; height: ${fitH}px !important;`;
  if (container.getAttribute('style') === nextCss) return { fitW, fitH };

  applyingVideoFit = true;
  try {
    container.style.cssText = nextCss;
    if (videoContainerObserver) videoContainerObserver.takeRecords();
  } finally {
    applyingVideoFit = false;
  }
  return { fitW, fitH };
}

function attachPlayerOuterObserver() {
  const playerOuter = document.querySelector('.player-outer');
  if (!playerOuter || playerOuter === observedPlayerOuterEl) return;
  if (playerOuterObserver) playerOuterObserver.disconnect();
  observedPlayerOuterEl = playerOuter;
  if (typeof ResizeObserver === 'function') {
    playerOuterObserver = new ResizeObserver(() => {
      if (isMinimalViewportActive()) fitVideoToMinimalViewport();
    });
    playerOuterObserver.observe(playerOuter);
  }
}

function attachVideoContainerObserver() {
  attachPlayerOuterObserver();
  const container = findSizedVideoContainer();
  if (!container || container === observedContainerEl) return;
  if (videoContainerObserver) videoContainerObserver.disconnect();
  observedContainerEl = container;
  videoContainerObserver = new MutationObserver(() => {
    if (isMinimalViewportActive() && !applyingVideoFit) {
      fitVideoToMinimalViewport();
    }
  });
  videoContainerObserver.observe(container, { attributes: true, attributeFilter: ['style'] });
  if (isMinimalViewportActive()) {
    fitVideoToMinimalViewport();
  }
}

function applyMinimalUi(active, notify = true) {
  minimalUiActive = Boolean(active);
  document.documentElement.classList.toggle('glkvm-minimal-ui', minimalUiActive);
  updateMinimalUiIndicators();

  if (isMinimalViewportActive()) {
    attachVideoContainerObserver();
    requestAnimationFrame(() => fitVideoToMinimalViewport());
    setTimeout(() => fitVideoToMinimalViewport(), 120);
  } else {
    // Let GLKVM's native resize handler recalculate with its own toolbars visible.
    requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
    setTimeout(() => window.dispatchEvent(new Event('resize')), 120);
  }

  if (notify) {
    showToast(
      minimalUiActive
        ? `Minimal UI · ${getShortcutHint('toggleMinimalUi', 'Ctrl+Alt+Shift+H')} to show GLKVM toolbar`
        : 'Full GLKVM UI restored'
    );
  }
}

function syncShareCursorClass() {
  document.documentElement.classList.toggle(
    'glkvm-hide-cursor',
    Boolean(borderlessActive && hideCursorInShareMode)
  );
}

function applyBorderlessMode(active, notify = true) {
  const next = Boolean(active);
  const changed = next !== borderlessActive;

  if (changed && next && !document.fullscreenElement) {
    preBorderlessSize = {
      width: window.innerWidth,
      height: window.innerHeight,
      wasMaximized: isWindowMaximized,
    };
  }

  borderlessActive = next;
  document.documentElement.classList.toggle('glkvm-borderless', borderlessActive);
  syncShareCursorClass();
  closeMenu();
  const fsBar = document.getElementById('glkvm-fs-floating-bar');
  if (fsBar && !borderlessActive && !document.fullscreenElement) {
    fsBar.classList.remove('is-visible');
  }
  const cornerBar = document.getElementById('glkvm-corner-winbar');
  if (cornerBar && !borderlessActive) {
    cornerBar.classList.remove('is-visible');
  }
  updateMinimalUiIndicators();

  if (isMinimalViewportActive()) {
    attachVideoContainerObserver();
    requestAnimationFrame(() => {
      const fitted = fitVideoToMinimalViewport();
      // Snap window tightly to the fitted stream dimensions so no letterbox/border remains.
      if (changed && borderlessActive && fitted && !document.fullscreenElement) {
        ipcRenderer.invoke('glkvm:fit-window-size', {
          width: fitted.fitW,
          height: fitted.fitH,
          force: true,
        });
      }
    });
    setTimeout(() => fitVideoToMinimalViewport(), 120);
  } else {
    requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
    setTimeout(() => window.dispatchEvent(new Event('resize')), 120);
  }

  if (changed && !borderlessActive && preBorderlessSize && !document.fullscreenElement) {
    const restore = preBorderlessSize;
    preBorderlessSize = null;
    if (restore.wasMaximized && !isWindowMaximized) {
      ipcRenderer.invoke('glkvm:window-control', 'toggle-maximize');
    } else if (!restore.wasMaximized) {
      ipcRenderer.invoke('glkvm:fit-window-size', {
        width: restore.width,
        height: restore.height,
        force: true,
      });
    }
  }

  if (notify) {
    showToast(
      borderlessActive
        ? `Borderless / Share Mode · hover top edge or press ${getShortcutHint('toggleBorderless', 'Ctrl+Alt+Shift+B')} to exit`
        : 'Window frame restored'
    );
  }
}

// ---------------------------------------------------------------------------
// Live GNOME window title sync
// ---------------------------------------------------------------------------

let lastWindowTitle = '';
let observedMediaEl = null;
let canvasDimObserver = null;

function syncWindowTitle() {
  if (isSetupPage()) return;
  let baseTitle = 'GLKVM Viewer';
  try {
    const stored = localStorage.getItem('gl-kvm-tab-name-key');
    if (stored && stored.trim() && stored.trim() !== 'GLKVM') {
      baseTitle = stored.trim();
    }
  } catch {
    // Ignore storage errors.
  }

  const media = getStreamMedia();
  const resText = media ? `${media.width}×${media.height}` : '';

  let fpsText = '';
  const footerText = document.querySelector('.kvm-video-info')?.textContent || '';
  const fpsMatch = footerText.match(/(\d+)\s*fps/i);
  if (fpsMatch && Number(fpsMatch[1]) > 0) {
    fpsText = `${fpsMatch[1]}fps`;
  }

  const meta = [resText, fpsText].filter(Boolean).join(' · ');
  const nextTitle = meta ? `${baseTitle} — ${meta}` : baseTitle;
  if (nextTitle !== lastWindowTitle) {
    lastWindowTitle = nextTitle;
    if (headerTitleEl) headerTitleEl.textContent = nextTitle;
    ipcRenderer.send('glkvm:set-title', nextTitle);
  }
}

function attachVideoTitleListener() {
  const media = getStreamMedia();
  if (!media || media.el === observedMediaEl) return;
  observedMediaEl = media.el;
  if (canvasDimObserver) {
    canvasDimObserver.disconnect();
    canvasDimObserver = null;
  }

  if (media.kind === 'canvas') {
    canvasDimObserver = new MutationObserver(() => {
      syncWindowTitle();
      fitVideoToMinimalViewport();
    });
    canvasDimObserver.observe(media.el, {
      attributes: true,
      attributeFilter: ['width', 'height'],
    });
  } else {
    media.el.addEventListener('loadedmetadata', () => {
      syncWindowTitle();
      fitVideoToMinimalViewport();
    });
    media.el.addEventListener('resize', () => {
      syncWindowTitle();
      fitVideoToMinimalViewport();
    });
  }

  syncWindowTitle();
  attachVideoContainerObserver();
  fitVideoToMinimalViewport();
}

// ---------------------------------------------------------------------------
// Fullscreen toolbar buttons (shown in GLKVM's floating fullscreen bar too)
// ---------------------------------------------------------------------------

function setAdaptButtonLoading(loading) {
  for (const btn of document.querySelectorAll(`.${ADAPT_BTN_CLASS}`)) {
    btn.disabled = loading;
    btn.style.opacity = loading ? '0.45' : '1';
    btn.style.cursor = loading ? 'wait' : 'pointer';
  }
}

function createToolbarIconButton({ className, title, ariaLabel, svg, onClick }) {
  const btn = document.createElement('button');
  btn.className = className;
  btn.type = 'button';
  btn.title = title;
  btn.setAttribute('aria-label', ariaLabel);
  Object.assign(btn.style, {
    width: '32px',
    height: '32px',
    padding: '0',
    border: 'none',
    borderRadius: '6px',
    background: 'transparent',
    color: 'var(--gl-color-text-primary, currentColor)',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    flexShrink: '0',
    transition: 'background-color 150ms ease, opacity 150ms ease',
  });
  btn.innerHTML = svg;

  btn.addEventListener('mouseenter', () => {
    btn.style.background = 'var(--gl-color-bg-surface2, rgba(255, 255, 255, 0.1))';
  });
  btn.addEventListener('mouseleave', () => {
    btn.style.background = 'transparent';
  });
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    btn.blur();
    onClick();
  });

  return btn;
}

function injectToolbarButtons() {
  const toolbars = document.querySelectorAll('.header-box .right-actions');
  for (const rightActions of toolbars) {
    const dropdownContainer = rightActions.querySelector('.header-dropdown-container');
    const insert = (el) => {
      if (dropdownContainer && dropdownContainer.nextSibling) {
        rightActions.insertBefore(el, dropdownContainer.nextSibling);
      } else {
        rightActions.prepend(el);
      }
    };

    if (!rightActions.querySelector(`.${MINIMAL_BTN_CLASS}`)) {
      insert(
        createToolbarIconButton({
          className: MINIMAL_BTN_CLASS,
          title: 'Minimal UI mode — hide toolbar & status bar (Ctrl+Alt+Shift+H)',
          ariaLabel: 'Toggle Minimal UI mode',
          svg: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18" stroke-dasharray="2 2"/><path d="M9 14l3-2 3 2"/></svg>`,
          onClick: () => ipcRenderer.invoke('glkvm:toggle-minimal-ui'),
        })
      );
    }

    if (!rightActions.querySelector(`.${ADAPT_BTN_CLASS}`)) {
      const adaptBtn = createToolbarIconButton({
        className: ADAPT_BTN_CLASS,
        title: 'Adapt remote resolution to window (Ctrl+Alt+Shift+A)',
        ariaLabel: 'Adapt remote resolution to window',
        svg: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/><path d="M9 12L6 9m0 0h3m-3 0v3"/><path d="M15 8l3 3m0 0h-3m3 0V8"/></svg>`,
        onClick: () => adaptResolutionToWindow(),
      });
      adaptBtn.disabled = edidBusy;
      adaptBtn.style.opacity = edidBusy ? '0.45' : '1';
      insert(adaptBtn);
    }
  }
}

// ---------------------------------------------------------------------------
// On-demand EDID resolution adaptation
// ---------------------------------------------------------------------------

function getGlkvmToken() {
  try {
    const rawMap = localStorage.getItem('gl-kvm-token-keys');
    if (rawMap) {
      const parsed = JSON.parse(rawMap);
      const basePath = (location.pathname || '/').replace(/\/?$/, '/');
      const deviceKey = basePath.split('/')[2] || 'glkvm';
      if (parsed && typeof parsed[deviceKey] === 'string' && parsed[deviceKey]) {
        return parsed[deviceKey];
      }
      const first = parsed && Object.values(parsed).find((v) => typeof v === 'string' && v);
      if (first) return first;
    }
  } catch {
    // Fall through to legacy key.
  }
  try {
    return localStorage.getItem('gl-kvm-token-key') || null;
  } catch {
    return null;
  }
}

function getChromeVerticalOffset() {
  let extra = getEffectiveHeaderHeight();
  if (!minimalUiActive && !document.fullscreenElement) {
    const header = document.querySelector('.header-box');
    const footer = document.querySelector('.kvm-video-info');
    if (header) extra += header.offsetHeight;
    if (footer) extra += footer.offsetHeight;
  }
  return extra;
}

async function pushEdid(
  { edidHex, width, height, refreshHz },
  { fitWindow = false, forceFit = false } = {}
) {
  showToast(`Applying EDID ${width}×${height}@${refreshHz}Hz…`);

  const headers = {};
  const token = getGlkvmToken();
  if (token) {
    headers.token = token;
  }

  const form = new FormData();
  form.append('edid', edidHex);
  const res = await fetch('/api/upgrade/edid', {
    method: 'POST',
    headers,
    body: form,
    credentials: 'include',
  });

  const data = await res.json().catch(() => null);
  if (!res.ok || (data && data.ok === false)) {
    const msg = data?.result?.error_msg || data?.error || `HTTP ${res.status}`;
    showToast(`EDID update failed: ${msg}`);
    return false;
  }

  let fitted = false;
  if ((forceFit || (fitWindow && autoFitWindowEnabled)) && !document.fullscreenElement) {
    const dpr = window.devicePixelRatio || 1;
    const chromeH = getChromeVerticalOffset();
    const targetWinW = Math.round(width / dpr);
    const targetWinH = Math.round(height / dpr) + chromeH;
    fitted = await ipcRenderer.invoke('glkvm:fit-window-size', {
      width: targetWinW,
      height: targetWinH,
      force: forceFit,
    });
  }

  showToast(
    fitted
      ? `EDID applied: ${width}×${height}@${refreshHz}Hz (window fitted 1:1)`
      : `EDID applied: ${width}×${height}@${refreshHz}Hz`
  );
  return true;
}

async function setPresetResolution(targetWidth, targetHeight) {
  if (edidBusy || isSetupPage()) return;
  edidBusy = true;
  setAdaptButtonLoading(true);
  try {
    const edid = await ipcRenderer.invoke('glkvm:build-edid', {
      width: targetWidth,
      height: targetHeight,
    });
    if (!edid) return;
    await pushEdid(edid, { fitWindow: true, forceFit: true });
  } catch (err) {
    showToast(`EDID update failed: ${err?.message || 'unknown error'}`);
  } finally {
    edidBusy = false;
    setAdaptButtonLoading(false);
  }
}

async function adaptResolutionToWindow() {
  if (edidBusy || isSetupPage()) return;
  edidBusy = true;
  setAdaptButtonLoading(true);
  try {
    const dpr = window.devicePixelRatio || 1;
    const availHeight = Math.max(100, window.innerHeight - getChromeVerticalOffset());
    const targetWidth = Math.round(window.innerWidth * dpr);
    const targetHeight = Math.round(availHeight * dpr);

    const edid = await ipcRenderer.invoke('glkvm:build-edid', {
      width: targetWidth,
      height: targetHeight,
    });
    await pushEdid(edid, { fitWindow: true });
  } catch (err) {
    showToast(`EDID update failed: ${err?.message || 'unknown error'}`);
  } finally {
    edidBusy = false;
    setAdaptButtonLoading(false);
  }
}

async function resetEdidToDefault() {
  if (edidBusy || isSetupPage()) return;
  edidBusy = true;
  setAdaptButtonLoading(true);
  try {
    const edid = await ipcRenderer.invoke('glkvm:default-edid');
    await pushEdid(edid);
  } catch (err) {
    showToast(`EDID reset failed: ${err?.message || 'unknown error'}`);
  } finally {
    edidBusy = false;
    setAdaptButtonLoading(false);
  }
}

// ---------------------------------------------------------------------------
// Fullscreen Keyboard Lock & Lifecycle
// ---------------------------------------------------------------------------

async function fetchCurrentEdid() {
  const headers = {};
  const token = getGlkvmToken();
  if (token) headers.token = token;
  const res = await fetch('/api/upgrade/get_edid', { headers, credentials: 'include' });
  const data = await res.json().catch(() => null);
  const edidHex = data?.result?.edid;
  if (!res.ok || typeof edidHex !== 'string' || !edidHex.trim()) return null;
  const media = getStreamMedia();
  return {
    edidHex,
    width: media?.width || 0,
    height: media?.height || 0,
  };
}

let preFullscreenEdid = null;
let fsAdaptTimer = null;
let fsTransitionSeq = 0;

async function handleFullscreenAutoAdapt(isFs) {
  if (!autoAdaptFullscreenEnabled || isSetupPage()) return;
  clearTimeout(fsAdaptTimer);
  const seq = ++fsTransitionSeq;

  if (isFs) {
    // Capture current EDID right as fullscreen starts so we can restore it on exit.
    const saved = await fetchCurrentEdid().catch(() => null);
    if (seq !== fsTransitionSeq) return;
    fsAdaptTimer = setTimeout(async () => {
      if (seq !== fsTransitionSeq || !document.fullscreenElement || !autoAdaptFullscreenEnabled || edidBusy) return;
      const dpr = window.devicePixelRatio || 1;
      const targetWidth = Math.round(window.innerWidth * dpr);
      const targetHeight = Math.round(window.innerHeight * dpr);
      const nextEdid = await ipcRenderer.invoke('glkvm:build-edid', {
        width: targetWidth,
        height: targetHeight,
      });

      // Skip if the remote display is already at the fullscreen resolution.
      const media = getStreamMedia();
      if (media && media.width === nextEdid.width && media.height === nextEdid.height) {
        preFullscreenEdid = null;
        return;
      }

      preFullscreenEdid = saved;
      edidBusy = true;
      setAdaptButtonLoading(true);
      try {
        await pushEdid(nextEdid, { fitWindow: false });
      } finally {
        edidBusy = false;
        setAdaptButtonLoading(false);
      }
    }, 180);
  } else if (preFullscreenEdid) {
    const toRestore = preFullscreenEdid;
    preFullscreenEdid = null;
    fsAdaptTimer = setTimeout(async () => {
      if (seq !== fsTransitionSeq || document.fullscreenElement || !autoAdaptFullscreenEnabled || edidBusy) return;
      edidBusy = true;
      setAdaptButtonLoading(true);
      try {
        const headers = {};
        const token = getGlkvmToken();
        if (token) headers.token = token;
        const form = new FormData();
        form.append('edid', toRestore.edidHex);
        const res = await fetch('/api/upgrade/edid', {
          method: 'POST',
          headers,
          body: form,
          credentials: 'include',
        });
        const data = await res.json().catch(() => null);
        if (res.ok && (!data || data.ok !== false)) {
          const label =
            toRestore.width && toRestore.height
              ? `${toRestore.width}×${toRestore.height}`
              : 'previous resolution';
          showToast(`Restored EDID: ${label}`);
        }
      } catch {
        // Ignore restore errors.
      } finally {
        edidBusy = false;
        setAdaptButtonLoading(false);
      }
    }, 180);
  }
}

async function syncKeyboardLock() {
  const isFs = Boolean(document.fullscreenElement);
  document.documentElement.classList.toggle('glkvm-is-fullscreen', isFs);
  closeMenu();
  updateMinimalUiIndicators();
  if (isMinimalViewportActive()) {
    requestAnimationFrame(() => fitVideoToMinimalViewport());
  }
  handleFullscreenAutoAdapt(isFs);

  if (!navigator.keyboard || typeof navigator.keyboard.lock !== 'function') return;
  try {
    if (isFs) {
      await navigator.keyboard.lock();
      showToast(
        `Keyboard locked · Alt+Tab goes to KVM (${getShortcutHint('toggleFullscreen', 'Ctrl+Alt+Shift+F')} to exit)`
      );
    } else if (typeof navigator.keyboard.unlock === 'function') {
      navigator.keyboard.unlock();
      showToast(
        `Windowed mode · ${getShortcutHint('altTab', 'Ctrl+Alt+`')} sends Alt+Tab to KVM`
      );
    }
  } catch {
    // Keyboard Lock may be unavailable depending on window state.
  }
}

window.addEventListener('DOMContentLoaded', () => {
  document.addEventListener('fullscreenchange', syncKeyboardLock);
  window.addEventListener('resize', () => {
    if (isMinimalViewportActive()) fitVideoToMinimalViewport();
  });

  ensureHeaderBar();
  injectToolbarButtons();
  attachVideoTitleListener();
  syncWindowTitle();

  if (!isSetupPage()) {
    ipcRenderer.invoke('glkvm:get-minimal-ui').then((enabled) => {
      applyMinimalUi(Boolean(enabled), false);
    });
    ipcRenderer.invoke('glkvm:get-borderless').then((enabled) => {
      applyBorderlessMode(Boolean(enabled), false);
    });
    ipcRenderer.invoke('glkvm:get-hide-cursor-share').then((enabled) => {
      hideCursorInShareMode = enabled !== false;
      syncShareCursorClass();
    });
    ipcRenderer.invoke('glkvm:get-auto-fit-window').then((enabled) => {
      autoFitWindowEnabled = Boolean(enabled);
      updateMinimalUiIndicators();
    });
    ipcRenderer.invoke('glkvm:get-video-saturation').then((percent) => {
      savedVideoSaturation = applyVideoSaturation(percent);
    });
    ipcRenderer.invoke('glkvm:get-auto-adapt-fullscreen').then((enabled) => {
      autoAdaptFullscreenEnabled = Boolean(enabled);
      updateMinimalUiIndicators();
    });
    ipcRenderer.invoke('glkvm:get-shortcuts').then(({ shortcuts }) => {
      syncMenuShortcutLabels(shortcuts);
    });
    setInterval(syncWindowTitle, 2000);
  }

  const observer = new MutationObserver(() => {
    ensureHeaderBar();
    injectToolbarButtons();
    attachVideoTitleListener();
    if (minimalUiActive) attachVideoContainerObserver();
  });
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }
});

let pasteBusy = false;

function detectKeymapFromLayoutMap(layoutMap) {
  if (!layoutMap || typeof layoutMap.get !== 'function') return '';
  const get = (code) => String(layoutMap.get(code) || '').toLowerCase();

  const q = get('KeyQ');
  const w = get('KeyW');
  const y = get('KeyY');
  const z = get('KeyZ');
  const bracketL = get('BracketLeft');
  const bracketR = get('BracketRight');
  const semi = get('Semicolon');
  const quote = get('Quote');
  const backslash = get('Backslash');

  if (q === 'й') return 'ru';
  if (q === 'b' && w === 'é') return 'bepo';
  if (q === 'a' && w === 'z') return 'fr';

  if (y === 'z' && z === 'y') {
    if (bracketL === 'è' && semi === 'é') return 'fr-ch';
    if (bracketL === 'ú' && semi === 'ů') return 'cz';
    if (bracketL === 'ő' && semi === 'é') return 'hu';
    if (bracketR === '¨' || semi === 'é') return 'de-ch';
    if (bracketL === 'ü' || semi === 'ö' || quote === 'ä') return 'de';
    return 'de';
  }

  if (q === 'q' && w === 'w') {
    if (semi === 'ñ') return 'es';
    if (semi === 'ò') return 'it';
    if (semi === 'ç') return 'pt';
    if (semi === 'ş') return 'tr';
    if (bracketL === 'å') {
      if (semi === 'ø') return 'no';
      if (semi === 'æ') return 'da';
      if (semi === 'ö') return 'sv';
    }
    if (backslash === '#') return 'en-gb';
    if (backslash === '\\') return 'en-us';
  }

  return '';
}

async function resolveGlkvmKeymap() {
  const configured = await ipcRenderer.invoke('glkvm:get-keymap').catch(() => '');
  if (configured) return configured;
  try {
    if (navigator?.keyboard && typeof navigator.keyboard.getLayoutMap === 'function') {
      const layoutMap = await navigator.keyboard.getLayoutMap();
      const detected = detectKeymapFromLayoutMap(layoutMap);
      if (detected) return detected;
    }
  } catch {
    // Fall back to language heuristic.
  }
  try {
    const lang = (
      localStorage.getItem('gl-kvm-language-key') ||
      navigator.language ||
      ''
    ).toLowerCase();
    if (lang.startsWith('de-ch')) return 'de-ch';
    if (lang.startsWith('de')) return 'de';
    if (lang.startsWith('fr')) return 'fr';
    if (lang.startsWith('es')) return 'es';
    if (lang.startsWith('it')) return 'it';
    if (lang.startsWith('pt')) return 'pt';
    if (lang.startsWith('ja')) return 'ja';
    if (lang.startsWith('en-gb')) return 'en-gb';
  } catch {
    // Fall back to en-us.
  }
  return 'en-us';
}

async function pasteClipboardToRemote() {
  if (pasteBusy || isSetupPage()) return;
  pasteBusy = true;
  try {
    const text = await ipcRenderer.invoke('glkvm:read-clipboard');
    if (!text) {
      showToast('Clipboard is empty');
      return;
    }
    if (text.length > 4096) {
      showToast(`Clipboard too long (${text.length} chars, max 4096)`);
      return;
    }

    // Release any held shortcut modifiers (e.g. Ctrl+Alt+Shift from Ctrl+Alt+Shift+V)
    // before GLKVM starts typing, otherwise the remote OS receives Ctrl+Alt+Shift+<char>.
    releaseModifiers(HOST_MODIFIERS);
    await new Promise((resolve) => setTimeout(resolve, 40));

    const keymap = await resolveGlkvmKeymap();
    showToast(`Typing ${text.length} chars (${keymap})…`);

    const headers = { 'Content-Type': 'text/plain;charset=UTF-8' };
    const token = getGlkvmToken();
    if (token) headers.token = token;

    const url = `/api/hid/print?limit=0&keymap=${encodeURIComponent(keymap)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: text,
      credentials: 'include',
    });

    const data = await res.json().catch(() => null);
    if (!res.ok || (data && data.ok === false)) {
      const msg =
        res.status === 416
          ? 'text too long for GLKVM'
          : data?.result?.error_msg || data?.error || `HTTP ${res.status}`;
      showToast(`Paste failed: ${msg}`);
      return;
    }

    showToast(`Pasted ${text.length} chars (${keymap})`);
  } catch (err) {
    showToast(`Paste failed: ${err?.message || 'unknown error'}`);
  } finally {
    pasteBusy = false;
  }
}

// ---------------------------------------------------------------------------
// Shortcuts & Settings Modal Dialog
// ---------------------------------------------------------------------------

const MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'MetaLeft',
  'MetaRight',
]);

function formatChordLabel(chord) {
  if (!chord || !chord.code) return 'Unset';
  const parts = [];
  if (chord.control) parts.push('Ctrl');
  if (chord.alt) parts.push('Alt');
  if (chord.shift) parts.push('Shift');
  if (chord.meta) parts.push('Super');
  let key = chord.code;
  if (key.startsWith('Key') && key.length === 4) key = key.slice(3);
  else if (key.startsWith('Digit') && key.length === 6) key = key.slice(5);
  else if (key === 'Backquote') key = '`';
  parts.push(key);
  return parts.join('+');
}

function syncMenuShortcutLabels(shortcuts) {
  currentShortcuts = shortcuts || currentShortcuts;
  if (!currentShortcuts || !currentShortcuts.host) return;
  for (const [id, el] of menuAccelEls.entries()) {
    if (currentShortcuts.host[id]) {
      el.textContent = formatChordLabel(currentShortcuts.host[id]);
    }
  }
  updateMinimalUiIndicators();
}

let settingsBackdropEl = null;
let stopRecordingFn = null;
let savedVideoSaturation = 100;

function applyVideoSaturation(percent) {
  const num = Number(percent);
  const clean = Number.isFinite(num) ? Math.min(200, Math.max(50, Math.round(num))) : 100;
  if (document.documentElement?.style) {
    if (clean === 100) {
      document.documentElement.style.removeProperty('--glkvm-video-saturation');
    } else {
      document.documentElement.style.setProperty('--glkvm-video-saturation', (clean / 100).toFixed(2));
    }
  }
  return clean;
}

function closeShortcutsDialog() {
  if (stopRecordingFn) stopRecordingFn();
  applyVideoSaturation(savedVideoSaturation);
  ipcRenderer.send('glkvm:set-shortcut-recording', false);
  if (settingsBackdropEl) {
    settingsBackdropEl.classList.remove('is-open');
  }
}

async function openShortcutsDialog() {
  if (isSetupPage() || !document.body) return;

  const [
    { shortcuts, hostActions },
    currentKeymap,
    currentSaturation,
    currentBypassColorMgmt,
    currentHideCursorShare,
  ] = await Promise.all([
    ipcRenderer.invoke('glkvm:get-shortcuts'),
    ipcRenderer.invoke('glkvm:get-keymap'),
    ipcRenderer.invoke('glkvm:get-video-saturation'),
    ipcRenderer.invoke('glkvm:get-bypass-color-management'),
    ipcRenderer.invoke('glkvm:get-hide-cursor-share'),
  ]);

  savedVideoSaturation = applyVideoSaturation(currentSaturation);
  let draftSaturation = savedVideoSaturation;
  const initialBypassColorMgmt = currentBypassColorMgmt !== false;
  const initialHideCursorShare = currentHideCursorShare !== false;
  const draft = JSON.parse(JSON.stringify(shortcuts));

  if (!settingsBackdropEl) {
    settingsBackdropEl = document.createElement('div');
    settingsBackdropEl.id = 'glkvm-settings-backdrop';
    settingsBackdropEl.addEventListener('mousedown', (e) => {
      if (e.target === settingsBackdropEl) closeShortcutsDialog();
    });
    // Prevent keyboard events inside the modal from leaking to the remote KVM.
    for (const evtName of ['keydown', 'keyup']) {
      settingsBackdropEl.addEventListener(evtName, (e) => e.stopPropagation());
    }
    document.body.appendChild(settingsBackdropEl);
  }

  settingsBackdropEl.innerHTML = '';

  const dialog = document.createElement('div');
  dialog.id = 'glkvm-settings-dialog';

  const head = document.createElement('div');
  head.className = 'glkvm-sd-head';
  head.innerHTML = '<span>Shortcuts &amp; Settings</span>';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'glkvm-sd-close';
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', closeShortcutsDialog);
  head.appendChild(closeBtn);

  const body = document.createElement('div');
  body.className = 'glkvm-sd-body';

  const warnEl = document.createElement('div');
  warnEl.className = 'glkvm-sd-warn';

  // Video color saturation setting (live preview)
  const videoSection = document.createElement('div');
  videoSection.innerHTML = '<div class="glkvm-sd-section">Video Display</div>';
  const satRow = document.createElement('div');
  satRow.className = 'glkvm-sd-row';
  const satLabel = document.createElement('span');
  satLabel.textContent = 'Color Saturation (double-click to reset)';
  const satWrap = document.createElement('div');
  satWrap.className = 'glkvm-sd-range-wrap';
  const satInput = document.createElement('input');
  satInput.type = 'range';
  satInput.min = '50';
  satInput.max = '200';
  satInput.step = '5';
  satInput.value = String(draftSaturation);
  const satVal = document.createElement('span');
  satVal.className = 'glkvm-sd-range-val';
  satVal.textContent = `${draftSaturation}%`;
  satInput.addEventListener('input', () => {
    draftSaturation = applyVideoSaturation(satInput.value);
    satVal.textContent = `${draftSaturation}%`;
  });
  satInput.addEventListener('dblclick', () => {
    draftSaturation = applyVideoSaturation(100);
    satInput.value = '100';
    satVal.textContent = '100%';
  });
  satWrap.append(satInput, satVal);
  satRow.append(satLabel, satWrap);
  videoSection.appendChild(satRow);

  const cmRow = document.createElement('div');
  cmRow.className = 'glkvm-sd-row';
  const cmLabel = document.createElement('label');
  cmLabel.textContent = 'Bypass OS color management (raw sRGB · restart required)';
  cmLabel.style.cursor = 'pointer';
  const cmCheckbox = document.createElement('input');
  cmCheckbox.type = 'checkbox';
  cmCheckbox.checked = initialBypassColorMgmt;
  cmLabel.addEventListener('click', () => {
    cmCheckbox.checked = !cmCheckbox.checked;
  });
  cmRow.append(cmLabel, cmCheckbox);
  videoSection.appendChild(cmRow);

  const curRow = document.createElement('div');
  curRow.className = 'glkvm-sd-row';
  const curLabel = document.createElement('label');
  curLabel.textContent = 'Hide local cursor in Borderless / Share Mode';
  curLabel.style.cursor = 'pointer';
  const curCheckbox = document.createElement('input');
  curCheckbox.type = 'checkbox';
  curCheckbox.checked = initialHideCursorShare;
  curLabel.addEventListener('click', () => {
    curCheckbox.checked = !curCheckbox.checked;
  });
  curRow.append(curLabel, curCheckbox);
  videoSection.appendChild(curRow);
  body.appendChild(videoSection);

  // Keymap setting
  const keymapSection = document.createElement('div');
  keymapSection.innerHTML = '<div class="glkvm-sd-section">Clipboard Typing</div>';
  const kmRow = document.createElement('div');
  kmRow.className = 'glkvm-sd-row';
  const kmLabel = document.createElement('span');
  kmLabel.textContent = 'Remote Keyboard Layout (Quick Paste)';
  const kmSelect = document.createElement('select');
  for (const [val, text] of [
    ['', 'Auto (OS keyboard layout)'],
    ['en-us', 'English (US)'],
    ['de', 'Deutsch (DE)'],
    ['de-ch', 'Deutsch (CH)'],
    ['fr', 'Français (FR)'],
    ['es', 'Español (ES)'],
    ['en-gb', 'English (UK)'],
    ['it', 'Italiano (IT)'],
    ['pt', 'Português (PT)'],
    ['ja', 'Japanese (JP)'],
  ]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = text;
    if (val === currentKeymap) opt.selected = true;
    kmSelect.appendChild(opt);
  }
  kmRow.append(kmLabel, kmSelect);
  keymapSection.appendChild(kmRow);
  body.appendChild(keymapSection);

  const keyButtons = [];
  let saveBtnRef = null;

  const chordsConflictLocal = (a, b, aIgnoreShift, bIgnoreShift) => {
    if (!a || !b || !a.code || !b.code) return false;
    if (a.code !== b.code) return false;
    if (Boolean(a.control) !== Boolean(b.control)) return false;
    if (Boolean(a.alt) !== Boolean(b.alt)) return false;
    if (Boolean(a.meta) !== Boolean(b.meta)) return false;
    if (aIgnoreShift || bIgnoreShift) return true;
    return Boolean(a.shift) === Boolean(b.shift);
  };

  const refreshConflicts = () => {
    let hasConflict = false;
    for (let i = 0; i < keyButtons.length; i++) {
      let conflict = false;
      for (let j = 0; j < keyButtons.length; j++) {
        if (i === j) continue;
        if (
          chordsConflictLocal(
            keyButtons[i].getChord(),
            keyButtons[j].getChord(),
            keyButtons[i].ignoreShift,
            keyButtons[j].ignoreShift
          )
        ) {
          conflict = true;
          break;
        }
      }
      keyButtons[i].btn.classList.toggle('is-conflict', conflict);
      if (conflict) hasConflict = true;
    }
    warnEl.textContent = hasConflict
      ? 'Duplicate shortcut detected (highlighted in red). Resolve conflicts before saving.'
      : '';
    if (saveBtnRef) {
      saveBtnRef.disabled = hasConflict;
    }
  };

  const addShortcutRow = (parent, label, getChord, setChord, { ignoreShift = false } = {}) => {
    const row = document.createElement('div');
    row.className = 'glkvm-sd-row';
    const lbl = document.createElement('span');
    lbl.textContent = label;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'glkvm-sd-keybtn';
    btn.textContent = formatChordLabel(getChord());

    const entry = { btn, getChord, ignoreShift };
    keyButtons.push(entry);

    btn.addEventListener('click', () => {
      if (stopRecordingFn) stopRecordingFn();

      btn.classList.add('is-recording');
      btn.textContent = 'Press keys… (Esc)';
      ipcRenderer.send('glkvm:set-shortcut-recording', true);

      const onKeyDown = (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (MODIFIER_CODES.has(e.code)) return;

        if (e.code === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
          cleanup();
          return;
        }

        setChord({
          code: e.code,
          control: e.ctrlKey,
          alt: e.altKey,
          shift: e.shiftKey,
          meta: e.metaKey,
        });
        cleanup();
        refreshConflicts();
      };

      const cleanup = () => {
        window.removeEventListener('keydown', onKeyDown, true);
        btn.classList.remove('is-recording');
        btn.textContent = formatChordLabel(getChord());
        stopRecordingFn = null;
      };

      stopRecordingFn = cleanup;
      window.addEventListener('keydown', onKeyDown, true);
    });

    row.append(lbl, btn);
    parent.appendChild(row);
  };

  // App shortcuts section
  const hostSection = document.createElement('div');
  hostSection.innerHTML = '<div class="glkvm-sd-section">App Shortcuts</div>';
  for (const action of hostActions) {
    addShortcutRow(
      hostSection,
      action.label,
      () => draft.host[action.id],
      (c) => {
        draft.host[action.id] = c;
      }
    );
  }
  body.appendChild(hostSection);

  // Remote shortcuts section
  const remoteSection = document.createElement('div');
  remoteSection.innerHTML = '<div class="glkvm-sd-section">Windowed Remote Shortcuts</div>';
  addShortcutRow(
    remoteSection,
    'Windowed Alt+Tab (Shift reverses)',
    () => draft.altTabChord,
    (c) => {
      draft.altTabChord = c;
    },
    { ignoreShift: true }
  );
  for (const rule of draft.oneShot) {
    addShortcutRow(
      remoteSection,
      rule.label,
      () => rule.match,
      (c) => {
        rule.match = c;
      }
    );
  }
  body.appendChild(remoteSection);
  body.appendChild(warnEl);
  refreshConflicts();

  // Footer
  const foot = document.createElement('div');
  foot.className = 'glkvm-sd-foot';

  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'glkvm-sd-btn';
  resetBtn.textContent = 'Reset Defaults';
  resetBtn.addEventListener('click', async () => {
    const reset = await ipcRenderer.invoke('glkvm:reset-shortcuts');
    syncMenuShortcutLabels(reset);
    showToast('Shortcuts reset to defaults');
    closeShortcutsDialog();
  });

  const actions = document.createElement('div');
  actions.className = 'glkvm-sd-actions';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'glkvm-sd-btn';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', closeShortcutsDialog);

  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'glkvm-sd-btn is-primary';
  saveBtn.textContent = 'Save';
  saveBtnRef = saveBtn;
  refreshConflicts();
  saveBtn.addEventListener('click', async () => {
    await ipcRenderer.invoke('glkvm:save-keymap', kmSelect.value);
    savedVideoSaturation = await ipcRenderer.invoke('glkvm:save-video-saturation', draftSaturation);
    applyVideoSaturation(savedVideoSaturation);
    const savedBypass = await ipcRenderer.invoke(
      'glkvm:save-bypass-color-management',
      cmCheckbox.checked
    );
    hideCursorInShareMode = await ipcRenderer.invoke(
      'glkvm:save-hide-cursor-share',
      curCheckbox.checked
    );
    syncShareCursorClass();
    const saved = await ipcRenderer.invoke('glkvm:save-shortcuts', draft);
    syncMenuShortcutLabels(saved);
    showToast(
      savedBypass !== initialBypassColorMgmt
        ? 'Settings saved (restart app for color management change)'
        : 'Shortcuts & settings saved'
    );
    closeShortcutsDialog();
  });

  actions.append(cancelBtn, saveBtn);
  foot.append(resetBtn, actions);
  dialog.append(head, body, foot);
  settingsBackdropEl.appendChild(dialog);

  // Pause main-process shortcut interception while dialog is open.
  ipcRenderer.send('glkvm:set-shortcut-recording', true);
  settingsBackdropEl.classList.add('is-open');
}

ipcRenderer.on('glkvm:shortcut', (_event, payload) => handleShortcut(payload));
ipcRenderer.on('glkvm:adapt-resolution', () => adaptResolutionToWindow());
ipcRenderer.on('glkvm:paste-clipboard', () => pasteClipboardToRemote());
ipcRenderer.on('glkvm:shortcuts-changed', (_event, next) => syncMenuShortcutLabels(next));
ipcRenderer.on('glkvm:minimal-ui-changed', (_event, active) => applyMinimalUi(active, true));
ipcRenderer.on('glkvm:borderless-changed', (_event, active) => applyBorderlessMode(active, true));
ipcRenderer.on('glkvm:auto-fit-changed', (_event, enabled) => {
  autoFitWindowEnabled = Boolean(enabled);
  updateMinimalUiIndicators();
  showToast(
    autoFitWindowEnabled
      ? 'Auto-fit window to EDID enabled'
      : 'Auto-fit window to EDID disabled'
  );
});
ipcRenderer.on('glkvm:auto-adapt-fs-changed', (_event, enabled) => {
  autoAdaptFullscreenEnabled = Boolean(enabled);
  if (!autoAdaptFullscreenEnabled) preFullscreenEdid = null;
  updateMinimalUiIndicators();
  showToast(
    autoAdaptFullscreenEnabled
      ? 'Auto-adapt EDID in fullscreen enabled'
      : 'Auto-adapt EDID in fullscreen disabled'
  );
});
ipcRenderer.on('glkvm:window-maximized', (_event, max) => {
  isWindowMaximized = Boolean(max);
  updateMaximizeIcon();
});

if (isSetupPage()) {
  contextBridge.exposeInMainWorld('glkvmSetup', {
    getCurrentUrl: () => ipcRenderer.invoke('glkvm:get-config-url'),
    saveUrl: (rawUrl) => ipcRenderer.invoke('glkvm:save-config-url', rawUrl),
    retryConnection: () => ipcRenderer.invoke('glkvm:retry-connection'),
    openSetup: () => ipcRenderer.invoke('glkvm:open-setup'),
    discoverDevices: (opts) => ipcRenderer.invoke('glkvm:discover-devices', opts),
  });
} else {
  contextBridge.exposeInMainWorld('glkvmHost', {
    adaptResolution() {
      return adaptResolutionToWindow();
    },
    setResolution(width, height) {
      return setPresetResolution(width, height);
    },
    toggleMinimalUi(enable) {
      return ipcRenderer.invoke('glkvm:toggle-minimal-ui', enable);
    },
    sendShortcut(keys, label) {
      handleShortcut({ action: 'one-shot', keys, label });
    },
    onShortcut(callback) {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('glkvm:shortcut', listener);
      return () => ipcRenderer.removeListener('glkvm:shortcut', listener);
    },
  });
}

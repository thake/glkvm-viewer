const { app, BrowserWindow, clipboard, ipcMain, Menu, screen, session, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const {
  HOST_ACTIONS,
  DEFAULT_SHORTCUTS,
  normalizeShortcuts,
  matchesChord,
} = require('./shortcuts');
const { COMMON_RESOLUTIONS, generateCustomEdid, getDefaultEdid } = require('./edid');
const { parseGlkvmUrl } = require('./url');
const { discoverGlkvmDevices } = require('./discovery');

const OVERLAY_CSS = fs.readFileSync(path.join(__dirname, 'overlay.css'), 'utf8');

const configFile = () => path.join(app.getPath('userData'), 'config.json');

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(configFile(), 'utf8')) || {};
  } catch {
    return {};
  }
}

function saveConfig(next) {
  const merged = { ...loadConfig(), ...next };
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(merged, null, 2) + '\n', 'utf8');
}

function resolveInitialTargetUrl() {
  const urlArg = process.argv.find((arg) => arg.startsWith('--url='));
  if (urlArg) return parseGlkvmUrl(urlArg.slice('--url='.length));
  if (process.env.GLKVM_URL) return parseGlkvmUrl(process.env.GLKVM_URL);
  return parseGlkvmUrl(loadConfig().url);
}

let targetUrl = null;

// Output raw sRGB by default so remote desktop colors match local apps 1:1 instead
// of being transformed through the host monitor's ICC profile (configurable in Settings).
const bypassColorManagement = loadConfig().bypassColorManagement !== false;
if (bypassColorManagement) {
  app.commandLine.appendSwitch('force-color-profile', 'srgb');
}

// Enable automatic Wayland/X11 platform selection and portal desktop ID on Linux.
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('ozone-platform-hint', process.env.GLKVM_PLATFORM || 'auto');
  if (bypassColorManagement) {
    app.commandLine.appendSwitch('disable-features', 'WaylandWpColorManagerV1');
  }
  if (typeof app.setDesktopName === 'function') {
    app.setDesktopName('glkvm-viewer.desktop');
  }
}

// Single-instance lock so re-launching from the GNOME dock focuses the existing window.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');

function isVisibleOnAnyDisplay(bounds) {
  if (typeof bounds.x !== 'number' || typeof bounds.y !== 'number') return false;
  const displays = screen.getAllDisplays();
  return displays.some(({ workArea }) => {
    const overlapX =
      Math.min(bounds.x + bounds.width, workArea.x + workArea.width) -
      Math.max(bounds.x, workArea.x);
    const overlapY =
      Math.min(bounds.y + bounds.height, workArea.y + workArea.height) -
      Math.max(bounds.y, workArea.y);
    return overlapX >= 100 && overlapY >= 60;
  });
}

function loadWindowState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    if (typeof parsed.width === 'number' && typeof parsed.height === 'number') {
      if (!isVisibleOnAnyDisplay(parsed)) {
        return {
          width: parsed.width,
          height: parsed.height,
          isMaximized: Boolean(parsed.isMaximized),
        };
      }
      return parsed;
    }
  } catch {
    // First launch or unreadable state file.
  }
  return { width: 1280, height: 800, isMaximized: false };
}

function saveWindowState(win) {
  if (win.isDestroyed()) return;
  const isMaximized = win.isMaximized();
  const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
  try {
    fs.writeFileSync(
      stateFile(),
      JSON.stringify({ ...bounds, isMaximized }, null, 2),
      'utf8'
    );
  } catch {
    // Ignore persistence errors.
  }
}

// Accept self-signed TLS certificates ONLY for the configured GLKVM host.
app.on('certificate-error', (event, _webContents, url, _error, _certificate, callback) => {
  if (!targetUrl) {
    callback(false);
    return;
  }
  try {
    const parsed = new URL(url);
    if (parsed.host === targetUrl.host) {
      event.preventDefault();
      callback(true);
      return;
    }
  } catch {
    // Invalid URL; fall through and reject.
  }
  callback(false);
});

let mainWindow = null;
let minimalUi = true;
let borderlessMode = false;
let autoFitWindow = true;
let autoAdaptFullscreen = true;
let activeShortcuts = normalizeShortcuts();
let isRecordingShortcut = false;

function setMinimalUi(win, enable) {
  minimalUi = Boolean(enable);
  saveConfig({ minimalUi });
  if (win && !win.isDestroyed()) {
    win.webContents.send('glkvm:minimal-ui-changed', minimalUi);
  }
  return minimalUi;
}

function setBorderlessMode(win, enable) {
  borderlessMode = Boolean(enable);
  if (win && !win.isDestroyed()) {
    win.webContents.send('glkvm:borderless-changed', borderlessMode);
  }
  return borderlessMode;
}

function setAutoFitWindow(win, enable) {
  autoFitWindow = Boolean(enable);
  saveConfig({ autoFitWindow });
  if (win && !win.isDestroyed()) {
    win.webContents.send('glkvm:auto-fit-changed', autoFitWindow);
  }
  return autoFitWindow;
}

function setAutoAdaptFullscreen(win, enable) {
  autoAdaptFullscreen = Boolean(enable);
  saveConfig({ autoAdaptFullscreen });
  if (win && !win.isDestroyed()) {
    win.webContents.send('glkvm:auto-adapt-fs-changed', autoAdaptFullscreen);
  }
  return autoAdaptFullscreen;
}

function fitWindowToViewportSize(win, targetContentWidth, targetContentHeight, { force = false } = {}) {
  if (!win || win.isDestroyed()) return false;
  if (!force && !autoFitWindow) return false;
  if (win.isFullScreen()) return false;
  if (!force && win.isMaximized()) return false;

  const display = screen.getDisplayMatching(win.getBounds());
  const maxW = display.workAreaSize.width;
  const maxH = display.workAreaSize.height;

  const nextW = Math.max(640, Math.min(maxW, Math.round(targetContentWidth)));
  const nextH = Math.max(400, Math.min(maxH, Math.round(targetContentHeight)));

  if (win.isMaximized() && (nextW < maxW || nextH < maxH)) {
    // On Wayland, unmaximize() is asynchronous; wait for the unmaximize event
    // before applying setContentSize so the compositor doesn't overwrite it with
    // the pre-maximize window dimensions.
    let applied = false;
    const applySize = () => {
      if (applied || win.isDestroyed()) return;
      applied = true;
      win.setContentSize(nextW, nextH);
    };
    win.once('unmaximize', () => setTimeout(applySize, 40));
    setTimeout(applySize, 250);
    win.unmaximize();
    return true;
  }

  const [curW, curH] = win.getContentSize();
  if (curW === nextW && curH === nextH) return false;

  win.setContentSize(nextW, nextH);
  return true;
}

function toggleDomFullscreen(win) {
  // Using executeJavaScript with userGesture=true ensures HTML5 Fullscreen
  // succeeds so Chromium activates navigator.keyboard.lock() (Wayland shortcut inhibit).
  win.webContents
    .executeJavaScript(
      `(async () => {
        if (document.fullscreenElement) {
          await document.exitFullscreen();
        } else {
          await document.documentElement.requestFullscreen();
        }
      })()`,
      true
    )
    .catch(() => {
      win.setFullScreen(!win.isFullScreen());
    });
}

function createWindow() {
  const state = loadWindowState();

  // Remove the default Electron menu so accelerators like Ctrl+W / Ctrl+R / Alt+Left
  // are never intercepted by Electron and pass straight through to the remote KVM.
  Menu.setApplicationMenu(null);

  mainWindow = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: 640,
    minHeight: 400,
    title: 'GLKVM Viewer',
    frame: false,
    backgroundColor: '#0f1115',
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.on('maximize', () => {
    mainWindow.webContents.send('glkvm:window-maximized', true);
  });
  mainWindow.on('unmaximize', () => {
    mainWindow.webContents.send('glkvm:window-maximized', false);
  });

  if (state.isMaximized) {
    mainWindow.maximize();
  }

  let saveTimer = null;
  const scheduleSave = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveWindowState(mainWindow), 250);
  };
  mainWindow.on('resize', scheduleSave);
  mainWindow.on('move', scheduleSave);
  mainWindow.on('close', () => saveWindowState(mainWindow));

  const suppressedKeyUps = new Set();

  mainWindow.on('blur', () => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('glkvm:shortcut', { action: 'alt-tab-end' });
    }
  });

  // Intercept host-only escape chords and one-shot remote shortcut forwarders.
  // Note: Stateful windowed Alt+Tab (altTabChord) is intentionally handled in
  // preload.js capture-phase DOM listeners because Electron's before-input-event
  // preventDefault() on keyDown drops subsequent modifier keyUp events.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (isRecordingShortcut) return;

    const code = input.code;

    if (input.type === 'keyUp') {
      if (suppressedKeyUps.has(code)) {
        suppressedKeyUps.delete(code);
        event.preventDefault();
      }
      return;
    }

    if (input.type !== 'keyDown') return;

    // 1. Host-only app controls.
    const host = activeShortcuts.host;
    if (matchesChord(input, host.toggleFullscreen)) {
      event.preventDefault();
      suppressedKeyUps.add(code);
      toggleDomFullscreen(mainWindow);
      return;
    }
    if (matchesChord(input, host.toggleBorderless)) {
      event.preventDefault();
      suppressedKeyUps.add(code);
      setBorderlessMode(mainWindow, !borderlessMode);
      return;
    }
    if (matchesChord(input, host.toggleMinimalUi)) {
      event.preventDefault();
      suppressedKeyUps.add(code);
      setMinimalUi(mainWindow, !minimalUi);
      return;
    }
    if (matchesChord(input, host.adaptResolution)) {
      event.preventDefault();
      suppressedKeyUps.add(code);
      mainWindow.webContents.send('glkvm:adapt-resolution');
      return;
    }
    if (matchesChord(input, host.pasteClipboard)) {
      event.preventDefault();
      suppressedKeyUps.add(code);
      mainWindow.webContents.send('glkvm:paste-clipboard');
      return;
    }
    if (matchesChord(input, host.changeUrl)) {
      event.preventDefault();
      suppressedKeyUps.add(code);
      mainWindow.loadFile(path.join(__dirname, 'setup.html'));
      return;
    }
    if (matchesChord(input, host.quit)) {
      event.preventDefault();
      app.quit();
      return;
    }
    if (matchesChord(input, host.reload)) {
      event.preventDefault();
      suppressedKeyUps.add(code);
      mainWindow.webContents.reloadIgnoringCache();
      return;
    }
    if (matchesChord(input, host.toggleDevTools)) {
      event.preventDefault();
      suppressedKeyUps.add(code);
      mainWindow.webContents.toggleDevTools();
      return;
    }

    // 3. One-shot forwarded remote shortcuts (Super, Alt+F4, Ctrl+Alt+Del).
    for (const rule of activeShortcuts.oneShot) {
      if (matchesChord(input, rule.match)) {
        event.preventDefault();
        suppressedKeyUps.add(code);
        mainWindow.webContents.send('glkvm:shortcut', {
          action: 'one-shot',
          label: rule.label,
          keys: rule.keys,
        });
        return;
      }
    }
  });

  // Open external links in the host browser instead of spawning stray Electron windows.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (targetUrl && parsed.origin === targetUrl.origin) {
        return { action: 'allow' };
      }
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        shell.openExternal(parsed.toString());
      }
    } catch {
      // Invalid URL; ignore.
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('dom-ready', () => {
    mainWindow.webContents.insertCSS(OVERLAY_CSS).catch(() => {});
  });

  mainWindow.webContents.on(
    'did-start-navigation',
    (_event, _url, _isInPlace, isMainFrame) => {
      if (isMainFrame) {
        isRecordingShortcut = false;
      }
    }
  );

  mainWindow.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return; // Ignore subresources & normal aborts.
      if (validatedURL && validatedURL.startsWith('file://')) return;
      mainWindow.loadFile(path.join(__dirname, 'offline.html'), {
        query: {
          url: validatedURL || (targetUrl ? targetUrl.toString() : ''),
          error: `${errorDescription || 'Connection failed'} (${errorCode})`,
        },
      });
    }
  );

  if (targetUrl) {
    mainWindow.loadURL(targetUrl.toString());
  } else {
    mainWindow.loadFile(path.join(__dirname, 'setup.html'));
  }
}

app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

if (gotLock) {
  app.whenReady().then(() => {
  const allowedPermissions = new Set([
    'clipboard-read',
    'clipboard-sanitized-write',
    'fullscreen',
    'keyboardLock',
    'media',
    'mediaKeySystem',
    'notifications',
    'pointerLock',
    'window-management',
  ]);

  const cfg = loadConfig();
  targetUrl = resolveInitialTargetUrl();
  minimalUi = cfg.minimalUi !== false;
  autoFitWindow = cfg.autoFitWindow !== false;
  autoAdaptFullscreen = cfg.autoAdaptFullscreen !== false;
  activeShortcuts = normalizeShortcuts(cfg.shortcuts);

  const isKvmOrigin = (requestingOrigin) => {
    if (!targetUrl) return false;
    try {
      return new URL(requestingOrigin).origin === targetUrl.origin;
    } catch {
      return false;
    }
  };

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(isKvmOrigin(webContents.getURL()) && allowedPermissions.has(permission));
  });

  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    return isKvmOrigin(requestingOrigin) && allowedPermissions.has(permission);
  });

  const isMainFrameSender = (event) => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    return (
      event.sender === mainWindow.webContents &&
      event.senderFrame === mainWindow.webContents.mainFrame
    );
  };

  ipcMain.handle('glkvm:read-clipboard', (event) => {
    if (!isMainFrameSender(event)) return '';
    return clipboard.readText() || '';
  });

  ipcMain.handle('glkvm:get-keymap', (event) => {
    if (!isMainFrameSender(event)) return '';
    return loadConfig().keymap || '';
  });

  ipcMain.handle('glkvm:save-keymap', (event, keymap) => {
    if (!isMainFrameSender(event)) return '';
    const clean = typeof keymap === 'string' ? keymap.trim() : '';
    saveConfig({ keymap: clean });
    return clean;
  });

  const clampSaturation = (value) => {
    const num = Number(value);
    if (!Number.isFinite(num)) return 100;
    return Math.min(200, Math.max(50, Math.round(num)));
  };

  ipcMain.handle('glkvm:get-video-saturation', (event) => {
    if (!isMainFrameSender(event)) return 100;
    return clampSaturation(loadConfig().videoSaturation);
  });

  ipcMain.handle('glkvm:save-video-saturation', (event, saturation) => {
    if (!isMainFrameSender(event)) return 100;
    const clean = clampSaturation(saturation);
    saveConfig({ videoSaturation: clean });
    return clean;
  });

  ipcMain.handle('glkvm:get-bypass-color-management', (event) => {
    if (!isMainFrameSender(event)) return true;
    return loadConfig().bypassColorManagement !== false;
  });

  ipcMain.handle('glkvm:save-bypass-color-management', (event, enabled) => {
    if (!isMainFrameSender(event)) return true;
    const clean = Boolean(enabled);
    saveConfig({ bypassColorManagement: clean });
    return clean;
  });

  ipcMain.handle('glkvm:get-hide-cursor-share', (event) => {
    if (!isMainFrameSender(event)) return true;
    return loadConfig().hideCursorInShareMode !== false;
  });

  ipcMain.handle('glkvm:save-hide-cursor-share', (event, enabled) => {
    if (!isMainFrameSender(event)) return true;
    const clean = Boolean(enabled);
    saveConfig({ hideCursorInShareMode: clean });
    return clean;
  });

  ipcMain.handle('glkvm:get-shortcuts', (event) => {
    if (!isMainFrameSender(event)) return null;
    return {
      shortcuts: activeShortcuts,
      defaults: DEFAULT_SHORTCUTS,
      hostActions: HOST_ACTIONS,
    };
  });

  ipcMain.handle('glkvm:save-shortcuts', (event, nextShortcuts) => {
    if (!isMainFrameSender(event)) return activeShortcuts;
    activeShortcuts = normalizeShortcuts(nextShortcuts);
    saveConfig({ shortcuts: activeShortcuts });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('glkvm:shortcuts-changed', activeShortcuts);
    }
    return activeShortcuts;
  });

  ipcMain.handle('glkvm:reset-shortcuts', (event) => {
    if (!isMainFrameSender(event)) return activeShortcuts;
    activeShortcuts = normalizeShortcuts();
    saveConfig({ shortcuts: activeShortcuts });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('glkvm:shortcuts-changed', activeShortcuts);
    }
    return activeShortcuts;
  });

  ipcMain.on('glkvm:set-shortcut-recording', (event, recording) => {
    if (!isMainFrameSender(event)) return;
    isRecordingShortcut = Boolean(recording);
  });

  ipcMain.handle('glkvm:build-edid', (event, { width, height }) => {
    if (!isMainFrameSender(event)) return null;
    return generateCustomEdid(width, height);
  });

  ipcMain.handle('glkvm:default-edid', (event) => {
    if (!isMainFrameSender(event)) return null;
    return getDefaultEdid();
  });

  ipcMain.handle('glkvm:get-common-resolutions', (event) => {
    if (!isMainFrameSender(event)) return [];
    return COMMON_RESOLUTIONS;
  });

  ipcMain.handle('glkvm:get-minimal-ui', (event) => (isMainFrameSender(event) ? minimalUi : false));

  ipcMain.handle('glkvm:toggle-minimal-ui', (event, enable) => {
    if (!isMainFrameSender(event)) return minimalUi;
    const next = typeof enable === 'boolean' ? enable : !minimalUi;
    return setMinimalUi(mainWindow, next);
  });

  ipcMain.handle('glkvm:get-borderless', (event) =>
    isMainFrameSender(event) ? borderlessMode : false
  );

  ipcMain.handle('glkvm:toggle-borderless', (event, enable) => {
    if (!isMainFrameSender(event)) return borderlessMode;
    const next = typeof enable === 'boolean' ? enable : !borderlessMode;
    return setBorderlessMode(mainWindow, next);
  });

  ipcMain.handle('glkvm:get-auto-fit-window', (event) =>
    isMainFrameSender(event) ? autoFitWindow : false
  );

  ipcMain.handle('glkvm:toggle-auto-fit-window', (event, enable) => {
    if (!isMainFrameSender(event)) return autoFitWindow;
    const next = typeof enable === 'boolean' ? enable : !autoFitWindow;
    return setAutoFitWindow(mainWindow, next);
  });

  ipcMain.handle('glkvm:get-auto-adapt-fullscreen', (event) =>
    isMainFrameSender(event) ? autoAdaptFullscreen : false
  );

  ipcMain.handle('glkvm:toggle-auto-adapt-fullscreen', (event, enable) => {
    if (!isMainFrameSender(event)) return autoAdaptFullscreen;
    const next = typeof enable === 'boolean' ? enable : !autoAdaptFullscreen;
    return setAutoAdaptFullscreen(mainWindow, next);
  });

  ipcMain.handle('glkvm:fit-window-size', (event, { width, height, force = false }) => {
    if (!isMainFrameSender(event)) return false;
    return fitWindowToViewportSize(mainWindow, width, height, { force: Boolean(force) });
  });

  ipcMain.handle('glkvm:window-control', (event, action) => {
    if (!isMainFrameSender(event)) return false;
    if (action === 'minimize') {
      mainWindow.minimize();
    } else if (action === 'toggle-maximize') {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    } else if (action === 'close') {
      mainWindow.close();
    } else if (action === 'is-maximized') {
      return mainWindow.isMaximized();
    }
    return mainWindow.isMaximized();
  });

  ipcMain.handle('glkvm:host-action', (event, action) => {
    if (!isMainFrameSender(event)) return;
    if (action === 'fullscreen') {
      toggleDomFullscreen(mainWindow);
    } else if (action === 'change-url') {
      mainWindow.loadFile(path.join(__dirname, 'setup.html'));
    } else if (action === 'reload') {
      mainWindow.webContents.reloadIgnoringCache();
    } else if (action === 'devtools') {
      mainWindow.webContents.toggleDevTools();
    } else if (action === 'quit') {
      app.quit();
    }
  });

  ipcMain.on('glkvm:set-title', (event, title) => {
    if (isMainFrameSender(event) && typeof title === 'string' && title.trim()) {
      mainWindow.setTitle(title.trim());
    }
  });

  ipcMain.handle('glkvm:get-config-url', (event) => {
    if (!event.senderFrame?.url.startsWith('file://')) return '';
    return targetUrl ? targetUrl.toString() : loadConfig().url || '';
  });

  ipcMain.handle('glkvm:retry-connection', (event) => {
    if (!event.senderFrame?.url.startsWith('file://')) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (targetUrl) {
        mainWindow.loadURL(targetUrl.toString());
      } else {
        mainWindow.loadFile(path.join(__dirname, 'setup.html'));
      }
    }
  });

  ipcMain.handle('glkvm:open-setup', (event) => {
    if (!event.senderFrame?.url.startsWith('file://')) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadFile(path.join(__dirname, 'setup.html'));
    }
  });

  ipcMain.handle('glkvm:discover-devices', async (event, opts) => {
    if (!isMainFrameSender(event) || !event.senderFrame?.url.startsWith('file://')) {
      return [];
    }
    return discoverGlkvmDevices({ scanSubnet: Boolean(opts?.scanSubnet) });
  });

  ipcMain.handle('glkvm:save-config-url', (event, rawUrl) => {
    if (!event.senderFrame?.url.startsWith('file://')) {
      return { ok: false, error: 'Unauthorized' };
    }
    const parsed = parseGlkvmUrl(rawUrl);
    if (!parsed) {
      return { ok: false, error: 'Please enter a valid http:// or https:// URL.' };
    }
    targetUrl = parsed;
    saveConfig({ url: parsed.toString() });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadURL(parsed.toString());
    }
    return { ok: true, url: parsed.toString() };
  });

  createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Default shortcut definitions and helpers for glkvm-viewer.
// Users can override any binding via the in-app Settings dialog (saved in config.json).

const HOST_ACTIONS = [
  { id: 'toggleFullscreen', label: 'Toggle Fullscreen' },
  { id: 'toggleBorderless', label: 'Toggle Borderless / Share Mode' },
  { id: 'toggleMinimalUi', label: 'Toggle Minimal UI' },
  { id: 'adaptResolution', label: 'Adapt Resolution' },
  { id: 'pasteClipboard', label: 'Paste Clipboard' },
  { id: 'changeUrl', label: 'Change GLKVM URL' },
  { id: 'reload', label: 'Reload Page' },
  { id: 'toggleDevTools', label: 'Toggle DevTools' },
  { id: 'quit', label: 'Quit App' },
];

const DEFAULT_SHORTCUTS = {
  host: {
    toggleFullscreen: { code: 'KeyF', control: true, alt: true, shift: true, meta: false },
    toggleBorderless: { code: 'KeyB', control: true, alt: true, shift: true, meta: false },
    toggleMinimalUi: { code: 'KeyH', control: true, alt: true, shift: true, meta: false },
    adaptResolution: { code: 'KeyA', control: true, alt: true, shift: true, meta: false },
    pasteClipboard: { code: 'KeyV', control: true, alt: true, shift: true, meta: false },
    changeUrl: { code: 'KeyU', control: true, alt: true, shift: true, meta: false },
    reload: { code: 'KeyR', control: true, alt: true, shift: true, meta: false },
    toggleDevTools: { code: 'KeyI', control: true, alt: true, shift: true, meta: false },
    quit: { code: 'KeyQ', control: true, alt: true, shift: true, meta: false },
  },

  // Stateful Alt+Tab switcher for windowed mode (Shift reverses direction).
  altTabChord: {
    code: 'Backquote',
    control: true,
    alt: true,
    shift: false,
    meta: false,
  },

  // One-shot remote shortcuts.
  oneShot: [
    {
      id: 'super',
      label: 'Remote Super / Win',
      match: { code: 'KeyM', control: true, alt: true, shift: true, meta: false },
      keys: ['MetaLeft'],
    },
    {
      id: 'altF4',
      label: 'Remote Alt+F4',
      match: { code: 'Digit4', control: true, alt: true, shift: true, meta: false },
      keys: ['AltLeft', 'F4'],
    },
    {
      id: 'ctrlAltDel',
      label: 'Remote Ctrl+Alt+Del',
      match: { code: 'Delete', control: true, alt: true, shift: true, meta: false },
      keys: ['ControlLeft', 'AltLeft', 'Delete'],
    },
  ],
};

function sanitizeChord(raw, fallback) {
  if (!raw || typeof raw !== 'object' || typeof raw.code !== 'string' || !raw.code.trim()) {
    return { ...fallback };
  }
  return {
    code: raw.code.trim(),
    control: Boolean(raw.control),
    alt: Boolean(raw.alt),
    shift: Boolean(raw.shift),
    meta: Boolean(raw.meta),
  };
}

function normalizeShortcuts(custom) {
  const src = custom && typeof custom === 'object' ? custom : {};
  const host = {};
  for (const [id, defChord] of Object.entries(DEFAULT_SHORTCUTS.host)) {
    host[id] = sanitizeChord(src.host?.[id], defChord);
  }

  const altTabChord = sanitizeChord(src.altTabChord, DEFAULT_SHORTCUTS.altTabChord);

  const customOneShotById = new Map();
  if (Array.isArray(src.oneShot)) {
    for (const item of src.oneShot) {
      if (item && typeof item.id === 'string') {
        customOneShotById.set(item.id, item);
      }
    }
  }

  const oneShot = DEFAULT_SHORTCUTS.oneShot.map((def) => {
    const override = customOneShotById.get(def.id);
    return {
      id: def.id,
      label: def.label,
      keys: [...def.keys],
      match: sanitizeChord(override?.match, def.match),
    };
  });

  return { host, altTabChord, oneShot };
}

function matchesChord(input, chord, { ignoreShift = false } = {}) {
  if (!input || !chord) return false;
  return (
    input.code === chord.code &&
    Boolean(input.control) === Boolean(chord.control) &&
    Boolean(input.alt) === Boolean(chord.alt) &&
    Boolean(input.meta) === Boolean(chord.meta) &&
    (ignoreShift || Boolean(input.shift) === Boolean(chord.shift))
  );
}

function formatKeyCode(code) {
  if (!code) return '';
  if (code.startsWith('Key') && code.length === 4) return code.slice(3);
  if (code.startsWith('Digit') && code.length === 6) return code.slice(5);
  if (code === 'Backquote') return '`';
  return code;
}

function formatChord(chord) {
  if (!chord || !chord.code) return '';
  const parts = [];
  if (chord.control) parts.push('Ctrl');
  if (chord.alt) parts.push('Alt');
  if (chord.shift) parts.push('Shift');
  if (chord.meta) parts.push('Super');
  parts.push(formatKeyCode(chord.code));
  return parts.join('+');
}

function getChordModifierCodes(chord) {
  if (!chord) return [];
  const codes = [];
  if (chord.control) codes.push('ControlLeft', 'ControlRight');
  if (chord.alt) codes.push('AltLeft', 'AltRight');
  if (chord.shift) codes.push('ShiftLeft', 'ShiftRight');
  if (chord.meta) codes.push('MetaLeft', 'MetaRight');
  return codes;
}

function chordsConflict(a, b, { aIgnoreShift = false, bIgnoreShift = false } = {}) {
  if (!a || !b || !a.code || !b.code) return false;
  if (a.code !== b.code) return false;
  if (Boolean(a.control) !== Boolean(b.control)) return false;
  if (Boolean(a.alt) !== Boolean(b.alt)) return false;
  if (Boolean(a.meta) !== Boolean(b.meta)) return false;
  if (aIgnoreShift || bIgnoreShift) return true;
  return Boolean(a.shift) === Boolean(b.shift);
}

module.exports = {
  HOST_ACTIONS,
  DEFAULT_SHORTCUTS,
  normalizeShortcuts,
  matchesChord,
  formatChord,
  getChordModifierCodes,
  chordsConflict,
};

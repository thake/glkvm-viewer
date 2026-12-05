const test = require('node:test');
const assert = require('node:assert/strict');
const {
  HOST_ACTIONS,
  DEFAULT_SHORTCUTS,
  normalizeShortcuts,
  matchesChord,
  formatChord,
  getChordModifierCodes,
  chordsConflict,
} = require('../src/shortcuts');

test('default host shortcuts match HOST_ACTIONS and have no duplicate chords', () => {
  const seen = new Set();
  for (const action of HOST_ACTIONS) {
    const chord = DEFAULT_SHORTCUTS.host[action.id];
    assert.ok(chord && typeof chord.code === 'string', `missing host chord for ${action.id}`);
    const sig = formatChord(chord);
    assert.ok(!seen.has(sig), `duplicate host shortcut: ${sig}`);
    seen.add(sig);
  }
});

test('default one-shot shortcuts do not collide with host shortcuts or each other', () => {
  const hostSigs = new Set(Object.values(DEFAULT_SHORTCUTS.host).map(formatChord));
  const seen = new Set();

  for (const rule of DEFAULT_SHORTCUTS.oneShot) {
    assert.ok(Array.isArray(rule.keys) && rule.keys.length > 0);
    const sig = formatChord(rule.match);
    assert.ok(!hostSigs.has(sig), `one-shot ${rule.id} (${sig}) collides with host shortcut`);
    assert.ok(!seen.has(sig), `duplicate one-shot shortcut: ${sig}`);
    seen.add(sig);
  }
});

test('normalizeShortcuts merges custom overrides and falls back on malformed values', () => {
  const merged = normalizeShortcuts({
    host: {
      toggleFullscreen: { code: 'F11', control: false, alt: false, shift: false, meta: false },
      quit: { code: '' }, // invalid -> fallback to default
    },
    altTabChord: { code: 'KeyT', control: true, alt: true, shift: false, meta: false },
    oneShot: [
      { id: 'super', match: { code: 'KeyS', control: true, alt: true, shift: true, meta: false } },
    ],
  });

  assert.equal(formatChord(merged.host.toggleFullscreen), 'F11');
  assert.equal(formatChord(merged.host.quit), 'Ctrl+Alt+Shift+Q');
  assert.equal(formatChord(merged.altTabChord), 'Ctrl+Alt+T');
  assert.equal(
    formatChord(merged.oneShot.find((r) => r.id === 'super').match),
    'Ctrl+Alt+Shift+S'
  );
});

test('matchesChord checks modifiers and supports ignoreShift', () => {
  const chord = DEFAULT_SHORTCUTS.altTabChord;
  assert.equal(
    matchesChord({ code: 'Backquote', control: true, alt: true, shift: false, meta: false }, chord),
    true
  );
  assert.equal(
    matchesChord(
      { code: 'Backquote', control: true, alt: true, shift: true, meta: false },
      chord,
      { ignoreShift: true }
    ),
    true
  );
  assert.equal(
    matchesChord({ code: 'Backquote', control: true, alt: true, shift: true, meta: false }, chord),
    false
  );
});

test('formatChord formats human-readable shortcut labels', () => {
  assert.equal(formatChord(DEFAULT_SHORTCUTS.host.toggleFullscreen), 'Ctrl+Alt+Shift+F');
  assert.equal(formatChord(DEFAULT_SHORTCUTS.altTabChord), 'Ctrl+Alt+`');
  assert.equal(
    formatChord({ code: 'Digit4', control: true, alt: true, shift: true, meta: false }),
    'Ctrl+Alt+Shift+4'
  );
});

test('getChordModifierCodes returns all physical modifier key codes for a chord', () => {
  assert.deepEqual(getChordModifierCodes(DEFAULT_SHORTCUTS.altTabChord), [
    'ControlLeft',
    'ControlRight',
    'AltLeft',
    'AltRight',
  ]);
  assert.deepEqual(
    getChordModifierCodes({ code: 'Tab', control: false, alt: false, shift: false, meta: true }),
    ['MetaLeft', 'MetaRight']
  );
  assert.deepEqual(
    getChordModifierCodes({ code: 'F11', control: false, alt: false, shift: false, meta: false }),
    []
  );
});

test('chordsConflict detects exact and ignoreShift collisions', () => {
  const altTab = { code: 'Backquote', control: true, alt: true, shift: false, meta: false };
  const shifted = { code: 'Backquote', control: true, alt: true, shift: true, meta: false };
  assert.equal(chordsConflict(altTab, shifted), false);
  assert.equal(chordsConflict(altTab, shifted, { aIgnoreShift: true }), true);
  assert.equal(chordsConflict(shifted, altTab, { bIgnoreShift: true }), true);
});

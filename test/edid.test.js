const test = require('node:test');
const assert = require('node:assert/strict');
const { COMMON_RESOLUTIONS, generateCustomEdid, getDefaultEdid } = require('../src/edid');

function parseBytes(edidHex) {
  return edidHex
    .trim()
    .split(/\s+/)
    .map((b) => parseInt(b, 16));
}

function decodeDtd1(bytes) {
  const clk10k = bytes[54] | (bytes[55] << 8);
  const width = bytes[56] | (((bytes[58] >> 4) & 0x0f) << 8);
  const height = bytes[59] | (((bytes[61] >> 4) & 0x0f) << 8);
  return { clkMhz: clk10k / 100, width, height };
}

test('generates valid 256-byte EDID with zero checksums across landscape, ultrawide, and portrait modes', () => {
  const cases = [
    [1920, 1080],
    [2560, 1440],
    [3440, 1440],
    [3840, 2160],
    [1080, 1920],
    [900, 1400],
    [1247, 1042],
    [1723, 987],
  ];

  for (const [inW, inH] of cases) {
    const res = generateCustomEdid(inW, inH);
    const bytes = parseBytes(res.edidHex);

    assert.equal(bytes.length, 256, `256 bytes for ${inW}x${inH}`);
    assert.deepEqual(bytes.slice(0, 8), [0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00]);
    assert.equal(bytes[128], 0x02, 'CEA-861 extension tag');
    assert.equal(bytes[129], 0x03, 'CEA-861 rev 3');

    const sum0 = bytes.slice(0, 128).reduce((a, b) => a + b, 0) % 256;
    const sum1 = bytes.slice(128, 256).reduce((a, b) => a + b, 0) % 256;
    assert.equal(sum0, 0, `Block 0 checksum for ${inW}x${inH}`);
    assert.equal(sum1, 0, `Block 1 checksum for ${inW}x${inH}`);

    assert.equal(res.width % 8, 0, `width divisible by 8 for ${inW}x${inH}`);
    assert.equal(res.height % 4, 0, `height divisible by 4 for ${inW}x${inH}`);
    assert.ok(res.pixelClockMhz <= 297, `pixel clock <= 297 MHz for ${inW}x${inH}`);

    const dtd = decodeDtd1(bytes);
    assert.equal(dtd.width, res.width);
    assert.equal(dtd.height, res.height);
  }
});

test('steps refresh rate down to stay within HDMI 1.4b 297 MHz ceiling', () => {
  assert.equal(generateCustomEdid(1920, 1080).refreshHz, 60);
  assert.equal(generateCustomEdid(2560, 1440).refreshHz, 60);
  assert.equal(generateCustomEdid(3440, 1440).refreshHz, 50);
  assert.equal(generateCustomEdid(3840, 2160).refreshHz, 30);
});

test('clamps dimensions to safe min/max bounds', () => {
  const tiny = generateCustomEdid(200, 150);
  assert.equal(tiny.width, 640);
  assert.equal(tiny.height, 480);

  const huge = generateCustomEdid(7680, 4320);
  assert.ok(huge.width <= 3840);
  assert.ok(huge.height <= 2160);
});

test('derives unique serial numbers per mode and clears competing landscape timings', () => {
  const a = parseBytes(generateCustomEdid(1920, 1080).edidHex);
  const b = parseBytes(generateCustomEdid(1080, 1920).edidHex);

  assert.notDeepEqual(a.slice(12, 16), b.slice(12, 16));
  assert.deepEqual(b.slice(35, 38), [0x00, 0x00, 0x00]);
  assert.ok(b.slice(38, 54).every((v) => v === 0x01));
  // Audio Data Block (0x23 0x09 0x07 0x07) preserved in Block 1
  assert.deepEqual(b.slice(132, 136), [0x23, 0x09, 0x07, 0x07]);
  // CEA-861 Block 1 advertises RGB-only (no YCbCr bits) and VCDB with QS=1 (Full RGB)
  assert.equal(b[131], 0xc0);
  assert.deepEqual(b.slice(140, 143), [0xe2, 0x00, 0xea]);
});

test('getDefaultEdid returns 1920x1080@60Hz', () => {
  const def = getDefaultEdid();
  assert.equal(def.width, 1920);
  assert.equal(def.height, 1080);
  assert.equal(def.refreshHz, 60);
});

test('all COMMON_RESOLUTIONS generate exact, valid 256-byte EDIDs within HDMI 1.4b limits', () => {
  assert.ok(COMMON_RESOLUTIONS.length >= 6);
  for (const preset of COMMON_RESOLUTIONS) {
    const res = generateCustomEdid(preset.width, preset.height);
    const bytes = parseBytes(res.edidHex);
    assert.equal(bytes.length, 256);
    assert.equal(res.width, preset.width, `exact width for ${preset.label}`);
    assert.equal(res.height, preset.height, `exact height for ${preset.label}`);
    assert.ok(res.pixelClockMhz <= 297, `<= 297 MHz for ${preset.label}`);
    assert.equal(bytes.slice(0, 128).reduce((a, b) => a + b, 0) % 256, 0);
    assert.equal(bytes.slice(128, 256).reduce((a, b) => a + b, 0) % 256, 0);
  }
});

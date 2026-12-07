// Custom EDID 1.3 + CEA-861 generator based on GLKVM's native EDID template.
// Generates a valid 256-byte EDID with a CVT Reduced Blanking (CVT-RB)
// Detailed Timing Descriptor for any target resolution within HDMI 1.4b limits,
// while preserving GLKVM's CEA-861 extension block (HDMI audio + VSDB).

const BASE_EDID_HEX = `
  00 ff ff ff ff ff ff 00 1d 89 1c c2 8a 0e 00 00
  08 1f 01 03 80 3c 22 78 2a 2d 71 af 4f 44 a9 27
  0d 50 54 21 08 00 d1 c0 95 c0 95 00 81 80 81 40
  81 c0 01 01 01 01 56 5e 00 a0 a0 a0 29 50 30 20
  35 00 55 50 21 00 00 1e 00 00 00 ff 00 38 39 31
  32 34 37 0a 20 20 20 20 20 20 00 00 00 fc 00 47
  4c 4b 56 4d 0a 20 20 20 20 20 20 20 00 00 00 fd
  00 30 4b 1e 72 1e 00 0a 20 20 20 20 20 20 01 5d

  02 03 27 f0 4b 10 1f 05 14 04 13 03 12 02 11 01
  23 09 07 07 83 01 00 00 65 03 0c 00 10 00 68 1a
  00 00 01 01 30 4b 00 02 3a 80 18 71 38 2d 40 58
  2c 45 00 55 50 21 00 00 1e 8c 0a d0 8a 20 e0 2d
  10 10 3e 96 00 55 50 21 00 00 18 8c 0a d0 90 20
  40 31 20 0c 40 55 00 55 50 21 00 00 18 f0 3c 00
  d0 51 a0 35 50 60 88 3a 00 55 50 21 00 00 1c 00
  00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 ae
`;

const MAX_PIXEL_CLOCK_KHZ = 297000; // HDMI 1.4b / GLKVM capture ceiling (~297 MHz)
const MIN_WIDTH = 640;
const MIN_HEIGHT = 480;
const MAX_WIDTH = 3840;
const MAX_HEIGHT = 2160;

function parseHexBytes(hex) {
  return hex
    .trim()
    .split(/\s+/)
    .map((b) => parseInt(b, 16));
}

function formatHexBytes(bytes) {
  const lines = [];
  for (let i = 0; i < bytes.length; i += 16) {
    lines.push(
      bytes
        .slice(i, i + 16)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join(' ')
    );
  }
  return lines.join('\n');
}

function clampDimensions(rawWidth, rawHeight) {
  let width = Math.max(MIN_WIDTH, Math.round(rawWidth));
  let height = Math.max(MIN_HEIGHT, Math.round(rawHeight));

  // Scale down proportionally if exceeding 4K bounds.
  if (width > MAX_WIDTH || height > MAX_HEIGHT) {
    const scale = Math.min(MAX_WIDTH / width, MAX_HEIGHT / height);
    width = Math.round(width * scale);
    height = Math.round(height * scale);
  }

  // Align width to 8 (VESA CVT) and height to 4 (lt6911c driver requirement).
  width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(width / 8) * 8));
  height = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(height / 4) * 4));
  return { width, height };
}

function computeCvtRbTiming(width, height, refreshHz) {
  // VESA CVT Reduced Blanking v1:
  // Fixed horizontal blanking = 160px (front porch 48, sync 32, back porch 80).
  const hBlank = 160;
  const hFrontPorch = 48;
  const hSyncWidth = 32;
  const hTotal = width + hBlank;

  const vFrontPorch = 3;
  const vSyncWidth = 6;
  const minVBlankUs = 460;

  // Estimate horizontal period (us) and required vertical blanking lines.
  const hPeriodEst = ((1_000_000 / refreshHz) - minVBlankUs) / height;
  let vBlank = Math.floor(minVBlankUs / hPeriodEst) + 1;
  const minVBlankLines = vFrontPorch + vSyncWidth + 6;
  if (vBlank < minVBlankLines) {
    vBlank = minVBlankLines;
  }
  const vTotal = height + vBlank;

  // Use 10 kHz EDID precision so refresh rate locks tightly to 60.00/50.00/30.00 Hz
  // (GLKVM's LT6911C capture chip can drop sync on drifted/off-spec refresh rates).
  const exactClockKhz = (hTotal * vTotal * refreshHz) / 1000;
  const pixelClockKhz = Math.round(exactClockKhz / 10) * 10;
  const actualRefreshHz = (pixelClockKhz * 1000) / (hTotal * vTotal);

  return {
    width,
    height,
    refreshHz: Math.round(actualRefreshHz),
    pixelClockKhz,
    hBlank,
    hFrontPorch,
    hSyncWidth,
    vBlank,
    vFrontPorch,
    vSyncWidth,
  };
}

function selectBestTiming(rawWidth, rawHeight) {
  let { width, height } = clampDimensions(rawWidth, rawHeight);

  // Pick the highest refresh rate that fits within GLKVM's 297 MHz HDMI 1.4b ceiling.
  for (const hz of [60, 50, 30]) {
    const timing = computeCvtRbTiming(width, height, hz);
    if (timing.pixelClockKhz <= MAX_PIXEL_CLOCK_KHZ) {
      return timing;
    }
  }

  // Fallback: scale down to fit 30Hz within 297 MHz.
  const timing30 = computeCvtRbTiming(width, height, 30);
  const scale = Math.sqrt(MAX_PIXEL_CLOCK_KHZ / timing30.pixelClockKhz) * 0.98;
  const scaled = clampDimensions(width * scale, height * scale);
  return computeCvtRbTiming(scaled.width, scaled.height, 30);
}

function encodeDtd(timing) {
  const clock10Khz = Math.round(timing.pixelClockKhz / 10);
  const hActive = timing.width;
  const hBlank = timing.hBlank;
  const vActive = timing.height;
  const vBlank = timing.vBlank;
  const hSyncOffset = timing.hFrontPorch;
  const hSyncPulse = timing.hSyncWidth;
  const vSyncOffset = timing.vFrontPorch;
  const vSyncPulse = timing.vSyncWidth;

  // Approximate physical display size in mm (~96 DPI).
  const hImageMm = Math.min(4095, Math.round((hActive / 96) * 25.4));
  const vImageMm = Math.min(4095, Math.round((vActive / 96) * 25.4));

  return [
    clock10Khz & 0xff,
    (clock10Khz >> 8) & 0xff,
    hActive & 0xff,
    hBlank & 0xff,
    (((hActive >> 8) & 0x0f) << 4) | ((hBlank >> 8) & 0x0f),
    vActive & 0xff,
    vBlank & 0xff,
    (((vActive >> 8) & 0x0f) << 4) | ((vBlank >> 8) & 0x0f),
    hSyncOffset & 0xff,
    hSyncPulse & 0xff,
    ((vSyncOffset & 0x0f) << 4) | (vSyncPulse & 0x0f),
    (((hSyncOffset >> 8) & 0x03) << 6) |
      (((hSyncPulse >> 8) & 0x03) << 4) |
      (((vSyncOffset >> 4) & 0x03) << 2) |
      ((vSyncPulse >> 4) & 0x03),
    hImageMm & 0xff,
    vImageMm & 0xff,
    (((hImageMm >> 8) & 0x0f) << 4) | ((vImageMm >> 8) & 0x0f),
    0x00, // Horizontal border
    0x00, // Vertical border
    0x1e, // Non-interlaced, digital separate sync, +H / +V (matches GLKVM template)
  ];
}

function updateChecksum(block, offset) {
  let sum = 0;
  for (let i = offset; i < offset + 127; i++) {
    sum = (sum + block[i]) & 0xff;
  }
  block[offset + 127] = (256 - sum) & 0xff;
}

function generateCustomEdid(rawWidth, rawHeight) {
  const bytes = parseHexBytes(BASE_EDID_HEX);
  const timing = selectBestTiming(rawWidth, rawHeight);
  const dtd = encodeDtd(timing);

  // Patch Detailed Timing Descriptor #1 (preferred mode, bytes 54..71).
  for (let i = 0; i < 18; i++) {
    bytes[54 + i] = dtd[i];
  }

  // Derive a unique 32-bit Serial Number (bytes 12..15) from the target mode so the
  // remote OS treats it as a fresh display instead of restoring a cached 1080p mode.
  // XOR with a schema salt (0x01) so the Full-RGB VCDB EDID busts older cached profiles.
  const serial = ((((timing.width & 0xfff) << 20) | ((timing.height & 0xfff) << 8) | (timing.refreshHz & 0xff)) ^ 0x01) >>> 0;
  bytes[12] = serial & 0xff;
  bytes[13] = (serial >> 8) & 0xff;
  bytes[14] = (serial >> 16) & 0xff;
  bytes[15] = (serial >> 24) & 0xff;

  // Clear Established Timings (bytes 35..37) and Standard Timings (bytes 38..53)
  // so competing landscape modes don't override custom/portrait DTD #1.
  bytes[35] = 0x00;
  bytes[36] = 0x00;
  bytes[37] = 0x00;
  for (let i = 38; i <= 53; i++) {
    bytes[i] = 0x01;
  }

  // Rebuild CEA-861 Block 1 keeping HDMI audio + VSDB, but removing competing
  // landscape VICs/DTDs and advertising RGB-only + Selectable Full RGB Range
  // (VCDB QS=1, QY=1, underscanned) so Windows GPUs output Full Range (0-255)
  // instead of TV Limited Range (16-235).
  const ceaAudioOnly = [
    0x02, 0x03, 0x1e, 0xc0, // rev 3, d=30, underscan + basic audio, RGB-only (no YCbCr)
    0x23, 0x09, 0x07, 0x07, // Audio Data Block (LPCM)
    0x83, 0x01, 0x00, 0x00, // Speaker Allocation
    0xe2, 0x00, 0xea, // Video Capability Data Block (VCDB): QY=1, QS=1, S_PT/IT/CE=underscanned
    0x65, 0x03, 0x0c, 0x00, 0x10, 0x00, // HDMI VSDB
    0x68, 0x1a, 0x00, 0x00, 0x01, 0x01, 0x30, 0x4b, 0x00, // HDMI extension VSDB
  ];
  for (let i = 128; i < 256; i++) {
    bytes[i] = i - 128 < ceaAudioOnly.length ? ceaAudioOnly[i - 128] : 0x00;
  }

  // Update physical screen size in cm (bytes 21..22).
  bytes[21] = Math.min(255, Math.max(10, Math.round((timing.width / 96) * 2.54)));
  bytes[22] = Math.min(255, Math.max(10, Math.round((timing.height / 96) * 2.54)));

  // Ensure Monitor Range Limits (bytes 108..125) cover the chosen refresh rate & clock.
  // Byte 113: min V (Hz), Byte 114: max V (Hz), Byte 115: min H (kHz),
  // Byte 116: max H (kHz), Byte 117: max pixel clock (10 MHz units).
  bytes[113] = Math.min(bytes[113], 24);
  bytes[114] = Math.max(bytes[114], 75);
  const hFreqKhz = Math.ceil(timing.pixelClockKhz / (timing.width + timing.hBlank));
  bytes[116] = Math.min(255, Math.max(bytes[116], hFreqKhz + 5));
  const maxClock10Mhz = Math.ceil(timing.pixelClockKhz / 10000);
  bytes[117] = Math.max(bytes[117], maxClock10Mhz);

  updateChecksum(bytes, 0);
  updateChecksum(bytes, 128);

  return {
    edidHex: formatHexBytes(bytes),
    width: timing.width,
    height: timing.height,
    refreshHz: timing.refreshHz,
    pixelClockMhz: Number((timing.pixelClockKhz / 1000).toFixed(2)),
  };
}

const COMMON_RESOLUTIONS = [
  { width: 1280, height: 720, label: '1280×720', tag: 'HD' },
  { width: 1280, height: 800, label: '1280×800', tag: '16:10' },
  { width: 1600, height: 900, label: '1600×900', tag: 'HD+' },
  { width: 1920, height: 1080, label: '1920×1080', tag: 'Full HD' },
  { width: 1920, height: 1200, label: '1920×1200', tag: 'WUXGA' },
  { width: 2560, height: 1440, label: '2560×1440', tag: 'QHD' },
  { width: 3440, height: 1440, label: '3440×1440', tag: 'UWQHD' },
  { width: 3840, height: 2160, label: '3840×2160', tag: '4K' },
  { width: 1080, height: 1920, label: '1080×1920', tag: 'Portrait' },
];

function getDefaultEdid() {
  return generateCustomEdid(1920, 1080);
}

module.exports = {
  COMMON_RESOLUTIONS,
  generateCustomEdid,
  getDefaultEdid,
};

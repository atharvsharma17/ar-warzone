#!/usr/bin/env node
/**
 * Automated reload mid-frame generator (creates *-reload1b.png in public/assets/).
 *
 * - If GEMINI_API_KEY is set, calls the Gemini image generation endpoint to synthesize
 *   a mid-frame between eject (*-reload1.png) and seat (*-reload2.png).
 * - Otherwise, deterministically decodes *-reload1.png and *-reload2.png using Node's
 *   built-in zlib, resizes to 960x540 (Android 14 fast-decode range: 512-1024px),
 *   and composites a transparent RGBA mid-frame (*-reload1b.png).
 *
 * Usage:
 *   node scripts/generate-reload-frames.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ASSETS_DIR = path.resolve(process.cwd(), 'public', 'assets');
const TARGET_WIDTH = 960;
const TARGET_HEIGHT = 540;

const WEAPON_SETS = [
  { key: 'rifel', label: 'tactical AR rifle' },
  { key: 'smg', label: 'tactical SMG' },
  { key: 'pistol', label: 'tactical pistol' },
];

// --- Minimal Zero-Dependency PNG Decoder / Encoder (RGBA 8-bit) ---
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngRgba(filePath) {
  const buf = fs.readFileSync(filePath);
  if (!buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error(`Invalid PNG signature: ${filePath}`);
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  let offset = 8;
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
        throw new Error(
          `Unsupported PNG format (${bitDepth}-bit, colorType=${colorType}) in ${filePath}`,
        );
      }
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const recon = new Uint8Array(height * stride);

  let inPos = 0;
  for (let y = 0; y < height; y++) {
    const filterType = raw[inPos++];
    const rowStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[inPos++];
      const a = x >= bpp ? recon[rowStart + x - bpp] : 0;
      const b = y > 0 ? recon[rowStart - stride + x] : 0;
      const c = y > 0 && x >= bpp ? recon[rowStart - stride + x - bpp] : 0;

      let out = val;
      if (filterType === 1) out = (val + a) & 0xff;
      else if (filterType === 2) out = (val + b) & 0xff;
      else if (filterType === 3) out = (val + ((a + b) >>> 1)) & 0xff;
      else if (filterType === 4) out = (val + paeth(a, b, c)) & 0xff;
      recon[rowStart + x] = out;
    }
  }

  if (bpp === 4) {
    return { width, height, data: recon };
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
    rgba[j] = recon[i];
    rgba[j + 1] = recon[i + 1];
    rgba[j + 2] = recon[i + 2];
    rgba[j + 3] = 255;
  }
  return { width, height, data: rgba };
}

function encodePngRgba(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const outRow = y * (stride + 1);
    raw[outRow] = 0; // filter 0 (None)
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), outRow + 1);
  }

  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function resizeBilinearRgba(src, dstW, dstH) {
  const out = new Uint8Array(dstW * dstH * 4);
  const scaleX = src.width / dstW;
  const scaleY = src.height / dstH;

  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(src.height - 1, Math.max(0, (y + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(src.height - 1, y0 + 1);
    const fy = sy - y0;

    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(src.width - 1, Math.max(0, (x + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(src.width - 1, x0 + 1);
      const fx = sx - x0;

      const i00 = (y0 * src.width + x0) * 4;
      const i10 = (y0 * src.width + x1) * 4;
      const i01 = (y1 * src.width + x0) * 4;
      const i11 = (y1 * src.width + x1) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const o = (y * dstW + x) * 4;
      out[o] = Math.round(src.data[i00] * w00 + src.data[i10] * w10 + src.data[i01] * w01 + src.data[i11] * w11);
      out[o + 1] = Math.round(src.data[i00 + 1] * w00 + src.data[i10 + 1] * w10 + src.data[i01 + 1] * w01 + src.data[i11 + 1] * w11);
      out[o + 2] = Math.round(src.data[i00 + 2] * w00 + src.data[i10 + 2] * w10 + src.data[i01 + 2] * w01 + src.data[i11 + 2] * w11);
      out[o + 3] = Math.round(src.data[i00 + 3] * w00 + src.data[i10 + 3] * w10 + src.data[i01 + 3] * w01 + src.data[i11 + 3] * w11);
    }
  }
  return { width: dstW, height: dstH, data: out };
}

function blendPremultipliedRgba(a, b, t) {
  const out = new Uint8Array(a.data.length);
  const wA = 1 - t;
  const wB = t;
  for (let i = 0; i < out.length; i += 4) {
    const aA = a.data[i + 3] / 255;
    const aB = b.data[i + 3] / 255;
    const alpha = aA * wA + aB * wB;
    if (alpha <= 0.001) {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
      continue;
    }
    const r = (a.data[i] * aA * wA + b.data[i] * aB * wB) / alpha;
    const g = (a.data[i + 1] * aA * wA + b.data[i + 1] * aB * wB) / alpha;
    const bl = (a.data[i + 2] * aA * wA + b.data[i + 2] * aB * wB) / alpha;
    out[i] = Math.min(255, Math.max(0, Math.round(r)));
    out[i + 1] = Math.min(255, Math.max(0, Math.round(g)));
    out[i + 2] = Math.min(255, Math.max(0, Math.round(bl)));
    out[i + 3] = Math.min(255, Math.max(0, Math.round(alpha * 255)));
  }
  return out;
}

async function tryGenerateWithApi(weapon) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const model = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  const frame1Path = path.join(ASSETS_DIR, `${weapon.key}-reload1.png`);
  const frame2Path = path.join(ASSETS_DIR, `${weapon.key}-reload2.png`);
  const b64_1 = fs.readFileSync(frame1Path).toString('base64');
  const b64_2 = fs.readFileSync(frame2Path).toString('base64');

  const prompt = `Generate a single intermediate first-person ${weapon.label} reload frame (50% between image 1 mag-eject and image 2 mag-seat) with identical gun angle, lighting, gloved hands, and a pure transparent background.`;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: prompt },
            { inlineData: { mimeType: 'image/png', data: b64_1 } },
            { inlineData: { mimeType: 'image/png', data: b64_2 } },
          ],
        },
      ],
    }),
  });

  if (!res.ok) {
    console.warn(`[gen] Gemini API returned ${res.status} for ${weapon.key}, using procedural fallback.`);
    return null;
  }

  const json = await res.json();
  const parts = json?.candidates?.[0]?.content?.parts || [];
  const imgPart = parts.find((p) => p?.inlineData?.data);
  if (!imgPart) return null;
  return Buffer.from(imgPart.inlineData.data, 'base64');
}

async function main() {
  for (const weapon of WEAPON_SETS) {
    const f1Path = path.join(ASSETS_DIR, `${weapon.key}-reload1.png`);
    const f2Path = path.join(ASSETS_DIR, `${weapon.key}-reload2.png`);
    const outPath = path.join(ASSETS_DIR, `${weapon.key}-reload1b.png`);

    if (!fs.existsSync(f1Path) || !fs.existsSync(f2Path)) {
      console.warn(`[gen] Skipping ${weapon.key}: missing reload1 or reload2 PNG.`);
      continue;
    }

    const apiBuffer = await tryGenerateWithApi(weapon);
    if (apiBuffer) {
      fs.writeFileSync(outPath, apiBuffer);
      console.log(`[gen] Generated via API: ${path.relative(process.cwd(), outPath)}`);
      continue;
    }

    const img1 = resizeBilinearRgba(decodePngRgba(f1Path), TARGET_WIDTH, TARGET_HEIGHT);
    const img2 = resizeBilinearRgba(decodePngRgba(f2Path), TARGET_WIDTH, TARGET_HEIGHT);
    const blended = blendPremultipliedRgba(img1, img2, 0.5);
    const png = encodePngRgba(TARGET_WIDTH, TARGET_HEIGHT, blended);
    fs.writeFileSync(outPath, png);
    console.log(
      `[gen] Generated transparent ${TARGET_WIDTH}x${TARGET_HEIGHT} mid-frame: ${path.relative(process.cwd(), outPath)}`,
    );
  }
}

main().catch((err) => {
  console.error('[gen] Failed:', err);
  process.exit(1);
});

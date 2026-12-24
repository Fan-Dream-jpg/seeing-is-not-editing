/**
 * png.mjs —— 极小 PNG 解码器（只做我们需要的）
 *
 * 为什么自己写：判分要"像素级"判定（画面是否非空、拖动后是否变化、
 * 1 秒后是否变化）。用文件大小猜是脆弱的；用第三方图像库要联网装包。
 * Chrome 截图是 8-bit、非隔行的 RGB/RGBA PNG，解码不到 100 行。
 */

import { inflateSync } from 'node:zlib';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** @returns {{width:number,height:number,channels:number,data:Uint8Array}} */
export function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(PNG_SIG)) throw new Error('not a png');

  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];

  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    off += 12 + len;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (bitDepth !== 8) throw new Error(`unsupported bit depth ${bitDepth}`);
  if (interlace !== 0) throw new Error('interlaced png not supported');
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
  if (!channels) throw new Error(`unsupported color type ${colorType}`);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = new Uint8Array(stride * height);

  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    const cur = new Uint8Array(stride);

    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      switch (filter) {
        case 0: break;
        case 1: v = (v + a) & 0xff; break;
        case 2: v = (v + b) & 0xff; break;
        case 3: v = (v + ((a + b) >> 1)) & 0xff; break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          v = (v + pr) & 0xff;
          break;
        }
        default: throw new Error(`bad filter ${filter}`);
      }
      cur[x] = v;
    }
    out.set(cur, y * stride);
    prev = cur;
  }

  return { width, height, channels, data: out };
}

/** 画面统计：非背景占比、颜色数、亮度标准差 */
export function imageStats(img) {
  const { width, height, channels, data } = img;
  const n = width * height;
  const key = (i) => {
    const p = i * channels;
    return ((data[p] << 16) | (data[p + 1] << 8) | data[p + 2]) >>> 0;
  };

  // 众数颜色 ≈ 背景色
  const counts = new Map();
  for (let i = 0; i < n; i++) {
    const k = key(i);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  let bg = 0, bgCount = -1;
  for (const [k, c] of counts) if (c > bgCount) { bg = k; bgCount = c; }

  const thresh = 8; // 每通道宽容度，避免抗锯齿噪声
  const bgR = (bg >> 16) & 0xff, bgG = (bg >> 8) & 0xff, bgB = bg & 0xff;
  let nonBg = 0;
  let sum = 0, sumSq = 0;
  for (let i = 0; i < n; i++) {
    const p = i * channels;
    const r = data[p], g = data[p + 1], b = data[p + 2];
    if (Math.abs(r - bgR) > thresh || Math.abs(g - bgG) > thresh || Math.abs(b - bgB) > thresh) nonBg++;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sum += lum; sumSq += lum * lum;
  }
  const mean = sum / n;
  const std = Math.sqrt(Math.max(0, sumSq / n - mean * mean));

  return {
    width, height,
    uniqueColors: counts.size,
    background: { r: bgR, g: bgG, b: bgB, ratio: +(bgCount / n).toFixed(4) },
    nonBackgroundRatio: +(nonBg / n).toFixed(4),
    lumMean: +mean.toFixed(2),
    lumStd: +std.toFixed(2),
  };
}

/** 两张等尺寸图的像素差异比例（任一通道差 > thresh 即算不同） */
export function diffRatio(a, b, thresh = 8) {
  if (a.width !== b.width || a.height !== b.height) return 1;
  const n = a.width * a.height;
  const ca = a.channels, cb = b.channels;
  let diff = 0;
  for (let i = 0; i < n; i++) {
    const pa = i * ca, pb = i * cb;
    if (
      Math.abs(a.data[pa] - b.data[pb]) > thresh ||
      Math.abs(a.data[pa + 1] - b.data[pb + 1]) > thresh ||
      Math.abs(a.data[pa + 2] - b.data[pb + 2]) > thresh
    ) diff++;
  }
  return +(diff / n).toFixed(4);
}

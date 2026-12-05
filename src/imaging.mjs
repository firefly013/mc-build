/**
 * 成像层（宿主侧，D21/D22）—— 文字栅格化 + PNG 解码。
 *
 * 本模块只在宿主（jsrun）里用，经 `_textRaster` / `_imageLoader` 注入给
 * VoxelBuilder；沙箱与 voxelbuilder.mjs 保持无 canvas、无 fs。
 *
 * 清晰度策略（用户需求：MC 一格 1 米，尽量清晰）：
 *   - 文字：以 4× 目标高度超采样渲染，再做**覆盖率盒式降采样**到精确的方块高度
 *     ——细笔画不会因为最近邻采样整条消失，且最终尺寸严格等于模型指定的值。
 *   - 图片：**1 像素 = 1 方块**（MC 内的物理分辨率上限），不做任何插值美化；
 *     要小图用 `scale` 缩，缩放同样是覆盖率盒式平均，不是随机丢像素。
 */

import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { createCanvas } from 'canvas';

/* ------------------------------------------------------------------ *
 * 1. 文字栅格化
 * ------------------------------------------------------------------ */

const DEFAULT_FONT = '"Microsoft YaHei", "Noto Sans CJK SC", "PingFang SC", sans-serif';
const SS = 4; // 超采样倍数

/**
 * 文字 → 方块掩码。
 * @returns {{width:number, height:number, data:Uint8Array}}
 *   `data[j * width + i] = 1` 表示 (i, j) 是墨迹（j=0 是最上行）。
 *   `height` 精确等于请求值（多行 = 各行 height + 行间 1 格）。
 */
export function rasterizeText(text, opts = {}) {
  const str = String(text ?? '');
  if (!str.trim()) throw new Error('drawText: 文本是空的');
  const height = Math.round(Number(opts.height ?? 5));
  if (!Number.isFinite(height) || height < 1 || height > 128) {
    throw new Error(`drawText: height 必须是 1~128 的整数（收到 ${opts.height}）`);
  }
  const bold = !!opts.bold;
  const font = typeof opts.font === 'string' && opts.font.trim() ? opts.font : DEFAULT_FONT;

  // 字体可用性探测（落空必须出声）：canvas 对缺失的命名族**静默跳到列表里下一个
  // 可解析项**（实测：'"不存在", monospace' 的宽度 === 纯 monospace 的宽度）。
  // 规则：用户列表里的命名族全缺时，必然落到某个通用关键字或 canvas 默认——
  // 所以与「列表中的通用关键字」逐一比宽度，纯命名族列表（无关键字）才与
  // canvas 默认（用一个必然不存在的字体量出）比对。纯关键字（如 'monospace' 单独用）
  // 永远可解析，不探测。实测教训：别用"不存在的字体"当对照再跟 sans/serif 比——
  // 回退目标是列表里的下一个关键字，不是 canvas 默认。
  let fontFallback = false;
  if (opts.font) {
    const generics = font.match(/monospace|sans-serif|serif|cursive|fantasy|system-ui/g) ?? [];
    const namedPart = font.replace(/monospace|sans-serif|serif|cursive|fantasy|system-ui/g, '');
    if (/[A-Za-z\u4e00-\u9fff\u3040-\u30ff]/.test(namedPart)) {
      const probe = createCanvas(8, 8).getContext('2d');
      const probeText = '永A1或Mg9';
      probe.font = `100px ${font}`;
      const w1 = probe.measureText(probeText).width;
      fontFallback = generics.some((g) => {
        probe.font = `100px ${g}`;
        return probe.measureText(probeText).width === w1;
      });
      if (!fontFallback && generics.length === 0) {
        // 列表里没有任何通用关键字：全缺时落到 canvas 默认字体
        probe.font = '100px __mc_build_missing_font__';
        fontFallback = probe.measureText(probeText).width === w1;
      }
    }
  }

  const lines = str.split('\n');

  // 每行先按 100px 量墨迹高度，再以「墨迹高 = height×SS」重新排版渲染，
  // 最后按 4× 覆盖率降采样到 height——保证不同行的字号一致、细笔画不被
  // 大倍率降采样整条丢掉（纯 100px 直接降到 height 时，1 格对应源图近 20px，
  // 细笔画覆盖率可能低于 0.5 而整行消失）。
  const lineMasks = [];
  let outW = 1;
  for (const line of lines) {
    if (!line.trim()) { lineMasks.push(null); continue; } // 空行 = 1 格间隔占位
    const probe = createCanvas(8, 8).getContext('2d');
    probe.font = (bold ? 'bold ' : '') + `100px ${font}`;
    const m = probe.measureText(line);
    const inkW = Math.max(1, Math.ceil((m.actualBoundingBoxLeft ?? 0) + (m.actualBoundingBoxRight ?? 0)));
    const inkH = Math.max(1, Math.ceil((m.actualBoundingBoxAscent ?? 80) + (m.actualBoundingBoxDescent ?? 20)));
    // 目标墨迹高 = height×SS；同时限制画布宽度，避免长文本撞 canvas 尺寸上限。
    const fontPx = Math.max(
      1,
      Math.min(
        Math.round((100 * height * SS) / inkH),
        Math.floor((16384 * 100) / inkW),
      ),
    );
    const probeScaled = createCanvas(8, 8).getContext('2d');
    probeScaled.font = (bold ? 'bold ' : '') + `${fontPx}px ${font}`;
    const ms = probeScaled.measureText(line);
    const sInkW = Math.max(1, Math.ceil((ms.actualBoundingBoxLeft ?? 0) + (ms.actualBoundingBoxRight ?? 0)));
    const sInkH = Math.max(1, Math.ceil((ms.actualBoundingBoxAscent ?? 0) + (ms.actualBoundingBoxDescent ?? 0)));
    const pxW = sInkW + 8, pxH = sInkH + 8;

    const cv = createCanvas(pxW, pxH);
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.font = (bold ? 'bold ' : '') + `${fontPx}px ${font}`;
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(line, 4 + (ms.actualBoundingBoxLeft ?? 0), 4 + (ms.actualBoundingBoxAscent ?? 0));

    const img = ctx.getImageData(0, 0, pxW, pxH).data;
    // 裁墨迹包围盒（alpha 阈值 128）
    let minX = pxW, minY = pxH, maxX = -1, maxY = -1;
    for (let y = 0; y < pxH; y++) {
      for (let x = 0; x < pxW; x++) {
        if (img[(y * pxW + x) * 4 + 3] >= 128) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) { lineMasks.push(null); continue; }
    const w = maxX - minX + 1, h = maxY - minY + 1;
    const bin = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        bin[y * w + x] = img[((y + minY) * pxW + (x + minX)) * 4 + 3] >= 128 ? 1 : 0;
      }
    }
    lineMasks.push({ w, h, bin });
    const scaledW = Math.max(1, Math.round((w * height) / h));
    if (scaledW > outW) outW = scaledW;
  }

  const gap = 1;
  const totalH = lines.reduce((acc, _l, i) => acc + (i > 0 ? gap : 0), 0) + lines.length * height;
  const out = new Uint8Array(outW * totalH);
  let oy = 0;
  for (const lm of lineMasks) {
    if (lm) {
      const sw = Math.max(1, Math.round((lm.w * height) / lm.h));
      const scaled = boxResample(lm.bin, lm.w, lm.h, sw, height);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < sw; x++) {
          if (scaled[y * sw + x]) out[(oy + y) * outW + x] = 1;
        }
      }
    }
    oy += height + gap;
  }
  // 真实渲染若触发了原生 "couldn't load font"（无换行符、直写 stderr），补一个换行
  // 收掉悬空行，防止它与后续 stdout 回执合流成一行。
  if (fontFallback) process.stderr.write('\n');
  return { width: outW, height: totalH, data: out, fontFallback };
}

/**
 * 覆盖率盒式重采样：每个目标格取源区域内像素的**平均值**，
 * 阈值 0.5 出 0/1。细笔画在降采样时按覆盖率保留，不会整条消失。
 * `rgba=false` 时输入是 0/1 掩码；`rgba=true` 时输入是 RGBA 四通道（返回也是 RGBA）。
 */
export function boxResample(src, sw, sh, tw, th, rgba = false) {
  const ch = rgba ? 4 : 1;
  const out = new Uint8Array(tw * th * ch);
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor((ty * sh) / th), y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * sh) / th));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor((tx * sw) / tw), x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * sw) / tw));
      if (rgba) {
        let r = 0, g = 0, b = 0, a = 0, n = 0;
        for (let y = y0; y < y1 && y < sh; y++) {
          for (let x = x0; x < x1 && x < sw; x++) {
            const o = (y * sw + x) * 4;
            r += src[o]; g += src[o + 1]; b += src[o + 2]; a += src[o + 3]; n++;
          }
        }
        if (!n) continue;
        const o = (ty * tw + tx) * 4;
        out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n);
        out[o + 2] = Math.round(b / n); out[o + 3] = Math.round(a / n);
      } else {
        let s = 0, n = 0;
        for (let y = y0; y < y1 && y < sh; y++) {
          for (let x = x0; x < x1 && x < sw; x++) { s += src[y * sw + x]; n++; }
        }
        out[ty * tw + tx] = n && s / n >= 0.5 ? 1 : 0;
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 2. PNG 解码（同步、零依赖：node:zlib + 手写 defilter）
 * ------------------------------------------------------------------ */

/**
 * 解码 PNG（Buffer）→ `{ width, height, rgba: Uint8Array }`。
 * 支持：bit depth 8；color type 0(灰)/2(RGB)/3(调色板)/4(灰+alpha)/6(RGBA)；
 * tRNS（调色板透明 / 单色透明键）。不支持：隔行（Adam7）、16-bit——遇到就硬报错。
 * 刻意不引入 JPEG：像素画就该用 PNG，同步解码是沙箱（无 async）的硬约束。
 */
export function decodePng(buf) {
  if (!buf || buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) {
    throw new Error('decodePng: 不是 PNG 文件（缺 \\x89PNG 签名）。drawImage 只吃 PNG，别的格式请先转 PNG。');
  }
  let off = 8;
  let ihdr = null;
  let plte = null;
  let trns = null;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        depth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (!ihdr) throw new Error('decodePng: 缺少 IHDR');
  const { width, height, depth, colorType, interlace } = ihdr;
  if (interlace !== 0) throw new Error('decodePng: 不支持隔行（Adam7）PNG，请重新导出为非隔行');
  if (depth !== 8) throw new Error(`decodePng: 只支持 8-bit（收到 ${depth}-bit）`);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`decodePng: 不支持的颜色类型 ${colorType}`);
  if (!idat.length) throw new Error('decodePng: 缺少 IDAT');

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) {
    throw new Error(`decodePng: IDAT 数据不完整（需要 ${(stride + 1) * height} 字节，得到 ${raw.length}）`);
  }

  // defilter（PNG 规范的 5 种行滤波）
  const img = Buffer.allocUnsafe(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = img.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? img.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? out[i - channels] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= channels ? prev[i - channels] : 0;
      let v = row[i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
      } else if (filter !== 0) {
        throw new Error(`decodePng: 未知的行滤波类型 ${filter}`);
      }
      out[i] = v;
    }
  }

  // → RGBA
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    if (colorType === 6) {
      rgba[o] = img[i * 4]; rgba[o + 1] = img[i * 4 + 1];
      rgba[o + 2] = img[i * 4 + 2]; rgba[o + 3] = img[i * 4 + 3];
    } else if (colorType === 2) {
      rgba[o] = img[i * 3]; rgba[o + 1] = img[i * 3 + 1]; rgba[o + 2] = img[i * 3 + 2]; rgba[o + 3] = 255;
    } else if (colorType === 0) {
      const g = img[i]; rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = 255;
    } else if (colorType === 4) {
      const g = img[i * 2]; rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = img[i * 2 + 1];
    } else {
      const pi = img[i];
      rgba[o] = plte[pi * 3]; rgba[o + 1] = plte[pi * 3 + 1]; rgba[o + 2] = plte[pi * 3 + 2];
      rgba[o + 3] = trns && pi < trns.length ? trns[pi] : 255;
    }
  }
  return { width, height, rgba };
}

/** 路径 → `{ width, height, rgba }`（读文件 + decodePng）。 */
export function loadImagePixels(path) {
  return decodePng(readFileSync(path));
}

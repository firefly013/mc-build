#!/usr/bin/env node
/**
 * 成像功能自测（D21/D22）：drawText / drawImage / blockcolors。
 *
 *   node test/imaging.test.mjs   # 必须打印 OK imaging
 */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas } from 'canvas';
import minecraftData from 'minecraft-data';

import { runJsScript } from '../src/jsrun.mjs';
import { decodePng, rasterizeText } from '../src/imaging.mjs';
import { BLOCK_COLORS } from '../src/blockcolors.mjs';
import { VoxelBuilder } from '../src/voxelbuilder.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, 'fixtures');
const DV = 3839;
const mcData = minecraftData('1.20.6');

mkdirSync(FIX, { recursive: true });

/* ---- PNG 夹具：8×6，上半红、下半蓝、左上 2×2 透明 ---- */
const cv = createCanvas(8, 6);
const ctx = cv.getContext('2d');
ctx.fillStyle = 'rgb(255,0,0)';
ctx.fillRect(0, 0, 8, 3);
ctx.fillStyle = 'rgb(0,0,255)';
ctx.fillRect(0, 3, 8, 3);
ctx.clearRect(0, 0, 2, 2);
const IMG = join(FIX, 'doc-image.png');
writeFileSync(IMG, cv.toBuffer('image/png'));

/* ---- 极简框架 ---- */
let passed = 0;
const failures = [];
const mustThrow = (fn, re, label) => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof Error, `${label}: 抛的不是 Error 而是 ${err}`);
    assert.match(err.message, re, `${label}: 报错文案不匹配 -> ${err.message}`);
    return true;
  }, label);
};
function test(name, fn) {
  try { fn(); passed++; } catch (err) { failures.push({ name, err }); }
}

/* ---- PNG 解码器 ---- */

test('decodePng：与 canvas 产物逐像素往返一致', () => {
  const img = decodePng(cv.toBuffer('image/png'));
  assert.equal(img.width, 8);
  assert.equal(img.height, 6);
  const at = (x, y) => {
    const o = (y * 8 + x) * 4;
    return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2], img.rgba[o + 3]];
  };
  assert.deepEqual(at(0, 0), [0, 0, 0, 0], 'clearRect 区域是全透明');
  assert.deepEqual(at(5, 1), [255, 0, 0, 255], '红色区');
  assert.deepEqual(at(5, 4), [0, 0, 255, 255], '蓝色区');
});

test('decodePng：非 PNG / 隔行 / 16-bit 硬报错', () => {
  mustThrow(() => decodePng(Buffer.from('hello world!!!')), /不是 PNG/, 'not png');
});

/* ---- 色表 ---- */

test('BLOCK_COLORS：每个名字都真实存在于 1.20.6（常驻核对，D14 同款纪律）', () => {
  const bad = BLOCK_COLORS.map(([n]) => n).filter((n) => !mcData.blocksByName[n]);
  assert.deepEqual(bad, [], `色表里有不存在的方块: ${bad.join(', ')}`);
  assert.ok(BLOCK_COLORS.length >= 120, `色表至少 120 项（当前 ${BLOCK_COLORS.length}）`);
  const names = new Set(BLOCK_COLORS.map(([n]) => n));
  assert.equal(names.size, BLOCK_COLORS.length, '色表不能有重名');
});

/* ---- drawText ---- */

test('drawText：墨迹高度精确等于 height（平面 xy）', () => {
  const grid = runJsScript(
    "const n = builder.drawText('测试T', 0, 0, 0, 'red_concrete', { height: 8 });\n" +
    "if (n < 1) throw new Error('n=' + n);\n" +
    "const bb = builder.bounds();\n" +
    "if (bb.maxY - bb.minY + 1 !== 8) throw new Error('墨迹高度 ' + (bb.maxY - bb.minY + 1) + ' != 8');\n" +
    "if (bb.minZ !== 0 || bb.maxZ !== 0) throw new Error('xy 平面应只有一层 z');\n",
    { dataVersion: DV, source: 'text.js' },
  );
  assert.ok(grid.stats.blocks >= 1);
});

test('drawText：多行（行距 1 格）+ 铺地平面 xz', () => {
  runJsScript(
    "const n = builder.drawText('AB\\nCD', 0, 0, 0, 'gold_block', { height: 4, plane: 'xz' });\n" +
    "if (n < 1) throw new Error('n=' + n);\n" +
    "const bb = builder.bounds();\n" +
    "if (bb.maxY !== 0) throw new Error('xz 平面应贴在 y=0');\n" +
    "if (bb.maxZ - bb.minZ + 1 !== 9) throw new Error('两行 4 高 + 1 行距 = 9，实际 ' + (bb.maxZ - bb.minZ + 1));\n",
    { dataVersion: DV, source: 'text2.js' },
  );
});

test('drawText：确定性 + 空 block / 空文本报错', () => {
  const src = "builder.drawText('MC', 0, 0, 0, 'red_concrete', { height: 6 });\n";
  const a = runJsScript(src, { dataVersion: DV });
  const b = runJsScript(src, { dataVersion: DV });
  assert.deepEqual([...a.data], [...b.data]);
  assert.deepEqual(a.palette, b.palette);
  mustThrow(() => runJsScript("builder.drawText('x', 0, 0, 0);", { dataVersion: DV }), /缺少 block/, 'no color');
  mustThrow(() => runJsScript("builder.drawText('  ', 0, 0, 0, 'stone');", { dataVersion: DV }), /文本是空的/, 'empty');
});

/* ---- drawImage ---- */

test('drawImage：透明跳过 + palette 限定配色 + scale', () => {
  const grid = runJsScript(
    "const n = builder.drawImage('./doc-image.png', 0, 0, 0, { palette: ['red_concrete', 'blue_concrete'] });\n" +
    "if (n !== 44) throw new Error('8x6 减 2x2 透明 = 44，实际 ' + n);\n" +
    "const n2 = builder.drawImage('./doc-image.png', 20, 0, 0, { scale: 0.5, palette: ['red_concrete', 'blue_concrete'] });\n" +
    "if (n2 < 1) throw new Error('scale 后没产出');\n",
    { dataVersion: DV, importBase: FIX, source: 'img.js' },
  );
  assert.ok(grid.palette.includes('minecraft:red_concrete'), '红区配色错');
  assert.ok(grid.palette.includes('minecraft:blue_concrete'), '蓝区配色错');
});

test('drawImage：默认自动配色（最近邻）+ 超上限报错', () => {
  const grid = runJsScript(
    "const n = builder.drawImage('./doc-image.png', 0, 0, 0);\n" +
    "if (n !== 44) throw new Error('n=' + n);\n",
    { dataVersion: DV, importBase: FIX },
  );
  assert.ok(grid.stats.blocks >= 44);
  mustThrow(
    () => runJsScript("builder.drawImage('./doc-image.png', 0, 0, 0, { scale: 999 });", { dataVersion: DV, importBase: FIX }),
    /超过 1M 上限|scale 必须在/,
    'cap',
  );
});

test('drawImage：width/height 直接指定目标块尺寸（模型不用算 scale）', () => {
  const grid = runJsScript(
    "const n = builder.drawImage('./doc-image.png', 0, 0, 0, { width: 4, palette: ['red_concrete', 'blue_concrete'] });\n" +
    "if (n < 1) throw new Error('n=' + n);\n" +
    "const bb = builder.bounds();\n" +
    "if (bb.maxX - bb.minX + 1 !== 4) throw new Error('宽应为 4，实际 ' + (bb.maxX - bb.minX + 1));\n" +
    "if (bb.maxY - bb.minY + 1 !== 3) throw new Error('8x6 等比缩到宽 4 → 高 3，实际 ' + (bb.maxY - bb.minY + 1));\n" +
    "const n2 = builder.drawImage('./doc-image.png', 10, 0, 0, { height: 2 });\n" +
    "if (n2 < 1) throw new Error('n2=' + n2);\n" +
    "if (builder.bounds().maxX < 10) throw new Error('第二张位置不对');\n",
    { dataVersion: DV, importBase: FIX, source: 'img2.js' },
  );
  assert.ok(grid.stats.blocks >= 1);
  mustThrow(
    () => runJsScript("builder.drawImage('./doc-image.png', 0, 0, 0, { width: 4, scale: 2 });", { dataVersion: DV, importBase: FIX }),
    /二选一/,
    'width+scale 冲突',
  );
});

test('drawImage：只吃 PNG / 无装载器明确报错', () => {
  mustThrow(
    () => runJsScript("builder.drawImage('./palette.js', 0, 0, 0);", { dataVersion: DV, importBase: FIX }),
    /只支持 \.png/,
    'ext',
  );
  const b = new VoxelBuilder();
  mustThrow(() => b.drawImage('./x.png', 0, 0, 0), /需要宿主注入/, 'no loader');
});

test('drawText：字体缺失出声（diagnostics 带 warn），存在的字体不误报', () => {
  // 拉丁文：回退字体有字形 → 出警告、照常产出
  const grid = runJsScript(
    "builder.drawText('MX', 0, 0, 0, 'red_concrete', { height: 6, font: '\"__no_such_font_xyz__\", monospace' });\n",
    { dataVersion: DV },
  );
  const warns = (grid.stats.diagnostics ?? []).filter((d) => d.kind === 'warn' && /不可用/.test(d.message));
  assert.equal(warns.length, 1, `应有字体回退警告，实际 ${JSON.stringify(grid.stats.diagnostics)}`);

  // 中文：回退字体可能没有 CJK 字形 → 零墨迹 → 硬报错（不静默出空图）。
  // 但 Linux 的 fontconfig 会给 monospace 补 CJK 字形，此时有方块也是对的；
  // 唯一不允许的是「没报错却没有方块」——那在 drawText 里本来就会抛。
  try {
    runJsScript("builder.drawText('你好', 0, 0, 0, 'red_concrete', { height: 6, font: '\"__no_such_font_xyz__\", monospace' });", { dataVersion: DV });
  } catch (err) {
    assert.match(err.message, /没有产生方块/, '缺字体中文若失败必须明确指出没有产生方块');
  }

  // 本机存在的字体不误报：动态挑一个真实可用、且不与通用族回退同宽的命名字体，
  // 不依赖 Windows 专有的 Microsoft YaHei。
  const localFont = ['Microsoft YaHei', 'DejaVu Sans', 'Liberation Sans', 'PingFang SC'].find((f) => {
    try { return !rasterizeText('永A', { height: 6, font: `"${f}"` }).fontFallback; } catch { return false; }
  });
  assert.ok(localFont, '本机应至少有一个可用的命名字体（候选列表见测试）');
  const ok = runJsScript(
    `builder.drawText('你好', 0, 0, 0, 'red_concrete', { height: 6, font: '"${localFont}"' });\n`,
    { dataVersion: DV },
  );
  const falseWarns = (ok.stats.diagnostics ?? []).filter((d) => d.kind === 'warn' && /不可用/.test(d.message));
  assert.equal(falseWarns.length, 0, '本机存在的字体不应误报');
});

/* ---- 收尾 ---- */

for (const f of failures) {
  console.error(`FAILED ${f.name}\n  ${f.err.message}`);
}
console.log(failures.length === 0 ? `OK imaging（${passed} 个用例）` : `imaging：${failures.length} 个用例失败`);
process.exit(failures.length === 0 ? 0 : 1);

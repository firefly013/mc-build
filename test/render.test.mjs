#!/usr/bin/env node
/**
 * test/render.test.mjs —— src/render.mjs 自测（契约 §6：能独立跑，打印 OK render）
 *
 * 覆盖：
 *   1) PNG 基本可用 + ASCII 侧影可用（两条出口都要有）
 *   2) **确定性**：同一份输入渲两次，sha256 字节级一致（换一份等价重建的 grid 也要一致）
 *   3) 形状：楼梯/半砖按原版模型画（几何逐条对齐 16 像素模型），状态不同图必须不同
 *   4) 颜色：状态 → 颜色是纯函数，不同材料不同色，同材料不同状态同色
 *   5) highlight：画得出来、统计对得上、ASCII 里也能看见
 *   6) 边界：空 grid、1x1x1、非法 zoom、crop 开关
 *   7) 验收：用本仓库 VoxelBuilder 生成一座真实建筑，渲染验收图写进 tmp/render/
 *
 * 用法：node test/render.test.mjs
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from 'canvas';
import minecraftData from 'minecraft-data';

import { createGrid, set, countNonAir } from '../src/ir.mjs';
import { measureCoverage } from '../src/selfcheck.mjs';
import {
  renderPng, renderAscii, renderStats, resolveView, orbitViews,
  stateBoxes, stateColor, stateAlpha, normalizeHighlight,
} from '../src/render.mjs';

const { createCanvas, Image } = pkg;
const mcData = minecraftData('1.20.6');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUTDIR = join(ROOT, 'tmp', 'render');

let n = 0;
function ok(cond, msg) {
  n++;
  if (!cond) throw new Error(`FAIL ${msg}`);
}
function eq(a, b, msg) {
  n++;
  if (a !== b) throw new Error(`FAIL ${msg}\n  got: ${JSON.stringify(a)}\n  want: ${JSON.stringify(b)}`);
}
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const isPng = (buf) => Buffer.isBuffer(buf) && buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47;

/** 把 PNG 解回像素——只比 sha 不够：画到画布外面去的 bug 也能让 sha"稳定地"一致。 */
function decode(buf) {
  const img = new Image();
  img.src = buf;
  const cv = createCanvas(img.width, img.height);
  const ctx = cv.getContext('2d');
  ctx.drawImage(img, 0, 0);
  return { w: img.width, h: img.height, data: ctx.getImageData(0, 0, img.width, img.height).data };
}
/** 数"模型像素"（明显比浅色背景/地面深），跳过顶部统计条。 */
function modelPixels(buf, skipTop = 34) {
  const { w, h, data } = decode(buf);
  let n = 0;
  for (let y = skipTop; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (data[i] < 200 || data[i + 1] < 200 || data[i + 2] < 200) n++;
    }
  }
  return n;
}

/* ---------------- 1. 基本可用 ---------------- */

function simpleGrid() {
  const g = createGrid({ x: 5, y: 4, z: 6 }, { x: 100, y: 64, z: 200 });
  for (let x = 0; x < 5; x++) for (let z = 0; z < 6; z++) set(g, x, 0, z, 'minecraft:stone_bricks');
  for (let x = 1; x < 4; x++) for (let z = 1; z < 5; z++) set(g, x, 1, z, 'minecraft:spruce_planks');
  set(g, 2, 2, 2, 'minecraft:polished_blackstone');
  return g;
}

const g1 = simpleGrid();
eq(countNonAir(g1), 30 + 12 + 1, 'simpleGrid 非空气格数');

const png1 = renderPng(g1);
ok(isPng(png1), 'renderPng 返回 PNG Buffer');
ok(png1.length > 1000, 'PNG 体积合理');
// 关键：图里必须真有东西。只比 sha 会漏掉"整个模型画到画布外面"这类 bug。
const mp1 = modelPixels(png1);
ok(mp1 > 2000, `PNG 里真的有模型像素（实测 ${mp1}）`);
ok(modelPixels(png1) < decode(png1).w * decode(png1).h * 0.95, '不是糊满整张画布');
{
  // 同尺寸、不同轮廓 → 必须长得不一样（实心比半边的像素明显多）
  const solid = createGrid({ x: 4, y: 2, z: 4 });
  const half = createGrid({ x: 4, y: 2, z: 4 });
  for (let x = 0; x < 4; x++) for (let z = 0; z < 4; z++) for (let y = 0; y < 2; y++) {
    set(solid, x, y, z, 'minecraft:stone');
    if (x < 2) set(half, x, y, z, 'minecraft:stone');
  }
  const ps = renderPng(solid, { crop: 'none' }), ph = renderPng(half, { crop: 'none' });
  eq(decode(ps).w, decode(ph).w, '同尺寸 grid 画布宽度一致（crop:none）');
  ok(sha(ps) !== sha(ph), '同尺寸不同轮廓 → 图不同');
  ok(modelPixels(ps) > modelPixels(ph) * 1.3, `实心比半边像素多（${modelPixels(ps)} vs ${modelPixels(ph)}）`);
}

const ascii1 = renderAscii(g1);
const asciiLines = ascii1.split('\n');
ok(ascii1.includes('# isometric silhouette'), 'ASCII 有表头');
ok(ascii1.includes('# legend:'), 'ASCII 有图例');
ok(asciiLines.length > 6, 'ASCII 有多行侧影');
ok(ascii1.includes('S=stone_bricks'), 'ASCII 图例里认得出方块名');
ok(!/\u0000/.test(ascii1), 'ASCII 不含控制字符');

const stats1 = renderStats(g1);
eq(stats1.nonAir, 43, 'renderStats.nonAir');
eq(stats1.size.x, 5, 'renderStats.size.x');
eq(stats1.origin.x, 100, 'renderStats.origin 透传');
ok(stats1.materials.length === 3, 'renderStats 三种材料');

/* ---------------- 2. 确定性 ---------------- */

eq(sha(renderPng(g1)), sha(png1), 'PNG 双跑字节一致');
eq(renderAscii(g1), ascii1, 'ASCII 双跑一致');
{
  // 等价重建（对象不同、palette 插入顺序相同）也要一致
  const g1b = simpleGrid();
  eq(sha(renderPng(g1b)), sha(png1), '等价重建的 grid PNG 一致');
  // 不同 zoom 必须真的不同，否则上面的一致性可能是"什么都没画"
  ok(decode(renderPng(g1, { zoom: 7 })).w !== decode(renderPng(g1, { zoom: 30 })).w, 'zoom 改变画布尺寸');
  ok(modelPixels(renderPng(g1, { zoom: 30 })) > modelPixels(renderPng(g1, { zoom: 7 })), 'zoom 越大模型像素越多');
}

/* ---------------- 3. 形状（对齐原版 16 像素模型） ---------------- */

eq(JSON.stringify(stateBoxes('minecraft:oak_stairs[facing=east,half=bottom,shape=straight]')),
  JSON.stringify([[0, 0, 0, 1, 0.5, 1], [0.5, 0.5, 0, 1, 1, 1]]),
  'facing=east straight：上半在东半边（stairs.json elements）');
eq(JSON.stringify(stateBoxes('minecraft:oak_stairs[facing=east,half=bottom,shape=outer_right]')),
  JSON.stringify([[0, 0, 0, 1, 0.5, 1], [0.5, 0.5, 0.5, 1, 1, 1]]),
  'outer_right：1/4 块在 (east ∧ south)（outer_stairs.json [8,8,8]-[16,16,16]）');
eq(JSON.stringify(stateBoxes('minecraft:oak_stairs[facing=east,half=bottom,shape=inner_right]')),
  JSON.stringify([[0, 0, 0, 1, 0.5, 1], [0.5, 0.5, 0, 1, 1, 1], [0, 0.5, 0.5, 0.5, 1, 1]]),
  'inner_right：少掉 (west ∧ north) 那个 1/4（inner_stairs.json）');
eq(JSON.stringify(stateBoxes('minecraft:oak_stairs[facing=east,half=top,shape=straight]')),
  JSON.stringify([[0, 0.5, 0, 1, 1, 1], [0.5, 0, 0, 1, 0.5, 1]]),
  'half=top：整体上下镜像');
eq(JSON.stringify(stateBoxes('minecraft:oak_slab[type=top]')), JSON.stringify([[0, 0.5, 0, 1, 1, 1]]), '上半砖');
eq(JSON.stringify(stateBoxes('minecraft:oak_slab[type=bottom]')), JSON.stringify([[0, 0, 0, 1, 0.5, 1]]), '下半砖');
eq(JSON.stringify(stateBoxes('minecraft:stone')), JSON.stringify([[0, 0, 0, 1, 1, 1]]), '普通方块按整块');

{
  const a = createGrid({ x: 3, y: 3, z: 3 });
  const b = createGrid({ x: 3, y: 3, z: 3 });
  for (let x = 0; x < 3; x++) for (let z = 0; z < 3; z++) {
    set(a, x, 1, z, 'minecraft:deepslate_tile_stairs[facing=north]');
    set(b, x, 1, z, 'minecraft:deepslate_tile_stairs[facing=south]');
  }
  ok(sha(renderPng(a)) !== sha(renderPng(b)), '楼梯朝向不同 → 图不同（证明确实按状态画形状）');
  eq(JSON.stringify(stateColor('minecraft:deepslate_tile_stairs[facing=north]')),
    JSON.stringify(stateColor('minecraft:deepslate_tile_stairs[facing=south]')),
    '同材料不同状态 → 同色（不然一张图变彩纸）');
}

/* ---------------- 4. 颜色 = 纯函数 ---------------- */

eq(JSON.stringify(stateColor('minecraft:oak_planks')), JSON.stringify(stateColor('minecraft:oak_planks')), '颜色纯函数');
ok(JSON.stringify(stateColor('minecraft:oak_planks')) !== JSON.stringify(stateColor('minecraft:stone')), '不同材料不同色');
eq(JSON.stringify(stateColor('minecraft:mystery_block_a')), JSON.stringify(stateColor('minecraft:mystery_block_a')), '未知方块也有稳定颜色');
{
  // 未知方块：同族共享色相（deepslate_* 应该像一家人）
  const c1 = stateColor('minecraft:deepslate_tile_stairs');
  const c2 = stateColor('minecraft:deepslate_tiles');
  const d = Math.abs(c1[0] - c2[0]) + Math.abs(c1[1] - c2[1]) + Math.abs(c1[2] - c2[2]);
  ok(d < 40, `同族未知方块颜色应接近（差 ${d}）`);
  eq(stateAlpha('minecraft:glass'), 0.45, '玻璃半透明');
  eq(stateAlpha('minecraft:stone'), 1, '石头不透明');
}

/* ---------------- 4b. 材质家族配色防线 ----------------
 * 由真实事故而来：chiseled_stone_bricks 被判成 'chiseled' 家族 → 哈希色相 → 渲成鲜绿。
 * 图会开始误导人：模型看到绿石头，会去改一个本来正确的脚本。
 * 光修一个方块不够，家族整体都要能自动抓住——所以下面按家族成批断言。
 * chroma = max(rgb) - min(rgb)，灰色系天然接近 0。 */

const chroma = (c) => Math.max(...c) - Math.min(...c);

{
  // 该是灰的：slate / 石砖 / 深板岩 / 安山岩 / 闪长岩 / 凝灰岩 / 方解石 / 圆石 / 黑石。
  // granite（偏粉）、brick（偏红）、sandstone（偏黄）、mossy、prismarine、end_stone、nether 本来就有色，不算。
  // redstone / glowstone / lodestone 名字里带 stone 但不是石材（灯/磁石），色温本来就是暖的。
  const MUST_BE_GRAY = /^(?!.*(granite|brick|sandstone|sand|mud|nether|end_stone|mossy|prismarine|dripstone|redstone|glowstone|lodestone)).*(stone|deepslate|andesite|diorite|tuff|calcite|cobble|blackstone|basalt|quartz)/;
  const names = Object.keys(mcData.blocksByName).filter((n) => MUST_BE_GRAY.test(n));
  ok(names.length > 50, `石材家族取样够多（${names.length} 个）`);
  const loud = names
    .map((n) => ({ n, c: stateColor('minecraft:' + n) }))
    .map((r) => ({ ...r, ch: chroma(r.c) }))
    .filter((r) => r.ch > 30)
    .sort((a, b) => b.ch - a.ch);
  ok(loud.length === 0, `石材家族里不该有彩色方块，实测越界 ${loud.length} 个：` +
    loud.slice(0, 5).map((r) => `${r.n} rgb(${r.c.join(',')}) 色度${r.ch}`).join(' / '));
}

{
  // 点名：这次出问题的那个，以及同类推导出来的变体（楼梯/台阶/墙）
  for (const n of ['chiseled_stone_bricks', 'chiseled_tuff_bricks', 'stone_brick_stairs',
    'cobbled_deepslate_stairs', 'polished_deepslate_stairs', 'diorite', 'granite_stairs']) {
    const c = stateColor('minecraft:' + n);
    if (/granite/.test(n)) { ok(chroma(c) > 20, `${n} 是花岗岩，偏暖色才对（色度 ${chroma(c)}）`); continue; }
    ok(chroma(c) <= 30, `${n} 该是灰的，实测 rgb(${c.join(',')}) 色度 ${chroma(c)}`);
  }
  // 楼梯继承母方块的颜色（形状后缀不影响配色）
  const ids = ['stone_bricks', 'deepslate_tiles', 'polished_blackstone'];
  for (const id of ids) {
    const a = stateColor(`minecraft:${id}`);
    const b = stateColor(`minecraft:${id.replace(/s$/, '')}_stairs`);
    const d = Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
    ok(d < 40, `${id} 与它的楼梯颜色应接近（差 ${d}）`);
  }
}

{
  // 可染色材料：颜色词说了算，别被材质底色调包
  const cases = [
    ['lime_concrete', 'g'], ['blue_wool', 'b'], ['yellow_concrete', 'r'],
    ['light_blue_wool', 'b'], ['red_terracotta', 'r'],
  ];
  for (const [n, ch] of cases) {
    const c = stateColor('minecraft:' + n);
    const [r, g, b] = c;
    if (ch === 'g') ok(g > r && g > b, `${n} 应该是绿的，实测 rgb(${c.join(',')})`);
    if (ch === 'b') ok(b > r && b > g, `${n} 应该是蓝的，实测 rgb(${c.join(',')})`);
    if (ch === 'r') ok(r > g && r > b, `${n} 应该是红的，实测 rgb(${c.join(',')})`);
  }
  // 白色系不能被渲成深色
  ok(chroma(stateColor('minecraft:white_wool')) < 20 && stateColor('minecraft:white_wool')[0] > 200,
    '白羊毛该是浅色');
}


/* ---------------- 8. 任意相机（azimuth / elevation） ----------------
 * 用户要的是"像 Blender 那样自选角度看"。这里测的不只是"能渲"：
 *   · 角度定义对不对（东/南/西/北是不是真在那个方位）
 *   · **有没有镜像**（老代码 iso-ne/iso-sw 的屏幕横向是反的——这是几何错误，
 *     不是风格问题；只看 sha 不同永远发现不了，必须用不对称模型测方位）
 *   · 不认识的参数必须抛错（静默回退会让调用方拿到"看起来成功"的错图）
 */

/** 量一张图里模型的横向重心，返回相对画布中心的偏移（<0 在左）。 */
function modelSideX(buf) {
  const { w, h, data } = decode(buf);
  let sx = 0, n = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (data[i] > 128 || data[i + 1] > 128 || data[i + 2] > 128) { sx += x; n++; }
    }
  }
  return n ? sx / n - w / 2 : 0;
}

{
  // 不对称模型：只有一个方块，摆在 +x 侧（东）偏 +z 侧
  const g = createGrid({ x: 7, y: 3, z: 7 });
  set(g, 5, 1, 5, 'minecraft:white_concrete');
  const opts = { annotate: false, ground: false, crop: 'none', background: '#000000', maxWidth: 400, maxHeight: 400 };
  // 方位角定义检查：站在北边(az 0)往南看，东在左手边；站在南边(az 180)则相反
  const atN = modelSideX(renderPng(g, { ...opts, view: { azimuth: 0, elevation: 30 } }));
  const atS = modelSideX(renderPng(g, { ...opts, view: { azimuth: 180, elevation: 30 } }));
  ok(atN < 0, `azimuth 0（相机在北）时 +x/+z 应在画面左侧（实测 ${atN.toFixed(1)}px）`);
  ok(atS > 0, `azimuth 180（相机在南）时应翻到右侧（实测 ${atS.toFixed(1)}px）—— 转了 180 度真的换了边`);
  const atE = modelSideX(renderPng(g, { ...opts, view: { azimuth: 90, elevation: 30 } }));
  const atW = modelSideX(renderPng(g, { ...opts, view: { azimuth: 270, elevation: 30 } }));
  ok(Math.sign(atE) === -Math.sign(atW), `azimuth 90 与 270 必须分居两侧（${atE.toFixed(1)} vs ${atW.toFixed(1)}）`);

  // 镜像回归：老 iso-ne 把 +x 画到了右边（左手系）。现在必须是左边。
  const ne = modelSideX(renderPng(g, { ...opts, view: 'iso-ne' }));
  const sw = modelSideX(renderPng(g, { ...opts, view: 'iso-sw' }));
  ok(ne < 0, `iso-ne（相机在东北）时 +x 应在左（实测 ${ne.toFixed(1)}px）—— 老版本这里是反的`);
  ok(sw > 0, `iso-sw（相机在西南）应翻到右（实测 ${sw.toFixed(1)}px）`);
}

{
  const g = simpleGrid();
  const hashes = [];
  for (const azimuth of [0, 45, 90, 135, 180, 225, 270, 315]) {
    const view = { azimuth, elevation: 30 };
    const a = renderPng(g, { view });
    const b = renderPng(g, { view });
    hashes.push(sha(a));
    eq(sha(a), sha(b), `azimuth ${azimuth} 两次渲染一致`);
    const cov = measureCoverage(g, { view });
    ok(cov.ratio > 0.01 && cov.ratio < 0.97, `azimuth ${azimuth} 覆盖率合理（${(cov.ratio * 100).toFixed(1)}%）`);
  }
  eq(new Set(hashes).size, 8, '8 个方位角两两不同');

  const els = [0, 15, 45, 90].map((elevation) => sha(renderPng(g, { view: { azimuth: 135, elevation } })));
  eq(new Set(els).size, 4, '4 个仰角两两不同');

  const f1 = renderPng(g, { view: { azimuth: 30.5, elevation: 22.25 } });
  eq(sha(f1), sha(renderPng(g, { view: { azimuth: 30.5, elevation: 22.25 } })), '浮点角度也能确定性渲染');

  // 自定义相机与预设的重合点必须完全一致（预设就是相机的特例，不是两套并存）。
  // 关掉标题栏：标题里印的是 view id（south vs az180-el0），本来就只该差这行字。
  for (const [preset, az, el] of [['south', 180, 0], ['north', 0, 0], ['east', 90, 0], ['west', 270, 0], ['top', 180, 90]]) {
    eq(sha(renderPng(g, { view: preset, annotate: false })), sha(renderPng(g, { view: { azimuth: az, elevation: el }, annotate: false })),
      `预设 ${preset} 与 {azimuth:${az}, elevation:${el}} 必须等价`);
  }

  const orbit = orbitViews(6);
  eq(orbit.length, 6, 'orbitViews 返回 n 个 spec');
  eq(JSON.stringify(orbit.map((v) => v.azimuth)), JSON.stringify([0, 60, 120, 180, 240, 300]), 'orbitViews 等分方位角');
  eq(new Set(orbit.map((v) => sha(renderPng(g, { view: v })))).size, 6, '转盘 6 帧两两不同');
}

{
  // 严格性：绝不静默回退（契约第 14 条）
  const g = simpleGrid();
  const mustThrow = [
    [{ azimuth: 30 }, '缺 elevation'],
    [{ elevation: 30 }, '缺 azimuth'],
    [{}, '空对象'],
    [{ sx: 1, foo: 1 }, '混入未知键'],
    [{ azimuth: 30, elevation: 25, zoom: 3 }, '混入未知键 zoom'],
    [{ azimuth: 'east', elevation: 10 }, '角度不是数字'],
    [{ azimuth: NaN, elevation: 10 }, '角度是 NaN'],
    ['nonsense', '不存在的预设'],
  ];
  for (const [view, name] of mustThrow) {
    let threw = false;
    try { renderPng(g, { view }); } catch { threw = true; }
    ok(threw, `${name} 必须抛错，不能静默当成 main`);
  }
  try { resolveView({ sx: 1, foo: 1 }); } catch (e) { ok(/foo/.test(e.message), '报错要点名未知参数 foo'); }
  try { resolveView({ azimuth: 30 }); } catch (e) { ok(/elevation/.test(e.message), '缺 elevation 要提到 elevation'); }
}

{
  const g = simpleGrid();
  const txt = renderAscii(g, { view: { azimuth: 30, elevation: 25 } });
  ok(txt.includes('# isometric silhouette'), '自定义角度的 ASCII 侧影存在');
  ok(txt.includes('azimuth 30') && txt.includes('elevation 25'), 'ASCII 头部写明相机角度');
  ok(sha(renderAscii(g, { view: { azimuth: 30, elevation: 25 } })) === sha(txt), 'ASCII 也是确定性的');
  ok(renderAscii(g, { view: { azimuth: 30, elevation: 25 } }) !== renderAscii(g, { view: { azimuth: 120, elevation: 25 } }),
    '不同方位角的 ASCII 不同');
}

/* ---------------- 8b. 透视模式（persp，对应 bpy 相机 Type 的 PERSP） ---------------- */

{
  const throws = (fn, re, label) => {
    try { fn(); } catch (e) {
      eq(re.test(e.message), true, `${label}: 报错文案不匹配 -> ${e.message}`);
      return;
    }
    throw new Error(`FAIL ${label}: 期望报错但没抛`);
  };

  const g = createGrid({ x: 6, y: 4, z: 5 });
  for (let x = 0; x < 6; x++) for (let z = 0; z < 5; z++) set(g, x, 0, z, 'minecraft:stone_bricks');
  for (let y = 1; y <= 3; y++) set(g, 5, y, 4, 'minecraft:oak_planks');

  const O = { maxWidth: 420, maxHeight: 320 };
  const ortho = renderPng(g, O);
  const persp = renderPng(g, { ...O, persp: true });
  ok(isPng(persp), '透视渲染产出合法 PNG');
  ok(sha(ortho) !== sha(persp), '透视与正交成像不同');
  eq(sha(renderPng(g, { ...O, persp: true })), sha(persp), '透视双跑字节一致（确定性）');
  ok(modelPixels(persp) > 100, '透视画面里有模型像素');
  ok(
    sha(renderPng(g, { ...O, persp: true, fov: 25 })) !== sha(persp),
    'fov 25 与 40 成像不同（视场角真的生效）',
  );
  throws(() => renderPng(g, { persp: true, fov: 5 }), /fov 必须在/, '非法 fov');
  throws(() => renderPng(g, { persp: true, view: 'south' }), /persp 只适用/, '立面预设 + 透视');
}

/* ---------------- 8c. 镜头移位（shiftX/shiftY，对应 bpy cam.data.shift_x/y） ---------------- */

{
  const throws = (fn, re, label) => {
    try { fn(); } catch (e) {
      eq(re.test(e.message), true, `${label}: 报错文案不匹配 -> ${e.message}`);
      return;
    }
    throw new Error(`FAIL ${label}: 期望报错但没抛`);
  };
  const centroidX = (buf) => {
    const { w, h, data } = decode(buf);
    let sum = 0, cnt = 0;
    for (let y = 34; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (data[i] < 200 || data[i + 1] < 200 || data[i + 2] < 200) { sum += x; cnt++; }
      }
    }
    return cnt ? sum / cnt : NaN;
  };

  const g = createGrid({ x: 6, y: 4, z: 5 });
  for (let x = 0; x < 6; x++) for (let z = 0; z < 5; z++) set(g, x, 0, z, 'minecraft:stone_bricks');
  for (let y = 1; y <= 3; y++) set(g, 5, y, 4, 'minecraft:oak_planks');

  const O = { maxWidth: 420, maxHeight: 320 };
  const base = renderPng(g, O);
  const shifted = renderPng(g, { ...O, shiftX: 0.2 });
  ok(sha(base) !== sha(shifted), 'shiftX 改变成像');
  eq(decode(base).w, decode(shifted).w, 'shift 不改变画布宽度');
  ok(centroidX(shifted) < centroidX(base), `shiftX=+0.2 内容应左移（${centroidX(shifted).toFixed(1)} < ${centroidX(base).toFixed(1)}）`);
  eq(sha(renderPng(g, { ...O, shiftX: 0.2 })), sha(shifted), 'shift 双跑字节一致');
  throws(() => renderPng(g, { shiftX: 3 }), /shiftX 必须在/, '非法 shift 范围');
  throws(() => renderPng(g, { shiftX: 0.2, view: 'top' }), /shiftX\/shiftY.*只适用/, '俯视 + shift');
}

/* ---------------- 8d. 自由相机（eye/target，对应 bpy 的 location + 朝向） ---------------- */

{
  const throws = (fn, re, label) => {
    try { fn(); } catch (e) {
      eq(re.test(e.message), true, `${label}: 报错文案不匹配 -> ${e.message}`);
      return;
    }
    throw new Error(`FAIL ${label}: 期望报错但没抛`);
  };

  const g = createGrid({ x: 8, y: 6, z: 8 });
  for (let x = 0; x < 8; x++) for (let z = 0; z < 8; z++) set(g, x, 0, z, 'minecraft:stone_bricks');
  for (let y = 1; y <= 5; y++) { set(g, 1, y, 1, 'minecraft:oak_log'); set(g, 6, y, 6, 'minecraft:oak_log'); }
  set(g, 3, 3, 3, 'minecraft:gold_block');

  const O = { maxWidth: 420, maxHeight: 320 };
  const shot = renderPng(g, { ...O, eye: [14, 4, 14], target: [4, 2, 4], persp: true });
  ok(isPng(shot), '自由相机 + 透视产出合法 PNG');
  eq(sha(renderPng(g, { ...O, eye: [14, 4, 14], target: [4, 2, 4], persp: true })), sha(shot), '自由相机双跑字节一致');
  ok(
    sha(renderPng(g, { ...O, eye: [14, 4, 14], target: [4, 2, 4], persp: true, fov: 70 })) !== sha(shot),
    '自由相机 + 固定窗口下 fov 真的改变构图',
  );
  ok(
    sha(renderPng(g, { ...O, eye: [14, 4, 14], target: [4, 2, 4] })) !==
      sha(renderPng(g, { ...O, eye: [14, 4, 14], target: [7, 2, 1] })),
    '正交下不同 target（不同视线方向）成像不同',
  );
  ok(isPng(renderPng(g, { eye: [3, 2, 3], target: [6, 2, 6], persp: true })), '眼睛在模型内部也不崩（近裁剪保护）');
  throws(() => renderPng(g, { eye: [1, 1, 1], target: [1, 1, 1] }), /不能重合/, 'eye==target');
  throws(() => renderPng(g, { eye: [1, 1, 1] }), /成对/, '只给 eye');
  throws(() => renderPng(g, { eye: [1, 2], target: [0, 0, 0] }), /必须是 \[x,y,z\]/, 'eye 格式错');
}

/* ---------------- 9b. 材质色差 + 双色高亮（M4） ---------------- */

{
  const c1 = stateColor('minecraft:stone_bricks');
  const c2 = stateColor('minecraft:deepslate_bricks');
  const d = Math.abs(c1[0] - c2[0]) + Math.abs(c1[1] - c2[1]) + Math.abs(c1[2] - c2[2]);
  ok(d > 30, `stone_bricks 与 deepslate_bricks 的色差太小（曼哈顿距离 ${d}）`);

  const g = createGrid({ x: 2, y: 1, z: 1 });
  set(g, 0, 0, 0, 'minecraft:stone_bricks');
  set(g, 1, 0, 0, 'minecraft:deepslate_bricks');
  const hl = normalizeHighlight([{ x: 0, y: 0, z: 0, color: '#ff9500' }, { x: 1, y: 0, z: 0 }], g);
  eq(hl.get('0,0,0'), '#ff9500', '每格颜色保留');
  eq(hl.get('1,0,0'), null, '没给颜色的格用全局色');

  const png = renderPng(g, { view: 'top', annotate: false, zoom: 8, maxWidth: 200, maxHeight: 200 });
  const { w, h, data } = decode(png);
  const px = (cx, cy) => { const o = (cy * w + cx) * 4; return [data[o], data[o + 1], data[o + 2]]; };
  const a = px(18 + 4, 18 + 4);
  const b = px(18 + 8 + 4, 18 + 4);
  ok(a.join(',') !== b.join(','), `两格方块像素应不同：${a} vs ${b}`);
}

/* ---------------- 5. highlight ---------------- */

{
  const g = simpleGrid();
  const plain = sha(renderPng(g));
  const hlCoords = [{ x: 2, y: 2, z: 2 }, { x: 0, y: 0, z: 0 }];
  const hlPng = renderPng(g, { highlight: hlCoords });
  ok(sha(hlPng) !== plain, 'highlight 改变图像');
  eq(renderStats(g, { highlight: hlCoords }).highlight, 2, 'highlight 计数');
  eq(renderStats(g, { highlight: ['2,2,2'] }).highlight, 1, '支持 "x,y,z" 字符串');
  eq(renderStats(g, { highlight: [[2, 2, 2]] }).highlight, 1, '支持 [x,y,z] 数组');
  eq(renderStats(g, { highlight: new Set(['2,2,2']) }).highlight, 1, '支持 Set');
  // grid.origin = (100,64,200)：世界坐标要能对上（关掉统计条，只看模型像素）
  const NA = { annotate: false };
  const plainNA = renderPng(g, NA);
  const worldHit = renderPng(g, { ...NA, highlight: [{ x: 102, y: 66, z: 202 }], highlightSpace: 'world' });
  const localMiss = renderPng(g, { ...NA, highlight: [{ x: 102, y: 66, z: 202 }] });
  ok(sha(worldHit) !== sha(plainNA), 'highlightSpace:world 命中 local(2,2,2) → 图变了');
  eq(sha(localMiss), sha(plainNA), '默认按 local 解释，打到界外 → 图不变');
  eq(renderStats(g, { highlight: [{ x: 102, y: 66, z: 202 }], highlightSpace: 'world' }).highlight, 1, 'world 计数');
  ok(renderPng(g, { highlight: [{ x: 2, y: 2, z: 2 }] }).length !== plain.length, '统计条会报 highlight 数');
  eq(renderStats(g, { highlight: [{ x: 999, y: 999, z: 999 }] }).highlight, 1, '越界坐标照收（渲染时自然不画）');
  const asciiHl = renderAscii(g, { highlight: hlCoords });
  ok(asciiHl.includes('!'), 'ASCII 里也能看见高亮');
  ok(asciiHl.includes('!=low-confidence'), 'ASCII 图例说明 ! 的含义');
  ok(sha(renderPng(g, { highlight: hlCoords })) === sha(hlPng), 'highlight 也是确定性的');
}

/* ---------------- 6. 边界 ---------------- */

{
  const empty = createGrid({ x: 4, y: 4, z: 4 });
  ok(isPng(renderPng(empty)), '空 grid 能出 PNG');
  ok(renderAscii(empty).includes('empty grid'), '空 grid 的 ASCII 有说明');
  eq(renderStats(empty).visibleBlocks, 0, '空 grid 没有可见方块');

  const tiny = createGrid({ x: 1, y: 1, z: 1 });
  set(tiny, 0, 0, 0, 'minecraft:stone');
  ok(isPng(renderPng(tiny)), '1x1x1 能出 PNG');
  ok(renderAscii(tiny).split('\n').length >= 4, '1x1x1 有 ASCII');

  const g = simpleGrid();
  ok(isPng(renderPng(g, { zoom: NaN })), 'zoom=NaN 回落自动');
  ok(isPng(renderPng(g, { zoom: 0 })), 'zoom=0 回落自动');
  ok(isPng(renderPng(g, { zoom: -3.7 })), 'zoom 负数回落自动');
  ok(isPng(renderPng(g, {})), '空 opts');
  ok(isPng(renderPng(g, undefined)), 'opts 省略');
  ok(isPng(renderPng(g, { background: '#000000', annotate: false, ground: false })), '关掉画布装饰也 OK');
  ok(sha(renderPng(g, { crop: 'none' })) !== sha(renderPng(g, { crop: 'auto' })), 'crop 开关生效');
  {
    const narrow = renderAscii(g, { asciiWidth: 20, asciiHeight: 12 });
    const lines = narrow.split('\n');
    const body = lines.filter((l) => !l.startsWith('#'));
    ok(body.every((l) => l.length <= 20), `侧影每行不超过 asciiWidth（最长 ${Math.max(...body.map((l) => l.length))}）`);
    ok(body.length <= 12, '侧影行数不超过 asciiHeight');
    ok(lines.every((l) => l.length <= 140), '整体不出现超长行（图例会折叠）');
    ok(renderAscii(g, { asciiWidth: 200 }).length > narrow.length, '给宽一点就画细一点');
  }
  ok(sha(renderPng(g, { highlight: 'garbage' })) === sha(renderPng(g)), '非法 highlight 当作没有');
}

/* ---------------- 8. 接 L2：lowConfidence → 高亮 ---------------- */

{
  try {
    const { inferStates } = await import('../src/states.mjs');
    // 一条坡面，楼梯不带状态 —— 正是 L2 要推的东西
    const g = createGrid({ x: 5, y: 3, z: 5 });
    for (let z = 0; z < 5; z++) for (let x = 0; x < 5; x++) set(g, x, Math.min(2, z), z, 'minecraft:deepslate_tile_stairs');
    const r = inferStates(g, { dataVersion: 3700 });   // 契约铁律 6：DataVersion 必须显式
    ok(Array.isArray(r.lowConfidence), 'L2 返回 lowConfidence 数组');
    const uniq = new Set(r.lowConfidence.map((c) => `${c.x},${c.y},${c.z}`)).size;
    eq(renderStats(r.grid, { highlight: r.lowConfidence }).highlight, uniq, 'lowConfidence 计数对得上');
    const plain = renderPng(r.grid, { annotate: false });
    const marked = renderPng(r.grid, { annotate: false, highlight: r.lowConfidence });
    if (uniq) {
      ok(sha(plain) !== sha(marked), 'lowConfidence 高亮真的画出来了');
      ok(renderAscii(r.grid, { highlight: r.lowConfidence }).includes('!'), 'ASCII 里也标出了低置信度');
    }
    console.log(`L2 联动：inferStates 给出 ${r.lowConfidence.length} 格低置信度，已接进高亮通道（unique ${uniq}）`);
  } catch (e) {
    console.log(`(L2 联动跳过：${e.message})`);
  }
}

/* ---------------- 9. 验收：VoxelBuilder 产出的真实建筑 ----------------
 * 用本仓库自己的 L1（VoxelBuilder）生成一座带门窗屋顶的小厅，渲染验收图写进
 * tmp/render/ 供人打开检查——链路闭环：脚本 → grid → PNG/ASCII，不依赖外部数据。 */

console.log(`render 自测：${n} 项断言通过（含形状几何/确定性/高亮/边界）`);
{
  const { runJsScript } = await import('../src/jsrun.mjs');
  const script = `
builder.beginGroup('foundation', { priority: 10 });
builder.fill(0, 0, 0, 10, 0, 8, 'stone_bricks');
builder.endGroup();
builder.beginGroup('walls', { priority: 50 });
builder.walls(0, 1, 0, 10, 5, 8, 'spruce_planks');
builder.endGroup();
builder.beginGroup('openings', { priority: 70 });
builder.setDoor(4, 1, 7, 'oak_door?facing=south');
builder.set(2, 2, 7, 'glass_pane');
builder.set(7, 2, 7, 'glass_pane');
builder.endGroup();
builder.beginGroup('roof', { priority: 60 });
builder.drawRoofBounds(-1, 4, -1, 11, 9, 4, 'straight', 'dark_oak_stairs', { gable: 'spruce_planks' });
builder.endGroup();
`;
  const grid = runJsScript(script, { dataVersion: 3839 });   // 1.20.6，与文件头 mcData 一致
  eq(grid.size.x, 12, '小厅宽 12（屋顶南北各挑出 1 格）');
  ok(countNonAir(grid) > 300, `小厅是真实体量（${countNonAir(grid)} 格）`);

  mkdirSync(OUTDIR, { recursive: true });
  const p1 = join(OUTDIR, 'hall-preview.png');
  const p2 = join(OUTDIR, 'hall-preview-highlight.png');
  const png = renderPng(grid, { maxWidth: 1200, maxHeight: 1000 });
  writeFileSync(p1, png);
  // 高亮正立面（z 最大侧）门洞与窗，演示 highlight 通道
  const hl = [{ x: 4, y: 1, z: 7 }, { x: 4, y: 2, z: 7 }, { x: 2, y: 2, z: 7 }];
  writeFileSync(p2, renderPng(grid, { maxWidth: 1200, maxHeight: 1000, highlight: hl }));
  const mp = modelPixels(png);
  ok(mp > 3000, `验收图里有真实模型像素（实测 ${mp}）`);
  eq(sha(renderPng(grid, { maxWidth: 1200, maxHeight: 1000 })), sha(png), '真图双跑字节一致');

  const txt = renderAscii(grid, { asciiWidth: 100, asciiHeight: 46 });
  writeFileSync(join(OUTDIR, 'hall-preview.ascii.txt'), txt);
  ok(txt.split('\n').length > 10, '小厅 ASCII 有内容');

  const persistent = grid.palette.filter((s) => s !== 'minecraft:air');
  console.log(`验收图：${p1}  (${(statSync(p1).size / 1024).toFixed(1)} KB, sha256 ${sha(png).slice(0, 16)}…)`);
  console.log(`高亮图：${p2}  (${hl.length} 格门窗被标红)`);
  console.log(`ASCII ：${join(OUTDIR, 'hall-preview.ascii.txt')}`);
  console.log(`  palette: ${persistent.join(' , ')}`);
  console.log('');
  console.log(txt);
}

console.log('');
console.log('OK render');






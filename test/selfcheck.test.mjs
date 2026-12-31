#!/usr/bin/env node
/**
 * test/selfcheck.test.mjs —— src/selfcheck.mjs 自测（契约 §6：独立跑，打印 OK selfcheck）
 *
 * 覆盖：
 *   1) 四视角出图：四张 PNG 真的存在、真的**两两不同**（否则"多视角"是假的）
 *   2) 确定性：同输入两次 sha256 一致
 *   3) **语义断言（契约 §13）**：解码 PNG 数模型实际覆盖的像素占比，断言落在合理区间。
 *      真实事故：整个模型被画进左上角几个像素，而所有 sha256 断言照样通过——只比哈希
 *      只能证明"它没变"，不能证明"它对"。所以这里必须有一条不是比哈希的检查。
 *   4) 悬空检测：下方无支撑 / 楼梯下方无支撑 / 与地面不连通，三种口径都要有正例
 *   5) 全空、非法状态、非法视角 都要报错
 *   6) 回执完整：异常用簇表达，不设行数或行长上限
 *   7) 验收：拿 out/chinese-hall-1.20.6.schem 真跑一遍
 *
 * 用法：node test/selfcheck.test.mjs
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from 'canvas';
const { createCanvas, Image } = pkg;

import { createGrid, set } from '../src/ir.mjs';
import { VIEW_NAMES, renderPng, renderAscii } from '../src/render.mjs';
import { selfcheck, findFloating, measureCoverage, formatReceipt } from '../src/selfcheck.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HALL = join(ROOT, 'out', 'chinese-hall-1.20.6.schem');
const OUT = mkdtempSync(join(tmpdir(), 'selfcheck-'));

let n = 0;
function ok(cond, msg) {
  n++;
  if (!cond) throw new Error(`FAIL ${msg}`);
}
function eq(a, b, msg) {
  n++;
  if (a !== b) throw new Error(`FAIL ${msg}\n  got: ${JSON.stringify(a)}\n  want: ${JSON.stringify(b)}`);
}
const sha = (b) => createHash('sha256').update(b).digest('hex');

/** 解码 PNG 数"非背景"像素——粗口径，用来抓"画到画布外"这类事故。 */
function decode(buf) {
  const img = new Image();
  img.src = buf;
  const cv = createCanvas(img.width, img.height);
  const ctx = cv.getContext('2d');
  ctx.drawImage(img, 0, 0);
  return { w: img.width, h: img.height, data: ctx.getImageData(0, 0, img.width, img.height).data };
}

/* ---------------- 造一个"像样"的小房子（有台基、墙、屋顶、楼梯） ---------------- */

function house() {
  const g = createGrid({ x: 9, y: 8, z: 9 }, { x: 0, y: 64, z: 0 });
  for (let x = 0; x < 9; x++) for (let z = 0; z < 9; z++) set(g, x, 0, z, 'minecraft:stone_bricks');   // 台基
  for (let x = 1; x < 8; x++) for (let z = 1; z < 8; z++) {
    if (x === 1 || x === 7 || z === 1 || z === 7) for (let y = 1; y < 4; y++) set(g, x, y, z, 'minecraft:white_concrete');
  }
  for (let x = 1; x < 8; x++) for (let z = 1; z < 8; z++) {
    const m = Math.max(Math.abs(x - 4), Math.abs(z - 4));
    set(g, x, 4 + (3 - m), z, 'minecraft:deepslate_tiles');                      // 承重层
    if (m <= 3) set(g, x, 5 + (3 - m), z, 'minecraft:deepslate_tile_stairs');    // 楼梯坐在承重层上
  }
  return g;
}

/* ---------------- 1. 四视角 + 确定性 + 语义 ---------------- */

const g1 = house();
const r1 = selfcheck(g1, { outDir: OUT, basename: 'house', writeFiles: true, dataVersion: 3839 });
ok(r1.ok, `小房子应通过自检，实际 errors=${JSON.stringify(r1.errors)}`);
eq(r1.images.length, 6, '默认出 6 个视角（3/4 等距 + 四面正立面 + 平面）');
 ok(r1.images.some(i => i.view === 'south'), '**默认集合里必须有南立面**（中式厅堂坐北朝南，正立面在南面）');
eq(JSON.stringify(r1.images.map((i) => i.view)), JSON.stringify(['main', 'south', 'east', 'north', 'west', 'top']), '视角顺序：3/4 在前，然后四面立面，最后平面');

for (const im of r1.images) {
  ok(isAbsolute(im.path), `${im.view} 的 PNG 路径是绝对路径`);
  ok(existsSync(im.path), `${im.view} 的 PNG 真的落盘了`);
  ok(statSync(im.path).size > 4000, `${im.view} 的 PNG 不是空文件（${statSync(im.path).size} B）`);
  ok(im.deterministic, `${im.view} 两次渲染 sha256 一致`);
  // 语义断言：模型覆盖的像素占比要在合理区间，而不是"画到画布外面去了"
  ok(im.coverage > 0.02 && im.coverage < 0.95, `${im.view} 覆盖率合理（实测 ${(im.coverage * 100).toFixed(1)}%）`);
  ok(im.modelPixels > 1000, `${im.view} 模型像素够多（${im.modelPixels}）`);
}

// 四视角必须两两不同——否则"多视角"是假的
{
  const hashes = r1.images.map((i) => i.sha256);
  eq(new Set(hashes).size, 6, '六个视角的 sha256 两两不等');
  const sizes = r1.images.map((i) => statSync(i.path).size);
  ok(new Set(sizes).size >= 3, `四个视角的文件大小也不是同一个（${sizes.join('/')}）`);
}

// 确定性：整个 selfcheck 跑第二遍，逐视角 sha 一致
{
  const r2 = selfcheck(g1, { outDir: OUT, basename: 'house2', dataVersion: 3839 });
  for (let i = 0; i < 4; i++) eq(r2.images[i].sha256, r1.images[i].sha256, `第 ${i} 个视角跨次运行一致`);
  eq(r2.stats.nonAir, r1.stats.nonAir, '两次统计一致');
}

// ASCII 兜底
ok(r1.ascii.includes('# isometric silhouette'), 'ASCII 侧影存在');
ok(r1.ascii.includes('# legend:'), 'ASCII 有图例');
ok(r1.asciiPlan.includes('# plan (top view)'), '俯视平面图存在');
ok(r1.ascii.split('\n').length > 6, 'ASCII 有多行');
ok(existsSync(r1.asciiPath) && existsSync(r1.planPath), 'ASCII 两个文件都落盘了');
ok(isAbsolute(r1.asciiPath) && isAbsolute(r1.planPath), 'ASCII 路径是绝对路径');

// 相对 outDir 也应返回绝对路径（不落盘，只查返回值）
{
  const relDir = 'relative-selfcheck-out';
  const r = selfcheck(g1, { outDir: relDir, basename: 'rel', writeFiles: false, dataVersion: 3839, views: ['main'] });
  ok(r.outDir === resolve(relDir), `outDir 解析为绝对路径（${r.outDir}）`);
  ok(isAbsolute(r.images[0].path) && r.images[0].path.startsWith(r.outDir), '相对 outDir 下 PNG 路径仍为绝对路径');
  ok(isAbsolute(r.asciiPath) && isAbsolute(r.planPath), '相对 outDir 下 ASCII 路径仍为绝对路径');
}

// 覆盖率工具本身：空 grid 的覆盖率必须是 0（否则"差值法"就是错的）
{
  const empty = createGrid({ x: 9, y: 8, z: 9 });
  const cov = measureCoverage(empty, { view: 'main' });
  eq(cov.modelPixels, 0, '空 grid 的模型像素必须为 0');
  const covHouse = measureCoverage(g1, { view: 'main' });
  ok(covHouse.modelPixels > 0.02 * covHouse.w * covHouse.h, '小房子的覆盖率 > 2%');
}

/* ---------------- 2. 悬空检测三种口径 ---------------- */

{
  const g = createGrid({ x: 5, y: 6, z: 5 });
  for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) set(g, x, 0, z, 'minecraft:stone');   // 地面 25 格
  set(g, 1, 1, 0, 'minecraft:stone');                     // 坐在地面上的柱子
  set(g, 1, 2, 0, 'minecraft:stone');                     // 柱子上面那格 → 有支撑，不该算悬空
  set(g, 2, 3, 2, 'minecraft:stone');                     // 悬空方块：与地面不连通
  set(g, 3, 2, 3, 'minecraft:deepslate_tile_stairs');     // 悬空楼梯：下方(y=1)是空气，四面也不挨着
  const f = findFloating(g);
  eq(f.detached.count, 2, '连通性口径：悬空方块 + 悬空楼梯 = 2 格');
  eq(f.detached.clusters.length, 2, '两处悬空分属两个簇');
  eq(f.stairs.count, 1, '楼梯口径：下方是空气的楼梯被抓到');
  eq(f.stairsRim.count, 1, '它同级四邻全空 → 按判据算"外沿"（判据纯局部，不受别处影响）');
  eq(f.stairsInterior.count, 0, '不是"内部"');
  eq(f.unsupported.count, 2, '局部口径：悬空方块 + 悬空楼梯 = 2 格（侧面挨着有支撑的方块也算连通）');
  eq(f.grounded, 27, '落地格数（25 地面 + 2 柱子）');
  // 这类孤立悬空由 detached（与地面不连通）兜底，不靠楼梯那条规则
  const r = selfcheck(g, { outDir: OUT, basename: 'floaty', writeFiles: false, dataVersion: 3839 });
  ok(!r.ok, '有 detached 时必须 FAIL');
  ok(r.errors.some((e) => e.code === 'detached'), '报出 detached');
}

/* ---------------- 2b. 挑檐不能误报（真实反馈） ----------------
 * 实测反馈：亭子檐口一圈 40 格楼梯被判 floating-stairs，全红。
 * 那 40 格就是挑檐——外边界 + 内侧有支撑，建筑上完全正常（中式大挑檐是特征）。
 * 自检老喊狼来了，子代理会学会忽略它，整个回路就废了。 */

{
  const S = 13;
  const g = createGrid({ x: S, y: 8, z: S });
  // 台基 + 墙：一个实心体量
  for (let x = 0; x < S; x++) for (let z = 0; z < S; z++) set(g, x, 0, z, 'minecraft:stone_bricks');
  for (let x = 1; x < S - 1; x++) for (let z = 1; z < S - 1; z++) {
    if (x === 1 || x === S - 2 || z === 1 || z === S - 2) set(g, x, 1, z, 'minecraft:white_concrete');
  }
  // 承重层（屋面内圈，坐在墙上）
  for (let x = 1; x < S - 1; x++) for (let z = 1; z < S - 1; z++) set(g, x, 2, z, 'minecraft:deepslate_tiles');
  // 挑檐：外圈楼梯，下面就是空气，内侧挨着有支撑的承重层
  for (let x = 0; x < S; x++) for (let z = 0; z < S; z++) {
    if (x === 0 || z === 0 || x === S - 1 || z === S - 1) set(g, x, 2, z, 'minecraft:deepslate_tile_stairs');
  }
  const f = findFloating(g);
  eq(f.stairs.count, 48, '挑檐一圈正好 48 格楼梯（13x13 的边圈 = 13*4-4）');
  eq(f.stairsRim.count, 48, '48 格全判"外沿"（每格至少一面同级是空的）');
  eq(f.stairsInterior.count, 0, '没有一格在内部 → 不该报警');
  const r = selfcheck(g, { outDir: OUT, basename: 'eave', writeFiles: false, dataVersion: 3839 });
  ok(r.ok, `有挑檐不该 FAIL（errors=${JSON.stringify(r.errors)}）`);
  ok(r.warnings.length === 0, `挑檐不该产生任何警告（warnings=${JSON.stringify(r.warnings.map((w) => w.code))}）`);
  ok(r.notes.some((n) => n.code === 'stairs-unsupported'), '楼梯那项只作信息提示');
  ok(/后果/.test(r.notes.find((n) => n.code === 'stairs-unsupported').message), '提示里写明后果（--infer-states 推不出朝向）');
  ok(r.notes.some((n) => n.code === 'unsupported'), 'unsupported 也只作提示');
}

/* ---------------- 2c. 整片无承重层的楼梯面：仍然只报事实（对照） ----------------
 * 实测第二课：一栋 3579 格的厅堂，屋面内部 84 格楼梯下方是中空的——那是**屋面跨在空屋身上**，
 * 建筑上完全正常。所以这里断言"只报信息、不报警告"，但数字必须照样报出来。 */

{
  const S = 9;
  const g = createGrid({ x: S, y: 6, z: S });
  for (let x = 0; x < S; x++) for (let z = 0; z < S; z++) set(g, x, 0, z, 'minecraft:stone');    // 地面
  // 一片单层楼梯壳，整片悬在 y=3（就是上次那个 168 格的事故形状）
  for (let x = 1; x < S - 1; x++) for (let z = 1; z < S - 1; z++) set(g, x, 3, z, 'minecraft:deepslate_tile_stairs');
  const f = findFloating(g);
  eq(f.stairs.count, 49, '整片壳 49 格楼梯（7x7）');
  eq(f.stairsRim.count, 24, '外沿一圈 24 格（7*4-4）');
  eq(f.stairsInterior.count, 25, '内部 5x5 = 25 格（同级四邻都有方块）');
  const r = selfcheck(g, { outDir: OUT, basename: 'shell', writeFiles: false, dataVersion: 3839 });
  const note = r.notes.find((n) => n.code === 'stairs-unsupported');
  ok(note, '整片无支撑楼梯照样会被报出来（数字在回执里）');
  ok(/49 格/.test(note.message), '报出完整格数，不因为"正常"就吞掉');
  ok(r.warnings.length === 0, '但它不是"你做错了"——不产生警告');
}

/* ---------------- 3. 全空 / 非法状态 / 非法视角 ---------------- */

{
  const empty = createGrid({ x: 4, y: 4, z: 4 });
  const r = selfcheck(empty, { outDir: OUT, basename: 'empty', writeFiles: false, dataVersion: 3839 });
  ok(!r.ok, '全空必须 FAIL');
  ok(r.errors.some((e) => e.code === 'empty'), '报出 empty');
}
{
  const g = createGrid({ x: 3, y: 3, z: 3 });
  set(g, 0, 0, 0, 'minecraft:deepslate_tile_stairs');
  set(g, 1, 0, 0, 'minecraft:not_a_real_block');
  set(g, 2, 0, 0, 'minecraft:oak_stairs[facing=sideways]');
  const r = selfcheck(g, { outDir: OUT, basename: 'illegal', dataVersion: 3839, writeFiles: false });
  ok(!r.ok, '非法状态必须 FAIL');
  const e = r.errors.find((x) => x.code === 'illegal-states');
  ok(e && e.total >= 2, `非法状态被抓到（${e?.total}）`);
  ok(r.illegal.length >= 1, '给出了非法状态的坐标簇');
  ok(r.illegal[0].clusters[0].bounds.x0 >= 0, '簇带坐标');
}
{
  const g = house();
  const r = selfcheck(g, { outDir: OUT, basename: 'badview', views: ['main', 'nope'], writeFiles: false, dataVersion: 3839 });
  ok(r.errors.some((e) => e.code === 'bad-view'), '未知视角要报错');
}

/* ---------------- 4. 回执纪律：不逐格罗列 ---------------- */

{
  const r = selfcheck(g1, { outDir: OUT, basename: 'house3', dataVersion: 3839 });
  const txt = formatReceipt(r);
  const lines = txt.split('\n');
  // 逐格罗列的特征：出现大量 "x,y,z" 三元组（合法的只有 origin，且它在标题和坐标口径里各出现一次）
  const triples = txt.match(/-?\d+,-?\d+,-?\d+/g) ?? [];
  ok(triples.length <= 3, `回执里只允许 origin 那几处三元组，不该逐格罗列（找到 ${triples.length} 个）`);
  ok(/x-?\d+\.\.-?\d+ y-?\d+\.\.-?\d+ z-?\d+\.\.-?\d+/.test(txt), '异常位置用区间（簇的包围盒）表达，不是逐格');
  ok(/世界坐标/.test(txt), '回执写明坐标口径（世界坐标）');
  ok(/覆盖/.test(txt), '回执带覆盖率');
  ok(/悬空：/.test(txt), '回执带悬空统计');
  ok(/楼梯：\d+ 格下方无支撑/.test(txt) && /外沿 \d+/.test(txt) && /内部 \d+/.test(txt),
    '回执把楼梯拆成"外沿（正常）/ 内部（缺承重层）"两档');
  ok(/判据=同级四邻/.test(txt), '回执里明写判据，调用方能预测分类');
  // 人类可读回执不打印文件路径（路径只出现在结构化 JSON / manifest 里）
  ok(!txt.includes(OUT), '回执不含输出目录路径');
  ok(!txt.includes(r.images[0].path), '回执不含 PNG 完整路径');
  ok(!txt.includes(r.asciiPath) && !txt.includes(r.planPath), '回执不含 ASCII / 平面图路径');
  ok(!/\.png\b/.test(txt), '回执不含 .png 文件名');
  ok(!/(?:^|\s)\/\S+/.test(txt), '回执不含绝对路径');
  ok(/ASCII/.test(txt) && /平面图/.test(txt) && /已生成/.test(txt), '回执仍标明 ASCII 侧影与平面图已生成');
  for (const im of r.images) {
    ok(txt.includes(im.view) && txt.includes(im.sha256), `回执保留视角 ${im.view} 与哈希`);
  }
}

/* ---------------- 5. 视角接口本身 ---------------- */

{
  const g = house();
  const main = renderPng(g, { view: 'main' });
  for (const v of VIEW_NAMES) {
    if (v === 'main') continue;
    ok(sha(renderPng(g, { view: v })) !== sha(main), `视角 ${v} 与 main 不同`);
  }
  let threw = false;
  try { renderPng(g, { view: 'nonsense' }); } catch { threw = true; }
  ok(threw, '未知视角抛错而不是静默当 main');
  // 换视角不能把模型镜像坏：main 与 iso-nw 的覆盖率应当接近（同一个东西的另一面）
  const cm = measureCoverage(g, { view: 'main' }), cn = measureCoverage(g, { view: 'iso-nw' });
  ok(Math.abs(cm.ratio - cn.ratio) < 0.08, `main 与 iso-nw 覆盖率接近（${cm.ratio.toFixed(3)} vs ${cn.ratio.toFixed(3)}）`);
}

/* ---------------- 5b. 正立面必须是正交投影，不是"转个方向的等距" ---------------- */

{
  // 一面墙：正交正立面应该是一整片矩形、且覆盖率高；
  // 等距看同一面墙会看到梯形 + 大量背景。这是两者可区分的硬指标。
  const g = createGrid({ x: 9, y: 6, z: 9 });
  for (let x = 0; x < 9; x++) for (let y = 0; y < 6; y++) set(g, x, y, 4, 'minecraft:white_concrete');
  const elev = measureCoverage(g, { view: 'north' });
  const iso = measureCoverage(g, { view: 'main' });
  ok(elev.ratio > 0.75, `正立面看一面墙应该几乎占满画面（实测 ${(elev.ratio * 100).toFixed(1)}%）`);
  ok(iso.ratio < 0.6, `等距看同一面墙占比明显更小（实测 ${(iso.ratio * 100).toFixed(1)}%）—— 两者不是一回事`);
  // 立面是"平的"：整幅图里同一材料只应有一个明度（不像等距有顶面/右面/左面三种明暗）
  const buf = renderPng(g, { view: 'north', annotate: false, maxWidth: 400, maxHeight: 400 });
  const { data, w, h } = decode(buf);
  const shades = new Set();
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] > 200 && data[i + 1] > 200 && data[i + 2] > 200) continue;   // 背景
    shades.add(`${data[i]},${data[i + 1]},${data[i + 2]}`);
  }
  ok(shades.size <= 3, `正立面同材料只该有一种明度（实测 ${shades.size} 种颜色）`);
  // 立面 ASCII 也要有：看不了图的调用方靠它判断屋面曲线
  const ascii = renderAscii(g, { view: 'east' });
  ok(ascii.includes('elevation (orthographic)'), 'ASCII 正立面存在');
  ok(ascii.includes('1 char = 1 block'), 'ASCII 正立面标了比例');
}

/* ---------------- 6. 验收：真建筑 ---------------- */

console.log(`selfcheck 自测：${n} 项断言通过`);
if (existsSync(HALL)) {
  const { readSchem } = await import('../src/schem.mjs');
  const grid = readSchem(readFileSync(HALL));
  const r = selfcheck(grid, {
    outDir: join(ROOT, 'out', 'selfcheck'),
    basename: 'chinese-hall',
    highlight: grid.lowConfidence,
  });
  ok(r.ok, `chinese-hall 自检通过（errors=${JSON.stringify(r.errors)}）`);
  eq(r.images.length, 6, '六个视角');
  eq(new Set(r.images.map((i) => i.sha256)).size, 6, '六个视角两两不同');
  eq(r.floating.stairs.count, 0, '楼梯下方无支撑 = 0（承重层起作用了）');
 eq(r.floating.stairsInterior.count, 0, '屋面内部没有无支撑的楼梯');
  eq(r.floating.detached.count, 0, '没有与地面不连通的方块');
  ok(r.floating.unsupported.count > 0, '挑檐/屋面会被记成"下方无支撑"（信息性，正常）');
  ok(r.validation.ok, 'palette 针对 1.20.6 全部合法');
  console.log('');
  console.log(formatReceipt(r));
} else {
  console.log(`(跳过真建筑验收：找不到 ${HALL})`);
}
try { rmSync(OUT, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响结论 */ }

console.log('');
console.log('OK selfcheck');



/* ── 新增：吊挂方向 / 对角搭桥 / 单面悬挂 / 自定义地面种子 ─────────────── */
{
  // 链被柱子从下方顶住（上方与四周全空）→ chainFromBelow 报警，但不判 detached
  const g = createGrid({ x: 9, y: 10, z: 3 });
  for (let y = 0; y < 5; y++) set(g, 1, y, 1, 'minecraft:stone_bricks');
  set(g, 1, 5, 1, 'minecraft:chain');
  const f = findFloating(g);
  eq(f.detached.count, 0, '连通性仍按 6 邻接：不判悬空');
  eq(f.chainFromBelow.count, 1, '被下方顶住的链要被方向性诊断抓到');
  const f2 = findFloating(g, { hangingSupport: false });
  eq(f2.chainFromBelow.count, 0, '关掉 hangingSupport 后不报警');
}

{
  // 梁正下方的链：上方接触，必须通过
  const g = createGrid({ x: 9, y: 10, z: 3 });
  for (let y = 0; y < 7; y++) set(g, 1, y, 1, 'minecraft:stone_bricks');
  set(g, 1, 7, 1, 'minecraft:stone_bricks');       // 梁
  set(g, 1, 6, 1, 'minecraft:chain');              // 链在梁正下方
  const f = findFloating(g);
  eq(f.detached.count, 0, '上方悬吊的链必须通过');
  eq(f.chainFromBelow.count, 0, '正常悬吊不报方向性异常');
}

{
  // 对角搭桥 vs 真孤儿
  const g = createGrid({ x: 9, y: 8, z: 9 });
  for (let x = 0; x < 9; x++) for (let z = 0; z < 9; z++) set(g, x, 0, z, 'minecraft:stone_bricks');
  set(g, 2, 1, 2, 'minecraft:stone_bricks');        // 立在地面上
  set(g, 3, 0, 3, 'minecraft:air');                 // 挖掉脚下那格
  set(g, 3, 1, 3, 'minecraft:gold_block');          // 只与 (2,1,2) 对角接触 → 对角搭桥
  set(g, 6, 4, 6, 'minecraft:gold_block');          // 空中真孤儿（离地 4 格，26 邻域摸不到）
  const f = findFloating(g);
  eq(f.detached.count, 2, '两格都不连通');
  eq(f.diagonalBridged.count, 1, '只有对角那格算搭桥');
}

{
  // groundSeeds：浮空平台
  const g = createGrid({ x: 9, y: 10, z: 9 });
  set(g, 4, 6, 4, 'minecraft:stone_bricks');
  eq(findFloating(g).detached.count, 1, '默认口径：悬空必须报出来');
  const f1 = findFloating(g, { groundSeeds: [{ x0: 4, y0: 6, z0: 4, x1: 4, y1: 6, z1: 4 }] });
  eq(f1.detached.count, 0, 'groundSeeds 声明后视为地面');
}

{
  // 单面悬挂：一根牙签顶一块
  const g = createGrid({ x: 9, y: 10, z: 9 });
  for (let x = 0; x < 9; x++) for (let z = 0; z < 9; z++) set(g, x, 0, z, 'minecraft:stone_bricks');
  set(g, 4, 1, 4, 'minecraft:stone_bricks');
  set(g, 4, 2, 4, 'minecraft:stone_bricks');        // 只有下邻，度=1
  ok(findFloating(g).thinLinks.count >= 1, '单面悬挂块要被统计出来');
}

{
  // 默认行为不变：老场景照旧
  const g = createGrid({ x: 5, y: 6, z: 5 });
  for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) set(g, x, 0, z, 'minecraft:stone');
  eq(findFloating(g).detached.count, 0, '接地场景仍然 OK');
}

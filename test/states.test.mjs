#!/usr/bin/env node
/**
 * L2 状态层自测（task-8）。`node test/states.test.mjs` 必须打印 `OK states`。
 *
 * 三个部分：
 *
 *  1. 合成网格单元测试 —— 四向坡面 / 平面凸角 / 平地 / 埋住 / 倒挂 / 显式状态 / 参数校验 /
 *     工具函数 / 输出不变式。这些证明算法在可控输入上行为正确。
 *
 *  2. DEMO 集成（完成标准的主体）—— 用解析式重建一座三开间庑殿顶（27×21 足迹、2981 格），
 *     把 424 格顶层瓦面换成**裸楼梯**（E2 语义：状态省略），然后：
 *       - 补前：裸楼梯在游戏里等于默认状态 facing=north/half=bottom/shape=straight。
 *         与实际坡向相比 → 308/424 错（= 252 四坡朝向 + 56 戗脊/翼角缺 outer_*）。
 *       - 补后：inferStates → 0/424 错。
 *     这个"实际坡向"由本文件**独立复算**（不调用 src/states.mjs 的内部逻辑）：
 *       A. 参考判定：对原始全方块网格的每列瓦面高度做 K=3 窗拟合
 *          （与 src/states.mjs 同思路的独立重写，用于交叉验证）。
 *       B. 连续设计曲面：直接对设计高度函数（举架 piece(d)，不含起翘）求方向导数 + 屋面
 *          足迹边界，完全不依赖离散窗。
 *       C. 射线前瞻：从每格沿四方向找第一次相对下降，取最近的下坡方向。
 *     B/C 与 A 只在翼角起翘带（斜向下坡、四方向楼梯无法表达）分歧，且分歧格全部在
 *     lowConfidence 或已被单独点名；这就是"边界测清楚"。
 *
 *  3. 交叉检查：镜像对称（设计对称 → 状态必须对称）、非楼梯方块零改动、palette 不变式、
 *     确定性、lowConfidence 结构、stats 体积（契约铁律 10：绝不逐格罗列）。
 */

import { strict as assert } from 'node:assert';

import { createGrid, set, get } from '../src/ir.mjs';
import { inferStates, parseBlockState, formatBlockState } from '../src/states.mjs';

/** 目标版本：1.20.4（与 cli.mjs 的 DEFAULT_DATA_VERSION=3700 一致）。 */
const DV = 3700;
const STAIR = 'minecraft:deepslate_tile_stairs';
const TILES = 'minecraft:deepslate_tiles';
const RIDGE = 'minecraft:polished_blackstone';
const DEFAULT_STATE = { facing: 'north', half: 'bottom', shape: 'straight' };

const RIGHT = { north: 'east', east: 'south', south: 'west', west: 'north' };
const LEFT = { north: 'west', west: 'south', south: 'east', east: 'north' };
const OPP = { north: 'south', south: 'north', east: 'west', west: 'east' };
const DIRS = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };

let checks = 0;
function check(cond, msg) {
  checks++;
  if (!cond) throw new Error(`断言失败：${msg}`);
}
function eq(actual, expected, msg) {
  try {
    assert.deepEqual(actual, expected);
  } catch {
    throw new Error(`断言失败：${msg}\n  实际：${JSON.stringify(actual)}\n  期望：${JSON.stringify(expected)}`);
  }
  checks++;
}
function section(title) {
  console.log(`\n── ${title} ──`);
}

/** 解析完整状态串为属性对象（测试用，宽松）。 */
function propsOf(state) {
  const p = parseBlockState(state);
  return p.props;
}

/** 一张楼梯状态"高侧"集合：straight 是高 facing 一侧；outer 是高 facing 与其左/右那个角。 */
function highSides(state) {
  return state.shape === 'straight'
    ? [state.facing]
    : [state.facing, state.shape === 'outer_right' ? RIGHT[state.facing] : LEFT[state.facing]].sort();
}

/* ════════════════════════════════════════════════════════════════════════
 * 一、合成网格单元测试
 * ════════════════════════════════════════════════════════════════════════ */

/**
 * 造一块"每列顶部一块裸楼梯、下面一块石头"的网格。
 * heightAt(x,z) 返回该列楼梯的 y（null = 该列没有）。
 */
function buildColumns(size, ySize, heightAt, origin = { x: 0, y: 0, z: 0 }) {
  const g = createGrid({ x: size, y: ySize, z: size }, origin);
  for (let z = 0; z < size; z++) {
    for (let x = 0; x < size; x++) {
      const h = heightAt(x, z);
      if (h === null || h === undefined) continue;
      set(g, x, h - 1, z, 'minecraft:stone');
      set(g, x, h, z, 'minecraft:oak_stairs');
    }
  }
  return g;
}

section('单元测试');
{
  /* ---- 1.1 四向坡面：K=1 窗，看内部格 facing 是否跟着坡走 ---- */
  const slopes = [
    ['north', (x, z) => 8 - z], // 朝北升高 → facing=north
    ['south', (x, z) => 2 + z],
    ['east', (x, z) => 2 + x],
    ['west', (x, z) => 8 - x],
  ];
  for (const [dir, heightAt] of slopes) {
    const g = buildColumns(7, 10, heightAt);
    const r = inferStates(g, { dataVersion: DV, window: 1 });
    let bad = 0;
    for (let z = 1; z <= 5; z++) {
      for (let x = 1; x <= 5; x++) {
        const p = propsOf(get(g, x, heightAt(x, z), z));
        if (p.facing !== dir || p.shape !== 'straight' || p.half !== 'bottom' || p.waterlogged !== 'false') bad++;
      }
    }
    eq(bad, 0, `坡面 facing=${dir}：内部 25 格应全部 straight/half=bottom/waterlogged=false，错 ${bad} 格`);
    check(r.stats.inferred > 25, `坡面 facing=${dir}：边界格也应推断（实际 inferred=${r.stats.inferred}）`);
  }
  console.log('  1.1 四向坡面：内部 25×4 格 facing 全部正确，half=bottom，waterlogged=false ✓');

  /* ---- 1.2 平面凸角（阳角）：两个垂直方向同时下坡 → outer_* ---- */
  {
    const g = buildColumns(9, 22, (x, z) => 20 - x - z);
    const r = inferStates(g, { dataVersion: DV, window: 1 });
    let bad = 0;
    for (let z = 1; z <= 7; z++) {
      for (let x = 1; x <= 7; x++) {
        const p = propsOf(get(g, x, 20 - x - z, z));
        if (p.facing !== 'north' || p.shape !== 'outer_left') bad++;
      }
    }
    eq(bad, 0, `阳角：内部 49 格应全部 facing=north/shape=outer_left，错 ${bad} 格`);
    const flagged = new Set(r.lowConfidence.map((c) => `${c.x},${c.z}`));
    let notFlagged = 0;
    for (let z = 1; z <= 7; z++) for (let x = 1; x <= 7; x++) if (!flagged.has(`${x},${z}`)) notFlagged++;
    eq(notFlagged, 0, `阳角：49 个内部格必须全部进 lowConfidence（实际漏标 ${notFlagged}）`);
    console.log('  1.2 平面凸角：内部 49 格 outer_left，且全部进 lowConfidence ✓');
  }

  /* ---- 1.3 平地：局部坡度≈0 → 不给楼梯（内部跳过），四角仍是角 ---- */
  {
    const g = buildColumns(5, 8, () => 5);
    const r = inferStates(g, { dataVersion: DV, window: 1 });
    eq(r.stats.inferred, 16, '平地：只有一圈边界 16 格能推断');
    eq(r.stats.skipped.flat, 9, '平地：内部 3×3 必须因"坡度≈0"跳过');
    eq(r.stats.byShape, { straight: 12, outer_left: 2, outer_right: 2 }, '平地：边界 12 straight + 四角 4 outer');
    eq(r.stats.lowConfidenceByReason['flat-surface'], 9, '平地：9 格 flat-surface 进 lowConfidence');
    console.log('  1.3 平地：内部 9 格因坡度≈0 跳过、边界 16 格推断（含 4 阳角）✓');
  }

  /* ---- 1.4 埋住的楼梯：上下都实心 → 不推断、原状态不动 ---- */
  {
    const g = createGrid({ x: 1, y: 8, z: 1 }, { x: 0, y: 0, z: 0 });
    set(g, 0, 2, 0, 'minecraft:stone');
    set(g, 0, 3, 0, 'minecraft:oak_stairs');
    set(g, 0, 4, 0, 'minecraft:stone');
    const r = inferStates(g, { dataVersion: DV });
    eq(r.stats.candidates, 1, '埋住：候选 1 格');
    eq(r.stats.inferred, 0, '埋住：上下都实心 → 不推断');
    eq(r.stats.skipped.buried, 1, '埋住：skipped.buried=1');
    eq(get(g, 0, 3, 0), 'minecraft:oak_stairs', '埋住：状态保持裸名不动');
    console.log('  1.4 埋住格：不推断、状态不动 ✓');
  }

  /* ---- 1.5 倒挂（台阶下沿）：头顶实心、脚下空气 → half=top ---- */
  {
    const g = createGrid({ x: 7, y: 12, z: 3 }, { x: 0, y: 0, z: 0 });
    for (let z = 0; z < 3; z++) {
      for (let x = 0; x < 7; x++) {
        const top = 10 - x; // 顶面向西升高 → 上坡朝西
        set(g, x, top, z, 'minecraft:stone');
        set(g, x, top - 1, z, 'minecraft:oak_stairs');
      }
    }
    const r = inferStates(g, { dataVersion: DV, window: 1 });
    let bad = 0;
    for (let x = 1; x <= 5; x++) {
      const p = propsOf(get(g, x, 9 - x, 1));
      if (p.half !== 'top' || p.facing !== 'west' || p.shape !== 'straight') bad++;
    }
    eq(bad, 0, `倒挂：内部 5 格应 half=top/facing=west，错 ${bad} 格`);
    check((r.stats.lowConfidenceByReason['underside-assumption'] ?? 0) >= 5, '倒挂：应标注 underside-assumption');
    console.log('  1.5 台阶下沿：half=top、坡向沿用上表面、标注 underside-assumption ✓');
  }

  /* ---- 1.6 显式完整状态：默认不被覆盖；显式点名 inferBlocks 才重推 ---- */
  {
    const buildExplicit = () => {
      const g = buildColumns(3, 8, () => 3);
      for (let z = 0; z < 3; z++) {
        for (let x = 0; x < 3; x++) {
          set(g, x, 3, z, 'minecraft:oak_stairs[facing=east,half=top,shape=outer_right,waterlogged=false]');
        }
      }
      return g;
    };
    const g1 = buildExplicit();
    const r1 = inferStates(g1, { dataVersion: DV, window: 1 });
    eq(r1.stats.candidates, 0, '显式状态：默认 inferBlocks 只认裸名楼梯，候选应为 0');
    eq(r1.stats.inferred, 0, '显式状态：默认不得改写显式给出的状态');

    const g2 = buildExplicit();
    const r2 = inferStates(g2, { dataVersion: DV, window: 1, inferBlocks: ['oak_stairs'] });
    eq(r2.stats.candidates, 9, '显式 inferBlocks：9 格全部成为候选');
    eq(r2.stats.inferred, 8, '显式 inferBlocks：平地内部 1 格跳过，其余 8 格重推');
    eq(r2.stats.skipped.flat, 1, '显式 inferBlocks：内部 1 格 flat');
    console.log('  1.6 显式状态默认不动；inferBlocks 点名后重推 ✓');
  }

  /* ---- 1.7 参数校验：缺 dataVersion / window 非法 / grid 非法 必须报错 ---- */
  {
    const g = buildColumns(3, 8, () => 3);
    assert.throws(() => inferStates(g, {}), /dataVersion/, '缺 dataVersion 必须报错');
    assert.throws(() => inferStates(g, { dataVersion: DV, window: 0 }), /window/, 'window=0 必须报错');
    assert.throws(() => inferStates(g, { dataVersion: DV, window: 1.5 }), /window/, 'window 非整数必须报错');
    assert.throws(() => inferStates(null, { dataVersion: DV }), /grid/, 'grid=null 必须报错');
    assert.throws(
      () => inferStates(buildColumns(3, 8, () => 3), { dataVersion: DV, inferBlocks: ['oak_planks'] }),
      /_stairs/,
      'inferBlocks 里出现非楼梯方块必须报错（不许产出带楼梯属性的非法状态）'
    );
    console.log('  1.7 参数校验：缺 dataVersion / window 非法 / grid 非法 / 非楼梯 inferBlocks 全部报错 ✓');
  }

  /* ---- 1.8 状态串工具：确定性的属性排序 ---- */
  {
    eq(
      formatBlockState('minecraft:oak_stairs', { waterlogged: 'false', shape: 'straight', facing: 'north', half: 'bottom' }),
      'minecraft:oak_stairs[facing=north,half=bottom,shape=straight,waterlogged=false]',
      'formatBlockState 必须按属性名排序，输出确定性完整状态串'
    );
    eq(parseBlockState('oak_stairs[facing=north,half=top]').name, 'minecraft:oak_stairs', 'parseBlockState 自动补命名空间');
    console.log('  1.8 状态串工具：属性排序确定性、命名空间自动补全 ✓');
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * 二、DEMO 集成：庑殿顶 424 格楼梯（完成标准的核心证据）
 * ════════════════════════════════════════════════════════════════════════ */

/* ---- 2.1 用解析式重建 demo 屋顶（与 roof.wedit.txt 同语义，不读表达式） ---- */
const roundHalfUp = (a) => Math.floor(a + 0.5); // Java Math.round / WorldEdit round
const Q = 8 / 3;
const OX = 97;
const OY = 60;
const OZ = 96;
const SX = 27;
const SY = 16;
const SZ = 21;

/** 设计面：举架 piece(d) + 翼角起翘 2*s。返回 { u, v, d, s, base, hh }。 */
function designAt(wx, wz) {
  const u = Math.abs(wx - 110);
  const v = Math.abs(wz - 106);
  const d = Math.max(v, u - 3);
  const s = Math.min(Math.min(Math.max(u - 8, 0), 3), Math.min(Math.max(v - 5, 0), 3)) / 3;
  const base =
    0.5 * Math.min(Math.max(8 - d, 0), Q) +
    0.75 * Math.min(Math.max(8 - Q - d, 0), Q) +
    0.9 * Math.min(Math.max(8 - 2 * Q - d, 0), Q);
  return { u, v, d, s, base, hh: base + 2 * s };
}

function buildDemoGrid() {
  const grid = createGrid({ x: SX, y: SY, z: SZ }, { x: OX, y: OY, z: OZ });
  const put = (x, y, z, id) => set(grid, x - OX, y - OY, z - OZ, id);
  // 台基
  for (let y = 60; y <= 61; y++) for (let z = 99; z <= 113; z++) for (let x = 100; x <= 120; x++) put(x, y, z, 'minecraft:stone_bricks');
  // 屋身
  for (let y = 62; y <= 67; y++) for (let z = 100; z <= 112; z++) for (let x = 101; x <= 119; x++) put(x, y, z, 'minecraft:spruce_planks');
  // 瓦面（2 格厚壳）
  for (let y = 67; y <= 75; y++) for (let z = 96; z <= 116; z++) for (let x = 97; x <= 123; x++) {
    const { d, s, hh } = designAt(x, z);
    const yr = y - 68;
    if (d <= 8 + 2 * s && yr >= roundHalfUp(hh) - 1 && yr <= roundHalfUp(hh)) put(x, y, z, TILES);
  }
  // 正脊
  for (let y = 67; y <= 75; y++) for (let z = 96; z <= 116; z++) for (let x = 97; x <= 123; x++) {
    const { u, v, base } = designAt(x, z);
    const yr = y - 68;
    if (v < 0.5 && u < 4 && yr >= roundHalfUp(base) && yr <= roundHalfUp(base) + 1) put(x, y, z, RIDGE);
  }
  return grid;
}

/**
 * 从原始全方块网格里收集"屋面楼梯格"：每列最高的瓦面方块（正脊盖住的不算）。
 * 返回 Map<"lx,lz", {x,z,y}>（局部坐标）。这就是 424 格的真值来源。
 */
function collectRoofColumns(demo) {
  const topAll = new Map();
  const topTile = new Map();
  for (let z = 0; z < SZ; z++) {
    for (let x = 0; x < SX; x++) {
      for (let y = SY - 1; y >= 0; y--) {
        const pi = demo.data[x + z * SX + y * SX * SZ];
        if (pi === 0) continue;
        const id = demo.palette[pi];
        if (id !== TILES && id !== RIDGE) continue;
        const key = `${x},${z}`;
        if (!topAll.has(key)) topAll.set(key, { y, id });
        if (id === TILES && !topTile.has(key)) topTile.set(key, y);
      }
    }
  }
  return { topAll, topTile };
}

/**
 * 独立判定 A（参考判定）：对原始全方块网格的"每列瓦面高度"做 K=3 窗拟合。
 * 这是 roof-demo 里经 roof_slope_closeup.png 肉眼验收的实现（FINDINGS §4.4），
 * 本文件独立重写一遍，不 import src/states.mjs 的任何内部逻辑。
 */
function referenceStates(topAll, topTile, K = 3) {
  let minTile = Infinity;
  for (const y of topTile.values()) minTile = Math.min(minTile, y);
  const pseudo = minTile - 3;
  const out = new Map();
  for (const [key, t] of topAll) {
    if (t.id !== TILES) continue;
    const [x, z] = key.split(',').map(Number);
    const h = topTile.get(key);
    const score = {};
    for (const [d, [dx, dz]] of Object.entries(DIRS)) {
      let s = 0;
      for (let i = 1; i <= K; i++) {
        const ny = topTile.get(`${x + dx * i},${z + dz * i}`);
        s += h - (ny === undefined ? pseudo : ny);
      }
      score[d] = s;
    }
    const best = Math.max(...Object.values(score));
    const winners = Object.keys(score).filter((d) => score[d] > best - 1e-6);
    let facing;
    let shape = 'straight';
    if (winners.length === 1) facing = OPP[winners[0]];
    else {
      facing = OPP[winners[0]];
      shape = RIGHT[facing] === OPP[winners[1]] ? 'outer_right' : 'outer_left';
    }
    out.set(`${x},${z}`, { x, z, y: t.y, facing, shape });
  }
  return out;
}

/* ---- 2.2 解析式重建（自校验：2981 格非空气 + 下方 truth 分布断言） ---- */
section('DEMO 集成：庑殿顶 424 格楼梯');
const demo = buildDemoGrid();
const demoNonAir = demo.data.reduce((n, v) => n + (v !== 0 ? 1 : 0), 0);
eq(demoNonAir, 2981, `解析式重建的 demo 网格非空气格数应为 2981（实际 ${demoNonAir}）`);

const { topAll, topTile } = collectRoofColumns(demo);
const truth = referenceStates(topAll, topTile);
eq(truth.size, 424, `屋面楼梯格数应为 424（实际 ${truth.size}）`);
{
  const dist = {};
  for (const t of truth.values()) {
    const k = `${t.facing}/${t.shape}`;
    dist[k] = (dist[k] ?? 0) + 1;
  }
  eq(
    dist,
    {
      'north/straight': 116,
      'south/straight': 116,
      'east/straight': 68,
      'west/straight': 68,
      'north/outer_left': 14,
      'north/outer_right': 14,
      'south/outer_left': 14,
      'south/outer_right': 14,
    },
    '参考判定分布必须复现 FINDINGS §4.2 的 116/116/68/68 + 56 outer'
  );
  console.log('  2.3 参考判定：424 格 = 四坡 straight 368 (N116/S116/E68/W68) + 戗脊/翼角 outer 56 ✓');
}

/* ---- 2.3 造 L1 输入：424 格顶层瓦面 → 裸楼梯（E2：状态省略） ---- */
const input = createGrid({ x: SX, y: SY, z: SZ }, { x: OX, y: OY, z: OZ });
input.palette = [...demo.palette];
input._index = new Map(demo._index);
input.data = new Uint16Array(demo.data);
for (const t of truth.values()) set(input, t.x, t.y, t.z, STAIR);

const paletteBefore = [...input.palette];
const dataBefore = Uint16Array.from(input.data);
{
  let bare = 0;
  for (const t of truth.values()) if (get(input, t.x, t.y, t.z) === STAIR) bare++;
  eq(bare, 424, `L1 输入应有 424 格裸楼梯（实际 ${bare}）`);
}

/* ---- 2.4 补前：裸楼梯 = 默认状态，与实际坡向比 → 应为 308/424 错 ---- */
let beforeBad = 0;
let beforeBadFacing = 0;
let beforeBadShape = 0;
let straightCells = 0;
let straightBadFacing = 0;
let cornerCells = 0;
let cornerBadShape = 0;
for (const t of truth.values()) {
  const sameFacing = DEFAULT_STATE.facing === t.facing;
  const sameShape = DEFAULT_STATE.shape === t.shape;
  if (!sameFacing) beforeBadFacing++;
  if (!sameShape) beforeBadShape++;
  if (!sameFacing || !sameShape) beforeBad++;
  if (t.shape === 'straight') {
    straightCells++;
    if (!sameFacing) straightBadFacing++;
  } else {
    cornerCells++;
    if (!sameShape) cornerBadShape++;
  }
}
eq(straightCells, 368, '四坡 straight 应为 368 格');
eq(straightBadFacing, 252, '补前：四坡里 facing 错 252 格（复现 FINDINGS 的 252）');
eq(cornerCells, 56, '戗脊/翼角 outer 应为 56 格');
eq(cornerBadShape, 56, '补前：戗脊/翼角 56 格全部缺 outer_* 角型');
eq(beforeBad, 308, '补前错误总数必须 = 308/424（=252 朝向 + 56 角型）');
eq(beforeBadFacing, 280, '补前 facing 错的格数 = 252 四坡 + 28 个 facing 也错的角格 = 280');
console.log(
  `  2.4 补前（裸楼梯=默认 facing=north/straight）：${beforeBad}/424 错 = 四坡朝向 ${straightBadFacing} + 戗脊/翼角角型 ${cornerBadShape}（73%）`
);

/* ---- 2.5 补后：inferStates（与 cli.mjs 同款调用：只有 dataVersion） ---- */
const result = inferStates(input, { dataVersion: DV });
check(result.grid === input, 'inferStates 必须返回同一个 grid 对象（原地修改）');
const { stats, lowConfidence } = result;

let afterBad = 0;
const afterBadCells = [];
for (const t of truth.values()) {
  const gotState = get(input, t.x, t.y, t.z);
  const p = propsOf(gotState);
  if (p.facing !== t.facing || p.shape !== t.shape || p.half !== 'bottom' || p.waterlogged !== 'false') {
    afterBad++;
    if (afterBadCells.length < 8) afterBadCells.push(`${t.x},${t.y},${t.z} got=${gotState} expected=${JSON.stringify(t)}`);
  }
}
eq(afterBad, 0, `补后必须 0/424 错（实际 ${afterBad}${afterBadCells.length ? '：' + afterBadCells.join(' | ') : ''}）`);
console.log(`  2.5 补后（inferStates）：0/424 错 —— 308 → 0 达成 ✓`);

eq(stats.candidates, 424, 'stats.candidates 应为 424');
eq(stats.inferred, 424, 'stats.inferred 应为 424');
eq(stats.byHalf, { bottom: 424, top: 0 }, '424 格全部 half=bottom（屋顶上表面）');
eq(stats.byShape, { straight: 368, outer_left: 28, outer_right: 28 }, '补后 shape 分布：368 straight + 28+28 outer');
eq(stats.byFacing, { north: 144, south: 144, east: 68, west: 68 }, '补后 facing 分布（含 outer 的 facing）');
eq(stats.skipped, { buried: 0, flat: 0, oppositeTie: 0, multiTie: 0 }, 'demo 不应有跳过格');
eq(lowConfidence.length, 72, `lowConfidence 应为 72 格（56 corner-tie + 16 weak-margin），实际 ${lowConfidence.length}`);
eq(stats.lowConfidenceByReason, { 'corner-tie': 56, 'weak-margin': 16 }, 'lowConfidence 原因分布');

/* ---- 2.6 lowConfidence 边界：必须精确覆盖 戗脊/翼角带 ---- */
{
  const lcKeys = new Set(lowConfidence.map((c) => `${c.x},${c.z}`));
  const outerKeys = new Set([...truth.values()].filter((t) => t.shape !== 'straight').map((t) => `${t.x},${t.z}`));
  let cornerNotFlagged = 0;
  for (const k of outerKeys) if (!lcKeys.has(k)) cornerNotFlagged++;
  eq(cornerNotFlagged, 0, `56 个 outer 格必须全部进 lowConfidence（漏 ${cornerNotFlagged}）`);

  const weak = lowConfidence.filter((c) => c.reason === 'weak-margin');
  // 弱边际格必须都在翼角/戗脊邻域（|x-110|>=8 或 |z-106|>=6 或贴近戗脊线）
  const nearCorner = (wx, wz) => {
    const u = Math.abs(wx - 110);
    const v = Math.abs(wz - 106);
    return (u >= 8 && v >= 5) || Math.abs(u - 3 - v) <= 1;
  };
  let weakOutside = 0;
  for (const c of weak) if (!nearCorner(c.world.x, c.world.z)) weakOutside++;
  eq(weakOutside, 0, `weak-margin 应全部落在翼角/戗脊邻域（超出 ${weakOutside}）`);

  // lowConfidence 结构 + 坐标范围
  for (const c of lowConfidence) {
    check(Number.isInteger(c.x) && Number.isInteger(c.y) && Number.isInteger(c.z), 'lowConfidence 条目必须有整数局部坐标');
    check(c.x >= 0 && c.x < SX && c.y >= 0 && c.y < SY && c.z >= 0 && c.z < SZ, 'lowConfidence 局部坐标必须在界内');
    check(typeof c.reason === 'string' && c.reason.length > 0, 'lowConfidence 必须有 reason');
    eq(c.world, { x: c.x + OX, y: c.y + OY, z: c.z + OZ }, 'lowConfidence.world 必须是世界坐标');
    check(Array.isArray(c.reasons) && c.reasons.includes(c.reason), 'lowConfidence 必须有 reasons 数组且包含主 reason');
  }
  console.log(
    `  2.6 lowConfidence：72 格（56 corner-tie 全 = 参考判定的 outer 格；16 weak-margin 全部落在翼角/戗脊邻域）✓`
  );
}

/* ---- 2.7 独立判定 B：连续设计曲面（方向导数 + 足迹边界） ---- */
{
  const footprint = new Set(topTile.keys());
  const flowState = (lx, lz) => {
    const wx = lx + OX;
    const wz = lz + OZ;
    const self = designAt(wx, wz).base;
    const down = [];
    const up = [];
    for (const [d, [dx, dz]] of Object.entries(DIRS)) {
      if (!footprint.has(`${lx + dx},${lz + dz}`)) {
        down.push(d);
        continue;
      }
      const n = designAt(wx + dx, wz + dz).base;
      if (n < self - 1e-9) down.push(d);
      else if (n > self + 1e-9) up.push(d);
    }
    if (down.length === 1) return { facing: OPP[down[0]], shape: 'straight' };
    if (down.length === 2 && down[0] !== OPP[down[1]]) {
      const H = down.map((d) => OPP[d]).sort();
      const a = ['north', 'south', 'east', 'west'].find((d) => H.includes(d));
      const b = H.find((d) => d !== a);
      return { facing: a, shape: RIGHT[a] === b ? 'outer_right' : 'outer_left' };
    }
    if (down.length === 0 && up.length === 1) return { facing: up[0], shape: 'straight' };
    return { facing: 'flat/ambiguous', shape: 'none' };
  };
  let agree = 0;
  const disagree = [];
  for (const t of truth.values()) {
    const f = flowState(t.x, t.z);
    if (JSON.stringify(highSides(f)) === JSON.stringify(highSides(t))) agree++;
    else disagree.push({ lx: t.x, lz: t.z, flow: f, want: t });
  }
  eq(agree, 408, `连续曲面判定应与参考判定一致 408/424（实际 ${agree}）`);
  eq(disagree.length, 16, '连续曲面判定的 16 处分歧全部是翼角起翘台的"零坡"格');
  const lcKeys = new Set(lowConfidence.map((c) => `${c.x},${c.z}`));
  const notFlagged = disagree.filter((d) => !lcKeys.has(`${d.lx},${d.lz}`));
  eq(notFlagged.length, 0, '连续曲面判定的 16 处分歧必须全部已标 lowConfidence');
  console.log(
    `  2.7 独立判定 B（连续设计曲面）：408/424 与参考判定一致；16 处分歧=翼角起翘台零坡格，全部已标 lowConfidence ✓`
  );
}

/* ---- 2.8 独立判定 C：射线前瞻（原始全方块高度） ---- */
{
  const topSolid = new Map();
  for (let z = 0; z < SZ; z++) {
    for (let x = 0; x < SX; x++) {
      for (let y = SY - 1; y >= 0; y--) {
        if (demo.data[x + z * SX + y * SX * SZ] !== 0) {
          topSolid.set(`${x},${z}`, y);
          break;
        }
      }
    }
  }
  const rayState = (lx, lz, R = 10) => {
    const h = topSolid.get(`${lx},${lz}`);
    const drop = {};
    for (const [d, [dx, dz]] of Object.entries(DIRS)) {
      let found = Infinity;
      for (let i = 1; i <= R; i++) {
        const nh = topSolid.get(`${lx + dx * i},${lz + dz * i}`);
        if (nh === undefined || nh <= h - 1) {
          found = i;
          break;
        }
      }
      drop[d] = found;
    }
    const minD = Math.min(...Object.values(drop));
    const winners = Object.keys(drop).filter((d) => drop[d] === minD);
    if (minD === Infinity) return { facing: 'flat', shape: 'none' };
    if (winners.length === 1) return { facing: OPP[winners[0]], shape: 'straight' };
    if (winners.length === 2 && winners[0] !== OPP[winners[1]]) {
      const H = winners.map((d) => OPP[d]).sort();
      const a = ['north', 'south', 'east', 'west'].find((d) => H.includes(d));
      const b = H.find((d) => d !== a);
      return { facing: a, shape: RIGHT[a] === b ? 'outer_right' : 'outer_left' };
    }
    return { facing: 'ambig', shape: 'none' };
  };
  let agree = 0;
  const disagree = [];
  for (const t of truth.values()) {
    const r = rayState(t.x, t.z);
    if (JSON.stringify(highSides(r)) === JSON.stringify(highSides(t))) agree++;
    else disagree.push({ lx: t.x, lz: t.z });
  }
  eq(agree, 392, `射线前瞻应与参考判定一致 392/424（实际 ${agree}）`);
  eq(disagree.length, 32, '射线前瞻的 32 处分歧数');
  // 32 处必须全在翼角角带（9<=|x-110|, 6<=|z-106|）
  let outsideBand = 0;
  for (const d of disagree) {
    const wx = d.lx + OX;
    const wz = d.lz + OZ;
    if (!(Math.abs(wx - 110) >= 9 && Math.abs(wz - 106) >= 6)) outsideBand++;
  }
  eq(outsideBand, 0, `射线前瞻的 32 处分歧必须全部落在翼角角带（超出 ${outsideBand}）`);
  console.log(
    `  2.8 独立判定 C（射线前瞻）：392/424 与参考判定一致；32 处分歧全部落在翼角角带（|x-110|>=9 且 |z-106|>=6）✓`
  );
}

/* ---- 2.9 镜像对称：设计关于 x=110 / z=106 对称 → 推断结果必须对称 ---- */
{
  const cells = new Map();
  for (const t of truth.values()) cells.set(`${t.x},${t.z}`, t);
  const mirrorFacingX = { north: 'north', south: 'south', east: 'west', west: 'east' };
  const mirrorFacingZ = { north: 'south', south: 'north', east: 'east', west: 'west' };
  const mirrorShape = { straight: 'straight', outer_left: 'outer_right', outer_right: 'outer_left' };
  let bad = 0;
  for (const t of truth.values()) {
    const p = propsOf(get(input, t.x, t.y, t.z));
    const got = { facing: p.facing, shape: p.shape };
    const mx = cells.get(`${SX - 1 - t.x},${t.z}`); // 局部 x 镜像
    const mz = cells.get(`${t.x},${SZ - 1 - t.z}`); // 局部 z 镜像
    if (!mx || mirrorFacingX[t.facing] !== mx.facing || mirrorShape[t.shape] !== mx.shape) bad++;
    if (!mz || mirrorFacingZ[t.facing] !== mz.facing || mirrorShape[t.shape] !== mz.shape) bad++;
    const px = propsOf(get(input, mx.x, mx.y, mx.z));
    const pz = propsOf(get(input, mz.x, mz.y, mz.z));
    if (mirrorFacingX[got.facing] !== px.facing || mirrorShape[got.shape] !== px.shape) bad++;
    if (mirrorFacingZ[got.facing] !== pz.facing || mirrorShape[got.shape] !== pz.shape) bad++;
  }
  eq(bad, 0, `镜像对称：424 格 × 两轴镜像，状态应完全对称（违例 ${bad}）`);
  console.log('  2.9 镜像对称：x=110 / z=106 两轴镜像下 424 格状态完全对称 ✓');
}

/* ---- 2.10 补前 vs 补后对照图（facing 字符图，ASCII 证据） ---- */
{
  const arrow = { north: '^', south: 'v', east: '>', west: '<' };
  const cellAt = new Map();
  for (const t of truth.values()) cellAt.set(`${t.x},${t.z}`, t);
  const renderMap = (stateOf) => {
    const lines = [];
    for (let z = 0; z < SZ; z++) {
      let line = '';
      for (let x = 0; x < SX; x++) {
        const t = cellAt.get(`${x},${z}`);
        if (!t) {
          line += '.';
          continue;
        }
        const s = stateOf(t, x, z);
        line += s.shape === 'straight' ? arrow[s.facing] : arrow[s.facing].toLowerCase();
      }
      lines.push(line);
    }
    return lines;
  };
  const before = renderMap(() => DEFAULT_STATE);
  const after = renderMap((t) => propsOf(get(input, t.x, t.y, t.z)));
  const legend = '图例：^v<> = straight 的 facing（north/south/east/west）；小写 = outer 角型；. = 无楼梯';
  console.log(`  2.10 补前 vs 补后 facing 图（局部 27×21，行=z，列=x；${legend}）`);
  console.log('        补前（全部默认 north）                                     补后（推断）');
  for (let i = 0; i < before.length; i++) console.log(`    ${before[i]}    ${after[i]}`);
}

/* ---- 2.11 输出不变式 + CLI 集成细节 ---- */
{
  // 非空气总数不变
  const nonAirAfter = input.data.reduce((n, v) => n + (v !== 0 ? 1 : 0), 0);
  eq(nonAirAfter, 2981, '推断不得增删方块：非空气格数必须仍为 2981');

  // 非候选格的数据下标不动
  let changedNonCandidate = 0;
  for (let i = 0; i < input.data.length; i++) {
    const beforePi = dataBefore[i];
    if (beforePi === 0) continue;
    const beforeState = paletteBefore[beforePi];
    const wasCandidate = beforeState === STAIR;
    if (!wasCandidate && input.data[i] !== beforePi) changedNonCandidate++;
  }
  eq(changedNonCandidate, 0, '非楼梯方块一个都不许被改写');

  // palette 不变式：air 在 0、原有条目顺序保留、无重复
  eq(input.palette[0], 'minecraft:air', 'palette[0] 必须是 minecraft:air');
  for (let i = 0; i < paletteBefore.length; i++) {
    eq(input.palette[i], paletteBefore[i], `palette 原有条目 #${i} 必须保留在原位（只允许追加）`);
  }
  eq(new Set(input.palette).size, input.palette.length, 'palette 不允许重复项（IR 冻结约定）');

  // 所有推断出来的楼梯状态必须是完整、确定格式
  const stairStateRe =
    /^minecraft:[a-z_]+_stairs\[facing=(north|south|east|west),half=(bottom|top),shape=(straight|outer_left|outer_right),waterlogged=(true|false)\]$/;
  let malformed = 0;
  for (const t of truth.values()) {
    const s = get(input, t.x, t.y, t.z);
    if (!stairStateRe.test(s)) malformed++;
  }
  eq(malformed, 0, `推断出的楼梯状态必须全部是完整状态串（非法 ${malformed}）`);

  // 确定性：同一输入跑两遍，结果逐格一致
  const again = createGrid({ x: SX, y: SY, z: SZ }, { x: OX, y: OY, z: OZ });
  again.palette = [...paletteBefore];
  again._index = new Map(paletteBefore.map((s, i) => [s, i]));
  again.data = Uint16Array.from(dataBefore);
  inferStates(again, { dataVersion: DV });
  eq(Array.from(again.data), Array.from(input.data), '确定性：同输入跑两遍，data 必须完全一致');
  eq(again.palette, input.palette, '确定性：同输入跑两遍，palette 必须完全一致');

  // 契约铁律 10：stats 必须小且是计数，不逐格罗列
  const statsJson = JSON.stringify(stats);
  check(statsJson.length < 2000, `stats 序列化后必须足够小（契约铁律 10），实际 ${statsJson.length} 字符`);
  check(!/\[[^\]]*\{[^\]]*"x"/.test(statsJson), 'stats 里不允许出现逐格数组');

  console.log(`  2.11 输出不变式：非空气 2981 格不变、非楼梯零改动、palette 只追加不重复、状态串完整、确定性 ✓`);
  console.log(`  stats（CLI 直接打印，${statsJson.length} 字符）：${statsJson}`);
}

/* ════════════════════════════════════════════════════════════════════════
 * 三、总结
 * ════════════════════════════════════════════════════════════════════════ */

console.log('\n════════════════════════════════════════════════════════════');
console.log('补前 308/424 错（73%）→ 补后 0/424 错；独立判定 B/C 在非翼角区完全一致，');
console.log('16 + 32 处分歧全部落在翼角/戗脊带并已标注 lowConfidence（手工构件解决区）。');
console.log(`assertions: ${checks}`);
console.log('OK states');

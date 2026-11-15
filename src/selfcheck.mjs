/**
 * src/selfcheck.mjs —— 一次调用出全部自检产物（客观检查 + 多视角出图 + ASCII）
 * owner: view-smith（task-12）
 *
 * 这是整条链的**闸门**：同类项目 的 validate_code 只回 {valid, blockCount, error}，
 * 模型知道自己写的脚本跑没跑通，**不知道盖出来长什么样**。看建筑的是人。
 * 所以这里除了"合不合法"，还要把**看得见的东西**交出去：四张等距图 + ASCII 侧影 + 平面图。
 *
 * ---------------------------------------------------------------------------
 * 客观（有 error 就是没通过）
 *   - palette 里每个方块状态都在目标版本的 minecraft-data 表里（非法项给坐标簇）
 *   - 全空检测
 *   - 尺寸 / 非空气格数 / palette / 材料统计
 *   - 悬空检测（三种口径，见下）
 *
 * 视觉
 *   - 四视角等距 PNG：main（东南上）/ north / east / top（俯视平面）
 *   - ASCII 侧影 + ASCII 平面图（给看不了图的调用方兜底）
 *   - 每张图标题栏烧进尺寸 / 格数 / 悬空数
 *
 * 回执纪律（契约铁律 10）：只给统计 + 异常簇 + 图路径，**绝不逐格罗列**。
 *
 * 悬空检测的三种口径（别混）：
 *   unsupported  该格下方直接是空气。屋檐/挑檐/悬挑**必然**命中，所以只是信息，
 *                不是错误——它的价值在于"哪一片没有支撑"能一眼看出来。
 *   stairs       楼梯且下方是空气。这就是 L2 的 floating-stair 口径：
 *                roof-demo 实测整片悬空楼梯壳 168 格全中，加承重层后归零。
 *   detached     与地面（y=0 层）**完全不连通**的方块。这是真错误：整块飘在空中。
 * ---------------------------------------------------------------------------
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pkg from 'canvas';
const { createCanvas, Image } = pkg;

import { idx, AIR } from './ir.mjs';
import { renderPng, renderAscii, resolveView, VIEW_NAMES } from './render.mjs';
import { validateGrid } from './validate.mjs';

// 中式厅堂坐北朝南：门/隔扇/匾额/踏跺全在南面，**正立面（south）必须在默认集合里**。
// 实测反馈第 1 条：老默认 main/north/east/top 里，正立面一次都没被正对着渲过。
// 四个正交立面近乎免费（每格只画一次），所以默认给全：3/4 等距 + 四面立面 + 平面。
const DEFAULT_VIEWS = ['main', 'south', 'east', 'north', 'west', 'top'];
const MAX_CLUSTERS = 6;          // 每类异常最多报这么多簇（再多就折叠）
const MAX_MATERIALS = 8;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const isStairs = (state) => /_stairs(\[|$)/.test(state);

/* ============================ 悬空检测 ============================ */

/**
 * 把一堆格子按 6 邻接聚成簇，返回 [{count, bounds, boundsWorld}]（按格数降序）。
 * **同时给两套坐标**：局部（= grid 数组下标）和世界（= 局部 + origin）。
 * 实测反馈第 2 条：回执里 origin 是世界坐标、簇却是局部坐标，调用方得自己加一遍才能定位，
 * 白跑了一整轮。这种事低成本高收益，不该让人猜。
 */
function clusterize(cells, origin = { x: 0, y: 0, z: 0 }) {
  const key = (x, y, z) => `${x},${y},${z}`;
  const set = new Set(cells.map((c) => key(c.x, c.y, c.z)));
  const seen = new Set();
  const clusters = [];
  const N6 = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  for (const start of cells) {
    const k0 = key(start.x, start.y, start.z);
    if (seen.has(k0)) continue;
    seen.add(k0);
    const stack = [start];
    let count = 0;
    let bx0 = Infinity, by0 = Infinity, bz0 = Infinity, bx1 = -Infinity, by1 = -Infinity, bz1 = -Infinity;
    while (stack.length) {
      const c = stack.pop();
      count++;
      if (c.x < bx0) bx0 = c.x; if (c.x > bx1) bx1 = c.x;
      if (c.y < by0) by0 = c.y; if (c.y > by1) by1 = c.y;
      if (c.z < bz0) bz0 = c.z; if (c.z > bz1) bz1 = c.z;
      for (const [dx, dy, dz] of N6) {
        const nk = key(c.x + dx, c.y + dy, c.z + dz);
        if (!set.has(nk) || seen.has(nk)) continue;
        seen.add(nk);
        stack.push({ x: c.x + dx, y: c.y + dy, z: c.z + dz });
      }
    }
    const bounds = { x0: bx0, y0: by0, z0: bz0, x1: bx1, y1: by1, z1: bz1 };
    clusters.push({
      count,
      bounds,
      boundsWorld: {
        x0: bx0 + origin.x, y0: by0 + origin.y, z0: bz0 + origin.z,
        x1: bx1 + origin.x, y1: by1 + origin.y, z1: bz1 + origin.z,
      },
    });
  }
  clusters.sort((a, b) => b.count - a.count);
  return clusters;
}

/**
 * 悬空检测。三口径见文件头。
 * @returns {{unsupported:object, stairs:object, detached:object, grounded:number}}
 */
export function findFloating(grid, opts = {}) {
  const { x: W, y: H, z: L } = grid.size;
  const n = W * H * L;
  const N6 = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const solid = new Uint8Array(n);
  for (let i = 0; i < n; i++) solid[i] = grid.data[i] !== 0 ? 1 : 0;
  const at = (x, y, z) => (x < 0 || y < 0 || z < 0 || x >= W || y >= H || z >= L ? 0 : solid[idx(grid, x, y, z)]);

  // detached：从"地面种子"做 6 邻接洪泛，没被淹到的实心格就是"跟地面不连通"。
  //   opts.groundSeeds：自定义种子矩形 [{x0,y0,z0,x1,y1,z1}]（局部坐标）。给了就不再默认取 y=0 层，
  //     浮空岛/飞廊这类"本来就该悬空"的作品用它声明"这些块算地面"。
  //   opts.hangingSupport（默认 true）：chain 类吊挂块只认**上方**支撑——一根从梁垂下的链通过，
  //     一根被柱子从底下顶住的链不通。只对 chain 生效：灯笼芯/流苏这类装饰块仍按 6 邻接算，
  //     否则全城每个灯笼内芯都会被判悬空（它们本来就嵌在灯body里，不承担吊挂语义）。
  const reach = new Uint8Array(n);
  const stack = [];
  const isChain = (i) => /(^|:)chain(\[|$)/.test(grid.palette[grid.data[i]] ?? '');
  const useHang = opts.hangingSupport !== false;
  const seeds = Array.isArray(opts.groundSeeds) && opts.groundSeeds.length ? opts.groundSeeds : null;
  // 底层默认始终算地面（与历史行为一致）；额外种子是并集。要"底层也不算地面"传 bottomSeed:false。
  if (opts.bottomSeed !== false) {
    for (let z = 0; z < L; z++) {
      for (let x = 0; x < W; x++) {
        const i = idx(grid, x, 0, z);
        if (solid[i]) { reach[i] = 1; stack.push([x, 0, z]); }
      }
    }
  }
  if (seeds) {
    for (const r of seeds) {
      const sx0 = Math.max(0, r.x0 | 0), sy0 = Math.max(0, r.y0 | 0), sz0 = Math.max(0, r.z0 | 0);
      const sx1 = Math.min(W - 1, r.x1 | 0), sy1 = Math.min(H - 1, r.y1 | 0), sz1 = Math.min(L - 1, r.z1 | 0);
      for (let y = sy0; y <= sy1; y++) for (let z = sz0; z <= sz1; z++) for (let x = sx0; x <= sx1; x++) {
        const i = idx(grid, x, y, z);
        if (solid[i] && !reach[i]) { reach[i] = 1; stack.push([x, y, z]); }
      }
    }
  }
  // 6 邻接走一步是否允许（hangingSupport 时 chain 的方向约束）
  // 洪泛保持纯 6 邻接（detached 语义与历史一致、零误伤）。
  // 方向性支撑另做局部诊断 chainFromBelow（见下）：把方向规则塞进洪泛的代价实测过——
  // 绳头横向拴在灯杆上会被整串判死，而"链只靠下面的柱子顶着"根本不需要全局判据。
  while (stack.length) {
    const [x, y, z] = stack.pop();
    for (const [dx, dy, dz] of N6) {
      const nx = x + dx, ny = y + dy, nz = z + dz;
      if (nx < 0 || ny < 0 || nz < 0 || nx >= W || ny >= H || nz >= L) continue;
      const ni = idx(grid, nx, ny, nz);
      if (solid[ni] && !reach[ni]) { reach[ni] = 1; stack.push([nx, ny, nz]); }
    }
  }

  const unsupported = [];
  const legalUnsupported = [];
  const legalSet = opts.legalOverhangs ?? new Set();
  const ox = grid.origin?.x ?? 0, oy = grid.origin?.y ?? 0, oz = grid.origin?.z ?? 0;
  const stairs = [], stairsRim = [], stairsInterior = [];
  for (let y = 1; y < H; y++) {          // y=0 是 schematic 最低层，底下算"世界"，按惯例有支撑
    for (let z = 0; z < L; z++) {
      for (let x = 0; x < W; x++) {
        if (!solid[idx(grid, x, y, z)]) continue;
        if (at(x, y - 1, z)) continue;
        const cell = { x, y, z };
        unsupported.push(cell);
        if (legalSet.has(`${x + ox},${y + oy},${z + oz}`)) legalUnsupported.push(cell);
        if (!isStairs(grid.palette[grid.data[idx(grid, x, y, z)]])) continue;
        stairs.push(cell);
        // 判据**只看同级四邻**，纯局部，所以同样的结构永远得到同样的分类：
        //   有一面同级是空的 → 在结构外沿（挑檐/出檐，建筑上正常）
        //   四面同级都有方块 → 在屋面内部却下方无支撑 = 缺承重层，这才该报警
        // 早期版本用"内侧邻格下方有没有支撑"判，一圈挑檐的四个角会被误判，
        // 而且进深一变同一个檐口就可能翻转——调用方没法预测的规则，比不报还坏。
        let rim = false;
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx, nz = z + dz;
          if (nx < 0 || nz < 0 || nx >= W || nz >= L || !solid[idx(grid, nx, y, nz)]) { rim = true; break; }
        }
        (rim ? stairsRim : stairsInterior).push(cell);
      }
    }
  }

  const detached = [];
  let grounded = 0;
  for (let y = 0; y < H; y++) {
    for (let z = 0; z < L; z++) {
      for (let x = 0; x < W; x++) {
        const i = idx(grid, x, y, z);
        if (!solid[i]) continue;
        if (reach[i]) grounded++;
        else detached.push({ x, y, z });
      }
    }
  }
  // 对角搭桥：detached 块在 26 邻域里有没有"接地的邻居"。有 → 补一格就能连上（对角缝合线），
  // 没有 → 整块真孤儿（坐标写错/漏了支撑）。两类修法完全不同，回执里必须分开报。
  const bridged = [];
  const N26 = [];
  for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) for (const dz of [-1, 0, 1]) {
    if (dx || dy || dz) N26.push([dx, dy, dz]);
  }
  for (const c of detached) {
    for (const [dx, dy, dz] of N26) {
      const nx = c.x + dx, ny = c.y + dy, nz = c.z + dz;
      if (nx < 0 || ny < 0 || nz < 0 || nx >= W || ny >= H || nz >= L) continue;
      if (reach[idx(grid, nx, ny, nz)]) { bridged.push(c); break; }
    }
  }
  // 单面悬挂：接地块里"只有一个 6 邻居"的块（一根牙签顶一片屋顶的观感事故）
  const thin = [];
  for (let y = 1; y < H; y++) for (let z = 0; z < L; z++) for (let x = 0; x < W; x++) {
    const i = idx(grid, x, y, z);
    if (!solid[i] || !reach[i]) continue;
    let deg = 0;
    for (const [dx, dy, dz] of N6) {
      const nx = x + dx, ny = y + dy, nz = z + dz;
      if (nx < 0 || ny < 0 || nz < 0 || nx >= W || ny >= H || nz >= L) continue;
      if (solid[idx(grid, nx, ny, nz)]) deg++;
    }
    if (deg <= 1) thin.push({ x, y, z });
  }

  // 方向性支撑：chain 块"上方和四周全空、只有正下方有块"= 被柱子顶着的吊链（物理/观感都不对）。
  // 只报警不判错：它是可疑信号，不是"这块会飘"。
  const chainBad = [];
  if (useHang) {
    for (let y = 1; y < H - 1; y++) for (let z = 0; z < L; z++) for (let x = 0; x < W; x++) {
      const i = idx(grid, x, y, z);
      if (!solid[i] || !isChain(i)) continue;
      if (solid[idx(grid, x, y + 1, z)]) continue;               // 上面有东西 → 正常悬吊
      let lateral = 0;
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, nz = z + dz;
        if (nx >= 0 && nz >= 0 && nx < W && nz < L && solid[idx(grid, nx, y, nz)]) lateral++;
      }
      if (lateral === 0 && solid[idx(grid, x, y - 1, z)]) chainBad.push({ x, y, z });
    }
  }

  const ret = {
    unsupported: { count: unsupported.length, clusters: clusterize(unsupported, grid.origin).slice(0, MAX_CLUSTERS) },
    chainFromBelow: { count: chainBad.length, clusters: clusterize(chainBad, grid.origin).slice(0, MAX_CLUSTERS) },
    diagonalBridged: { count: bridged.length, clusters: clusterize(bridged, grid.origin).slice(0, MAX_CLUSTERS) },
    thinLinks: { count: thin.length, clusters: clusterize(thin, grid.origin).slice(0, MAX_CLUSTERS) },
    stairs: { count: stairs.length, clusters: clusterize(stairs, grid.origin).slice(0, MAX_CLUSTERS) },
    stairsRim: { count: stairsRim.length, clusters: clusterize(stairsRim, grid.origin).slice(0, MAX_CLUSTERS) },
    stairsInterior: { count: stairsInterior.length, clusters: clusterize(stairsInterior, grid.origin).slice(0, MAX_CLUSTERS) },
    detached: { count: detached.length, clusters: clusterize(detached, grid.origin).slice(0, MAX_CLUSTERS) },
    legalUnsupported: { count: legalUnsupported.length },
    grounded,
  };
  // [D25/M2] 原始格子列表（局部坐标）：非枚举——回执/JSON 里看不到（避免逐格罗列），
  // 但 --group-report 要拿它按 groupIndex 汇总"每组的悬空/不连通计数"。
  Object.defineProperty(ret.unsupported, 'cells', { value: unsupported, enumerable: false });
  Object.defineProperty(ret.detached, 'cells', { value: detached, enumerable: false });
  return ret;
}

/* ============================ 像素覆盖（语义检查） ============================ */

/**
 * 数"模型实际占了多少像素"。契约第 13 条：只比 sha256 证明不了"画对了"——
 * 真实事故是整个模型被画进左上角几个像素，而所有哈希断言照样通过。
 *
 * 做法：同一视角渲两张，一张是目标 grid、一张是全空气的等尺寸参照（都不裁包围盒、
 * 不画标题栏），逐像素比差异。差异像素 = 模型真正盖住的像素。
 * 用差值而不是"颜色够深才算"，是因为白墙、浅色石头和地面的颜色本来就分不开。
 */
export function measureCoverage(grid, opts = {}) {
  const common = { crop: 'none', annotate: false, view: opts.view ?? 'main', zoom: opts.zoom, ground: false };
  const real = renderPng(grid, common);
  const emptyGrid = { ...grid, data: new Uint16Array(grid.data.length), palette: [AIR], _index: new Map([[AIR, 0]]) };
  const empty = renderPng(emptyGrid, common);
  const a = decode(real), b = decode(empty);
  if (a.w !== b.w || a.h !== b.h) {
    return { w: a.w, h: a.h, modelPixels: -1, ratio: -1, error: '参照图尺寸不一致' };
  }
  let diff = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    if (Math.abs(a.data[i] - b.data[i]) > 8 || Math.abs(a.data[i + 1] - b.data[i + 1]) > 8 || Math.abs(a.data[i + 2] - b.data[i + 2]) > 8) diff++;
  }
  return { w: a.w, h: a.h, modelPixels: diff, ratio: diff / (a.w * a.h) };
}

function decode(buf) {
  const img = new Image();
  img.src = buf;
  const cv = createCanvas(img.width, img.height);
  const ctx = cv.getContext('2d');
  ctx.drawImage(img, 0, 0);
  return { w: img.width, h: img.height, data: ctx.getImageData(0, 0, img.width, img.height).data };
}

/* ============================ 非法状态的坐标簇 ============================ */

function illegalClusters(grid, illegalStates) {
  const wanted = new Map();
  for (const s of illegalStates) {
    const pi = grid.palette.indexOf(s);
    if (pi > 0) wanted.set(pi, s);
  }
  if (!wanted.size) return [];
  const hits = new Map();       // pi -> cells
  const { x: W, y: H, z: L } = grid.size;
  for (let y = 0; y < H; y++) {
    for (let z = 0; z < L; z++) {
      for (let x = 0; x < W; x++) {
        const pi = grid.data[idx(grid, x, y, z)];
        if (!wanted.has(pi)) continue;
        if (!hits.has(pi)) hits.set(pi, []);
        hits.get(pi).push({ x, y, z });
      }
    }
  }
  const out = [];
  for (const [pi, cells] of hits) {
    const cls = clusterize(cells, grid.origin);
    out.push({ state: wanted.get(pi), count: cells.length, clusters: cls.slice(0, MAX_CLUSTERS) });
  }
  return out.sort((a, b) => b.count - a.count);
}

/* ============================ 主入口 ============================ */

/**
 * @param {object} grid VoxelGrid
 * @param {object} [opts]
 *   outDir      图与 ASCII 落盘目录（默认 <cwd>/out/selfcheck）
 *   basename    文件名前缀（默认 'build'）
 *   views       要出的视角，默认 ['main','north','east','top']
 *   dataVersion 目标版本（缺省用 grid.dataVersion）
 *   highlight   低置信度格子（L2 的 lowConfidence 直接传进来）
 *   minCoverage / maxCoverage  语义断言区间（默认 0.01 / 0.97）
 *   writeFiles  false 时只算不落盘（测试用）
 */
export function selfcheck(grid, opts = {}) {
  const outDir = opts.outDir ?? join(process.cwd(), 'out', 'selfcheck');
  const base = opts.basename ?? 'build';
  const views = opts.views ?? DEFAULT_VIEWS;
  const errors = [];
  const warnings = [];

  /* ---- 1. 统计 ---- */
  let nonAir = 0;
  for (let i = 0; i < grid.data.length; i++) if (grid.data[i] !== 0) nonAir++;
  const matCounts = new Map();
  for (let i = 0; i < grid.data.length; i++) {
    const pi = grid.data[i];
    if (pi === 0) continue;
    const name = grid.palette[pi].replace(/^minecraft:/, '').split('[')[0];
    matCounts.set(name, (matCounts.get(name) ?? 0) + 1);
  }
  const materials = [...matCounts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([name, count]) => ({ name, count }));
  const stats = {
    size: { ...grid.size },
    origin: { ...(grid.origin ?? { x: 0, y: 0, z: 0 }) },
    nonAir,
    paletteSize: grid.palette.length,
    materials,
  };

  /* ---- 2. 全空 ---- */
  if (nonAir === 0) errors.push({ code: 'empty', message: '产出 0 格方块——这不是一个可用的建筑文件' });

  /* ---- 3. palette 合法性（复用 io-smith 的 validate，不重写） ---- */
  // 契约铁律 6：目标版本必须显式。没有版本就无法校验方块状态——这本身是个错误，
  // 而且要说清楚，不能让调用方看到一条莫名其妙的"非法状态"。
  const dataVersion = opts.dataVersion ?? grid.dataVersion ?? null;
  let v = { ok: true, errors: [], checked: 0, version: null, skipped: true };
  if (dataVersion == null) {
    errors.push({
      code: 'no-data-version',
      message: '没有目标版本：契约铁律 6 要求显式给 DataVersion（grid.dataVersion 或 opts.dataVersion），否则无法校验方块状态',
    });
  } else {
    v = { ...validateGrid(grid, { dataVersion }), skipped: false };
    if (!v.ok) {
      errors.push({
        code: 'illegal-states',
        message: `${v.errors.length} 个非法方块状态（目标版本 ${v.version ?? dataVersion}）`,
        states: v.errors.slice(0, 10),
        total: v.errors.length,
        truncated: v.errors.length > 10 || !!v.truncated,
      });
    }
  }
  const illegal = v.ok ? [] : illegalClusters(grid, v.errors.map((e) => e.state));

  /* ---- 4. 悬空 ---- */
  const floating = findFloating(grid, {
    legalOverhangs: opts.legalOverhangs ?? new Set(),
    groundSeeds: opts.groundSeeds,
    hangingSupport: opts.hangingSupport,
  });
  const notes = [];
  if (floating.detached.count > (opts.maxDetached ?? 0)) {
    errors.push({
      code: 'detached',
      message: `${floating.detached.count} 格与地面完全不连通（整块飘着）`,
      clusters: floating.detached.clusters,
    });
  }
  // 楼梯下方无支撑：**只陈述事实 + 后果，不下判决**。
  // 实测教训（两次）：中式厅堂的屋面本来就跨在空屋身上，挑檐更是一定悬空——两者都不是缺陷。
  //   · 第一版按"外边界+内侧有支撑"判挑檐，一圈檐口的四个角被误判；
  //   · 改成"内部=缺承重层"后又把"屋面跨空屋身"判成了问题（实测那栋厅堂屋面下方就是中空的）。
  // 这个数字真正的**后果**只有一个：走 --infer-states（//g 路线）时，下方没承重层的楼梯
  // 推不出朝向（L2 的 floating-stair 口径），会留默认值；JS 路线显式写状态则完全无影响。
  // 所以它是信息，不是错误——判据不稳定又爱报警的东西，会让调用方去追一个不存在的结构问题。
  if (floating.stairs.count > 0) {
    notes.push({
      code: 'stairs-unsupported',
      message: `${floating.stairs.count} 格楼梯下方无支撑（外沿 ${floating.stairsRim.count} · 内部 ${floating.stairsInterior.count}）。` +
        `挑檐、以及跨在空屋身上的屋面都属正常；后果是：走 --infer-states 时这些格子推不出朝向会留默认值，JS 路线显式写状态则无影响`,
      clusters: floating.stairs.clusters,
    });
  }
  if (floating.unsupported.count > 0) {
    notes.push({
      code: 'unsupported',
      message: `${floating.unsupported.count} 格下方直接是空气（挑檐/悬挑会命中，属正常；看簇的位置判断是不是设计意图）`,
      clusters: floating.unsupported.clusters,
    });
  }

  /* ---- 5. 四视角出图 + 语义覆盖 + 确定性 ---- */
  const info = {
    floating: floating.unsupported.count,
    stairs: floating.stairs.count,
    detached: floating.detached.count,
  };
  const images = [];
  if (opts.writeFiles !== false) mkdirSync(outDir, { recursive: true });
  for (const view of views) {
    // 视角可以是预设字符串，也可以是任意相机 {azimuth, elevation}；
    // 解析失败（含未知参数）一律报错——绝不静默回退到 main。
    let resolved;
    try {
      resolved = resolveView(view);
    } catch (e) {
      errors.push({ code: 'bad-view', message: e.message });
      continue;
    }
    const viewId = resolved.id;
    const pngOpts = {
      view,
      zoom: opts.zoom,
      highlight: opts.highlight,
      ruler: opts.ruler,
      info,
      maxWidth: opts.maxWidth ?? 1200,
      maxHeight: opts.maxHeight ?? 1000,
    };
    const buf = renderPng(grid, pngOpts);
    const again = renderPng(grid, pngOpts);
    const sha = sha256(buf);
    const deterministic = sha === sha256(again);
    if (!deterministic) errors.push({ code: 'nondeterministic', message: `视角 ${view} 两次渲染 sha256 不一致` });

    const cov = measureCoverage(grid, { view, zoom: opts.zoom });
    const minCov = opts.minCoverage ?? 0.01, maxCov = opts.maxCoverage ?? 0.97;
    if (!(cov.ratio >= minCov && cov.ratio <= maxCov)) {
      errors.push({
        code: 'render-coverage',
        message: `视角 ${view} 模型只覆盖 ${(cov.ratio * 100).toFixed(2)}% 画布（合理区间 ${minCov * 100}%~${maxCov * 100}%）——图像可能没画对`,
      });
    }
    const path = join(outDir, `${base}.${viewId}.png`);
    if (opts.writeFiles !== false) writeFileSync(path, buf);
    images.push({ view: viewId, viewSpec: view, path, bytes: buf.length, sha256: sha, deterministic, coverage: cov.ratio, modelPixels: cov.modelPixels });
  }

  /* ---- 6. ASCII 兜底（正视角 + 平面图） ---- */
  // 大场景（>30 万格）ASCII 只是噪声，跳过并出声（--force-ascii 走 opts.forceAscii 强制）。
  const asciiSkipped = nonAir > (opts.asciiMaxBlocks ?? 300000) && opts.forceAscii !== true;
  const ascii = asciiSkipped ? '' : renderAscii(grid, { view: 'main', highlight: opts.highlight, asciiWidth: opts.asciiWidth ?? 78, asciiHeight: opts.asciiHeight ?? 44 });
  const asciiPlan = asciiSkipped ? '' : renderAscii(grid, { view: 'top', highlight: opts.highlight });
  const asciiPath = join(outDir, `${base}.ascii.txt`);
  const planPath = join(outDir, `${base}.ascii-plan.txt`);
  if (!asciiSkipped && opts.writeFiles !== false) {
    writeFileSync(asciiPath, ascii + '\n');
    writeFileSync(planPath, asciiPlan + '\n');
  }
  if (asciiSkipped) {
    notes.push({
      code: 'ascii-skipped',
      message: `${nonAir} 格（>30 万），跳过 ASCII 输出（对超大场景只是噪声；opts.forceAscii 可强制）`,
    });
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    notes,
    stats,
    floating,
    illegal,
    validation: { ok: v.ok, checked: v.checked, version: v.version ?? null, dataVersion },
    images,
    ascii,
    asciiPlan,
    asciiPath,
    planPath,
    outDir,
    base,
  };
}

/* ============================ 回执 ============================ */

const boundsText = (b) => `x${b.x0}..${b.x1} y${b.y0}..${b.y1} z${b.z0}..${b.z1}`;

/** 异常簇一律用**世界坐标**（= 局部 + origin），跟统计头里的 origin 同一套。 */
function clusterLines(cls, indent = '      ') {
  if (!cls?.length) return [];
  return cls.map((c) => `${indent}${String(c.count).padStart(5)} 格  ${boundsText(c.boundsWorld ?? c.bounds)}`);
}

/**
 * 人类/agent 可读的回执。**只给统计 + 异常簇 + 图路径**，绝不逐格罗列（契约铁律 10）。
 */
export function formatReceipt(r, { maxClusterLines = 4 } = {}) {
  const L = [];
  const s = r.stats;
  L.push(`SELFCHECK ${r.ok ? 'OK' : 'FAIL'}  ${s.size.x}x${s.size.y}x${s.size.z} · origin ${s.origin.x},${s.origin.y},${s.origin.z}`);
  // 坐标口径写死一句，省得调用方再去猜（origin 是世界坐标，簇也一律世界坐标）
  L.push(`  坐标口径：以下异常位置均为**世界坐标**（= 局部 + origin ${s.origin.x},${s.origin.y},${s.origin.z}）`);
  L.push(`  方块 ${s.nonAir} 格 · palette ${s.paletteSize} 项 · 材料 ${s.materials.length} 种` +
    (s.materials.length ? `（${s.materials.slice(0, 5).map((m) => `${m.name} ${m.count}`).join(' · ')}${s.materials.length > 5 ? ' …' : ''}）` : ''));
  L.push(`  合法性：${r.validation.skipped ? '未校验（缺目标版本）' : r.validation.ok ? 'palette 全部通过校验' : `非法状态 ${r.errors.find((e) => e.code === 'illegal-states')?.total ?? '?'} 条`}` +
    `（目标版本 ${r.validation.version ?? r.validation.dataVersion ?? '未知'}）`);
  const f = r.floating;
  L.push(`  悬空：下方无支撑 ${f.unsupported.count} 格` +
    (f.legalUnsupported?.count ? `（其中合法悬垂 ${f.legalUnsupported.count} 格，已由 terrain/markLegalOverhang 标记）` : '') +
    ` · 与地面不连通 ${f.detached.count} 格（落地 ${f.grounded} 格）` +
    (f.diagonalBridged?.count ? ` · 其中对角搭桥 ${f.diagonalBridged.count} 格（补一格即连上）` : '') +
    (f.thinLinks?.count ? ` · 单面悬挂 ${f.thinLinks.count} 格（只有一个邻块，观感悬）` : ''));
  L.push(`  楼梯：${f.stairs.count} 格下方无支撑（外沿 ${f.stairsRim.count} · 内部 ${f.stairsInterior.count}；判据=同级四邻有无空格）`);
  for (const e of r.errors) {
    L.push(`  ✖ [${e.code}] ${e.message}`);
    if (e.states) for (const st of e.states.slice(0, 4)) L.push(`      ${st.state}: ${st.reason}`);
    for (const ln of clusterLines(e.clusters ?? [], '      ').slice(0, maxClusterLines)) L.push(ln);
  }
  for (const w of r.warnings) {
    L.push(`  ⚠ [${w.code}] ${w.message}`);
    for (const ln of clusterLines(w.clusters ?? [], '      ').slice(0, maxClusterLines)) L.push(ln);
  }
  // 提示级：是信息，不是"你做错了"。跟 ⚠ 分开——老喊狼来了，子代理会学会忽略自检。
  for (const nt of r.notes ?? []) {
    L.push(`  · [${nt.code}] ${nt.message}`);
    for (const ln of clusterLines(nt.clusters ?? [], '      ').slice(0, 2)) L.push(ln);
  }
  if (r.illegal?.length) {
    for (const it of r.illegal.slice(0, 3)) {
      L.push(`  非法状态 ${it.state}：${it.count} 格`);
      for (const ln of clusterLines(it.clusters, '      ').slice(0, maxClusterLines)) L.push(ln);
    }
  }
  L.push(`  出图（${r.images.length} 视角，均确定性）：`);
  for (const im of r.images) {
    L.push(`      ${im.view.padEnd(6)} ${im.path}  ${(im.bytes / 1024).toFixed(0)}KB  sha ${im.sha256.slice(0, 12)}  覆盖 ${(im.coverage * 100).toFixed(1)}%`);
  }
  if (r.ascii && r.ascii.length) {
    L.push(`  ASCII：${r.asciiPath}`);
    L.push(`  平面图：${r.planPath}`);
  } else {
    L.push('  ASCII：已跳过（超大场景，见上方提示）');
  }
  return L.join('\n');
}


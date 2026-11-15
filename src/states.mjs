/**
 * L2 状态层：把"只有形状"的 VoxelGrid 补成"带正确方块状态"的 VoxelGrid。
 *
 * 为什么需要这一层（实测背景）：
 *   WorldEdit 表达式在 1.13+ 写不了方块状态。一座庑殿顶屋面实测 424 格楼梯，默认全是
 *   facing=north/half=bottom/shape=straight，而 facing 的语义是"上坡方向"，
 *   于是只有南坡碰巧对：252 格朝向错 + 56 格垂脊缺 outer_* 角型 = 308/424 = 73% 错。
 *
 * 本层只看体素，**禁止读表达式**（README.md「分层契约」铁律 2）：
 *   - 输入 VoxelGrid 里楼梯是裸名（E2：状态省略），其余方块是 L1 产出的形状/材料；
 *   - 输出同一张 VoxelGrid，楼梯换成完整状态串。
 *
 * 算法（迁移自已实跑验证过的 3 格窗拟合，见 render.mjs 的 computeStairStates）：
 *   1. 离散表面高度场 H(x,z) = 该列最高实心方块的 y（越界/空列不算表面）。
 *   2. 对每个"待推断的楼梯格"，取 K 格窗（默认 K=3），朝四个水平方向比较
 *      score[d] = Σ_{i=1..K} (h_self - H(p + i*d))；缺列按 (minH - outsideDrop) 计——
 *      屋面在檐口断掉，处理成"那一侧是下坡"。
 *   3. 得分最高的一侧是下坡方向，facing = 上坡方向 = 其反向。
 *      唯一最高 → shape=straight；两个垂直方向并列最高 → 平面凸角 → outer_left/outer_right；
 *      四向全相等（局部坡度≈0）→ 不给楼梯；两向相反并列 / 三个以上并列 → 不猜，跳过。
 *   4. half 由竖直暴露决定（台阶上沿 vs 下沿）：
 *      上方是空气          → 这是"上沿"（可走面）→ half=bottom；
 *      上方实心、下方是空气 → 这是"下沿"（檐底/倒挂）→ half=top（按等厚壳假设，坡向沿用上表面）；
 *      上下都实心          → 埋住，不推断。
 *
 * 诚实边界（重要，别在别处绕过去）：
 *   戗脊/翼角处高度场是**斜向**下坡，而 Minecraft 楼梯只有四个正方向、四种角型。
 *   这里照样给出最接近的 outer_*，但它是 4 方向近似，**不可能精确**。所有并列格
 *   （corner-tie）以及得分边际很弱的格（weak-margin）都会进 lowConfidence，
 *   供渲染层高亮 / 人工复核。转角最终大概率要靠手工构件（.schem + //paste）解决。
 *
 * 自测：node test/states.test.mjs  → 打印 OK states
 *
 * API（cli.mjs 依赖这个形状）：
 *   inferStates(grid, opts) -> { grid, stats, lowConfidence }
 *     - grid            原地修改并原样返回（palette 会新增完整状态条目）
 *     - stats           全是计数/小对象，可安全 JSON.stringify（契约铁律 10：绝不逐格罗列）
 *     - lowConfidence   [{ x, y, z, reason, world, ... }]，x/y/z 是 grid 局部坐标，
 *                       渲染层（src/render.mjs 的 highlight）直接可用
 *
 * opts:
 *   dataVersion     number  必填。目标 MC DataVersion（契约铁律 6：版本必须显式）。
 *   inferBlocks     string[] | (简单名, 完整状态) => boolean
 *                   可选。哪些方块名的状态待推断（数组形式只接受 `*_stairs`，本层只实现楼梯）；
 *                   不传时自动推断 palette 里**裸名**的 `*_stairs`（E2 的约定：裸名 = 状态省略）。
 *   window          number  K 格窗，默认 3。roof-demo 实测：K=1 有 31.3% 的列判定不同，
 *                   K=2 仍差 1.9%，K=3 是安全值。
 *   outsideDrop     number  缺列时按 (minSurface - outsideDrop) 计，默认 3。
 *   minMargin       number  得分边际 < 该值的 straight 格标 weak-margin，默认 1.5。
 *   flatEps         number  四向得分落差 < 该值视为平地，默认 1e-9。
 *   eps             number  并列判定容差，默认 1e-6。
 *   waterlogged     boolean 输出状态里的 waterlogged，默认 false；
 *                   目标版本 < 1.13（无 waterlogged 属性）时自动省略该属性。
 *   nonSolid        string[] 额外视为"非实心"的方块名（如 water / 草），默认只有 air。
 *   allowUnderside  boolean 允许推断"下方暴露"的倒挂楼梯，默认 true。
 *
 * owner: state-smith（task-8）。改接口需 Lead 批准（README.md「分层契约」铁律 3 的相邻约束）。
 */

import { intern } from './ir.mjs';

export const DEFAULT_WINDOW = 3;
export const DEFAULT_OUTSIDE_DROP = 3;
export const DEFAULT_MIN_MARGIN = 1.5;

/** 1.13 的 DataVersion：从这一版起楼梯有 waterlogged 属性。 */
const DATA_VERSION_1_13 = 1519;

/** 四个水平方向。顺序固定 = 并列时的确定性 tie-break 顺序（north, south, east, west）。 */
const DIRECTIONS = [
  { name: 'north', dx: 0, dz: -1 },
  { name: 'south', dx: 0, dz: 1 },
  { name: 'east', dx: 1, dz: 0 },
  { name: 'west', dx: -1, dz: 0 },
];
const DIR_NAMES = DIRECTIONS.map((d) => d.name);
const OPPOSITE = { north: 'south', south: 'north', east: 'west', west: 'east' };
const RIGHT_OF = { north: 'east', east: 'south', south: 'west', west: 'north' };

/* ───────────────────────────── 状态串工具 ───────────────────────────── */

/**
 * 解析方块状态串 → { name, props }。`name` 保留命名空间（没有就补 minecraft:）。
 * 解析失败抛错（L2 不猜：palette 不该出现非法状态串）。
 * @param {string} state
 * @returns {{name:string, props:Record<string,string>}}
 */
export function parseBlockState(state) {
  if (typeof state !== 'string') throw new Error(`states: 状态不是字符串（${typeof state}）`);
  const s = state.trim();
  if (s.length === 0) throw new Error('states: 空状态串');
  const bracket = s.indexOf('[');
  let name = bracket === -1 ? s : s.slice(0, bracket);
  if (!name.includes(':')) name = `minecraft:${name}`;
  const props = {};
  if (bracket !== -1) {
    if (!s.endsWith(']')) throw new Error(`states: 状态串缺少结尾的 "]"（"${s}"）`);
    const inner = s.slice(bracket + 1, -1);
    if (inner.length > 0) {
      for (const pair of inner.split(',')) {
        const eq = pair.indexOf('=');
        if (eq === -1) throw new Error(`states: 属性 "${pair.trim()}" 不是 key=value（"${s}"）`);
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (k.length === 0 || v.length === 0) throw new Error(`states: 属性 "${pair.trim()}" 为空（"${s}"）`);
        props[k] = v;
      }
    }
  }
  return { name, props };
}

/** 方块名保留命名空间、去掉属性。 */
export function baseBlockName(state) {
  return parseBlockState(state).name;
}

/** 只有名字部分（去掉命名空间），用于按方块种类匹配。 */
export function simpleBlockName(name) {
  const bare = name.includes(':') ? name.slice(name.lastIndexOf(':') + 1) : name;
  return bare.replace(/\[.*\]$/, '');
}

/** 属性按键名排序拼成确定性的完整状态串：name[a=1,b=2]。props 为空则返回裸名。 */
export function formatBlockState(name, props = {}) {
  const keys = Object.keys(props).sort();
  if (keys.length === 0) return name;
  return `${name}[${keys.map((k) => `${k}=${props[k]}`).join(',')}]`;
}

function normalizeName(name) {
  const bare = name.includes(':') ? name : `minecraft:${name.replace(/\[.*\]$/, '')}`;
  return bare.replace(/\[.*\]$/, '');
}

/* ───────────────────────────── 输入检查 ───────────────────────────── */

function assertGrid(grid) {
  if (!grid || typeof grid !== 'object') throw new Error('states: grid 不是 VoxelGrid');
  const { size, palette, data } = grid;
  if (!size || !palette || !data) throw new Error('states: grid 缺少 size/palette/data');
  for (const k of ['x', 'y', 'z']) {
    if (!Number.isInteger(size[k]) || size[k] <= 0) throw new Error(`states: grid.size.${k} 非法`);
  }
  if (!Array.isArray(palette) || palette.length === 0) throw new Error('states: grid.palette 为空');
  if (!(data instanceof Uint16Array)) throw new Error('states: grid.data 不是 Uint16Array');
  if (data.length !== size.x * size.y * size.z) throw new Error('states: grid.data 长度与 size 不符');
}

/* ───────────────────────────── 主流程 ───────────────────────────── */

/**
 * @param {import('./ir.mjs').VoxelGrid} grid
 * @param {{dataVersion:number, inferBlocks?:string[]|Function, window?:number,
 *          outsideDrop?:number, minMargin?:number, flatEps?:number, eps?:number,
 *          waterlogged?:boolean, nonSolid?:string[], allowUnderside?:boolean}} opts
 * @returns {{grid:import('./ir.mjs').VoxelGrid, stats:object, lowConfidence:object[]}}
 */
export function inferStates(grid, opts = {}) {
  assertGrid(grid);
  if (!opts || typeof opts !== 'object') throw new Error('states: opts 不是对象');

  /* ---- 选项 ---- */
  const dataVersion = opts.dataVersion;
  if (!Number.isInteger(dataVersion) || dataVersion <= 0) {
    throw new Error(
      'states: opts.dataVersion 必须是正整数（契约铁律 6：目标版本必须显式，不许用库的默认值）'
    );
  }
  const window = opts.window ?? DEFAULT_WINDOW;
  if (!Number.isInteger(window) || window < 1) throw new Error('states: opts.window 必须是 >=1 的整数');
  const outsideDrop = opts.outsideDrop ?? DEFAULT_OUTSIDE_DROP;
  if (!Number.isFinite(outsideDrop)) throw new Error('states: opts.outsideDrop 必须是数字');
  const minMargin = opts.minMargin ?? DEFAULT_MIN_MARGIN;
  if (!Number.isFinite(minMargin)) throw new Error('states: opts.minMargin 必须是数字');
  const flatEps = opts.flatEps ?? 1e-9;
  const eps = opts.eps ?? 1e-6;
  const waterlogged = opts.waterlogged === true;
  const allowUnderside = opts.allowUnderside !== false;
  const useWaterlogged = dataVersion >= DATA_VERSION_1_13;

  const { x: W, y: H, z: L } = grid.size;
  const HL = W * L; // 每层格数，索引约定与 IR 一致：x + z*W + y*W*L

  /* ---- palette 预处理 ---- */
  const paletteParsed = grid.palette.map((s) => parseBlockState(s));
  const paletteName = paletteParsed.map((p) => p.name);
  const paletteSimple = paletteName.map((n) => simpleBlockName(n));
  const paletteProps = paletteParsed.map((p) => p.props);

  /** 哪些 palette 条目是"待推断"的楼梯。 */
  let inferFlags;
  let inferLabel;
  if (typeof opts.inferBlocks === 'function') {
    inferFlags = new Uint8Array(grid.palette.length);
    for (let i = 1; i < grid.palette.length; i++) {
      inferFlags[i] = opts.inferBlocks(paletteSimple[i], grid.palette[i]) ? 1 : 0;
    }
    inferLabel = 'predicate';
  } else if (opts.inferBlocks !== undefined) {
    const list = Array.isArray(opts.inferBlocks) ? opts.inferBlocks : [opts.inferBlocks];
    const wanted = new Set();
    for (const n of list) {
      const name = normalizeName(String(n));
      if (!simpleBlockName(name).endsWith('_stairs')) {
        throw new Error(`states: 本层目前只实现 *_stairs 的状态推断（inferBlocks 里出现了 "${name}"）`);
      }
      wanted.add(name);
    }
    inferFlags = new Uint8Array(grid.palette.length);
    for (let i = 1; i < grid.palette.length; i++) {
      inferFlags[i] = wanted.has(normalizeName(paletteName[i])) ? 1 : 0;
    }
    inferLabel = [...wanted];
  } else {
    // 默认：palette 里的裸名 `*_stairs`（E2：裸名 = 状态省略，由 L2 补）。
    inferFlags = new Uint8Array(grid.palette.length);
    for (let i = 1; i < grid.palette.length; i++) {
      if (!paletteSimple[i].endsWith('_stairs')) continue;
      if (Object.keys(paletteProps[i]).length === 0) inferFlags[i] = 1;
    }
    inferLabel = 'auto(bare *_stairs)';
  }
  let inferCount = 0;
  for (let i = 0; i < inferFlags.length; i++) if (inferFlags[i]) inferCount++;
  if (inferCount === 0) {
    return {
      grid,
      stats: emptyStats({ dataVersion, window, inferLabel, paletteSize: grid.palette.length, outsideDrop, minMargin, waterlogged: useWaterlogged ? waterlogged : null }),
      lowConfidence: [],
    };
  }

  /* ---- 实心判定 / 表面高度场 ---- */
  const nonSolidSet = new Set((opts.nonSolid ?? []).map((n) => normalizeName(String(n))));
  const solid = new Uint8Array(grid.palette.length).fill(1);
  solid[0] = 0; // palette[0] 恒为 minecraft:air（IR 冻结约定）
  for (let i = 1; i < grid.palette.length; i++) {
    if (nonSolidSet.has(normalizeName(paletteName[i]))) solid[i] = 0;
  }

  const height = new Int32Array(HL).fill(-1); // 每列最高实心 y；-1 = 空列
  for (let z = 0; z < L; z++) {
    for (let x = 0; x < W; x++) {
      const base = x + z * W;
      for (let y = H - 1; y >= 0; y--) {
        if (solid[grid.data[base + y * HL]]) {
          height[base] = y;
          break;
        }
      }
    }
  }
  let minSurface = Infinity;
  for (let i = 0; i < HL; i++) if (height[i] >= 0 && height[i] < minSurface) minSurface = height[i];
  if (!Number.isFinite(minSurface)) {
    return {
      grid,
      stats: emptyStats({ dataVersion, window, inferLabel, paletteSize: grid.palette.length, outsideDrop, minMargin, waterlogged: useWaterlogged ? waterlogged : null }),
      lowConfidence: [],
    };
  }
  const pseudoHeight = minSurface - outsideDrop;

  /* ---- 逐格推断 ---- */
  const byFacing = { north: 0, south: 0, east: 0, west: 0 };
  const byShape = { straight: 0, outer_left: 0, outer_right: 0 };
  const byHalf = { bottom: 0, top: 0 };
  const skipped = { buried: 0, flat: 0, oppositeTie: 0, multiTie: 0 };
  const lowConfidence = [];
  let inferred = 0;
  let candidateCells = 0;

  /**
   * 实心判定。推理过程中会把格子换成新驻留的完整状态（palette 下标超出原始长度），
   * 这些新条目都是刚推断出来的楼梯，恒为实心。用函数包一层，避免数组越界读到 undefined。
   */
  const isSolidIdx = (idx) => (idx < solid.length ? solid[idx] === 1 : true);

  const pushLow = (x, y, z, reason, extra) => {
    lowConfidence.push({
      x,
      y,
      z,
      reason,
      world: { x: grid.origin.x + x, y: grid.origin.y + y, z: grid.origin.z + z },
      ...extra,
    });
  };

  const scores = new Float64Array(4);
  for (let y = 0; y < H; y++) {
    for (let z = 0; z < L; z++) {
      for (let x = 0; x < W; x++) {
        const cell = x + z * W + y * HL;
        const pi = grid.data[cell];
        if (!inferFlags[pi]) continue;
        candidateCells++;

        /* 竖直暴露 → half（上沿 / 下沿 / 埋住） */
        const aboveSolid = y + 1 < H ? isSolidIdx(grid.data[cell + HL]) : false;
        const belowSolid = y - 1 >= 0 ? isSolidIdx(grid.data[cell - HL]) : false;
        let half;
        let selfTop; // 参与坡向比较的"表面高度"
        if (!aboveSolid) {
          half = 'bottom'; // 台阶上沿：头顶是空气，板在下、高侧朝上坡
          selfTop = y;
        } else if (allowUnderside && !belowSolid) {
          half = 'top'; // 台阶下沿：只有脚下是空气（檐底/倒挂），按等厚壳假设沿用上表面坡向
          const colTop = height[x + z * W];
          selfTop = colTop >= 0 ? colTop : y;
        } else {
          skipped.buried++; // 上下都实心：看不见的填充格，不推断
          continue;
        }

        /* 四向坡向得分：低的一侧 = 下坡方向 */
        for (let di = 0; di < 4; di++) {
          const { dx, dz } = DIRECTIONS[di];
          let s = 0;
          for (let i = 1; i <= window; i++) {
            const nx = x + dx * i;
            const nz = z + dz * i;
            let hn;
            if (nx < 0 || nz < 0 || nx >= W || nz >= L) hn = pseudoHeight;
            else {
              const hcol = height[nx + nz * W];
              hn = hcol < 0 ? pseudoHeight : hcol;
            }
            s += selfTop - hn;
          }
          scores[di] = s;
        }
        let best = -Infinity;
        let second = -Infinity;
        let worst = Infinity;
        for (let di = 0; di < 4; di++) {
          const s = scores[di];
          if (s > best) {
            second = best;
            best = s;
          } else if (s > second) {
            second = s;
          }
          if (s < worst) worst = s;
        }

        /* 局部坡度≈0 → 不给楼梯（任务要求） */
        if (best - worst < flatEps) {
          skipped.flat++;
          pushLow(x, y, z, 'flat-surface', { half, scores: DIR_NAMES.map((n, i) => [n, scores[i]]) });
          continue;
        }

        const winners = DIR_NAMES.filter((_, i) => scores[i] >= best - eps);
        let facing;
        let shape;
        if (winners.length === 1) {
          facing = OPPOSITE[winners[0]];
          shape = 'straight';
        } else if (winners.length === 2) {
          if (OPPOSITE[winners[0]] === winners[1]) {
            // 两侧相反方向同时下坡 = 脊线/谷线，四方向楼梯表达不了，不猜
            skipped.oppositeTie++;
            pushLow(x, y, z, 'opposite-tie', { half, downhill: [...winners] });
            continue;
          }
          // 平面凸角（阳角）：高四分之一块落在 facing 与其左/右侧之间
          facing = OPPOSITE[winners[0]];
          shape = RIGHT_OF[facing] === OPPOSITE[winners[1]] ? 'outer_right' : 'outer_left';
        } else {
          skipped.multiTie++;
          pushLow(x, y, z, 'multi-tie', { half, downhill: [...winners] });
          continue;
        }

        /* 写回完整状态 */
        const props = { facing, half, shape };
        if (useWaterlogged) props.waterlogged = waterlogged ? 'true' : 'false';
        grid.data[cell] = intern(grid, formatBlockState(paletteName[pi], props));
        inferred++;
        byFacing[facing]++;
        byShape[shape]++;
        byHalf[half]++;

        /* lowConfidence：对角坡 / 弱边际 / 倒挂假设 */
        if (shape !== 'straight') {
          pushLow(x, y, z, 'corner-tie', {
            facing,
            shape,
            half,
            downhill: [...winners],
            uphill: [OPPOSITE[winners[0]], OPPOSITE[winners[1]]],
          });
        } else if (best - second < minMargin) {
          pushLow(x, y, z, 'weak-margin', { facing, shape, half, margin: best - second });
        }
        if (half === 'top') {
          pushLow(x, y, z, 'underside-assumption', { facing, shape, half });
        }
        if (half === 'bottom' && !belowSolid) {
          // 悬空单块楼梯：half=bottom 是默认选择，但坡向只是局部拟合
          pushLow(x, y, z, 'floating-stair', { facing, shape, half });
        }
      }
    }
  }

  /* ---- 同一格可能命中多条原因：合并成一条（主 reason 保留最先命中的，其余进 reasons） ---- */
  const merged = new Map();
  for (const item of lowConfidence) {
    const key = `${item.x},${item.y},${item.z}`;
    const cur = merged.get(key);
    if (!cur) merged.set(key, { ...item, reasons: [item.reason] });
    else if (!cur.reasons.includes(item.reason)) cur.reasons.push(item.reason);
  }
  const lowConfidenceMerged = [...merged.values()];
  lowConfidenceMerged.sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
  const lowConfidenceByReason = {};
  for (const item of lowConfidenceMerged) {
    lowConfidenceByReason[item.reason] = (lowConfidenceByReason[item.reason] ?? 0) + 1;
  }
  lowConfidence.length = 0;
  lowConfidence.push(...lowConfidenceMerged);

  const stats = {
    dataVersion,
    window,
    outsideDrop,
    minMargin,
    inferBlocks: inferLabel,
    inferPaletteEntries: inferCount, // 命中"待推断"的 palette 条目数
    waterlogged: useWaterlogged ? waterlogged : null,
    candidates: candidateCells, // 待推断的格子数（= 名字命中 inferBlocks 的格）
    inferred, // 实际写入状态的格子数
    byFacing,
    byShape,
    byHalf,
    skipped,
    lowConfidence: lowConfidence.length,
    lowConfidenceByReason,
    paletteSize: grid.palette.length,
  };

  return { grid, stats, lowConfidence };
}

function emptyStats({ dataVersion, window, inferLabel, paletteSize, outsideDrop, minMargin, waterlogged }) {
  return {
    dataVersion,
    window,
    outsideDrop,
    minMargin,
    inferBlocks: inferLabel,
    inferPaletteEntries: 0,
    waterlogged,
    candidates: 0,
    inferred: 0,
    byFacing: { north: 0, south: 0, east: 0, west: 0 },
    byShape: { straight: 0, outer_left: 0, outer_right: 0 },
    byHalf: { bottom: 0, top: 0 },
    skipped: { buried: 0, flat: 0, oppositeTie: 0, multiTie: 0 },
    lowConfidence: 0,
    lowConfidenceByReason: {},
    paletteSize,
  };
}

/* 方便外部/测试对照的常量 */
export { DIRECTIONS as HORIZONTAL_DIRECTIONS, OPPOSITE as OPPOSITE_DIRECTION };

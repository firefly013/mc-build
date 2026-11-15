/**
 * VoxelGrid —— 本项目唯一的跨层接口。见 README.md「分层契约」。
 *
 * 索引顺序与 Sponge Schematic v3 一致： x + z*W + y*W*L
 * 这样导出时 data 数组可以直接搬运，不需要任何重排。
 *
 * 约定：
 *  - palette[0] 恒为 'minecraft:air'
 *  - palette 条目一律是完整方块状态字符串（无属性方块就是裸名）
 *  - palette 内不允许重复项
 *  - set 越界静默忽略、get 越界返回 0（空气）。脚本会大面积越界求值，这是正常的，
 *    不允许抛异常。
 *
 * owner: Lead。改动需 Lead 批准。
 */

export const AIR = 'minecraft:air';

/** 索引：x + z*W + y*W*L */
export function idx(grid, x, y, z) {
  const { x: W, y: H, z: L } = grid.size;
  return x + z * W + y * W * L;
}

export function inBounds(grid, x, y, z) {
  const { x: W, y: H, z: L } = grid.size;
  return x >= 0 && y >= 0 && z >= 0 && x < W && y < H && z < L;
}

/**
 * @param {{x:number,y:number,z:number}} size
 * @param {{x:number,y:number,z:number}} [origin]
 * @returns {import('./ir.mjs').VoxelGrid}
 */
export function createGrid(size, origin = { x: 0, y: 0, z: 0 }) {
  const n = size.x * size.y * size.z;
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`createGrid: bad size ${JSON.stringify(size)}`);
  }
  return {
    size: { ...size },
    origin: { ...origin },
    palette: [AIR],
    _index: new Map([[AIR, 0]]),
    data: new Uint16Array(n),
  };
}

/** 把方块状态驻留进 palette，返回下标。 */
export function intern(grid, state) {
  const hit = grid._index.get(state);
  if (hit !== undefined) return hit;
  const i = grid.palette.length;
  if (i > 0xffff) {
    throw new Error(`palette overflow (>65535): 格子太小或方块种类过多`);
  }
  grid.palette.push(state);
  grid._index.set(state, i);
  return i;
}

export function get(grid, x, y, z) {
  if (!inBounds(grid, x, y, z)) return AIR;
  return grid.palette[grid.data[idx(grid, x, y, z)]];
}

export function getIndex(grid, x, y, z) {
  if (!inBounds(grid, x, y, z)) return 0;
  return grid.data[idx(grid, x, y, z)];
}

/** 越界静默忽略。 */
export function set(grid, x, y, z, state) {
  if (!inBounds(grid, x, y, z)) return false;
  grid.data[idx(grid, x, y, z)] = intern(grid, state);
  return true;
}

/** 直接按下标写（L2 状态层常用，避免字符串反复驻留）。 */
export function setIndex(grid, x, y, z, paletteIndex) {
  if (!inBounds(grid, x, y, z)) return false;
  grid.data[idx(grid, x, y, z)] = paletteIndex;
  return true;
}

export function clone(grid) {
  return {
    size: { ...grid.size },
    origin: { ...grid.origin },
    palette: [...grid.palette],
    _index: new Map(grid._index),
    data: new Uint16Array(grid.data),
  };
}

/** 非空气格数。 */
export function countNonAir(grid) {
  let n = 0;
  for (let i = 0; i < grid.data.length; i++) if (grid.data[i] !== 0) n++;
  return n;
}

/** 各状态的格数统计 → Map<state, count>，按键排序稳定。 */
export function histogram(grid) {
  const counts = new Map();
  for (let i = 0; i < grid.data.length; i++) {
    const v = grid.data[i];
    if (v === 0) continue;
    const s = grid.palette[v];
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  return new Map([...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
}

/** 世界坐标 ⇄ 局部坐标 */
export function toWorld(grid, x, y, z) {
  return { x: grid.origin.x + x, y: grid.origin.y + y, z: grid.origin.z + z };
}
export function toLocal(grid, wx, wy, wz) {
  return { x: wx - grid.origin.x, y: wy - grid.origin.y, z: wz - grid.origin.z };
}

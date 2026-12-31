/**
 * 施工平面：`.schem` → 命令 / 方块清单。
 *
 * 只做一件事：把体素翻译成**可执行的放置动作**。两种消费者共用同一份计划：
 *   - 命令执行器：`/fill` + `/setblock`（服务器命令，瞬间完成，需要 op）
 *   - 手工执行器：逐块放置（以玩家身份，需要背包里有材料）
 *
 * 三条硬约束：
 *   · 原版聊天包最长 256 字符：超长命令单独标出来，绝不静默截断；
 *   · 不做"看起来差不多"的替换：命令文本与结构化 state 都保持蓝图原始状态串
 *     （可能只声明了部分属性，不把默认属性写进命令或 state）；属性列表内的空白
 *     会按去空白规范化（校验层拒绝含空白的属性；这里兜底外部未校验 .schem，
 *     保证命令不产出带空格的无效状态）；
 *   · 只从体素推导，不读生成脚本（与 L2 同一条规矩）。
 *
 * 命令是对象 `{text, state, region}`：text 与 state 都是原始状态串；state/region 是下游世界校验的
 * 结构化依据——消费者永远不再解析命令文本。下游只拿 state 里声明的属性做子集比较
 * （游戏自动计算的楼梯 shape、栅栏/红石连接、树叶 distance 等不是硬目标）。
 * region 对非空气体素恰好分区一次（测试证明）。
 *
 * 方块清单每项 `{x, y, z, state, fullState, entity?}`：state 是原始状态串
 * （属性列表内空白已去除）；`--clear-air` 时所有空气变体统一为 `minecraft:air`；
 * fullState 是 completeStateString 补全后的规范完整状态（供快照/变化检测），
 * 依赖 `grid.dataVersion` 对应的 minecraft-data；版本缺失/不认识，或状态未知/非法/
 * 命名空间非 minecraft 时 fullState 与 state 相同。
 *
 * 合并是**贪心长方体**：先沿 +x 拉长，再沿 +z 拉宽，最后沿 +y 拔高。
 * 一片同料地面因此是一条 `/fill`，而不是几千条 `/setblock`。
 */

import { TAG, completeStateString } from './schem.mjs';
import { blocksByNameOf } from './validate.mjs';

/** 原版 `ServerboundChatPacket` 的字符串上限。 */
export const MAX_COMMAND_CHARS = 256;
/** `/fill` 单条命令的方块数上限（原版硬限制）。 */
export const MAX_FILL_BLOCKS = 32768;

const AIR_STATES = new Set(['minecraft:air', 'air', 'minecraft:cave_air', 'minecraft:void_air', 'cave_air', 'void_air']);

/**
 * 去掉状态串属性列表内（含括号两侧）的空白：外部未校验 .schem 可能写出
 * `oak_stairs[facing = east]`，而命令里的状态不能带空格。属性名与取值本身
 * 不含空白，去掉不影响语义，并让仅空白不同的写法归入同一分组。
 */
function normalizeStateWhitespace(state) {
  if (typeof state !== 'string') return state;
  const open = state.indexOf('[');
  if (open === -1) return state;
  const head = state.slice(0, open).trim();
  return `${head}[${state.slice(open + 1).replace(/\s+/g, '')}`;
}

const index = (x, y, z, W, L) => x + z * W + y * W * L;

const escape = (text) =>
  String(text)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');

const quote = (text) => `"${escape(text)}"`;

const number = (value) => (typeof value === 'bigint' ? value.toString() : String(value));

/**
 * 带类型的 NBT 树 → SNBT。
 *
 * 类型必须保留：`{Damage:1b}` 与 `{Damage:1}` 在游戏里不是一回事。
 *
 * @param {{t:number,v:unknown}} node decodeNbtTyped 产出的节点
 * @returns {string}
 */
export function snbt(node) {
  if (node == null || typeof node !== 'object') return '""';
  const value = node.v;
  switch (node.t) {
    case TAG.BYTE:
      return `${Number(value) | 0}b`;
    case TAG.SHORT:
      return `${Number(value) | 0}s`;
    case TAG.INT:
      return `${Number(value) | 0}`;
    case TAG.LONG:
      return `${number(value)}L`;
    case TAG.FLOAT:
      return `${number(value)}f`;
    case TAG.DOUBLE:
      return `${number(value)}d`;
    case TAG.BYTE_ARRAY:
      return `[B;${Array.from(value, (n) => `${Number(n) | 0}b`).join(',')}]`;
    case TAG.STRING:
      return quote(value);
    case TAG.LIST:
      return `[${value.map((item) => snbt(item)).join(',')}]`;
    case TAG.COMPOUND:
      return `{${Object.entries(value)
        .map(([key, child]) => `${quote(key)}:${snbt(child)}`)
        .join(',')}}`;
    case TAG.INT_ARRAY:
      return `[I;${value.map((n) => Number(n) | 0).join(',')}]`;
    case TAG.LONG_ARRAY:
      return `[L;${value.map((n) => `${number(n)}L`).join(',')}]`;
    default:
      return '""';
  }
}

/** 超过单条 `/fill` 上限时按最长轴二分，直到每一块都装得下。 */
function splitBox(box, maxFill) {
  const volume = (box.x2 - box.x1 + 1) * (box.y2 - box.y1 + 1) * (box.z2 - box.z1 + 1);
  if (volume <= maxFill) return [box];
  const start = [box.x1, box.y1, box.z1];
  const end = [box.x2, box.y2, box.z2];
  const extents = [end[0] - start[0] + 1, end[1] - start[1] + 1, end[2] - start[2] + 1];
  const axis = extents.indexOf(Math.max(...extents));
  const mid = start[axis] + Math.floor((end[axis] - start[axis]) / 2);
  const leftEnd = [...end];
  leftEnd[axis] = mid;
  const rightStart = [...start];
  rightStart[axis] = mid + 1;
  const left = { ...box, x2: leftEnd[0], y2: leftEnd[1], z2: leftEnd[2] };
  const right = { ...box, x1: rightStart[0], y1: rightStart[1], z1: rightStart[2] };
  return [...splitBox(left, maxFill), ...splitBox(right, maxFill)];
}

/**
 * 把同一状态的一堆格子合并成长方体。
 *
 * @param {Set<number>} open 仍在等待覆盖的局部下标
 * @param {{x:number,y:number,z:number}} size
 */
function mergeBoxes(open, size) {
  const { x: W, y: H, z: L } = size;
  const boxes = [];
  for (let y = 0; y < H; y++) {
    for (let z = 0; z < L; z++) {
      for (let x = 0; x < W; x++) {
        if (!open.has(index(x, y, z, W, L))) continue;
        let x2 = x;
        while (x2 + 1 < W && open.has(index(x2 + 1, y, z, W, L))) x2++;

        let z2 = z;
        for (;;) {
          const next = z2 + 1;
          if (next >= L) break;
          let whole = true;
          for (let xx = x; xx <= x2 && whole; xx++) whole = open.has(index(xx, y, next, W, L));
          if (!whole) break;
          z2 = next;
        }

        let y2 = y;
        for (;;) {
          const next = y2 + 1;
          if (next >= H) break;
          let whole = true;
          for (let xx = x; xx <= x2 && whole; xx++) {
            for (let zz = z; zz <= z2; zz++) {
              if (!open.has(index(xx, next, zz, W, L))) {
                whole = false;
                break;
              }
            }
          }
          if (!whole) break;
          y2 = next;
        }

        for (let yy = y; yy <= y2; yy++) {
          for (let zz = z; zz <= z2; zz++) {
            for (let xx = x; xx <= x2; xx++) open.delete(index(xx, yy, zz, W, L));
          }
        }
        boxes.push({ x1: x, y1: y, z1: z, x2, y2, z2 });
      }
    }
  }
  return boxes;
}

/**
 * VoxelGrid → 施工计划。
 *
 * @param {object} grid readSchem / runJsScript 的产出
 * @param {{
 *   origin?: {x:number,y:number,z:number}|null,  // 局部 (0,0,0) 放在世界的哪个坐标；默认用文件里的 origin
 *   clearAir?: boolean,                          // true = 空气也写（清场）；默认跳过
 *   maxFill?: number,
 * }} [options]
 */
export function planPlacement(grid, options = {}) {
  const size = grid.size;
  const { x: W, y: H, z: L } = size;
  const origin = options.origin ?? grid.origin ?? { x: 0, y: 0, z: 0 };
  const clearAir = options.clearAir === true;
  const maxFill = Math.max(1, options.maxFill ?? MAX_FILL_BLOCKS);

  /** 方块实体不能参与合并：它们必须逐格写，且带 NBT。 */
  const entities = new Map();
  for (const entity of grid.blockEntities ?? []) {
    entities.set(index(entity.x, entity.y, entity.z, W, L), entity);
  }

  const blocksByName = blocksByNameOf(grid.dataVersion)?.blocksByName ?? null;
  const completeCache = new Map();
  /** 原始状态串 → 完整规范状态；缓存保证同一 palette 条目只算一次。 */
  const complete = (state) => {
    if (completeCache.has(state)) return completeCache.get(state);
    const completed = completeStateString(state, blocksByName);
    completeCache.set(state, completed);
    return completed;
  };

  const groups = new Map();
  const blocks = [];
  const entityCells = [];
  const states = new Set();
  let air = 0;
  let nonAir = 0;

  for (let y = 0; y < H; y++) {
    for (let z = 0; z < L; z++) {
      for (let x = 0; x < W; x++) {
        const i = index(x, y, z, W, L);
        const paletteState = normalizeStateWhitespace(grid.palette[grid.data[i]] ?? 'minecraft:air');
        const isAirState = AIR_STATES.has(paletteState);
        // --clear-air：所有空气变体统一按 minecraft:air 进入方块清单、命令、分组与状态统计。
        const state = isAirState && clearAir ? 'minecraft:air' : paletteState;
        const fullState = complete(state);
        const entity = entities.get(i);
        const wx = x + origin.x;
        const wy = y + origin.y;
        const wz = z + origin.z;

        if (entity != null) {
          nonAir += 1;
          states.add(state);
          entityCells.push({ x: wx, y: wy, z: wz, state, nbt: entity.nbt });
          blocks.push({ x: wx, y: wy, z: wz, state, fullState, entity: entity.id });
          continue;
        }
        if (isAirState) {
          air += 1;
          if (!clearAir) continue;
          states.add(state);
          blocks.push({ x: wx, y: wy, z: wz, state, fullState });
        } else {
          nonAir += 1;
          states.add(state);
          blocks.push({ x: wx, y: wy, z: wz, state, fullState });
        }
        let bucket = groups.get(state);
        if (bucket == null) {
          bucket = new Set();
          groups.set(state, bucket);
        }
        bucket.add(i);
      }
    }
  }

  /** 命令按原始状态串分组：文本不同的状态不合并。 */
  /** @type {{x1:number,y1:number,z1:number,x2:number,y2:number,z2:number,state:string}[]} */
  const boxes = [];
  for (const [state, open] of groups) {
    for (const box of mergeBoxes(open, size)) boxes.push({ ...box, state });
  }
  // 从下往上：重力方块、流体、告示牌都更安全。
  boxes.sort((a, b) => a.y1 - b.y1 || a.z1 - b.z1 || a.x1 - b.x1);

  const commands = [];
  let fills = 0;
  let setblocks = 0;
  for (const box of boxes) {
    for (const part of splitBox(box, maxFill)) {
      const from = `${part.x1 + origin.x} ${part.y1 + origin.y} ${part.z1 + origin.z}`;
      const to = `${part.x2 + origin.x} ${part.y2 + origin.y} ${part.z2 + origin.z}`;
      const region = {
        x1: part.x1 + origin.x,
        y1: part.y1 + origin.y,
        z1: part.z1 + origin.z,
        x2: part.x2 + origin.x,
        y2: part.y2 + origin.y,
        z2: part.z2 + origin.z,
      };
      if (part.x1 === part.x2 && part.y1 === part.y2 && part.z1 === part.z2) {
        commands.push({ text: `/setblock ${from} ${part.state} replace`, state: part.state, region });
        setblocks += 1;
      } else {
        commands.push({ text: `/fill ${from} ${to} ${part.state} replace`, state: part.state, region });
        fills += 1;
      }
    }
  }

  entityCells.sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
  for (const cell of entityCells) {
    commands.push({
      text: `/setblock ${cell.x} ${cell.y} ${cell.z} ${cell.state}${snbt({ t: TAG.COMPOUND, v: cell.nbt })} replace`,
      state: cell.state,
      region: { x1: cell.x, y1: cell.y, z1: cell.z, x2: cell.x, y2: cell.y, z2: cell.z },
    });
    setblocks += 1;
  }

  const tooLong = commands.filter((command) => command.text.length > MAX_COMMAND_CHARS).map((command) => command.text);
  return {
    ok: tooLong.length === 0,
    size,
    origin,
    clearAir,
    // 施工前 forceload 这块区域，否则远处区块没加载，命令直接失败。
    forceload: { x1: origin.x, z1: origin.z, x2: origin.x + W - 1, z2: origin.z + L - 1 },
    stats: {
      cells: W * H * L,
      nonAir,
      air,
      states: states.size,
      fills,
      setblocks,
      entities: entityCells.length,
      commands: commands.length,
      maxCommandLength: commands.reduce((max, command) => Math.max(max, command.text.length), 0),
      maxCommandChars: MAX_COMMAND_CHARS,
      tooLong: tooLong.length,
    },
    commands,
    blocks,
    tooLong,
  };
}

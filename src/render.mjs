/**
 * src/render.mjs —— 预览渲染：VoxelGrid → 等距 PNG + ASCII 侧影
 * owner: view-smith。契约 §5 归属表：只负责"看得见"，不碰编译/校验/状态推断。
 *
 * 为什么这个模块是闸门：模型写完脚本靠看这张图判断对不对。图看不清，整条回路就瞎。
 * 所以三条硬要求都落在这里：
 *   1) 真等距投影 + 明暗面 → 看得出体积
 *   2) **同一份 VoxelGrid 必须能出 ASCII 侧影**（不能假设调用方 agent 能看图）
 *   3) 确定性：同一输入渲两次，字节级一致（无随机、无时间、颜色映射是纯函数）
 *
 * ---------------------------------------------------------------------------
 * 导出：
 *   renderPng(grid, opts)   -> Buffer   等距 PNG
 *   renderAscii(grid, opts) -> string   等距 ASCII 侧影（含图例）
 *   renderStats(grid, opts) -> object   CLI 拿去拼 --json 用的统计（不逐格罗列）
 *
 * opts（全部可选）：
 *   zoom        Number   每格多少像素。缺省 = 自动缩放到 maxWidth×maxHeight 内。
 *   maxWidth    Number   PNG 最大像素宽（默认 1400）/ 也用于 ASCII 的列数上限？不，
 *                        ASCII 用 asciiWidth。见下。
 *   maxHeight   Number   PNG 最大像素高（默认 1100）
 *   background  String   背景色（CSS 颜色）。缺省 = 竖直浅色渐变
 *   highlight   Array    低置信度格子。接受 [{x,y,z}] / [[x,y,z]] / ['x,y,z'] / Set<string>
 *   highlightSpace 'local'|'world'  默认 'local'（与 VoxelGrid 索引一致）
 *   highlightColor     String  默认 '#ff2d55'
 *   annotate    Boolean  PNG 顶部是否画一行统计条（默认 true；字体只用 ASCII）
 *   ground      Boolean  是否画地面底板（默认 true）
 *   crop        'auto'|'none'  预览是否裁到非空气包围盒（默认 'auto'，只影响预览）
 *   asciiWidth  Number   ASCII 最大列数（默认 72）
 *   asciiHeight Number   ASCII 最大行数（默认 40）
 *
 * 渲染非整块方块：楼梯（facing/half/shape）、半砖（type）。几何取自原版模型
 * （stairs/inner_stairs/outer_stairs 的 elements），已经在 roof-demo 里对照过。
 * 其它形状（栅栏/墙/台阶/活板门…）一律按整块画 —— 预览要的是轮廓，不是资产复刻。
 * 玻璃/水/冰按半透明画（挡不住后面的方块，也不参与遮挡剔除）。
 *
 * 确定性说明：不依赖随机数、时间、locale、哈希种子；颜色是状态字符串的纯函数；
 * 遍历顺序是索引顺序；排序带确定性 tie-break；canvas 对相同绘制指令产出相同像素
 * （自测里 sha256 双跑比对，且跨进程跑两次结果一致）。
 * 唯一的环境依赖是 annotate 统计条用到的系统字体——要跨机器 bit 级一致就传
 * `annotate:false`，模型像素本身与平台无关。
 */

import pkg from 'canvas';
const { createCanvas } = pkg;
import { idx } from './ir.mjs';

/* ============================ 投影与明暗 ============================ */

const SQRT3_2 = Math.sqrt(3) / 2;      // 等距：x/z 轴与水平成 ±30°
const SHADE = { top: 1.0, east: 0.68, south: 0.44 };   // 顶面最亮、右面次之、左面最暗

/* ============================ 相机 ============================ */

/**
 * 真正的正交相机：任意方位角 / 仰角。
 *
 * **角度约定（别猜，就这两条）**
 *   azimuth   相机所在的**罗盘方位**：0 = 北（-z 那侧）、90 = 东（+x）、180 = 南（+z）、270 = 西（-x）
 *   elevation 0 = 水平平视、90 = 正上方俯视
 *   两者都接受任意浮点数。
 *
 * 投影**默认正交**（建筑要能量比例；透视会让远近变形，没法判断开间大小）。
 * `persp: true`（CLI `--persp --fov D`）切透视——只换投影公式：体素盒互不穿插，
 * 沿同一视轴的画家排序在透视下依然成立，可见面判定/着色/剔除全部复用。
 * 对应 bpy 相机 Type 的 ORTHO / PERSP 两档（PANO 对建筑审查无意义，不做）。
 *
 * 相机基（世界坐标，右手系，屏幕 x 向右、y 向上）：
 *   dir   = ( sin a·cos e,  sin e, -cos a·cos e )   // 从目标指向相机
 *   right = ( -cos a,       0,     -sin a        )   // 屏幕右（与 elevation 无关）
 *   up    = ( -sin a·sin e, cos e,  cos a·sin e  )   // 屏幕上
 * 三个向量两两正交，e=90 时也不退化（俯视时屏幕的"上"由方位角决定）。
 *
 * 老版本用的是写死的 8 个特例（sx/sz ∈ ±1）。它们的投影其实**就是这个相机**在
 * (azimuth 135, elevation 35.2644) 处的结果，只差一个统一的 √(3/2) 缩放——
 * 数学上等距(axonometric)在这里正好等价于正交，所以可以统一，不用两套并存。
 * （顺带查出老代码里 iso-ne / iso-sw 的屏幕横向是**反的**——镜像视图，已一并修掉。）
 */
const DEG = Math.PI / 180;
const ISO_ELEVATION = Math.asin(1 / Math.sqrt(3)) / DEG;   // 35.2644°，等距视角的真实仰角

export const cameraBasis = (azimuth, elevation) => {
  const a = azimuth * DEG, e = elevation * DEG;
  const sa = Math.sin(a), ca = Math.cos(a), se = Math.sin(e), ce = Math.cos(e);
  return {
    dir: [sa * ce, se, -ca * ce],
    right: [-ca, 0, -sa],
    up: [-sa * se, ce, ca * se],
  };
};

const normAz = (a) => ((a % 360) + 360) % 360;
const fmtAngle = (v) => {
  const r = Math.round(v * 1000) / 1000;
  return Number.isInteger(r) ? String(r) : String(r);
};
const COMPASS = (az) => {
  const names = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];
  return names[Math.round(normAz(az) / 45) % 8];
};

/**
 * 预设 = 同一个相机的特例。
 *   main / iso-* : 等距转角的真实参数（azimuth 135/315/45/225，elevation 35.2644）
 *   四个立面     : elevation 0，方位角决定看哪一面
 *   top          : elevation 90，azimuth 180 使屏幕右=+x、屏幕下=+z（平面图的习惯朝向）
 */
const PRESETS = {
  main: { azimuth: 135, elevation: ISO_ELEVATION },
  'iso-nw': { azimuth: 315, elevation: ISO_ELEVATION },
  'iso-ne': { azimuth: 45, elevation: ISO_ELEVATION },
  'iso-sw': { azimuth: 225, elevation: ISO_ELEVATION },
  north: { azimuth: 0, elevation: 0 },
  south: { azimuth: 180, elevation: 0 },
  east: { azimuth: 90, elevation: 0 },
  west: { azimuth: 270, elevation: 0 },
  top: { azimuth: 180, elevation: 90 },
};

/** 兼容旧代码：VIEWS[name] 给出该预设的相机参数（只读）。 */
export const VIEWS = Object.freeze(Object.fromEntries(
  Object.entries(PRESETS).map(([k, v]) => [k, Object.freeze({ ...v })])
));
export const VIEW_NAMES = Object.freeze(Object.keys(PRESETS));

/** 正立面：轴 + 从哪头看 + 屏幕横向怎么摆（别镜像反了）。 */
const ELEV = {
  // 站在北边往南看：西(-x)在右手边 → 屏幕 x 随 x 减小而增大
  north: { axis: 'z', from: 'min', screenX: (x, z, box) => box.x1 - x },
  // 站在南边往北看：东(+x)在右手边
  south: { axis: 'z', from: 'max', screenX: (x, z, box) => x - box.x0 },
  // 站在东边往西看：北(-z)在右手边
  east: { axis: 'x', from: 'max', screenX: (x, z, box) => box.z1 - z },
  // 站在西边往东看：南(+z)在右手边
  west: { axis: 'x', from: 'min', screenX: (x, z, box) => z - box.z0 },
};

const EPS = 1e-9;

/**
 * 不认识的参数一律报错，绝不静默回退（契约第 14 条：不许"看起来成功、其实不是你要的"）。
 * 静默回退对调用方最恶劣——调用方往往是模型，它没有任何办法发现角度被吞了。
 */
function assertKnownKeys(view, allowed, form) {
  const unknown = Object.keys(view).filter((k) => !allowed.includes(k));
  if (unknown.length) {
    throw new Error(
      `view 不认识的参数 ${unknown.map((k) => JSON.stringify(k)).join(', ')}（当前按 ${form} 解析，` +
      `只接受 ${allowed.join(' / ')}）。支持的写法：字符串预设 ${VIEW_NAMES.join('/')}；` +
      `或 {azimuth, elevation}；或 {elev:'north'|'east'|'south'|'west'}；或 {plan:true}`
    );
  }
}

/**
 * 决定用哪种画法：
 *   elevation 恰好 0 且方位角是 90 的整数倍 → 平面正投影立面（墙是平的、能量比例）
 *   elevation 恰好 90 且方位角 180        → 平面图
 *   其余                                  → 通用 3D 正交渲染（画家算法）
 * 预设全部落在前两类或 iso 上，所以预设图与老版本一致（只是缩放因子吸收进 zoom）。
 */
function styleOf(azimuth, elevation) {
  const az = normAz(azimuth);
  if (Math.abs(elevation) < EPS) {
    const face = { 0: 'north', 90: 'east', 180: 'south', 270: 'west' }[Math.round(az)];
    if (face !== undefined && Math.abs(az - Math.round(az)) < EPS) return { style: 'elev', face };
  }
  if (Math.abs(elevation - 90) < EPS && Math.abs(az - 180) < EPS) return { style: 'plan' };
  return { style: 'iso' };
}

/**
 * 把任意 view 参数解析成相机。
 *   字符串        → 预设（main / south / east / north / west / top / iso-nw / iso-ne / iso-sw）
 *   {azimuth, elevation} → 自定义正交相机（任意浮点角）
 *   {elev, plan, sx, sz} → 旧式内部用法（保留兼容）
 * @returns {{id:string, azimuth:number, elevation:number, ortho:true, label:string, style:string}}
 */
export function resolveView(view) {
  if (view == null) return resolveView('main');
  if (typeof view === 'string') {
    const p = PRESETS[view];
    if (!p) throw new Error(`未知视角 ${JSON.stringify(view)}（可选：${VIEW_NAMES.join(' / ')}，或传 {azimuth, elevation}）`);
    return { id: view, ...resolveCamera(p.azimuth, p.elevation, view) };
  }
  if (typeof view === 'object') {
    // 旧式：{elev:'north'} / {plan:true} / {sx,sz}
    if (view.elev !== undefined) {
      assertKnownKeys(view, ['id', 'elev'], '{elev} 形式');
      if (!ELEV[view.elev]) throw new Error(`未知正立面 ${JSON.stringify(view.elev)}（可选：${Object.keys(ELEV).join(' / ')}）`);
      const az = { north: 0, east: 90, south: 180, west: 270 }[view.elev];
      return { id: view.id ?? `${view.elev}-elev`, ...resolveCamera(az, 0, view.id ?? `${view.elev}-elev`) };
    }
    if (view.plan && view.azimuth === undefined) {
      assertKnownKeys(view, ['id', 'plan'], '{plan} 形式');
      return { id: view.id ?? 'top', ...resolveCamera(180, 90, view.id ?? 'top') };
    }
    if (view.azimuth === undefined && (view.sx !== undefined || view.sz !== undefined)) {
      assertKnownKeys(view, ['id', 'sx', 'sz'], '{sx, sz} 形式');
      const sx = view.sx === -1 ? -1 : 1, sz = view.sz === -1 ? -1 : 1;
      // 老的 sx/sz 组合 → 对应的等距方位角
      const az = { '1,1': 135, '-1,1': 225, '1,-1': 45, '-1,-1': 315 }[`${sx},${sz}`];
      return { id: view.id ?? `iso-s${sx}s${sz}`, ...resolveCamera(az, ISO_ELEVATION, `iso-s${sx}s${sz}`) };
    }
    assertKnownKeys(view, ['id', 'azimuth', 'elevation'], '{azimuth, elevation} 形式');
    // 两个角都必须显式给。缺一个就默认成 0，会重演"角度被无声吞掉"——调用方是模型，发现不了。
    if (view.azimuth === undefined || view.elevation === undefined) {
      throw new Error(
        `自定义相机必须同时给 azimuth 和 elevation（收到 ${JSON.stringify({ ...view })}）。` +
        'azimuth 0=北(-z)/90=东(+x)/180=南(+z)/270=西(-x)；elevation 0=平视/90=俯视，均接受浮点数。' +
        '只转方向也要写明确：{azimuth: 30, elevation: 0}'
      );
    }
    const azimuth = Number(view.azimuth);
    const elevation = Number(view.elevation);
    if (!Number.isFinite(azimuth) || !Number.isFinite(elevation)) {
      throw new Error(`view.azimuth / view.elevation 必须是数字（收到 ${JSON.stringify(view)}）`);
    }
    const id = view.id ?? `az${fmtAngle(normAz(azimuth))}-el${fmtAngle(elevation)}`;
    return { id, ...resolveCamera(azimuth, elevation, id) };
  }
  throw new Error(`view 参数不认识：${JSON.stringify(view)}`);
}

function resolveCamera(azimuth, elevation, id) {
  const az = normAz(azimuth);
  const st = styleOf(az, elevation);
  const layer = st.style === 'elev' ? `· ${st.face} facade（正交正投影，墙是平的）`
    : st.style === 'plan' ? '· plan（正交俯视，屏幕右=+x 屏幕下=+z）'
      : '· orthographic 3D（画家算法，斜视角下两个侧面都可见）';
  return {
    azimuth: az,
    elevation,
    ortho: true,
    style: st.style,
    face: st.face,
    label: `azimuth ${fmtAngle(az)}° (${COMPASS(az)}) · elevation ${fmtAngle(elevation)}° ${layer}`,
  };
}

/**
 * 转盘：等分方位角，返回 n 个相机 spec（可直接塞进 renderPng 的 view）。
 * @example orbitViews(8) // 8 个方位，仰角 28°
 */
export function orbitViews(n, { elevation = 30, startAzimuth = 0 } = {}) {
  if (!Number.isInteger(n) || n < 1) throw new Error(`orbitViews: n 必须是正整数（收到 ${n}）`);
  if (!Number.isFinite(elevation) || !Number.isFinite(startAzimuth)) {
    throw new Error('orbitViews: elevation / startAzimuth 必须是数字');
  }
  return Array.from({ length: n }, (_, i) => ({
    azimuth: normAz(startAzimuth + (i * 360) / n),
    elevation,
  }));
}

/* ============================ 颜色 ============================ */

/** 手调色：最常出现在建筑里的方块。键是"方块名"（不含状态）。 */
const EXACT = {
  'minecraft:stone': [126, 126, 126],
  'minecraft:stone_bricks': [124, 124, 121],
  'minecraft:mossy_stone_bricks': [101, 118, 94],
  'minecraft:cobblestone': [129, 129, 129],
  'minecraft:smooth_stone': [158, 158, 158],
  'minecraft:deepslate': [82, 82, 86],
  'minecraft:deepslate_bricks': [71, 71, 75],
  'minecraft:deepslate_tiles': [84, 90, 100],
  'minecraft:polished_deepslate': [72, 72, 76],
  'minecraft:cobbled_deepslate': [79, 79, 83],
  'minecraft:blackstone': [43, 36, 41],
  'minecraft:polished_blackstone': [45, 46, 50],
  'minecraft:polished_blackstone_bricks': [40, 40, 44],
  'minecraft:gilded_blackstone': [60, 44, 44],
  'minecraft:oak_planks': [162, 130, 79],
  'minecraft:spruce_planks': [115, 85, 49],
  'minecraft:dark_oak_planks': [67, 43, 20],
  'minecraft:birch_planks': [196, 179, 123],
  'minecraft:jungle_planks': [160, 115, 81],
  'minecraft:acacia_planks': [169, 92, 51],
  'minecraft:bamboo_planks': [193, 166, 84],
  'minecraft:cherry_planks': [226, 178, 168],
  'minecraft:oak_log': [110, 86, 51],
  'minecraft:spruce_log': [59, 43, 26],
  'minecraft:dark_oak_log': [61, 41, 21],
  'minecraft:stripped_oak_log': [177, 144, 86],
  'minecraft:stripped_spruce_log': [116, 90, 51],
  'minecraft:white_wool': [233, 236, 236],
  'minecraft:white_concrete': [207, 213, 214],
  'minecraft:light_gray_concrete': [125, 125, 115],
  'minecraft:gray_concrete': [55, 58, 62],
  'minecraft:black_concrete': [8, 10, 15],
  'minecraft:red_concrete': [142, 33, 33],
  'minecraft:terracotta': [152, 94, 67],
  'minecraft:bricks': [150, 97, 83],
  'minecraft:mud_bricks': [137, 103, 79],
  'minecraft:quartz_block': [235, 229, 222],
  'minecraft:smooth_quartz': [235, 229, 222],
  'minecraft:sandstone': [216, 203, 155],
  'minecraft:smooth_sandstone': [223, 212, 166],
  'minecraft:dirt': [134, 96, 67],
  'minecraft:grass_block': [124, 145, 76],
  'minecraft:gravel': [131, 127, 126],
  'minecraft:sand': [219, 207, 163],
  'minecraft:gold_block': [246, 208, 61],
  'minecraft:iron_block': [220, 220, 220],
  'minecraft:copper_block': [192, 107, 79],
  'minecraft:waxed_oxidized_copper': [82, 168, 132],
  'minecraft:waxed_weathered_copper': [108, 153, 110],
  'minecraft:glass': [200, 222, 232],
  'minecraft:water': [51, 91, 200],
  'minecraft:lava': [207, 92, 18],
  'minecraft:ice': [145, 183, 235],
  'minecraft:oak_leaves': [60, 111, 40],
  'minecraft:spruce_leaves': [44, 84, 46],
  'minecraft:red_wool': [161, 39, 35],
  'minecraft:red_carpet': [161, 39, 35],
  'minecraft:deepslate_tile_stairs': [94, 101, 112],
  'minecraft:deepslate_tile_slab': [94, 101, 112],
  'minecraft:stone_brick_stairs': [124, 124, 121],
  'minecraft:stone_brick_slab': [124, 124, 121],
  'minecraft:spruce_stairs': [115, 85, 49],
  'minecraft:spruce_slab': [115, 85, 49],
  'minecraft:oak_stairs': [162, 130, 79],
  'minecraft:oak_slab': [162, 130, 79],
  'minecraft:dark_oak_stairs': [67, 43, 20],
  'minecraft:dark_oak_slab': [67, 43, 20],
  'minecraft:polished_blackstone_stairs': [45, 46, 50],
  'minecraft:polished_blackstone_slab': [45, 46, 50],
  // ── 年节色（D29）：灯笼/春联/窗纸/雪。没有这几项 banner 会走哈希兜底变成灰紫，
  //    整条街的"红火"就没了——颜色表是视觉语义的一部分，不是装饰。
  'minecraft:red_banner': [152, 32, 30],
  'minecraft:red_wall_banner': [152, 32, 30],
  'minecraft:white_banner': [232, 232, 226],
  'minecraft:yellow_banner': [230, 180, 45],
  'minecraft:blue_banner': [52, 72, 145],
  'minecraft:lantern': [236, 156, 62],
  'minecraft:soul_lantern': [92, 198, 196],
  'minecraft:sea_lantern': [186, 216, 210],
  'minecraft:glowstone': [238, 210, 146],
  'minecraft:redstone_lamp': [214, 166, 84],
  'minecraft:snow': [242, 247, 252],
  'minecraft:snow_block': [242, 247, 252],
  'minecraft:glass_pane': [208, 228, 236],
  'minecraft:white_stained_glass': [232, 237, 242],
  'minecraft:yellow_stained_glass': [238, 216, 118],
  'minecraft:orange_stained_glass': [222, 140, 54],
  'minecraft:red_stained_glass': [168, 48, 48],
  'minecraft:green_stained_glass': [88, 158, 90],
  'minecraft:emerald_block': [60, 190, 110],
  'minecraft:green_concrete': [72, 110, 36],
  'minecraft:lime_concrete': [110, 160, 40],
  'minecraft:honeycomb_block': [230, 172, 62],
  'minecraft:dried_kelp_block': [58, 80, 42],
  'minecraft:bamboo_block': [190, 172, 94],
  'minecraft:campfire': [150, 110, 58],
  'minecraft:cauldron': [72, 72, 74],
  'minecraft:chest': [164, 122, 58],
  'minecraft:barrel': [140, 100, 56],
  'minecraft:bookshelf': [140, 110, 70],
  'minecraft:flower_pot': [158, 92, 62],
  'minecraft:white_tulip': [236, 240, 233],
  'minecraft:oxeye_daisy': [236, 240, 226],
  'minecraft:poppy': [200, 44, 44],
  'minecraft:dandelion': [232, 210, 62],
  'minecraft:short_grass': [110, 160, 70],
  'minecraft:warped_planks': [43, 104, 99],
  'minecraft:crimson_planks': [101, 48, 70],
  'minecraft:crimson_door': [110, 50, 70],
  'minecraft:dark_oak_door': [80, 55, 30],
  'minecraft:spruce_door': [110, 85, 50],
  'minecraft:oak_door': [150, 110, 65],
  'minecraft:hay_block': [166, 136, 38],
  'minecraft:end_rod': [232, 230, 222],
  'minecraft:chain': [86, 88, 92],
  'minecraft:water_cauldron': [70, 110, 160],
  'minecraft:red_nether_bricks': [70, 21, 22],
  'minecraft:crying_obsidian': [42, 20, 62],
};

/** 半透明：不遮挡后面的方块，也不参与遮挡剔除。 */
const TRANSLUCENT_HINT = /glass|water|ice|slime|honey/;

/** 稳定哈希（FNV-1a 32bit）。只用来定色相，不用于任何需要密码学强度的地方。 */
function hash32(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 'minecraft:oak_stairs[facing=north]' → { name:'minecraft:oak_stairs', props:{facing:'north'} } */
export function parseState(state) {
  const i = state.indexOf('[');
  if (i < 0) return { name: state, props: {} };
  const name = state.slice(0, i);
  const props = {};
  const body = state.slice(i + 1, state.lastIndexOf(']'));
  for (const kv of body.split(',')) {
    const e = kv.indexOf('=');
    if (e > 0) props[kv.slice(0, e).trim()] = kv.slice(e + 1).trim();
  }
  return { name, props };
}

export const blockName = (state) => parseState(state).name;

function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const t = hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x]
    : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x];
  const m = l - c / 2;
  return t.map((v) => Math.round(Math.min(255, Math.max(0, (v + m) * 255))));
}

/**
 * 状态 → 颜色。**纯函数**：同一状态永远同一颜色（确定性的根）。
 *
 * 解析顺序（顺序本身就是这个函数的正确性来源）：
 *   1) EXACT 手调色（含"去掉形状后缀"再试一次 → 楼梯/台阶继承母方块的颜色）
 *   2) 材质关键词：石材/深板岩/砂岩/木板…（**石材系必须是灰的**）
 *   3) 颜色词：lime_concrete 该是绿的，红陶该是红的（只在可染色材料上生效）
 *   4) 兜底哈希：低饱和，绝不出现刺眼的随机色
 *
 * 老版本的写法是 `name.split('_')[0]` 当家族 —— `chiseled_stone_bricks` 的家族
 * 就成了 `chiseled`，`diorite` 自成一家，哈希出色相后石砖被渲成鲜绿。
 * 图会开始误导人：模型看到绿石头会去改一个本来正确的脚本。
 */
export function stateColor(state) {
  const { name } = parseState(state);
  const exact = EXACT[name];
  if (exact) return exact.slice();
  const base = baseName(name);
  const exactBase = EXACT[`minecraft:${base}`] ?? EXACT[`minecraft:${base}s`];
  if (exactBase) {
    // 母方块有手调色：形状变体只做一点明度抖动，别把家族色带跑
    return jitter(exactBase, base);
  }
  const mat = materialBase(base);
  const dye = dyeBase(base);          // 可染色材料"颜色词优先"：lime_concrete 该是绿的
  if (dye) return jitter(dye, base);
  if (mat) return jitter(mat, base);
  const hue = hash32(base.slice(0, 4) || base) % 360;
  const v = hash32(base);
  const sat = 0.08 + ((v >>> 3) % 22) / 100;        // 0.08..0.29 低饱和
  const light = 0.32 + ((v >>> 11) % 26) / 100;     // 0.32..0.57 中低明度
  return hslToRgb(hue, sat, light);
}

/** 形状后缀去掉 → 楼梯/台阶/墙继承母方块的颜色，同一族的图才不会花。 */
const SHAPE_SUFFIX = /_(stairs|slab|wall|fence_gate|fence|door|trapdoor|button|pressure_plate|sign|bars|gate|pane)$/;
export function baseName(name) {
  return String(name).replace(/^minecraft:/, '').replace(SHAPE_SUFFIX, '');
}

/** 同族抖动：只动明度 ±7%，色相饱和度锁死 → 家族色不会被抖跑。 */
function jitter(rgb, key) {
  const v = hash32(key);
  const k = 1 + (((v >>> 5) % 15) - 7) / 100;
  return rgb.map((c) => Math.round(Math.min(255, Math.max(0, c * k))));
}

/**
 * 材质关键词 → 基准色。**顺序有意义**：更具体的词必须排在更泛的词前面
 * （sandstone/blackstone/deepslate 都含 'stone'，必须排在 'stone' 之前）。
 */
const MATERIAL_BASE = [
  ['deepslate', [78, 84, 93]],
  ['blackstone', [44, 38, 43]],
  ['basalt', [72, 70, 74]],
  ['obsidian', [22, 18, 32]],
  ['sculk', [24, 34, 40]],
  ['mossy', [94, 116, 72]],
  ['prismarine', [99, 156, 151]],
  ['quartz', [235, 229, 222]],
  ['red_sandstone', [186, 99, 66]],
  ['sandstone', [216, 203, 155]],
  ['sand', [216, 203, 155]],
  ['clay', [160, 166, 179]],
  ['mud', [60, 57, 60]],
  ['dripstone', [143, 111, 95]],
  ['netherrack', [97, 38, 38]],
  ['end_stone', [219, 222, 158]],
  // 带定语的"砖"必须排在泛用的 'brick' 之前，否则 stone_bricks 会被当成红砖
  ['stone_brick', [124, 124, 121]],
  ['tuff_brick', [108, 109, 102]],
  ['mud_brick', [137, 104, 88]],
  ['nether_brick', [44, 22, 26]],
  ['brick', [150, 97, 83]],
  ['cobble', [129, 129, 129]],
  ['andesite', [136, 136, 137]],
  ['diorite', [188, 188, 190]],
  ['granite', [149, 103, 85]],
  ['tuff', [108, 109, 102]],
  ['calcite', [223, 224, 220]],
  ['gravel', [131, 127, 126]],
  ['dirt', [134, 96, 67]],
  ['grass', [124, 145, 75]],
  ['stone', [125, 125, 125]],
  ['glass', [190, 220, 230]],
  ['copper', [192, 107, 79]],
  ['iron', [216, 216, 216]],
  ['gold', [246, 208, 61]],
  ['terracotta', [152, 94, 67]],
  ['concrete', [207, 213, 214]],
  ['wool', [233, 236, 236]],
  ['planks', [162, 130, 78]],
  // 木材**按树种**给色：门/活板门/栅栏/告示牌名里没有 'planks'，不认树种就掉进哈希兜底——
  // 于是 oak_door 是随机色，立面里"这是木门还是洞"就答不上来（实测反馈第 4 条）
  ['dark_oak', [67, 43, 20]],
  ['spruce', [115, 85, 49]],
  ['birch', [196, 179, 123]],
  ['jungle', [160, 115, 81]],
  ['acacia', [169, 92, 51]],
  ['mangrove', [117, 54, 48]],
  ['cherry', [226, 178, 168]],
  ['bamboo', [193, 166, 84]],
  ['crimson', [101, 48, 70]],
  ['warped', [43, 105, 99]],
  ['oak', [162, 130, 79]],
  ['log', [102, 81, 50]],
  ['leaves', [60, 120, 45]],
];

function materialBase(base) {
  for (const [key, rgb] of MATERIAL_BASE) {
    if (base.includes(key)) return rgb;
  }
  return null;
}

/** 16 个染料色（羊毛/混凝土/陶瓦这些"颜色词优先"的材料用）。 */
const DYE = {
  white: [233, 236, 236], orange: [240, 118, 19], magenta: [189, 68, 179], light_blue: [58, 175, 217],
  yellow: [248, 198, 39], lime: [112, 185, 25], pink: [237, 141, 172], gray: [98, 104, 110],
  light_gray: [142, 142, 134], cyan: [21, 137, 145], purple: [121, 42, 172], blue: [53, 57, 157],
  brown: [114, 71, 40], green: [84, 109, 27], red: [161, 39, 35], black: [30, 31, 35],
};
/** 这些材质"颜色词说了算"：lime_concrete 就该是绿的。 */
const DYEABLE = /(wool|concrete|carpet|terracotta|glass|glazed|bed|banner|candle|shulker|concrete_powder)/;

function dyeBase(base) {
  if (!DYEABLE.test(base)) return null;
  for (const word of ['light_blue', 'light_gray', 'white', 'orange', 'magenta', 'yellow', 'lime', 'pink', 'gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black']) {
    if (base.startsWith(word + '_') || base.includes('_' + word + '_')) {
      const c = DYE[word];
      // 陶瓦比染料色闷一点，别渲得跟羊毛一样艳
      return base.includes('terracotta') ? c.map((v) => Math.round(v * 0.78 + 40 * 0.22)) : c;
    }
  }
  return null;
}

/** 透明度：玻璃/水这类。 */
export function stateAlpha(state) {
  return TRANSLUCENT_HINT.test(parseState(state).name) ? 0.45 : 1;
}

/* ============================ 形状（楼梯/半砖） ============================ */

const DIRV = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };
const RIGHT = { north: 'east', east: 'south', south: 'west', west: 'north' };
const LEFT = { north: 'west', west: 'south', south: 'east', east: 'north' };
const OPP = { north: 'south', south: 'north', east: 'west', west: 'east' };
const FULL_BOX = [[0, 0, 0, 1, 1, 1]];

const axisOf = (d) => (d === 'east' || d === 'west' ? 'x' : 'z');
/** 该方向的"那一半"在 0..1 里的区间（原版模型：facing=east 时上半在 x 8..16）。 */
const halfRange = (d) => (d === 'east' || d === 'south' ? [0.5, 1] : [0, 0.5]);

/** d1 决定哪个轴取半边；d2=null 表示另一轴取全宽，否则另一轴也取 d2 的半边。 */
function boxFor(d1, d2) {
  const xspan = axisOf(d1) === 'x' ? halfRange(d1) : d2 ? halfRange(d2) : [0, 1];
  const zspan = axisOf(d1) === 'z' ? halfRange(d1) : d2 ? halfRange(d2) : [0, 1];
  return [xspan[0], 0, zspan[0], xspan[1], 1, zspan[1]];
}
/** 把长方体的 y 区间换成 [y0,y1]（楼梯的 half=top 就是靠这个整体镜像）。 */
const withY = (b, y0, y1) => [b[0], y0, b[2], b[3], y1, b[5]];

/**
 * 状态 → 该格内的长方体列表（局部 0..1）。未知形状按整块。
 * 依据（原版模型 elements，见 roof-demo/docs）：
 *   stairs.json        下半 slab + 上半在 facing 一侧
 *   outer_stairs.json  下半 slab + 1/4 块落在 (facing ∧ facing 的右/左)
 *   inner_stairs.json  下半 slab + 少掉 (facing 反面 ∧ 右/左的反面) 那个 1/4
 *   half=top 时整体上下镜像
 */
export function stateBoxes(state) {
  const { name, props } = parseState(state);
  if (name.endsWith('_stairs')) {
    const f = DIRV[props.facing] ? props.facing : 'north';
    const upsideDown = props.half === 'top';
    const slabY = upsideDown ? [0.5, 1] : [0, 0.5];
    const partY = upsideDown ? [0, 0.5] : [0.5, 1];
    const slab = [0, slabY[0], 0, 1, slabY[1], 1];
    const shape = props.shape ?? 'straight';
    if (shape === 'outer_left' || shape === 'outer_right') {
      const side = shape === 'outer_right' ? RIGHT[f] : LEFT[f];
      return [slab, withY(boxFor(f, side), partY[0], partY[1])];
    }
    if (shape === 'inner_left' || shape === 'inner_right') {
      const side = shape === 'inner_right' ? RIGHT[f] : LEFT[f];
      return [
        slab,
        withY(boxFor(f, null), partY[0], partY[1]),
        withY(boxFor(OPP[f], side), partY[0], partY[1]),
      ];
    }
    return [slab, withY(boxFor(f, null), partY[0], partY[1])];
  }
  if (name.endsWith('_slab')) {
    if (props.type === 'double') return FULL_BOX;
    return props.type === 'top' ? [[0, 0.5, 0, 1, 1, 1]] : [[0, 0, 0, 1, 0.5, 1]];
  }
  return FULL_BOX;
}

const isFullCube = (state) => {
  const { name, props } = parseState(state);
  if (name.endsWith('_stairs')) return false;
  if (name.endsWith('_slab')) return props.type === 'double';
  return true;
};

/* ============================ 收集可见方块 ============================ */

/** 取景包围盒 [D30]：'auto' | 'none' | {x0,y0,z0,x1,y1,z1}（局部坐标，含端点）。 */
function boundsOf(grid, crop) {
  const { x: W, y: H, z: L } = grid.size;
  if (crop === 'none') return { x0: 0, y0: 0, z0: 0, x1: W - 1, y1: H - 1, z1: L - 1 };
  if (crop && typeof crop === 'object') {
    const c = crop;
    const x0 = Math.max(0, Math.min(W - 1, Math.floor(Number(c.x0))));
    const y0 = Math.max(0, Math.min(H - 1, Math.floor(Number(c.y0))));
    const z0 = Math.max(0, Math.min(L - 1, Math.floor(Number(c.z0))));
    const x1 = Math.max(x0, Math.min(W - 1, Math.floor(Number(c.x1))));
    const y1 = Math.max(y0, Math.min(H - 1, Math.floor(Number(c.y1))));
    const z1 = Math.max(z0, Math.min(L - 1, Math.floor(Number(c.z1))));
    return { x0, y0, z0, x1, y1, z1 };
  }
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let y = 0; y < H; y++) {
    for (let z = 0; z < L; z++) {
      const base = z * W + y * W * L;
      for (let x = 0; x < W; x++) {
        if (grid.data[base + x] === 0) continue;
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (z < z0) z0 = z; if (z > z1) z1 = z;
      }
    }
  }
  if (x0 === Infinity) return { x0: 0, y0: 0, z0: 0, x1: W - 1, y1: H - 1, z1: L - 1, empty: true };
  return { x0, y0, z0, x1, y1, z1 };
}

/**
 * 收集要画的方块，按画家算法排序（从远到近，近的后画）。
 * 剔除被 6 个不透明整块完全包住的格子——看不影响观感，省一大截。
 */
function collect(grid, box, view) {
  const { x: W, y: H, z: L } = grid.size;
  const cam = view.azimuth !== undefined ? cameraBasis(view.azimuth, view.elevation) : { dir: [1, 1, 1] };
  const d = cam.dir;
  const opaque = grid.palette.map((s) => s !== 'minecraft:air' && stateAlpha(s) === 1 && isFullCube(s));
  const out = [];
  for (let y = box.y0; y <= box.y1; y++) {
    for (let z = box.z0; z <= box.z1; z++) {
      for (let x = box.x0; x <= box.x1; x++) {
        const pi = grid.data[idx(grid, x, y, z)];
        if (pi === 0) continue;
        if (opaque[pi]) {
          let hidden = true;
          for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
            const nx = x + dx, ny = y + dy, nz = z + dz;
            if (nx < 0 || ny < 0 || nz < 0 || nx >= W || ny >= H || nz >= L) { hidden = false; break; }
            if (!opaque[grid.data[idx(grid, nx, ny, nz)]]) { hidden = false; break; }
          }
          if (hidden) continue;
        }
        // 画家算法键 = 该格中心朝相机方向的投影距离；越大越近，先画远的
        out.push({ x, y, z, pi, key: (x + 0.5) * d[0] + (y + 0.5) * d[1] + (z + 0.5) * d[2] });
      }
    }
  }
  // 排序带 tie-break，避免依赖 sort 的稳定性
  out.sort((a, b) => a.key - b.key || a.y - b.y || a.z - b.z || a.x - b.x);
  return { blocks: out, opaque };
}

/* ============================ highlight 归一化 ============================ */

export function normalizeHighlight(highlight, grid, space = 'local') {
  // [M4] 返回 Map：key → 每格可选颜色（null = 用全局 highlightColor）。
  // 这样 --highlight-group（橙）与 --highlight-unconnected（红）能同图区分。
  const map = new Map();
  if (!highlight) return map;
  const items = highlight instanceof Set ? [...highlight] : Array.isArray(highlight) ? highlight : [highlight];
  const ox = grid.origin?.x ?? 0, oy = grid.origin?.y ?? 0, oz = grid.origin?.z ?? 0;
  for (const it of items) {
    let x, y, z;
    if (typeof it === 'string') {
      const p = it.split(',').map(Number);
      [x, y, z] = p;
    } else if (Array.isArray(it)) {
      [x, y, z] = it;
    } else if (it && typeof it === 'object') {
      ({ x, y, z } = it);
    } else continue;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    if (space === 'world') { x -= ox; y -= oy; z -= oz; }
    map.set(`${x},${y},${z}`, (it && typeof it === 'object' && it.color) ? String(it.color) : null);
  }
  return map;
}

const HL_RGB_CACHE = new Map();
/** 取一格的 highlight 颜色：每格色 > 全局色。 */
function hlRGBAt(hl, key, defaultRGB) {
  const c = hl.get(key);
  if (!c) return defaultRGB;
  let rgb = HL_RGB_CACHE.get(c);
  if (!rgb) { rgb = hexToRgb(c); HL_RGB_CACHE.set(c, rgb); }
  return rgb;
}

/* ============================ PNG ============================ */

const DEFAULTS = {
  maxWidth: 1400,
  maxHeight: 1100,
  asciiWidth: 72,
  asciiHeight: 40,
  background: null,
  highlight: null,
  highlightSpace: 'local',
  highlightColor: '#ff2d55',
  annotate: true,
  ground: true,
  crop: 'auto',
  view: 'main',
  persp: false,
  fov: 40,
  shiftX: 0,
  shiftY: 0,
  ruler: false,
  info: null,
};

const MAX_CANVAS = 8000;   // 单边像素硬上限，防止 zoom 给太大把内存打爆

function resolveOpts(opts) {
  const o = { ...DEFAULTS, ...(opts ?? {}) };
  o.zoom = Number.isFinite(o.zoom) && o.zoom > 0 ? Math.max(1, Math.floor(o.zoom)) : null;
  o.persp = !!o.persp;
  if (o.persp) {
    const fov = Number(o.fov);
    if (!Number.isFinite(fov) || fov < 20 || fov > 100) {
      throw new Error(`render: fov 必须在 20~100 度之间（收到 ${JSON.stringify(o.fov)}）`);
    }
    o.fov = fov;
  }
  // 镜头移位（bpy cam.data.shift_x/shift_y）：不转相机、平移取景框。
  // 单位 = 画面宽/高的比例（bpy 也按传感器尺寸的比例）；正值 = 取景框向右/向上移动。
  for (const k of ['shiftX', 'shiftY']) {
    const v = Number(o[k] ?? 0);
    if (!Number.isFinite(v) || v < -2 || v > 2) {
      throw new Error(`render: ${k} 必须在 [-2, 2] 内（画面宽/高的比例，收到 ${JSON.stringify(o[k])}）`);
    }
    o[k] = v;
  }
  // 自由相机 [D23]：o.eye / o.target（[x,y,z] 或 {x,y,z}，世界坐标）。必须成对。
  o.eye = norm3(o.eye, 'eye');
  o.target = norm3(o.target, 'target');
  if ((o.eye && !o.target) || (!o.eye && o.target)) {
    throw new Error('render: eye 和 target 必须成对给（要么都给，要么都用 azimuth/elevation）');
  }
  if (o.eye && Math.hypot(o.eye[0] - o.target[0], o.eye[1] - o.target[1], o.eye[2] - o.target[2]) < 1e-6) {
    throw new Error('render: eye 与 target 不能重合（视线方向没有定义）');
  }
  return o;
}

/** [D23] 接受 [x,y,z] 或 {x,y,z}，统一成数组；null/undefined 原样返回。 */
function norm3(v, name) {
  if (v == null) return null;
  const arr = Array.isArray(v) ? v : [v.x, v.y, v.z];
  if (arr.length !== 3 || !arr.every((n) => Number.isFinite(Number(n)))) {
    throw new Error(`render: ${name} 必须是 [x,y,z] 或 {x,y,z}（收到 ${JSON.stringify(v)}）`);
  }
  return arr.map(Number);
}

export function renderPng(grid, opts) {
  const o = resolveOpts(opts);
  let view = resolveView(o.view);
  // [D23] 自由相机：eye/target（世界坐标，按 grid.origin 换算到局部）→ 解出方位/仰角，
  // 复用同一套相机基（right/up 由视角方向唯一决定，画家排序键也随之正确）。
  // 强制 style='iso'：立面的专用平面渲染器不参与自由相机。
  let lookAt = null;
  if (o.eye && o.target) {
    const oX = grid.origin?.x ?? 0, oY = grid.origin?.y ?? 0, oZ = grid.origin?.z ?? 0;
    const E = [o.eye[0] - oX, o.eye[1] - oY, o.eye[2] - oZ];
    const T = [o.target[0] - oX, o.target[1] - oY, o.target[2] - oZ];
    const f = [T[0] - E[0], T[1] - E[1], T[2] - E[2]];
    const len = Math.hypot(...f);
    const dir = f.map((v) => -v / len); // 目标 → 相机（与 cameraBasis.dir 同义）
    const elevation = Math.asin(Math.max(-1, Math.min(1, dir[1]))) / DEG;
    const azimuth = (Math.atan2(dir[0], -dir[2]) / DEG + 360) % 360;
    lookAt = { eye: E, dist: len };
    view = { ...view, id: 'look-at', label: 'look-at', azimuth, elevation, style: 'iso' };
  }
  if (o.persp && view.style !== 'iso') {
    throw new Error(
      `render: persp 只适用于等轴/自定义角度视图（立面/俯视预设是平面正投影，不参与透视）——收到 view=${JSON.stringify(view.id)}`,
    );
  }
  if ((o.shiftX || o.shiftY) && view.style !== 'iso') {
    throw new Error(
      `render: shiftX/shiftY（镜头移位）只适用于等轴/自定义角度视图（立面/俯视是专用布局，不参与移位）——收到 view=${JSON.stringify(view.id)}`,
    );
  }
  const box = boundsOf(grid, o.crop);
  if (view.style === 'elev') return renderElevation(grid, box, o, view);
  if (view.style === 'plan') return renderPlan(grid, box, o, view);
  const { blocks, opaque } = collect(grid, box, view);
  const hl = normalizeHighlight(o.highlight, grid, o.highlightSpace);

  const { x: W, y: H, z: L } = grid.size;
  const cam = cameraBasis(view.azimuth, view.elevation);
  // 投影：(x,y,z) → [u, v]（像素无关的世界单位）。正交 = 往 (right, up) 两个基上投；
  // 透视 = 同一套基 + 沿视轴的深度除法。
  //   默认相机：在包围盒中心沿 cam.dir 退 dist 处，dist 由 fov 反推（保持取景）。
  //   自由相机（look-at）：眼睛在显式位置，dist = |target − eye|。
  // 画家排序键 collect() 已按同一视轴算好，透视不改变互不穿插体素盒的背→前顺序。
  const xs = [box.x0, box.x1 + 1], ys = [box.y0, box.y1 + 1], zs = [box.z0, box.z1 + 1];
  let project;
  if (o.persp) {
    let eye;
    let distRef;
    if (lookAt) {
      eye = lookAt.eye;
      distRef = lookAt.dist;
    } else {
      const f = Math.tan((o.fov * DEG) / 2);
      const cx = (box.x0 + box.x1 + 1) / 2, cy = (box.y0 + box.y1 + 1) / 2, cz = (box.z0 + box.z1 + 1) / 2;
      const diag = Math.hypot(box.x1 - box.x0 + 1, box.y1 - box.y0 + 1, box.z1 - box.z0 + 1);
      // 相机距离由 fov **反推**（保持取景范围）：fov 大 → 相机近 → 透视强；fov 小 → 趋近平行。
      distRef = (diag / 2) / f * 1.15 + 2;
      eye = [cx + cam.dir[0] * distRef, cy + cam.dir[1] * distRef, cz + cam.dir[2] * distRef];
    }
    project = (x, y, z) => {
      const rx = x - eye[0], ry = y - eye[1], rz = z - eye[2];
      const depth = Math.max(distRef - (rx * cam.dir[0] + ry * cam.dir[1] + rz * cam.dir[2]), 0.25);
      // ×distRef 把单位归一到与正交同量级（目标平面处 u=dot(right)，自动取景不撞 zoom 上限）
      const k = distRef / depth;
      const u = (rx * cam.right[0] + ry * cam.right[1] + rz * cam.right[2]) * k;
      const v = -(rx * cam.up[0] + ry * cam.up[1] + rz * cam.up[2]) * k;
      return [u, v];
    };
  } else {
    project = (x, y, z) => [
      x * cam.right[0] + z * cam.right[2],
      -(x * cam.up[0] + y * cam.up[1] + z * cam.up[2]),
    ];
  }
  // 包围盒：8 个角全投影一遍取极值（任意角度/投影都成立，不靠特例）
  const px = [], py = [];
  for (const x of xs) for (const y of ys) for (const z of zs) {
    const [u, v] = project(x, y, z);
    px.push(u);
    py.push(v);
  }
  const minPx = Math.min(...px), maxPx = Math.max(...px);
  const minPy = Math.min(...py), maxPy = Math.max(...py);
  const wUnits = maxPx - minPx, hUnits = maxPy - minPy;

  const PAD = 18;
  const HEAD = o.annotate ? 30 : 0;
  let zoom = o.zoom;
  let CW;
  let CH;
  let ox;
  let oy;
  if (lookAt && o.persp) {
    // [D23] 自由相机 + 透视 = bpy 语义：镜头与窗口固定，fov 改变构图（不许被自动取景吃掉）。
    // 窗口 = maxWidth×maxHeight；目标平面处半高对应 (CH−PAD×2−HEAD)/2 像素。
    CW = Math.min(o.maxWidth, MAX_CANVAS);
    CH = Math.min(o.maxHeight, MAX_CANVAS);
    const mult = zoom || 1;
    zoom = ((CH - PAD * 2 - HEAD) / 2) / (lookAt.dist * Math.tan((o.fov * DEG) / 2)) * mult;
    ox = CW / 2 - o.shiftX * CW;
    oy = HEAD + (CH - HEAD) / 2 + o.shiftY * (CH - HEAD);
  } else {
    if (!zoom) {
      zoom = Math.floor(Math.min((o.maxWidth - PAD * 2) / Math.max(wUnits, 1e-6), (o.maxHeight - PAD * 2 - HEAD) / Math.max(hUnits, 1e-6)));
      zoom = Math.max(1, Math.min(zoom, 64));
    }
    // 硬上限
    if (wUnits * zoom + PAD * 2 > MAX_CANVAS) zoom = Math.max(1, Math.floor((MAX_CANVAS - PAD * 2) / wUnits));
    if (hUnits * zoom + PAD * 2 + HEAD > MAX_CANVAS) zoom = Math.max(1, Math.floor((MAX_CANVAS - PAD * 2 - HEAD) / hUnits));

    CW = Math.max(8, Math.ceil(wUnits * zoom) + PAD * 2);
    CH = Math.max(8, Math.ceil(hUnits * zoom) + PAD * 2 + HEAD);
    // 镜头移位：按画面宽/高的比例平移取景框（正值 = 框向右/向上移 → 内容向左/向下移）
    ox = PAD - minPx * zoom - o.shiftX * wUnits * zoom;
    oy = HEAD + PAD - minPy * zoom + o.shiftY * hUnits * zoom;
  }
  const canvas = createCanvas(CW, CH);
  const ctx = canvas.getContext('2d');
  const P = (x, y, z) => {
    const [u, v] = project(x, y, z);
    return [u * zoom + ox, v * zoom + oy];
  };

  // 背景
  if (o.background) {
    ctx.fillStyle = String(o.background);
  } else {
    const g = ctx.createLinearGradient(0, 0, 0, CH);
    g.addColorStop(0, '#f8fafc');
    g.addColorStop(1, '#e4eaf2');
    ctx.fillStyle = g;
  }
  ctx.fillRect(0, 0, CW, CH);

  // 地面
  if (o.ground) {
    const m = 4;
    const q = [P(box.x0 - m, box.y0 - 0.03, box.z0 - m), P(box.x1 + 1 + m, box.y0 - 0.03, box.z0 - m),
      P(box.x1 + 1 + m, box.y0 - 0.03, box.z1 + 1 + m), P(box.x0 - m, box.y0 - 0.03, box.z1 + 1 + m)];
    ctx.beginPath();
    ctx.moveTo(...q[0]);
    for (const p of q.slice(1)) ctx.lineTo(...p);
    ctx.closePath();
    ctx.fillStyle = '#dde4ee';
    ctx.fill();
    ctx.strokeStyle = '#c8d1de';
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  // pts 是 3D 世界坐标，必须过 P() 投影 —— 少这一步就会画到左上角几个像素里
  const face = (pts, rgb, shade, alpha) => {
    ctx.beginPath();
    const p0 = P(...pts[0]);
    ctx.moveTo(p0[0], p0[1]);
    for (const p of pts.slice(1)) {
      const q = P(...p);
      ctx.lineTo(q[0], q[1]);
    }
    ctx.closePath();
    const c = rgb.map((v) => Math.max(0, Math.min(255, Math.round(v * shade))));
    ctx.globalAlpha = alpha;
    ctx.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`;
    ctx.fill();
    ctx.strokeStyle = 'rgba(16,20,28,0.30)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.globalAlpha = 1;
  };

  const hlRGB = hexToRgb(o.highlightColor);
  let hlDrawn = 0;
  // 六个面 + 明暗系数。任意角度下可见面由 normal·dir > 0 决定：
  // 斜视角时可能是顶面+两个侧面，也可能只有一面；elevation 接近 0/90 时某些面恰好退化成一条线，
  // 用 dot > EPS 精确排除，不会画出零面积的垃圾多边形。
  const FACES = [
    { n: [0, 1, 0], pts: (X, Y, Z, X1, Y1, Z1) => [[X, Y1, Z], [X1, Y1, Z], [X1, Y1, Z1], [X, Y1, Z1]], shade: 1.00 },
    { n: [0, -1, 0], pts: (X, Y, Z, X1, Y1, Z1) => [[X, Y, Z], [X1, Y, Z], [X1, Y, Z1], [X, Y, Z1]], shade: 0.42 },
    { n: [1, 0, 0], pts: (X, Y, Z, X1, Y1, Z1) => [[X1, Y, Z], [X1, Y, Z1], [X1, Y1, Z1], [X1, Y1, Z]], shade: 0.72 },
    { n: [-1, 0, 0], pts: (X, Y, Z, X1, Y1, Z1) => [[X, Y, Z], [X, Y, Z1], [X, Y1, Z1], [X, Y1, Z]], shade: 0.60 },
    { n: [0, 0, 1], pts: (X, Y, Z, X1, Y1, Z1) => [[X, Y, Z1], [X1, Y, Z1], [X1, Y1, Z1], [X, Y1, Z1]], shade: 0.50 },
    { n: [0, 0, -1], pts: (X, Y, Z, X1, Y1, Z1) => [[X, Y, Z], [X1, Y, Z], [X1, Y1, Z], [X, Y1, Z]], shade: 0.64 },
  ].map((f) => ({
    ...f,
    vis: f.n[0] * cam.dir[0] + f.n[1] * cam.dir[1] + f.n[2] * cam.dir[2],
  })).sort((a, b) => a.vis - b.vis);   // 先画背向相机的（会被正面盖住），保证同格内正确的覆盖关系

  for (const b of blocks) {
    const state = grid.palette[b.pi];
    const key = `${b.x},${b.y},${b.z}`;
    const isHl = hl.has(key);
    if (isHl) hlDrawn++;
    const rgb = isHl ? hlRGBAt(hl, key, hlRGB) : stateColor(state);
    const alpha = isHl ? 1 : stateAlpha(state);
    const boxes = isFullCube(state) ? FULL_BOX : stateBoxes(state);
    for (const [x0, y0, z0, x1, y1, z1] of boxes) {
      const X = b.x + x0, Y = b.y + y0, Z = b.z + z0;
      const X1 = b.x + x1, Y1 = b.y + y1, Z1 = b.z + z1;
      const full = boxes === FULL_BOX;
      for (const f of FACES) {
        if (f.vis <= EPS) continue;      // 背向相机：看不见，跳过（正对时 dot=0 也不画，避免零面积）
        if (full && isOpaqueAt(grid, opaque, b.x + f.n[0], b.y + f.n[1], b.z + f.n[2])) continue;
        face(f.pts(X, Y, Z, X1, Y1, Z1), rgb, f.shade, alpha);
      }
    }
  }

  if (o.annotate) {
    let nonAir = 0;
    for (let i = 0; i < grid.data.length; i++) if (grid.data[i] !== 0) nonAir++;
    const mats = new Set(blocks.map((b) => blockName(grid.palette[b.pi]))).size;
    ctx.fillStyle = 'rgba(18,22,30,0.88)';
    ctx.fillRect(0, 0, CW, HEAD - 6);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 14px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      `view ${view.id}  |  grid ${W}x${H}x${L}  |  non-air ${nonAir}  |  zoom ${Math.round(zoom * 10) / 10}  |  ${mats} materials` +
      (hl.size ? `  |  highlight ${hlDrawn}/${hl.size}` : '') +
      infoSuffix(o.info),
      12, (HEAD - 6) / 2
    );
  }

  return canvas.toBuffer('image/png');
}

/** 把 selfcheck 传来的统计（悬空数等）烧进画面标题栏。 */
function infoSuffix(info) {
  if (!info) return '';
  if (typeof info === 'string') return info ? `  |  ${info}` : '';
  const parts = Object.entries(info)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k} ${v}`);
  return parts.length ? `  |  ${parts.join('  |  ')}` : '';
}

/**
 * 正交正立面：沿一条轴看过去，每个 (横向格, 高度) 只画**最靠相机**的那一格。
 *
 * 这是判断"比例"和"屋面曲线"的地方——等距视角会把坡面的曲率压扁，
 * 立面是平的，举架的凸折线、开间比例、左右对称都能直接量。
 */
function renderElevation(grid, box, o, view) {
  const e = ELEV[view.face];
  const cols = (e.axis === 'z' ? box.x1 - box.x0 : box.z1 - box.z0) + 1;
  const rows = box.y1 - box.y0 + 1;
  const PAD = 18, HEAD = o.annotate ? 30 : 0;
  let zoom = o.zoom;
  if (!zoom) {
    zoom = Math.floor(Math.min((o.maxWidth - PAD * 2) / cols, (o.maxHeight - PAD * 2 - HEAD) / rows));
    zoom = Math.max(1, Math.min(zoom, 64));
  }
  if (cols * zoom + PAD * 2 > MAX_CANVAS) zoom = Math.max(1, Math.floor((MAX_CANVAS - PAD * 2) / cols));
  if (rows * zoom + PAD * 2 + HEAD > MAX_CANVAS) zoom = Math.max(1, Math.floor((MAX_CANVAS - PAD * 2 - HEAD) / rows));

  const CW = Math.max(8, cols * zoom + PAD * 2);
  const CH = Math.max(8, rows * zoom + PAD * 2 + HEAD);
  const canvas = createCanvas(CW, CH);
  const ctx = canvas.getContext('2d');
  if (o.background) ctx.fillStyle = String(o.background);
  else {
    const g = ctx.createLinearGradient(0, 0, 0, CH);
    g.addColorStop(0, '#f8fafc'); g.addColorStop(1, '#e4eaf2');
    ctx.fillStyle = g;
  }
  ctx.fillRect(0, 0, CW, CH);

  // 每个 (横向格, y) 只留最靠相机的实心格
  const front = new Map();
  const { x: W, y: H, z: L } = grid.size;
  const better = (a, b) => (b === undefined ? true : e.from === 'min' ? a < b : a > b);
  for (let y = box.y0; y <= box.y1; y++) {
    for (let z = box.z0; z <= box.z1; z++) {
      for (let x = box.x0; x <= box.x1; x++) {
        const pi = grid.data[idx(grid, x, y, z)];
        if (pi === 0) continue;
        const k = `${e.screenX(x, z, box)},${y - box.y0}`;
        const axisVal = e.axis === 'z' ? z : x;
        const cur = front.get(k);
        if (better(axisVal, cur?.a)) front.set(k, { pi, a: axisVal, x, y, z });
      }
    }
  }

  const hl = normalizeHighlight(o.highlight, grid, o.highlightSpace);
  const hlRGB = hexToRgb(o.highlightColor);
  let hlDrawn = 0;
  // 立面要回答"这里是门还是洞"，所以做两件事：
  //   1) 暗色材料抬底（暗橡木 ×0.74 会糊成纯黑，和"洞"分不开）
  //   2) 深度衰减：格子越靠里越暗，门洞/窗洞里的东西一眼看出是凹进去的
  const frontPlane = e.from === 'min' ? box[e.axis === 'z' ? 'z0' : 'x0'] : box[e.axis === 'z' ? 'z1' : 'x1'];
  for (const b of front.values()) {
    const state = grid.palette[b.pi];
    const key = `${b.x},${b.y},${b.z}`;
    const isHl = hl.has(key);
    if (isHl) hlDrawn++;
    const rgb = isHl ? hlRGBAt(hl, key, hlRGB) : stateColor(state);
    const col = e.screenX(b.x, b.z, box);
    const px = PAD + col * zoom;
    const py = HEAD + PAD + (box.y1 - b.y) * zoom;
    const depth = Math.abs(b.a - frontPlane);
    const shade = Math.max(0.55, 0.94 - depth * 0.05);
    const c = rgb.map((v) => Math.round(Math.min(255, (16 + v * 0.87) * shade)));
    ctx.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`;
    ctx.fillRect(px, py, zoom, zoom);
    ctx.strokeStyle = 'rgba(16,20,28,0.30)';
    ctx.lineWidth = 1;
    ctx.strokeRect(px + 0.5, py + 0.5, zoom - 1, zoom - 1);
  }

  if (o.annotate) {
    let nonAir = 0;
    for (let i = 0; i < grid.data.length; i++) if (grid.data[i] !== 0) nonAir++;
    ctx.fillStyle = 'rgba(18,22,30,0.88)';
    ctx.fillRect(0, 0, CW, HEAD - 6);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 14px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      `view ${view.id}(elevation)  |  grid ${W}x${H}x${L}  |  elevation ${cols}x${rows} blocks  |  non-air ${nonAir}` +
      `  |  zoom ${zoom}  |  1 格 = 1 方块` +
      (hl.size ? `  |  highlight ${hlDrawn}/${hl.size}` : '') +
      infoSuffix(o.info),
      12, (HEAD - 6) / 2
    );
  }
  return canvas.toBuffer('image/png');
}

/**
 * 俯视平面图：每个 (x,z) 列画最上面那一格。等距投影在这里没有意义，
 * 直接正交往下看——看占地、看屋面平面轮廓（四角冲出）最清楚。
 */
function renderPlan(grid, box, o, view) {
  const { blocks } = collect(grid, box, view);
  const hl = normalizeHighlight(o.highlight, grid, o.highlightSpace);
  const top = new Map();
  for (const b of blocks) {
    const k = b.z * 100000 + b.x;
    const cur = top.get(k);
    if (!cur || b.y > cur.y) top.set(k, b);
  }
  const cols = box.x1 - box.x0 + 1, rows = box.z1 - box.z0 + 1;
  const PAD = 18, HEAD = o.annotate ? 30 : 0;
  let zoom = o.zoom;
  if (!zoom) {
    zoom = Math.floor(Math.min((o.maxWidth - PAD * 2) / cols, (o.maxHeight - PAD * 2 - HEAD) / rows));
    zoom = Math.max(1, Math.min(zoom, 64));
  }
  if (cols * zoom + PAD * 2 > MAX_CANVAS) zoom = Math.max(1, Math.floor((MAX_CANVAS - PAD * 2) / cols));
  if (rows * zoom + PAD * 2 + HEAD > MAX_CANVAS) zoom = Math.max(1, Math.floor((MAX_CANVAS - PAD * 2 - HEAD) / rows));

  const CW = Math.max(8, cols * zoom + PAD * 2);
  const CH = Math.max(8, rows * zoom + PAD * 2 + HEAD);
  const canvas = createCanvas(CW, CH);
  const ctx = canvas.getContext('2d');
  if (o.background) ctx.fillStyle = String(o.background);
  else {
    const g = ctx.createLinearGradient(0, 0, 0, CH);
    g.addColorStop(0, '#f8fafc'); g.addColorStop(1, '#e4eaf2');
    ctx.fillStyle = g;
  }
  ctx.fillRect(0, 0, CW, CH);

  const hlRGB = hexToRgb(o.highlightColor);
  let hlDrawn = 0;
  const hlActive = hl.size > 0;
  // [M2] 两种批量渲染（prismarine-viewer 的区块合批思路）：
  //   zoom ≤ 4：直接写 ImageData 像素缓冲（50 万格俯视图 ~20ms，canvas 路径的 1/30）；
  //   否则按颜色合批，一种颜色只 fill 一次。
  const colorCache = new Map();
  const colorOf = (state) => {
    let c = colorCache.get(state);
    if (!c) { c = stateColor(state); colorCache.set(state, c); }
    return c;
  };
  // [D30] 高度晕渲：俯视图只取"每列最高的方块"，不加班宁会是一张纯色平面图——
  // 屋脊和院墙的高低全看不见。按西北方向的高度差给一点明暗，屋顶的举折、台基、院墙
  // 立刻读得出来（整城审查图的可读性主要靠它）。
  const heightOf = (x, z) => {
    const b = top.get(z * 100000 + x);
    return b ? b.y : -1;
  };
  const shadeAt = (b) => Math.max(
    0.76,
    Math.min(1.24, 1 + 0.045 * (b.y - heightOf(b.x - 1, b.z)) + 0.045 * (b.y - heightOf(b.x, b.z - 1))),
  );
  if (zoom <= 4) {
    const imgData = ctx.getImageData(0, 0, CW, CH);
    const buf = imgData.data;
    for (let z = box.z0; z <= box.z1; z++) {
      for (let x = box.x0; x <= box.x1; x++) {
        const b = top.get(z * 100000 + x);
        if (!b) continue;
        const hkey = `${b.x},${b.y},${b.z}`;
        const isHl = hlActive && hl.has(hkey);
        if (isHl) hlDrawn++;
        let rgb = isHl ? hlRGBAt(hl, hkey, hlRGB) : colorOf(grid.palette[b.pi]);
        if (!isHl) {
          const sh = shadeAt(b);
          rgb = [Math.round(rgb[0] * sh), Math.round(rgb[1] * sh), Math.round(rgb[2] * sh)];
        }
        const px0 = PAD + (x - box.x0) * zoom;
        const py0 = HEAD + PAD + (z - box.z0) * zoom;
        for (let dy = 0; dy < zoom; dy++) {
          let o = ((py0 + dy) * CW + px0) * 4;
          for (let dx = 0; dx < zoom; dx++) {
            buf[o] = rgb[0]; buf[o + 1] = rgb[1]; buf[o + 2] = rgb[2]; buf[o + 3] = 255;
            o += 4;
          }
        }
      }
    }
    ctx.putImageData(imgData, 0, 0);
  } else {
    const buckets = new Map();
    for (let z = box.z0; z <= box.z1; z++) {
      for (let x = box.x0; x <= box.x1; x++) {
        const b = top.get(z * 100000 + x);
        if (!b) continue; // 空格交给背景色，不再逐格画
        const hkey = `${b.x},${b.y},${b.z}`;
        const isHl = hlActive && hl.has(hkey);
        if (isHl) hlDrawn++;
        let rgb = isHl ? hlRGBAt(hl, hkey, hlRGB) : colorOf(grid.palette[b.pi]);
        if (!isHl) {
          const sh = shadeAt(b);
          rgb = [Math.round(rgb[0] * sh), Math.round(rgb[1] * sh), Math.round(rgb[2] * sh)];
        }
        const key = `${rgb[0]},${rgb[1]},${rgb[2]}`;
        let bucket = buckets.get(key);
        if (!bucket) { bucket = { color: `rgb(${key})`, cells: [] }; buckets.set(key, bucket); }
        bucket.cells.push(PAD + (x - box.x0) * zoom, HEAD + PAD + (z - box.z0) * zoom);
      }
    }
    for (const { color, cells } of buckets.values()) {
      ctx.fillStyle = color;
      ctx.beginPath();
      for (let i = 0; i < cells.length; i += 2) ctx.rect(cells[i], cells[i + 1], zoom, zoom);
      ctx.fill();
    }
  }
  // 格线：只在格子够大时画（场景缩略图下逐格描边只会糊成一片）
  if (zoom >= 3) {
    ctx.strokeStyle = 'rgba(16,20,28,0.22)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = box.x0; x <= box.x1 + 1; x++) {
      const px = PAD + (x - box.x0) * zoom + 0.5;
      ctx.moveTo(px, HEAD + PAD);
      ctx.lineTo(px, HEAD + PAD + rows * zoom);
    }
    for (let z = box.z0; z <= box.z1 + 1; z++) {
      const py = HEAD + PAD + (z - box.z0) * zoom + 0.5;
      ctx.moveTo(PAD, py);
      ctx.lineTo(PAD + cols * zoom, py);
    }
    ctx.stroke();
  }
  // 坐标标尺（--ruler）：每 step 格一条线 + 世界坐标标注。整城审查图靠它定位。
  if (o.ruler) {
    const step = Number(o.ruler) > 1 ? Math.round(Number(o.ruler)) : (cols > 400 || rows > 400 ? 100 : 50);
    ctx.strokeStyle = 'rgba(40,70,110,0.55)';
    ctx.lineWidth = 1.5;
    ctx.fillStyle = '#2b3a50';
    ctx.font = '10px sans-serif';
    ctx.beginPath();
    for (let x = box.x0; x <= box.x1; x++) {
      if (((x % step) + step) % step !== 0) continue;
      const px = PAD + (x - box.x0) * zoom + 0.5;
      ctx.moveTo(px, HEAD + PAD);
      ctx.lineTo(px, HEAD + PAD + rows * zoom);
      ctx.fillText(String(x + (grid.origin?.x ?? 0)), px + 2, HEAD + PAD - 3);
    }
    for (let z = box.z0; z <= box.z1; z++) {
      if (((z % step) + step) % step !== 0) continue;
      const py = HEAD + PAD + (z - box.z0) * zoom + 0.5;
      ctx.moveTo(PAD, py);
      ctx.lineTo(PAD + cols * zoom, py);
      ctx.fillText(String(z + (grid.origin?.z ?? 0)), 2, py - 1);
    }
    ctx.stroke();
  }

  if (o.annotate) {
    let nonAir = 0;
    for (let i = 0; i < grid.data.length; i++) if (grid.data[i] !== 0) nonAir++;
    ctx.fillStyle = 'rgba(18,22,30,0.88)';
    ctx.fillRect(0, 0, CW, HEAD - 6);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 14px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      `view top(plan)  |  grid ${grid.size.x}x${grid.size.y}x${grid.size.z}  |  footprint ${cols}x${rows}` +
      `  |  non-air ${nonAir}  |  zoom ${zoom}` +
      (hl.size ? `  |  highlight ${hlDrawn}/${hl.size}` : '') +
      infoSuffix(o.info),
      12, (HEAD - 6) / 2
    );
  }
  return canvas.toBuffer('image/png');
}

function isOpaqueAt(grid, opaque, x, y, z) {
  const { x: W, y: H, z: L } = grid.size;
  if (x < 0 || y < 0 || z < 0 || x >= W || y >= H || z >= L) return false;
  return !!opaque[grid.data[idx(grid, x, y, z)]];
}

function hexToRgb(hex) {
  const s = String(hex).replace('#', '');
  const v = s.length === 3 ? s.split('').map((c) => c + c).join('') : s;
  const n = parseInt(v, 16);
  return Number.isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : [255, 45, 85];
}

/* ============================ ASCII 侧影 ============================ */

/** 符号池：先按方块名的字母挑（可读），冲突了再往下拿。'!' 留给高亮。 */
const SYMBOL_POOL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789@%*+=-~:;^<>?#$&';

function assignSymbols(names) {
  const used = new Set(['!']);
  const out = new Map();
  for (const name of names) {
    const letters = [...new Set((name.replace(/^minecraft:/, '').match(/[a-z0-9]/gi) ?? ['?']).map((c) => c.toUpperCase()))];
    let sym = null;
    for (const c of letters) if (!used.has(c)) { sym = c; break; }
    if (!sym) for (const c of SYMBOL_POOL) if (!used.has(c)) { sym = c; break; }
    sym = sym ?? '?';
    used.add(sym);
    out.set(name, sym);
  }
  return out;
}

/**
 * 等距 ASCII 侧影。与 PNG 同一台相机、同一套画家算法：
 * 每个字符格记录"最靠前的方块"，所以它是一张真侧影，不是文字描述。
 *
 * 投影：col = (x-z)*√3/2*scale，row = ((x+z)/2 - y)*scale/2。
 * 除以 2 是因为终端字符高≈宽的两倍，这样 ASCII 的长宽比才和 PNG 对得上。
 */
export function renderAscii(grid, opts) {
  const o = resolveOpts(opts);
  const view = resolveView(o.view);
  const box = boundsOf(grid, o.crop);
  if (view.style === 'elev') return asciiElevation(grid, box, o, view);
  if (view.style === 'plan') return asciiPlan(grid, box, o);
  const { blocks } = collect(grid, box, view);
  const hl = normalizeHighlight(o.highlight, grid, o.highlightSpace);
  const { x: W, y: H, z: L } = grid.size;
  const cam = cameraBasis(view.azimuth, view.elevation);

  // 用到的方块名（按格数降序，名字升序 tie-break），给符号分配一个稳定的顺序
  const counts = new Map();
  for (const b of blocks) {
    const n = blockName(grid.palette[b.pi]);
    counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  const names = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map((e) => e[0]);
  const symOf = assignSymbols(names);
  if (hl.size) symOf.set('__hl__', '!');

  // 与 PNG 同一台相机：屏幕 x = 在 right 上的投影，屏幕 y(文本行) = 在 up 上的投影 / 2
  // （除以 2 是因为终端字符高≈宽的两倍，这样 ASCII 的长宽比才和 PNG 对得上）
  const scaleX = (x, z) => x * cam.right[0] + z * cam.right[2];
  const scaleY = (x, y, z) => -(x * cam.up[0] + y * cam.up[1] + z * cam.up[2]) / 2;
  // 包围盒：8 个角全投影一遍取极值（任意角度都成立）
  const x0 = Math.min(...[box.x0, box.x1 + 1].flatMap((px) => [scaleX(px, box.z0), scaleX(px, box.z1 + 1)]));
  const x1 = Math.max(...[box.x0, box.x1 + 1].flatMap((px) => [scaleX(px, box.z0), scaleX(px, box.z1 + 1)]));
  let y0 = Infinity, y1 = -Infinity;
  for (const px of [box.x0, box.x1 + 1]) {
    for (const py of [box.y0, box.y1 + 1]) {
      for (const pz of [box.z0, box.z1 + 1]) {
        const v = scaleY(px, py, pz);
        if (v < y0) y0 = v;
        if (v > y1) y1 = v;
      }
    }
  }
  const spanW = x1 - x0, spanH = y1 - y0;

  let scale = Math.min(3, o.asciiWidth / Math.max(spanW, 1e-6), o.asciiHeight / Math.max(spanH, 1e-6));
  scale = Math.max(scale, 0.1);
  const cols = Math.max(1, Math.min(o.asciiWidth, Math.round(spanW * scale)));
  const rows = Math.max(1, Math.min(o.asciiHeight, Math.round(spanH * scale)));
  const eff = cols / Math.max(spanW, 1e-6);

  const canvas = Array.from({ length: rows }, () => new Array(cols).fill(' '));
  let wrote = 0;
  // blocks 已经排好"远→近"：每个方块把自己投影覆盖到的字符格全部涂上，
  // 近的后涂 → 天然就是侧影。只涂一格会在斜边上留下梳齿状的洞。
  for (const b of blocks) {
    const sym = hl.has(`${b.x},${b.y},${b.z}`) ? '!' : symOf.get(blockName(grid.palette[b.pi])) ?? '?';
    // 取该格 8 个投影角的包围盒（视角无关的写法，sx/sz 换了也不会错）
    let cL = Infinity, cR = -Infinity, rT = Infinity, rB = -Infinity;
    for (const xx of [b.x, b.x + 1]) {
      for (const yy of [b.y, b.y + 1]) {
        for (const zz of [b.z, b.z + 1]) {
          const px = scaleX(xx, zz), py = scaleY(xx, yy, zz);
          if (px < cL) cL = px; if (px > cR) cR = px;
          if (py < rT) rT = py; if (py > rB) rB = py;
        }
      }
    }
    const ca = Math.round((cL - x0) * eff), cb = Math.round((cR - x0) * eff);
    const ra = Math.round((rT - y0) * eff), rb = Math.round((rB - y0) * eff);
    let painted = false;
    for (let cy = Math.max(0, ra); cy <= Math.min(rows - 1, rb); cy++) {
      for (let cx = Math.max(0, ca); cx <= Math.min(cols - 1, cb); cx++) {
        canvas[cy][cx] = sym;
        painted = true;
      }
    }
    if (painted) wrote++;
  }

  // 图例也限宽：别让一行 12 个方块名把终端撑爆（至少留一条，其余折叠成 (+N more)）
  const legendBudget = Math.max(cols, 72);
  const parts = [];
  for (const name of names) {
    const piece = `${symOf.get(name)}=${name.replace(/^minecraft:/, '')}`;
    if (parts.length && `# legend: ${parts.concat(piece).join('  ')}`.length > legendBudget - 16) break;
    parts.push(piece);
  }
  const omitted = names.length - parts.length;
  let legend = `# legend: ${parts.join('  ')}`;
  if (omitted) legend += `  (+${omitted} more)`;
  if (hl.size) legend += '  !=low-confidence';
  if (wrote === 0) legend += '  (empty grid)';

  const head = [
    `# isometric silhouette | view ${view.id} | grid ${W}x${H}x${L} | origin ${grid.origin?.x ?? 0},${grid.origin?.y ?? 0},${grid.origin?.z ?? 0}` +
    ` | non-air ${grid.data.reduce((n, v) => n + (v !== 0 ? 1 : 0), 0)} | ${cols}x${rows} chars | ${eff.toFixed(2)} chars/block`,
    legend,
    `# camera: ${view.label}`,
  ];
  return head.concat(canvas.map((r) => r.join(''))).join('\n');
}

/**
 * 正交正立面的 ASCII 版：一格一个字符，纵向就是高度。
 * 看不了图的调用方靠这张图判断屋面曲线（举架凸不凸）——比读数字直观。
 */
function asciiElevation(grid, box, o, view) {
  const e = ELEV[view.face];
  const hl = normalizeHighlight(o.highlight, grid, o.highlightSpace);
  const front = new Map();
  const better = (a, b) => (b === undefined ? true : e.from === 'min' ? a < b : a > b);
  const counts = new Map();
  for (let y = box.y0; y <= box.y1; y++) {
    for (let z = box.z0; z <= box.z1; z++) {
      for (let x = box.x0; x <= box.x1; x++) {
        const pi = grid.data[idx(grid, x, y, z)];
        if (pi === 0) continue;
        const k = `${e.screenX(x, z, box)},${y - box.y0}`;
        const axisVal = e.axis === 'z' ? z : x;
        const cur = front.get(k);
        if (better(axisVal, cur?.a)) front.set(k, { pi, a: axisVal, x, y, z });
        const n = blockName(grid.palette[pi]);
        counts.set(n, (counts.get(n) ?? 0) + 1);
      }
    }
  }
  const names = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map((x) => x[0]);
  const symOf = assignSymbols(names);
  const cols = (e.axis === 'z' ? box.x1 - box.x0 : box.z1 - box.z0) + 1;
  const rows = box.y1 - box.y0 + 1;
  const lines = [];
  for (let r = 0; r < rows; r++) {
    const y = box.y1 - r;
    let row = '';
    for (let c = 0; c < cols; c++) {
      const b = front.get(`${c},${y - box.y0}`);
      row += b
        ? (hl.has(`${b.x},${b.y},${b.z}`) ? '!' : symOf.get(blockName(grid.palette[b.pi])) ?? '?')
        : ' ';
    }
    lines.push(row);
  }
  const legendBudget = Math.max(cols, 72);
  const parts = [];
  for (const name of names) {
    const piece = `${symOf.get(name)}=${name.replace(/^minecraft:/, '')}`;
    if (parts.length && `# legend: ${parts.concat(piece).join('  ')}`.length > legendBudget - 16) break;
    parts.push(piece);
  }
  const omitted = names.length - parts.length;
  let legend = `# legend: ${parts.join('  ')}`;
  if (omitted) legend += `  (+${omitted} more)`;
  if (hl.size) legend += '  !=low-confidence';
  return [
    `# ${view.face} elevation (orthographic) | grid ${grid.size.x}x${grid.size.y}x${grid.size.z} | ${cols}x${rows} blocks | 1 char = 1 block`,
    legend,
    `# ${view.label}`,
  ].concat(lines).join('\n');
}

/**
 * 俯视 ASCII 平面图：一格一个字符，取该列最上面的方块。
 * 侧影看不出占地和屋面平面轮廓，平面图能——四个角冲出多少一目了然。
 */
function asciiPlan(grid, box, o) {
  const { blocks } = collect(grid, box, { sx: 1, sz: 1 });
  const hl = normalizeHighlight(o.highlight, grid, o.highlightSpace);
  const top = new Map();
  for (const b of blocks) {
    const k = b.z * 100000 + b.x;
    const cur = top.get(k);
    if (!cur || b.y > cur.y) top.set(k, b);
  }
  const counts = new Map();
  for (const b of top.values()) {
    const n = blockName(grid.palette[b.pi]);
    counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  const names = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map((e) => e[0]);
  const symOf = assignSymbols(names);
  const lines = [];
  for (let z = box.z0; z <= box.z1; z++) {
    let row = '';
    for (let x = box.x0; x <= box.x1; x++) {
      const b = top.get(z * 100000 + x);
      row += b ? (hl.has(`${b.x},${b.y},${b.z}`) ? '!' : symOf.get(blockName(grid.palette[b.pi])) ?? '?') : ' ';
    }
    lines.push(row);
  }
  const legendBudget = Math.max(box.x1 - box.x0 + 1, 72);
  const parts = [];
  for (const name of names) {
    const piece = `${symOf.get(name)}=${name.replace(/^minecraft:/, '')}`;
    if (parts.length && `# legend: ${parts.concat(piece).join('  ')}`.length > legendBudget - 16) break;
    parts.push(piece);
  }
  const omitted = names.length - parts.length;
  let legend = `# legend: ${parts.join('  ')}`;
  if (omitted) legend += `  (+${omitted} more)`;
  if (hl.size) legend += '  !=low-confidence';
  return [
    `# plan (top view) | grid ${grid.size.x}x${grid.size.y}x${grid.size.z} | footprint ${box.x1 - box.x0 + 1}x${box.z1 - box.z0 + 1}` +
    ` | screen right = +x, screen down = +z`,
    legend,
  ].concat(lines).join('\n');
}

/* ============================ 统计 ============================ */

/** CLI 拼 --json 用：只给计数，不逐格罗列（契约铁律 10）。 */
export function renderStats(grid, opts) {
  const o = resolveOpts(opts);
  const box = boundsOf(grid, o.crop);
  const { blocks } = collect(grid, box, resolveView(o.view));
  const counts = new Map();
  for (const b of blocks) {
    const n = blockName(grid.palette[b.pi]);
    counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  const materials = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([name, count]) => ({ name, count }));
  let nonAir = 0;
  for (let i = 0; i < grid.data.length; i++) if (grid.data[i] !== 0) nonAir++;
  const hl = normalizeHighlight(o.highlight, grid, o.highlightSpace);
  return {
    size: { ...grid.size },
    origin: { ...(grid.origin ?? { x: 0, y: 0, z: 0 }) },
    nonAir,
    visibleBlocks: blocks.length,
    materials,
    highlight: hl.size,
  };
}



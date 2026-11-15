/**
 * 方块近似色表 —— drawImage 的「像素 → 方块」最近邻映射用（D22）。
 *
 * 颜色是手工整定的**近似平均色**（参考 Minecraft wiki 的 map color / 方块平均色），
 * 不是精确值：最近邻匹配只需要相对关系正确。所有名字必须真实存在于目标版本
 * （test/imaging.test.mjs 有常驻核对，minecraft-data 1.20.6）。
 *
 * 想限制/替换映射范围：drawImage 的 `options.palette` 传方块名数组即可，
 * 匹配只在这几个名字里做（没有颜色参考的名字会硬报错，不猜）。
 */

/** @type {[name: string, r: number, g: number, b: number][]} */
export const BLOCK_COLORS = [
  // 16 色混凝土：覆盖最广、颜色最纯，像素画首选
  ['white_concrete', 207, 213, 214],
  ['orange_concrete', 224, 97, 1],
  ['magenta_concrete', 169, 48, 159],
  ['light_blue_concrete', 36, 137, 200],
  ['yellow_concrete', 241, 175, 21],
  ['lime_concrete', 94, 169, 25],
  ['pink_concrete', 214, 101, 143],
  ['gray_concrete', 55, 58, 62],
  ['light_gray_concrete', 125, 125, 115],
  ['cyan_concrete', 21, 119, 136],
  ['purple_concrete', 100, 31, 156],
  ['blue_concrete', 44, 46, 143],
  ['brown_concrete', 96, 60, 32],
  ['green_concrete', 84, 109, 28],
  ['red_concrete', 142, 33, 33],
  ['black_concrete', 8, 10, 15],
  // 金属/宝石：高饱和锚点
  ['gold_block', 246, 208, 62],
  ['iron_block', 220, 220, 220],
  ['diamond_block', 98, 237, 228],
  ['emerald_block', 49, 224, 37],
  ['lapis_block', 30, 71, 153],
  ['redstone_block', 172, 44, 42],
  // 自然/中性
  ['sand', 219, 207, 163],
  ['red_sand', 190, 102, 33],
  ['gravel', 131, 127, 126],
  ['clay', 160, 166, 179],
  ['snow_block', 250, 255, 255],
  ['obsidian', 15, 10, 24],
  ['stone', 125, 125, 125],
  ['cobblestone', 110, 110, 110],
  ['andesite', 136, 136, 137],
  ['deepslate', 80, 80, 82],
  ['blackstone', 42, 35, 40],
  ['glowstone', 145, 111, 67],
  // 木板：暖色过渡
  ['oak_planks', 162, 130, 78],
  ['birch_planks', 193, 175, 121],
  ['spruce_planks', 115, 85, 48],
  ['dark_oak_planks', 67, 43, 20],
  ['cherry_planks', 224, 171, 146],
  // 下界/海洋/陶瓦：补冷色与土色
  ['netherrack', 97, 38, 38],
  ['purpur_block', 170, 126, 170],
  ['prismarine', 100, 157, 151],
  ['terracotta', 152, 94, 68],
  ['white_terracotta', 210, 178, 161],
  ['black_terracotta', 37, 22, 16],
  ['red_terracotta', 143, 61, 47],
  ['blue_terracotta', 74, 60, 91],
  ['yellow_terracotta', 186, 133, 35],
  ['green_terracotta', 76, 83, 42],
  // ── M4 扩充：石族 ─────────────────────────────
  ['stone_bricks', 122, 122, 122],
  ['mossy_stone_bricks', 100, 110, 92],
  ['cracked_stone_bricks', 116, 112, 110],
  ['chiseled_stone_bricks', 118, 118, 116],
  ['mossy_cobblestone', 102, 112, 96],
  ['polished_andesite', 132, 134, 133],
  ['diorite', 189, 188, 186],
  ['polished_diorite', 192, 193, 194],
  ['granite', 149, 103, 85],
  ['polished_granite', 154, 105, 88],
  ['smooth_stone', 158, 158, 158],
  ['cobbled_deepslate', 77, 77, 80],
  ['polished_deepslate', 72, 72, 75],
  ['deepslate_bricks', 70, 70, 73],
  ['deepslate_tiles', 54, 54, 57],
  ['chiseled_deepslate', 60, 60, 62],
  ['polished_blackstone', 53, 48, 56],
  ['polished_blackstone_bricks', 48, 43, 51],
  ['gilded_blackstone', 55, 40, 36],
  ['basalt', 80, 80, 84],
  ['polished_basalt', 88, 88, 90],
  ['tuff', 108, 109, 102],
  ['calcite', 223, 224, 220],
  ['dripstone_block', 134, 107, 92],
  ['mud', 60, 57, 61],
  ['mud_bricks', 137, 103, 79],
  ['packed_mud', 150, 115, 88],
  ['bricks', 150, 97, 83],
  ['nether_bricks', 44, 22, 26],
  ['red_nether_bricks', 70, 21, 22],
  ['quartz_block', 235, 229, 222],
  ['smooth_quartz', 236, 230, 224],
  ['purpur_pillar', 172, 129, 172],
  ['prismarine_bricks', 99, 171, 158],
  ['dark_prismarine', 51, 91, 75],
  ['sea_lantern', 172, 199, 190],
  ['end_stone', 219, 222, 158],
  ['end_stone_bricks', 218, 224, 162],
  ['sandstone', 216, 203, 155],
  ['smooth_sandstone', 224, 213, 169],
  ['red_sandstone', 186, 99, 29],
  ['smooth_red_sandstone', 181, 97, 31],
  // ── 羊毛 16 色 ─────────────────────────────
  ['white_wool', 233, 236, 236],
  ['orange_wool', 240, 118, 19],
  ['magenta_wool', 189, 68, 179],
  ['light_blue_wool', 58, 175, 217],
  ['yellow_wool', 248, 197, 39],
  ['lime_wool', 112, 185, 25],
  ['pink_wool', 237, 141, 172],
  ['gray_wool', 62, 68, 71],
  ['light_gray_wool', 142, 142, 134],
  ['cyan_wool', 21, 137, 145],
  ['purple_wool', 121, 42, 172],
  ['blue_wool', 53, 57, 157],
  ['brown_wool', 114, 71, 40],
  ['green_wool', 84, 109, 27],
  ['red_wool', 160, 39, 34],
  ['black_wool', 20, 21, 25],
  // ── 陶瓦（未染色 + 常见染色）──────────────
  ['yellow_glazed_terracotta', 234, 192, 88],
  ['light_gray_terracotta', 135, 106, 97],
  ['orange_terracotta', 161, 83, 37],
  ['lime_terracotta', 103, 117, 52],
  ['cyan_terracotta', 86, 91, 91],
  ['purple_terracotta', 118, 70, 86],
  ['magenta_terracotta', 149, 88, 108],
  ['pink_terracotta', 161, 78, 78],
  ['gray_terracotta', 57, 42, 35],
  ['brown_terracotta', 77, 51, 35],
  // ── 木板 10 种 ─────────────────────────────
  ['jungle_planks', 160, 115, 80],
  ['acacia_planks', 168, 90, 50],
  ['mangrove_planks', 117, 54, 48],
  ['crimson_planks', 101, 48, 70],
  ['warped_planks', 43, 104, 99],
  // ── 金属/宝石/原矿 ─────────────────────────
  ['copper_block', 192, 107, 79],
  ['exposed_copper', 161, 125, 103],
  ['weathered_copper', 108, 153, 110],
  ['oxidized_copper', 82, 162, 132],
  ['raw_iron_block', 166, 136, 106],
  ['raw_gold_block', 221, 169, 46],
  ['raw_copper_block', 154, 106, 78],
  ['netherite_block', 67, 61, 64],
  ['coal_block', 16, 16, 16],
  // ── 自然 ───────────────────────────────────
  ['grass_block', 124, 189, 76],
  ['dirt', 134, 96, 67],
  ['coarse_dirt', 119, 85, 59],
  ['podzol', 91, 63, 24],
  ['mycelium', 111, 99, 105],
  ['moss_block', 89, 131, 60],
  ['hay_block', 166, 136, 38],
  ['soul_sand', 81, 62, 51],
  ['soul_soil', 76, 56, 45],
  ['crimson_nylium', 131, 31, 32],
  ['warped_nylium', 43, 114, 101],
  ['sculk', 13, 21, 26],
  ['ochre_froglight', 224, 219, 166],
  ['packed_ice', 141, 180, 250],
  ['blue_ice', 116, 168, 253],
  ];

const BY_NAME = new Map(BLOCK_COLORS.map(([name, r, g, b]) => [name, [r, g, b]]));

/** 方块名 → [r,g,b]；查不到返回 undefined（调用方决定报不报错）。 */
export function colorOf(name) {
  return BY_NAME.get(String(name));
}

/**
 * RGB → 最近方块名（欧氏距离）。`restrictNames` 给定时只在子集里匹配。
 * 纯查表，无 IO，确定性。
 */
export function nearestBlock(r, g, b, restrictNames = null) {
  let best = null;
  let bestD = Infinity;
  if (restrictNames) {
    for (const name of restrictNames) {
      const c = BY_NAME.get(name);
      if (!c) {
        throw new Error(
          `nearestBlock：方块 ${name} 没有颜色参考（可用名字见 src/blockcolors.mjs 的 BLOCK_COLORS，或换用表内名字）`,
        );
      }
      const d = dist(r, g, b, c[0], c[1], c[2]);
      if (d < bestD) { bestD = d; best = name; }
    }
  } else {
    for (const entry of BLOCK_COLORS) {
      const d = dist(r, g, b, entry[1], entry[2], entry[3]);
      if (d < bestD) { bestD = d; best = entry[0]; }
    }
  }
  return best;
}

function dist(r, g, b, cr, cg, cb) {
  const dr = r - cr, dg = g - cg, db = b - cb;
  return dr * dr + dg * dg + db * db;
}

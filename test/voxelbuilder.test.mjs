#!/usr/bin/env node
/**
 * VoxelBuilder + node:vm 执行层自测（owner: eval-smith，task-11）。
 *
 *   node test/voxelbuilder.test.mjs      # 必须打印 OK voxelbuilder
 *
 * 三部分：
 *   A. 同类实现 33 个成员逐个核对（constructor + 32 方法，一个都不能少）
 *   B. 每个方法的功能冒烟 + 位置确定性
 *   C. `jsrun.mjs` 验收：同脚本两次逐格 diff=0 / 报错带行号 / Math.random 被检出 /
 *      沙箱隔离与超时 / 负坐标对齐 / 语义别名与 mode 不丢
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import minecraftData from 'minecraft-data';

import { VoxelBuilder, STAIR_MATERIALS, FENCE_BASES, bareBlockName } from '../src/voxelbuilder.mjs';
import {
  runJsScript,
  stripMarkdownFences,
  voxelsToGrid,
  normalizeProperties,
  JsRunError,
  DEFAULT_TIMEOUT_MS,
} from '../src/jsrun.mjs';
import { get, countNonAir } from '../src/ir.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

/* ============================ 极简测试框架 ============================ */

let passed = 0;
const failures = [];
const notes = [];

function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    failures.push({ name, err });
  }
}

const mustThrow = (fn, re, label) => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof Error, `${label}: 抛的不是 Error 而是 ${err}`);
    assert.match(err.message, re, `${label}: 报错文案不匹配 -> ${err.message}`);
    return true;
  }, label);
};

/* ================== A. 同类实现 33 个成员逐个核对 ================== */

/**
 * `VoxelBuilder` 的公开 API 面：constructor + 32 个方法，共 33 个（契约冻结）。
 * `_diag` / `_warn` / `_note` 是本次新增的私有辅助，**不算**在这 33 个里。
 */
const UPSTREAM_MEMBERS = [
  'constructor',
  'randomAt', 'pickAt', '_noise3D', '_applyNoise',
  'clear', 'parseType', 'get', 'setPriority', 'beginGroup', 'endGroup',
  'set', 'setDoor', 'fill', 'walls', 'line',
  'drawPolyRoof', 'drawRoofBounds', '_drawRoofImpl',
  'drawCylinder', 'drawPolygon', 'drawEllipsoid', 'drawSphere', 'drawTorus', 'drawPyramid',
  'drawBezier', 'scatter', 'scatter3D', 'drawHanging', 'drawHangingRing', 'drawSpiralStairs',
  'defineComponent', 'placeComponent',
];

test('同类实现 33 个成员一个不少', () => {
  assert.equal(UPSTREAM_MEMBERS.length, 33, '清单本身必须是 33 个');
  assert.equal(typeof VoxelBuilder, 'function', '缺少 constructor（类本身）');
  const missing = UPSTREAM_MEMBERS.filter(
    (n) => n !== 'constructor' && typeof VoxelBuilder.prototype[n] !== 'function',
  );
  assert.deepEqual(missing, [], `缺少方法: ${missing.join(', ')}`);
});

test('新增的私有辅助（不算在 33 里，报告里单列）', () => {
  for (const extra of ['_diag', '_warn', '_note']) {
    assert.equal(typeof VoxelBuilder.prototype[extra], 'function', `缺少私有辅助 ${extra}`);
  }
});

test('heightAt / bounds：测量原语（D19，mc-build 新增，同类实现没有）', () => {
  assert.equal(typeof VoxelBuilder.prototype.heightAt, 'function');
  assert.equal(typeof VoxelBuilder.prototype.bounds, 'function');

  const b = new VoxelBuilder();
  assert.equal(b.heightAt(0, 0), -1, '空列返回 -1（indexOf 惯例）');
  assert.equal(b.bounds(), null, '空场景返回 null');

  b.fill(0, 0, 0, 2, 2, 2, 'stone'); // 半开：x/y/z 各 0..1，共 8 格
  assert.equal(b.heightAt(0, 0), 1);
  assert.equal(b.heightAt(1, 1), 1);
  assert.equal(b.heightAt(5, 5), -1, '没放过的列也是 -1');
  assert.equal(b.heightAt(0.4, 0.6), 1, '查询坐标按 round 对齐（同 get 约定）：0.4→0, 0.6→1');

  b.set(-3, -2, 4, 'oak_log');
  assert.deepEqual(b.bounds(), { minX: -3, minY: -2, minZ: 0, maxX: 1, maxY: 1, maxZ: 4 });

  // air 不算已放置：把一格覆盖成 air 后，该列高度回落
  b.set(1, 1, 1, 'air');
  assert.equal(b.heightAt(1, 1), 0, '覆盖成 air 后该列高度回落');
  assert.deepEqual(b.bounds(), { minX: -3, minY: -2, minZ: 0, maxX: 1, maxY: 1, maxZ: 4 }, '别的列还在，包围盒不变');

  // 量完再盖：heightAt 结果直接当写入坐标
  b.set(1, b.heightAt(1, 1) + 1, 1, 'gold_block');
  assert.equal(b.get(1, 1, 1), 'gold_block', 'gold 落在被 air 清空的格上');

  // 构件里同样可用（局部 builder 也是 VoxelBuilder，测的是局部坐标）
  const c = new VoxelBuilder();
  c.defineComponent('stack', (tb) => {
    tb.set(0, 0, 0, 'stone');
    tb.set(0, tb.heightAt(0, 0) + 1, 0, 'gold_block');
  });
  c.placeComponent('stack', 10, 0, 10);
  assert.equal(c.get(10, 1, 10), 'gold_block', '构件内 heightAt 基于局部已放置几何');
});

/* ================== B. 方法功能冒烟 ================== */

test('randomAt / pickAt：同位置永远同值，且与 Math.random 无关', () => {
  const b = new VoxelBuilder();
  assert.equal(b.randomAt(1, 2, 3), b.randomAt(1, 2, 3));
  assert.notEqual(b.randomAt(1, 2, 3), b.randomAt(1, 2, 4));
  assert.notEqual(b.randomAt(1, 2, 3), b.randomAt(1, 2, 3, 7), '不同 seed 应不同');
  const v = b.randomAt(-5, 0, 9);
  assert.ok(v >= 0 && v < 1, `randomAt 应在 [0,1)，实际 ${v}`);
  const items = ['a', 'b', 'c', 'd'];
  assert.equal(b.pickAt(3, 4, 5, items), b.pickAt(3, 4, 5, items));
  assert.ok(items.includes(b.pickAt(3, 4, 5, items)));
  assert.equal(b.pickAt(0, 0, 0, []), null);
  // 两个独立 builder 上同位置结果一致（不依赖实例状态）
  assert.equal(new VoxelBuilder().randomAt(7, 7, 7), b.randomAt(7, 7, 7));
});

test('_noise3D / _applyNoise', () => {
  const b = new VoxelBuilder();
  const n = b._noise3D(1, 2, 3, 0.5);
  assert.ok(n >= -1 && n <= 1, `噪声应在 -1..1，实际 ${n}`);
  assert.equal(n, b._noise3D(1, 2, 3, 0.5));
  assert.equal(b._applyNoise(1, 2, 3, 4, { amount: 0 }), 1, 'amount=0 应原样返回');
  assert.equal(b._applyNoise(1, 2, 3, 4), 1, '没有 noiseOptions 应原样返回');
  const noisy = b._applyNoise(1, 2, 3, 4, { amount: 0.5, scale: 0.3 });
  assert.notEqual(noisy, 1);
  assert.equal(noisy, b._applyNoise(1, 2, 3, 4, { amount: 0.5, scale: 0.3 }));
});

test('parseType：`?` 属性、命名空间、大写语义别名；`:mode` 后缀硬报错（差异 D3/D4/D5/D16）', () => {
  const b = new VoxelBuilder();
  assert.deepEqual(b.parseType('oak_stairs?facing=north'), { type: 'oak_stairs', mode: null, properties: 'facing=north' });
  assert.deepEqual(b.parseType('oak_stairs?facing=north,half=top'), { type: 'oak_stairs', mode: null, properties: 'facing=north,half=top' });
  assert.deepEqual(b.parseType('Stone_Bricks'), { type: 'stone_bricks', mode: null, properties: null });
  assert.deepEqual(b.parseType('ROOF_WOOD'), { type: 'ROOF_WOOD', mode: null, properties: null });
  // D3：命名空间不能被 ':' 拆坏
  assert.deepEqual(b.parseType('minecraft:oak_planks'), { type: 'minecraft:oak_planks', mode: null, properties: null });
  // D4：多一个 '?' 也不能把后面的内容丢掉
  assert.deepEqual(b.parseType('stone?a=1?b=2'), { type: 'stone', mode: null, properties: 'a=1?b=2' });
  // D16：`:mode` 后缀是同类实现的半实现（解析了也不生效）→ 硬报错，不再静默吞掉
  mustThrow(() => b.parseType('stone:noise'), /不支持 'stone:noise'/, 'parseType(stone:noise)');
  mustThrow(() => b.parseType('WALL_STONE:noise'), /名字:mode 后缀/, 'parseType(WALL_STONE:noise)');
  mustThrow(() => b.parseType('WALL_STONE:noise?x=1'), /名字:mode 后缀/, 'parseType(mode?props)');
  mustThrow(() => b.parseType('stone_bricks:noise'), /{ noise: \{ amount, scale \} }/, '报错要给替代方案');
  // D5：空 type 硬报错，不再静默兜底 stone
  mustThrow(() => b.parseType(null), /不允许静默兜底 stone/, 'parseType(null)');
  mustThrow(() => b.parseType(''), /不允许静默兜底 stone/, 'parseType("")');
  mustThrow(() => b.set(3, 4, 5), /set\(3, 4, 5\) 的 type 不合法/, 'set 少 type 要带坐标');
  assert.equal(b.voxels.length, 0, '报错前不能已经写进去');
});

test('set / get / fill / walls / line / setDoor + 优先级 + 分组', () => {
  const b = new VoxelBuilder();
  b.set(0, 0, 0, 'stone');
  assert.equal(b.get(0, 0, 0), 'stone');
  assert.equal(b.get(1, 0, 0), null);
  assert.equal(b.get(0.4, 0.4, 0.4), 'stone', 'get 应按 round 取整');
  // D6：get 必须带回属性，否则自检层没法比对
  b.set(2, 0, 0, 'oak_stairs?facing=north,half=top');
  assert.equal(b.get(2, 0, 0), 'oak_stairs?facing=north,half=top');
  b.set(3, 0, 0, 'WALL_STONE');
  assert.equal(b.get(3, 0, 0), 'WALL_STONE', '语义别名原样保留（L3 校验时报错）');
  mustThrow(() => b.set(3, 0, 0, 'WALL_STONE:noise'), /名字:mode 后缀/, '带 mode 的别名报错而不是静默记录');
  b.set(4, 0, 0, 'minecraft:oak_planks');
  assert.equal(b.get(4, 0, 0), 'minecraft:oak_planks');

  b.fill(10, 0, 10, 12, 0, 12, 'dirt');
  assert.equal(b.voxels.filter((v) => v.type === 'dirt').length, 4, '半开区间：2×2 地板');

  b.walls(20, 0, 20, 22, 0, 22, 'bricks');
  const wallCells = new Set(b.voxels.filter((v) => v.type === 'bricks').map((v) => v.position.join(',')));
  assert.equal(wallCells.size, 4, '半开区间：2×2 的一圈是 4 个格子（positionMap 去重）');

  const before = b.voxels.length;
  b.line(30, 0, 30, 33, 0, 30, 'oak_planks');
  assert.ok(b.voxels.length - before >= 4, 'line 至少 4 格');

  // D11：doorType 不带 '?' 时不能拼出非法方块名
  b.setDoor(40, 0, 40, 'oak_door');
  assert.equal(b.get(40, 0, 40), 'oak_door?half=lower');
  assert.equal(b.get(40, 1, 40), 'oak_door?half=upper');
  b.setDoor(50, 0, 50, 'oak_door?facing=south');
  assert.equal(b.get(50, 0, 50), 'oak_door?facing=south,half=lower');
  assert.equal(b.get(50, 0, 51), 'air', '门前一格应被清空');

  // 优先级：高优先级不被低优先级覆盖
  b.setPriority(100);
  b.set(60, 0, 60, 'bedrock');
  b.setPriority(0);
  b.set(60, 0, 60, 'dirt');
  assert.equal(b.get(60, 0, 60), 'bedrock', '高优先级应挡住后写');
  // AIR 例外：高优先级的空气可以被普通方块替换
  b.setPriority(100);
  b.set(61, 0, 61, 'air');
  b.setPriority(0);
  b.set(61, 0, 61, 'dirt');
  assert.equal(b.get(61, 0, 61), 'dirt', 'air 永远可被覆盖');

  // 分组
  const gid = b.beginGroup('tower');
  assert.equal(gid, 'tower');
  b.set(70, 0, 70, 'stone');
  assert.equal(b.endGroup(), 'tower');
  assert.equal(b.voxels.at(-1).groupId, 'tower');
  assert.equal(b.currentGroupId, null);
});

test('clear：不带参数全清，带参数只清区域', () => {
  const b = new VoxelBuilder();
  b.set(0, 0, 0, 'stone');
  b.set(5, 5, 5, 'stone');
  b.clear(0, 0, 0, 0, 0, 0);
  assert.equal(String(b.get(0, 0, 0)).toLowerCase(), 'air', '区域内应被 AIR 覆盖');
  assert.equal(b.get(5, 5, 5), 'stone');
  b.clear();
  assert.equal(b.voxels.length, 0);
  assert.equal(b.get(5, 5, 5), null);
});

test('每个几何方法都能出方块，且两次调用逐字节一致（位置确定性）', () => {
  /** @type {[string, (b:VoxelBuilder)=>void][]} */
  const cases = [
    ['fill', (b) => b.fill(-2, 0, -2, 2, 0, 2, 'stone')],
    ['walls', (b) => b.walls(-2, 0, -2, 2, 0, 2, 'stone')],
    ['line', (b) => b.line(0, 0, 0, 5, 5, 5, 'stone')],
    ['setDoor', (b) => b.setDoor(0, 0, 0, 'oak_door?facing=south')],
    ['drawCylinder', (b) => b.drawCylinder(0, 0, 0, 3, 4, 'stone')],
    ['drawPolygon', (b) => b.drawPolygon(0, 0, 0, 3, 6, 2, 'stone')],
    ['drawEllipsoid', (b) => b.drawEllipsoid(0, 0, 0, 3, 2, 3, 'stone')],
    ['drawSphere', (b) => b.drawSphere(0, 0, 0, 3, 'stone')],
    ['drawTorus', (b) => b.drawTorus(0, 0, 0, 4, 1, 'stone')],
    ['drawPyramid', (b) => b.drawPyramid(0, 0, 0, 4, 4, 'stone')],
    ['drawPolyRoof', (b) => b.drawPolyRoof(0, 0, 0, 4, 3, 4, 'cone', 'oak_stairs')],
    ['drawRoofBounds(ROOF_WOOD)', (b) => b.drawRoofBounds(-4, 0, -4, 4, 4, 3, 'straight', 'ROOF_WOOD')],
    ['drawBezier', (b) => b.drawBezier([{ x: 0, y: 0, z: 0 }, { x: 5, y: 3, z: 0 }, { x: 10, y: 0, z: 0 }], 'stone')],
    ['scatter3D', (b) => b.scatter3D(0, 0, 0, 4, 4, 4, 0.3, 'stone', { requireSupport: false })],
    ['scatter', (b) => b.scatter(0, 0, 0, 4, 4, 0.3, ['stone', 'dirt'], { requireSupport: false })],
    ['drawHanging', (b) => b.drawHanging(0, 10, 0, { count: 3, length: 4, spread: 1, sway: 2, type: ['vine', 'moss_carpet'] })],
    ['drawHangingRing', (b) => b.drawHangingRing(0, 10, 0, 3, { density: 0.5, length: 2 })],
    ['drawSpiralStairs', (b) => b.drawSpiralStairs(0, 0, 0, 4, 8, 'oak_stairs')],
  ];
  for (const [name, fn] of cases) {
    const b1 = new VoxelBuilder();
    fn(b1);
    assert.ok(b1.voxels.length > 0, `${name} 一个方块都没放`);
    const b2 = new VoxelBuilder();
    fn(b2);
    assert.equal(
      JSON.stringify(b2.voxels),
      JSON.stringify(b1.voxels),
      `${name} 两次调用结果不一致（引入了不确定性）`,
    );
  }
});

test('options.ridge：屋脊必须压在屋脊面上，不许悬空（差异 D15）', () => {
  const build = (x1, z1, x2, z2, ridgeMat) => {
    const b = new VoxelBuilder();
    b.drawRoofBounds(x1, 4, z1, x2, z2, 4, 'straight', 'dark_oak_stairs', { gable: 'spruce_planks', ridge: ridgeMat });
    return b;
  };
  const checkRidge = (b, label) => {
    const ridge = b.voxels.filter((v) => v.type === 'dark_oak_slab' || v.type === 'gold_block');
    assert.ok(ridge.length > 0, `${label}: 应该放下了屋脊`);
    const floating = ridge.filter((v) => !b.positionMap.get(`${v.position[0]},${v.position[1] - 1},${v.position[2]}`));
    assert.deepEqual(
      floating.map((v) => v.position.join(',')),
      [],
      `${label}: 屋脊下方必须有支撑（同类实现这里整条飘着）`,
    );
    for (const v of ridge) {
      const below = b.positionMap.get(`${v.position[0]},${v.position[1] - 1},${v.position[2]}`);
      assert.ok(
        below && (below.type === 'dark_oak_stairs' || below.type === 'dark_oak_planks' || below.type === 'dark_oak_slab'),
        `${label}: 屋脊该压在屋顶材料上，(${v.position.join(',')}) 下方是 ${below ? below.type : '空气'}`,
      );
    }
    return ridge.length;
  };

  // 偶数宽（width=10，半开区间 bounds [-1,9)）：两条屋脊，长度 = depth 8
  assert.equal(checkRidge(build(-1, -1, 9, 7, 'dark_oak_slab'), '偶数宽'), 2 * 8);
  // 奇数宽（width=9，bounds [0,9)）：一条屋脊
  assert.equal(checkRidge(build(0, 0, 9, 7, 'gold_block'), '奇数宽'), 1 * 7);
  // 实心材料（文档里给的 gold_block）同样不能悬空
  assert.equal(checkRidge(build(-1, -1, 9, 7, 'gold_block'), '实心材料'), 2 * 8);
  notes.push('ridge 验收: 偶数宽 16 格 / 奇数宽 7 格屋脊，下方无支撑 0 格（同类实现 16 格全悬空）');
});

test('ridge 与不加 ridge 的对照：多出来的只有屋脊那几格', () => {
  const args = [-1, 4, -1, 9, 7, 4, 'straight', 'dark_oak_stairs'];
  const plain = new VoxelBuilder();
  plain.drawRoofBounds(...args, { gable: 'spruce_planks' });
  const withRidge = new VoxelBuilder();
  withRidge.drawRoofBounds(...args, { gable: 'spruce_planks', ridge: 'dark_oak_slab' });
  assert.equal(withRidge.voxels.length - plain.voxels.length, 16, '半开 bounds [-1,9)×[-1,7) → 偶数宽 10 / 进深 8 → 2×8 = 16 格屋脊');
  const key = (v) => `${v.position.join(',')}|${v.type}`;
  const plainSet = new Set(plain.voxels.map(key));
  const diff = withRidge.voxels.filter((v) => !plainSet.has(key(v)));
  assert.ok(diff.every((v) => v.type === 'dark_oak_slab'), '多出来的只能是屋脊材料');
});

test('drawRoofBounds 的 ROOF_ 语义别名会被解析成真实楼梯，并留下诊断', () => {
  const b = new VoxelBuilder();
  b.drawRoofBounds(-3, 0, -3, 3, 3, 2, 'straight', 'ROOF_WOOD');
  const types = new Set(b.voxels.map((v) => v.type));
  assert.ok([...types].every((t) => !t.startsWith('ROOF_')), `ROOF_ 应被解析，实际 ${[...types]}`);
  assert.ok(b.diagnostics.some((d) => d.message.includes('Resolved roof type')), '应记录解析诊断');
});

test('drawRoofBounds 的 style：straight 生效，其余 5 个明确报未实现（差异 D12）', () => {
  const b = new VoxelBuilder();
  b.drawRoofBounds(-1, 4, -1, 7, 7, 3, 'straight', 'dark_oak_stairs');
  assert.ok(b.voxels.length > 0, 'straight 应该能出屋顶');
  const straightCount = b.voxels.length;

  for (const style of ['gable', 'curve', 'arch', 'gambrel', 'pyramid']) {
    const bb = new VoxelBuilder();
    mustThrow(
      () => bb.drawRoofBounds(-1, 4, -1, 7, 7, 3, style, 'dark_oak_stairs'),
      new RegExp(`style='${style}' 未实现`),
      `style=${style}`,
    );
    assert.equal(bb.voxels.length, 0, `未实现的 style 不能偷偷产出几何（${style}）`);
  }
  // 未知 style 也要报错
  mustThrow(() => new VoxelBuilder().drawRoofBounds(-1, 4, -1, 7, 7, 3, 'dome', 'dark_oak_stairs'), /不认识的 style 'dome'/, 'dome');
  // 参数写反的检测保持同类实现原样
  mustThrow(
    () => new VoxelBuilder().drawRoofBounds(0, 0, 0, 10, 8, 4, 'dark_oak_stairs', 'straight'),
    /swapped 'style' and 'type'/,
    '写反',
  );
  assert.equal(straightCount > 0, true);
});

test('屋顶材料：反查不出楼梯的实心方块要报错，不再产出 `实心?facing=`（差异 D14）', () => {
  mustThrow(
    () => new VoxelBuilder().drawRoofBounds(-1, 4, -1, 7, 7, 3, 'straight', 'stone_brick_slab'),
    /需要是 \*_stairs/,
    'slab 当屋顶',
  );
  // 能反查出楼梯的实心材料照旧可用
  const b = new VoxelBuilder();
  b.drawRoofBounds(-1, 4, -1, 7, 7, 3, 'straight', 'stone_bricks');
  const types = new Set(b.voxels.map((v) => v.type));
  assert.deepEqual([...types].sort(), ['stone_brick_stairs', 'stone_bricks']);
  assert.ok(b.voxels.every((v) => !(v.type === 'stone_bricks' && v.properties)), '实心方块不能带 facing');
});

test('尖顶材料：按楼梯基名取栏杆，没栏杆就退回实心块（差异 D13）', () => {
  const tipOf = (mat) => {
    const b = new VoxelBuilder();
    b.drawPolyRoof(0, 0, 0, 4, 4, 8, 'curve', mat);
    const tips = b.voxels.filter((v) => v.position[1] === 4);
    return [...new Set(tips.map((v) => v.type))];
  };
  assert.deepEqual(tipOf('dark_oak_stairs'), ['dark_oak_fence'], '同类实现这里会拼出 dark_fence');
  assert.deepEqual(tipOf('spruce_stairs'), ['spruce_fence']);
  assert.deepEqual(tipOf('nether_brick_stairs'), ['nether_brick_fence']);
  // stone_brick **没有** fence（原版是 stone_brick_wall）→ 退回实心块，绝不拼不存在的名字
  assert.deepEqual(tipOf('stone_brick_stairs'), ['stone_bricks'], '同类实现这里会拼出 stone_fence（1.20.6 不存在）');
  assert.deepEqual(tipOf('purpur_stairs'), ['purpur_block']);
  assert.deepEqual(tipOf('quartz_stairs'), ['quartz_block']);
  assert.deepEqual(tipOf('deepslate_tile_stairs'), ['deepslate_tiles']);
  // 所有产出的名字里不许再出现 split('_')[0] 那种残名
  for (const mat of ['dark_oak_stairs', 'stone_brick_stairs', 'purpur_stairs']) {
    const b = new VoxelBuilder();
    b.drawPolyRoof(0, 0, 0, 4, 4, 8, 'curve', mat);
    for (const v of b.voxels) {
      assert.ok(!['dark_fence', 'stone_fence', 'purpur_fence', 'quartz_fence'].includes(v.type), `拼出了不存在的方块: ${v.type}`);
    }
  }
});

test('引擎产出的方块名在目标版本里真实存在（用 minecraft-data 1.20.6 核对，差异 D13/D14）', () => {
  const data = minecraftData('1.20.6');
  const exists = (name) => Boolean(data.blocksByName[bareBlockName(name)]);
  const produced = new Set();
  const collect = (b) => {
    for (const v of b.voxels) if (!/^[A-Z_]+$/.test(v.type)) produced.add(v.type);
  };

  // 所有已知楼梯：多边形屋顶（含尖顶）+ 矩形屋顶 + 螺旋楼梯
  for (const mat of Object.keys(STAIR_MATERIALS)) {
    const b1 = new VoxelBuilder();
    b1.drawPolyRoof(0, 0, 0, 4, 4, 8, 'curve', mat);
    collect(b1);
    const b2 = new VoxelBuilder();
    b2.drawRoofBounds(-2, 4, -2, 6, 6, 3, 'straight', mat, { gable: 'stone_bricks' });
    collect(b2);
    const b3 = new VoxelBuilder();
    b3.drawSpiralStairs(0, 0, 0, 4, 6, mat);
    collect(b3);
  }
  const missing = [...produced].filter((n) => !exists(n)).sort();
  assert.deepEqual(missing, [], `产出了 1.20.6 里不存在的方块: ${missing.join(', ')}`);
  // 顺带确认同类实现那批"拼出来的名字"确实不存在（说明修的是真 bug）
  for (const bad of ['dark_fence', 'stone_fence', 'mangroves', 'mosy_stone_bricks', 'stone_brick_planks']) {
    assert.equal(exists(bad), false, `${bad} 不该存在（如果存在说明我的核对前提错了）`);
  }
  notes.push(`材料核对: ${produced.size} 个引擎产出的方块名在 minecraft-data 1.20.6 全部存在`);
});

test('螺旋楼梯内圈材料：不再产出 stone_brick_planks（差异 D14）', () => {
  const typesOf = (mat) => {
    const b = new VoxelBuilder();
    b.drawSpiralStairs(0, 0, 0, 4, 8, mat);
    return [...new Set(b.voxels.map((v) => v.type))].sort();
  };
  assert.deepEqual(typesOf('stone_brick_stairs'), ['stone_brick_stairs', 'stone_bricks']);
  assert.deepEqual(typesOf('oak_stairs'), ['oak_planks', 'oak_stairs']);
  assert.deepEqual(typesOf('stone_stairs'), ['stone', 'stone_stairs']);
  assert.deepEqual(typesOf('mangrove_stairs'), ['mangrove_planks', 'mangrove_stairs']);
});

test('defineComponent / placeComponent：rotateY 同时旋转坐标与 facing', () => {
  const build = (rotateY) => {
    const b = new VoxelBuilder();
    // 构件：原点一格朝北的楼梯，外加 (0,0,1) 一格用于检查坐标旋转
    b.defineComponent('stair_pair', (tb) => {
      tb.set(0, 0, 0, 'oak_stairs?facing=north');
      tb.set(0, 0, 1, 'stone');
    });
    b.placeComponent('stair_pair', 100, 0, 100, {}, { rotateY });
    return b;
  };

  const b0 = build(0);
  assert.equal(b0.get(100, 0, 100), 'oak_stairs?facing=north', 'get 要带回属性（D6）');
  assert.equal(b0.voxels.find((v) => v.type === 'oak_stairs').properties, 'facing=north');
  assert.equal(b0.get(100, 0, 101), 'stone', 'rotateY=0 时 (0,0,1) 应在 +z');

  // rotateY=90：[dx,dz] = [-dz,dx] → (0,0,1) → (-1,0)；facing north → east
  const b90 = build(90);
  const stair90 = b90.voxels.find((v) => v.type === 'oak_stairs');
  assert.equal(stair90.properties, 'facing=east', `rotateY=90 应把 facing 转成 east，实际 ${stair90.properties}`);
  assert.equal(b90.get(99, 0, 100), 'stone', 'rotateY=90 时 (0,0,1) 应在 -x');

  // rotateY=180：facing north → south，(0,0,1) → (0,0,-1)
  const b180 = build(180);
  assert.equal(b180.voxels.find((v) => v.type === 'oak_stairs').properties, 'facing=south');
  assert.equal(b180.get(100, 0, 99), 'stone');

  // rotateY=270：facing north → west，(0,0,1) → (1,0)
  const b270 = build(270);
  assert.equal(b270.voxels.find((v) => v.type === 'oak_stairs').properties, 'facing=west');
  assert.equal(b270.get(101, 0, 100), 'stone');

  // 未定义构件：给诊断、不抛异常（同类实现行为）
  const bx = new VoxelBuilder();
  bx.placeComponent('nope', 0, 0, 0);
  assert.ok(bx.diagnostics.some((d) => d.message.includes('not defined')));
});

test('`:mode` 后缀在构件里同样硬报错（D16 取代同类实现的"保留 mode"）', () => {
  const b = new VoxelBuilder();
  b.defineComponent('noisy', (tb) => tb.set(0, 0, 0, 'stone:noise'));
  mustThrow(() => b.placeComponent('noisy', 0, 0, 0), /名字:mode 后缀/, '构件内 set 带 mode');
  assert.equal(b.voxels.length, 0, '报错前不能已经写进去');
});

test('line()：整数 DDA —— 非整斜率也落整数格、不刷浮点警告（差异 D17）', () => {
  const b = new VoxelBuilder();
  b.line(0, 0, 0, 3, 7, 0, 'stone'); // dx:dy = 3:7，非整斜率（旧实现这里会产出小数坐标）
  assert.equal(b.voxels.length, 8, '步数 n=7 → 8 格');
  const seen = new Set();
  for (const v of b.voxels) {
    for (const c of v.position) {
      assert.ok(Number.isInteger(c), `落点 ${v.position.join(',')} 有非整数坐标`);
    }
    seen.add(v.position.join(','));
  }
  assert.equal(seen.size, 8, '没有重复格');
  assert.ok(seen.has('0,0,0') && seen.has('3,7,0'), '两端点都在线上');
  assert.ok(
    !b.diagnostics.some((d) => /Floating point/i.test(d.message ?? String(d))),
    'line() 不该再产生 Floating point 警告',
  );

  // 两点重合：放一格（同类实现 n=0 时 i/n=NaN，会产出 NaN 坐标的格子）
  const b2 = new VoxelBuilder();
  b2.line(5, 5, 5, 5, 5, 5, 'stone');
  assert.equal(b2.voxels.length, 1);
  assert.deepEqual(b2.voxels[0].position, [5, 5, 5]);
});

test('构件作用域：buildFn 里用全局 builder 立刻报错（不再静默掉到原点）', () => {
  const bad = `
builder.defineComponent('hut', () => {
  builder.set(0, 0, 0, 'stone');
});
builder.placeComponent('hut', 100, 0, 100);
`;
  mustThrow(() => runJsScript(bad, { source: 'scope-bad.js' }), /构件内使用了全局 builder/, 'buildFn 用全局 builder');

  // 哨兵必须恢复：placeComponent 之后脚本顶层的 builder 仍然可用
  const ok = runJsScript(
    "builder.defineComponent('win', (b) => { b.set(0, 0, 0, 'glass_pane'); });\n" +
      "builder.placeComponent('win', 4, 2, 0);\n" +
      "builder.set(0, 0, 0, 'stone');",
    { source: 'scope-ok.js' },
  );
  assert.equal(get(ok, 4, 2, 0), 'minecraft:glass_pane', '构件内用 b 正常放置');
  assert.equal(get(ok, 0, 0, 0), 'minecraft:stone', 'placeComponent 后全局 builder 恢复可用');
});

test('placeComponent 的 rotateY 也要转 axis（差异 D7）', () => {
  const build = (rotateY) => {
    const b = new VoxelBuilder();
    b.defineComponent('log_x', (tb) => tb.set(0, 0, 0, 'oak_log?axis=x'));
    b.placeComponent('log_x', 0, 0, 0, {}, { rotateY });
    return b.voxels[0].properties;
  };
  assert.equal(build(0), 'axis=x');
  assert.equal(build(90), 'axis=z', '90° 应把 axis=x 转成 z');
  assert.equal(build(180), 'axis=x', '180° 轴不变');
  assert.equal(build(270), 'axis=z', '270° 也应把 axis=x 转成 z');
  // 竖直轴不变
  const b = new VoxelBuilder();
  b.defineComponent('log_y', (tb) => tb.set(0, 0, 0, 'oak_log?axis=y'));
  b.placeComponent('log_y', 0, 0, 0, {}, { rotateY: 90 });
  assert.equal(b.voxels[0].properties, 'axis=y');
  // half / shape 不转（绕竖直轴旋转不改变上下与左右手性）
  const b2 = new VoxelBuilder();
  b2.defineComponent('slab', (tb) => tb.set(0, 0, 0, 'stone_brick_slab?half=top'));
  b2.placeComponent('slab', 0, 0, 0, {}, { rotateY: 90 });
  assert.equal(b2.voxels[0].properties, 'half=top');
  // rotation=（告示牌 0-15 档，D28 起处理）：每 90° 加 4（mod 16），不再只给诊断
  const b3 = new VoxelBuilder();
  b3.defineComponent('sign', (tb) => tb.set(0, 0, 0, 'oak_sign?rotation=3'));
  b3.placeComponent('sign', 0, 0, 0, {}, { rotateY: 90 });
  assert.equal(b3.voxels[0].properties, 'rotation=7', '90° 应把 rotation=3 转成 7');
  assert.equal(
    b3.diagnostics.some((d) => d.kind === 'warn' && d.message.includes('rotation=')),
    false,
    'rotation 已处理，不该再报"不处理的旋转敏感属性"',
  );
});

test('文档里出现的每个 builder.<方法>( 都真实存在（曾出现过文档教了不存在的 drawRoof）', () => {
  const files = ['voxelbuilder.mjs', 'jsrun.mjs'].map((f) => join(HERE, '..', 'src', f));
  const mentioned = new Set();
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\bbuilder\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) mentioned.add(m[1]);
  }
  assert.ok(mentioned.size > 0, '应该至少提到几个方法调用');
  const missing = [...mentioned].filter((n) => typeof VoxelBuilder.prototype[n] !== 'function');
  assert.deepEqual(missing, [], `文档/注释里提到但代码里不存在的方法: ${missing.join(', ')}`);
  assert.ok(!mentioned.has('drawRoof'), '同类实现那个不存在的 drawRoof 不能出现在我们文档里');
});

test('诊断完整保留，不设条数上限', () => {
  const b = new VoxelBuilder();
  for (let i = 0; i < 200; i++) b.set(i + 0.5, 0, 0, 'stone');
  assert.equal(b.diagnostics.length, 200);
  assert.equal(b._diagCounts.warn, 200);
});

test('pasteSchem：失败样本超过 20 个时全部保留', () => {
  const source = new VoxelBuilder();
  source.fill(0, 0, 0, 5, 1, 5, 'stone');
  const { grid } = voxelsToGrid(source.voxels);
  const target = new VoxelBuilder();
  target._schemLoader = () => grid;
  target.beginGroup('keep', { priority: 95 });
  target.fill(0, 0, 0, 5, 1, 5, 'diamond_block');
  target.endGroup();
  assert.equal(target.pasteSchem('./x.schem', 0, 0, 0, { strict: false }), 0);
  assert.equal(target._pasteAudit.blocked, 25);
  assert.equal(target._pasteAudit.blockedSamples.length, 25);
});

/* ================== C. jsrun 验收 ================== */

test('验收 1：同一脚本跑两次，VoxelGrid 逐格 diff = 0', () => {
  const script = `
builder.fill(0, 0, 0, 11, 0, 11, 'stone_bricks');
for (let x = 0; x < 12; x++) {
  for (let z = 0; z < 12; z++) {
    const h = 1 + Math.floor(builder.randomAt(x, 0, z) * 4);
    builder.fill(x, 1, z, x, h, z, builder.pickAt(x, 0, z, ['oak_planks', 'spruce_planks']));
  }
}
builder.drawHanging(5, 8, 5, { count: 4, length: 3, spread: 2, sway: 1 });
builder.scatter3D(0, 1, 0, 11, 6, 11, 0.15, 'short_grass', { requireSupport: true });
`;
  const a = runJsScript(script, { source: 'det.js' });
  const b = runJsScript(script, { source: 'det.js' });
  assert.deepEqual(a.size, b.size);
  assert.deepEqual(a.origin, b.origin);
  assert.deepEqual(a.palette, b.palette, 'palette 顺序也必须一致');
  assert.equal(a.data.length, b.data.length);
  let diff = 0;
  for (let i = 0; i < a.data.length; i++) if (a.data[i] !== b.data[i]) diff++;
  assert.equal(diff, 0, `逐格 diff 应为 0，实际 ${diff}`);
  assert.ok(a.stats.blocks > 100, `脚本应产出足量方块，实际 ${a.stats.blocks}`);
  notes.push(`验收1 逐格 diff: 0（网格 ${a.size.x}x${a.size.y}x${a.size.z}，${a.stats.blocks} 格）`);
});

test('验收 2：脚本抛错时错误信息带行号', () => {
  // 无围栏
  mustThrow(
    () => runJsScript("builder.set(0,0,0,'stone');\nnotDefined();", { source: 'plain.js' }),
    /plain\.js: 第 2 行: ReferenceError/,
    'plain',
  );
  // markdown 围栏（LLM 永远会包）：行号要映射回原文
  const fenced = "说明文字\n```js\nbuilder.set(0,0,0,'stone');\nboom();\n```\n结尾\n";
  mustThrow(
    () => runJsScript(fenced, { source: 'fenced.js' }),
    /fenced\.js: 第 4 行: ReferenceError/,
    'fenced',
  );
  // 未闭合围栏
  mustThrow(
    () => runJsScript("```js\nbuilder.set(0,0,0,'stone');\nboom();", { source: 'open.js' }),
    /open\.js: 第 3 行: ReferenceError/,
    'open',
  );
  // 语法错误也要带行号
  mustThrow(
    () => runJsScript("builder.set(0,0,0,'stone');\nconst = ;", { source: 'syntax.js' }),
    /syntax\.js: 第 2 行: SyntaxError/,
    'syntax',
  );
  notes.push('验收2 行号: plain→2, fenced→4, open→3, syntax→2（均带来源文件名）');
});

test('验收 3：Math.random() 被检出（否则不可能"重跑逐格一致"）', () => {
  mustThrow(
    () => runJsScript("builder.set(Math.floor(Math.random() * 3), 0, 0, 'stone');", { source: 'rnd.js' }),
    /rnd\.js: 第 1 行: Error: 禁用 Math\.random\(\)/,
    'math.random',
  );
  // Math 的其它成员照常可用
  const g = runJsScript("builder.set(Math.floor(2.9), 0, 0, 'stone');", { source: 'math.js' });
  assert.equal(countNonAir(g), 1);
});

test('验收 3b：时间源与其它非确定性入口一并拦掉（Date / performance / crypto）', () => {
  const cases = [
    ['Date.now()', "const t = Date.now(); builder.set(0,0,0,'stone');", /禁用 Date/],
    ['new Date()', "const d = new Date(); builder.set(0,0,0,'stone');", /禁用 Date/],
    ['Date()', "const d = Date(); builder.set(0,0,0,'stone');", /禁用 Date/],
    ['performance.now()', "performance.now(); builder.set(0,0,0,'stone');", /禁用 performance\.now\(\)/],
    ['crypto.randomUUID()', "crypto.randomUUID(); builder.set(0,0,0,'stone');", /禁用 crypto/],
    ['crypto.getRandomValues()', "crypto.getRandomValues(new Uint8Array(4)); builder.set(0,0,0,'stone');", /禁用 crypto/],
    // Function 构造器拿不到原版 Math（新上下文的全局就是沙箱全局）
    ['Function 逃逸', "(function(){}).constructor('return Math')().random();", /禁用 Math\.random\(\)/],
  ];
  for (const [name, src, re] of cases) mustThrow(() => runJsScript(src, { source: `${name}.js` }), re, name);
  // 纯函数保留（不依赖"现在"）
  const g = runJsScript("builder.set(Date.parse('2020-01-01') > 0 ? 0 : 1, 0, 0, 'stone');", { source: 'parse.js' });
  assert.equal(g.stats.blocks, 1);
  // 定时器在沙箱里根本不存在（也就没有"靠时间推进"的不确定性）
  const g2 = runJsScript(
    "console.log([typeof setTimeout, typeof setInterval, typeof queueMicrotask].join(','));builder.set(0,0,0,'stone');",
    { source: 'timers.js' },
  );
  assert.deepEqual(g2.stats.console, ['undefined,undefined,undefined']);
  notes.push('验收3b 拦下: Math.random / Date.now / new Date / Date() / performance.now / crypto.* / Function 逃逸；Date.parse 放行');
});

test('验收 4：沙箱隔离 + 超时', () => {
  const g = runJsScript(
    "builder.set(0,0,0,'stone');\n" +
      "console.log([typeof require, typeof process, typeof fetch, typeof Buffer, typeof globalThis.process].join(','));",
    { source: 'iso.js' },
  );
  assert.deepEqual(g.stats.console, ['undefined,undefined,undefined,undefined,undefined']);
  // 拿不到 require → 明确报错（而不是静默）
  mustThrow(() => runJsScript("require('node:fs')", { source: 'req.js' }), /第 1 行: ReferenceError/, 'require');
  mustThrow(() => runJsScript("process.exit(1)", { source: 'proc.js' }), /第 1 行: ReferenceError/, 'process');
  // 超时
  mustThrow(
    () => runJsScript("builder.set(0,0,0,'stone');\nwhile (true) {}", { source: 'loop.js', timeoutMs: 300 }),
    /loop\.js: 脚本执行超时/,
    'timeout',
  );
  assert.equal(DEFAULT_TIMEOUT_MS, 5000);
  notes.push('验收4 沙箱: require/process/fetch/Buffer 全 undefined；死循环 300ms 超时被拦');
});

test('console.* 输出：字符串数组、多参数/对象/数组/空调用都可读（cli 直接拼）', () => {
  const script = `
const S = 9, WALL_H = 4, RINGS = 3;
console.log(\`亭子：台基 \${S}x\${S}，柱高 \${WALL_H}，屋面 \${RINGS} 层\`);
console.log('a', 1, true);
console.log({ x: 1 });
console.log([1, 2, 3]);
console.log();
console.warn('这是警告');
console.error('这是错误');
console.log(undefined, null, NaN);
console.info('info 行');
console.debug('debug 行');
builder.set(0, 0, 0, 'stone');
`;
  const g = runJsScript(script, { source: 'log.js' });
  assert.deepEqual(g.stats.console, [
    '亭子：台基 9x9，柱高 4，屋面 3 层',
    'a 1 true',
    '{"x":1}',
    '[1,2,3]',
    '',
    '[warn] 这是警告',
    '[error] 这是错误',
    'undefined null NaN',
    'info 行',
    'debug 行',
  ]);
  // 结构化版本（--json 用）
  assert.deepEqual(
    g.stats.consoleEntries.map((e) => e.level),
    ['log', 'log', 'log', 'log', 'log', 'warn', 'error', 'log', 'info', 'debug'],
  );
  // cli 的拼法（`  [脚本] ${line}`）不会出现 [object Object]
  for (const line of g.stats.console) {
    assert.equal(typeof line, 'string');
    assert.ok(!`  [脚本] ${line}`.includes('[object Object]'), `拼接后不该出现 [object Object]: ${line}`);
  }
  notes.push(`console 验收: ${JSON.stringify(g.stats.console.slice(0, 4))} … 共 ${g.stats.console.length} 行`);
});

test('console.* 的边界：循环引用不炸、超长与多条输出完整保留', () => {
  const g = runJsScript(
    `
const a = { name: 'x' }; a.self = a;
console.log(a);
console.log('长'.repeat(3000));
console.log(() => 1);
for (let i = 0; i < 30; i++) console.log('第' + i + '行');
builder.set(0, 0, 0, 'stone');
`,
    { source: 'edge.js' },
  );
  assert.equal(g.stats.console.length, 33);
  assert.ok(g.stats.console[0].startsWith('{"name":"x"') || g.stats.console[0].includes('不可序列化'), `循环引用要降级为可读文本: ${g.stats.console[0]}`);
  assert.equal(g.stats.console[1], '长'.repeat(3000));
  assert.equal(g.stats.console[2], '[Function: anonymous]');
  assert.equal(g.stats.console.at(-1), '第29行');
  const g2 = runJsScript("console.table([{a:1}]);\nconsole.dir({b:2});\nconsole.group('g');\nconsole.groupEnd();\nbuilder.set(0,0,0,'stone');", { source: 'misc.js' });
  assert.equal(g2.stats.console.length, 3);
  assert.ok(g2.stats.console[0].includes('{"a":1}'));
});

test('负坐标：局部坐标非负，原 bbox 记在 origin', () => {
  const g = runJsScript("builder.set(-5, -3, -7, 'stone');\nbuilder.set(-1, -1, -1, 'dirt');", { source: 'neg.js' });
  assert.deepEqual(g.origin, { x: -5, y: -3, z: -7 });
  assert.deepEqual(g.size, { x: 5, y: 3, z: 7 });
  assert.equal(get(g, 0, 0, 0), 'minecraft:stone');
  assert.equal(get(g, 4, 2, 6), 'minecraft:dirt');
});

test('AIR 不占格子；只写 air 的脚本报错而不是静默成功', () => {
  const g = runJsScript("builder.set(0,0,0,'stone');\nbuilder.clear(0,0,0,0,0,0);\nbuilder.set(3,0,0,'dirt');", { source: 'air.js' });
  assert.equal(g.stats.blocks, 1);
  assert.equal(g.stats.airFiltered, 1);
  assert.deepEqual(g.origin, { x: 3, y: 0, z: 0 }, '被 air 覆盖的格子不该扩大包围盒');
  mustThrow(() => runJsScript("builder.set(0,0,0,'air');", { source: 'onlyair.js' }), /没有放置任何非空气方块/, 'only-air');
  mustThrow(() => runJsScript('// 什么都不做', { source: 'noop.js' }), /没有放置任何非空气方块/, 'noop');
  mustThrow(() => runJsScript('   ', { source: 'empty.js' }), /脚本是空的/, 'empty');
});

test('语义别名原样保留并报告（不猜映射，契约 §1.1）；`:mode` 后缀报错（D16）', () => {
  const g = runJsScript("builder.set(0,0,0,'WALL_STONE');\nbuilder.set(1,0,0,'stone_bricks');", { source: 'alias.js' });
  assert.deepEqual(g.stats.unresolvedAliases, ['WALL_STONE']);
  assert.deepEqual(g.stats.modes, [], 'mode 已被 D16 禁用：stats.modes 恒为空');
  assert.ok(g.palette.includes('WALL_STONE'), `palette 应保留别名原文，实际 ${JSON.stringify(g.palette)}`);
  assert.ok(g.palette.includes('minecraft:stone_bricks'));
  mustThrow(
    () => runJsScript("builder.set(0,0,0,'stone:noise');", { source: 'mode.js' }),
    /名字:mode 后缀/,
    '脚本里写 mode 后缀',
  );
});

test('markdown 围栏剥离（照同类实现逻辑 + 行号映射）', () => {
  assert.deepEqual(stripMarkdownFences('builder.set(0,0,0,"stone")'), { code: 'builder.set(0,0,0,"stone")', lineOffset: 0 });
  const s = stripMarkdownFences('前言\n```javascript\ncode();\n```\n后记');
  assert.equal(s.code, 'code();\n');
  assert.equal(s.lineOffset, 2, 'code() 在原文第 3 行 → lineOffset 2');
  // 脚本里写围栏也能跑
  const g = runJsScript("```js\nbuilder.set(0,0,0,'stone');\n```", { source: 'f.js' });
  assert.equal(countNonAir(g), 1);
  assert.equal(g.stats.fenced, true);
});

test('grid.stats 挂在 grid 上但不可枚举（IR 形状不变）', () => {
  const g = runJsScript("builder.set(0,0,0,'stone');", { source: 's.js', dataVersion: 4671 });
  assert.deepEqual(Object.keys(g).sort(), ['_index', 'data', 'origin', 'palette', 'size']);
  assert.equal(JSON.stringify(g).includes('stats'), false);
  assert.equal(g.stats.blocks, 1);
  assert.equal(g.stats.source, 's.js');
  assert.equal(g.stats.dataVersion, 4671);
  assert.equal(g.dataVersion, 4671, '管线里要能读到 grid.dataVersion（契约铁律 6）');
  assert.ok(Array.isArray(g.stats.histogram));
  assert.ok(g.stats.durationMs >= 0);
});

test('voxelsToGrid / normalizeProperties 的直接行为', () => {
  assert.equal(normalizeProperties('half=top,facing=north'), 'facing=north,half=top');
  assert.equal(normalizeProperties(''), '');
  assert.equal(normalizeProperties('weird'), 'weird');
  const { grid, stats } = voxelsToGrid([
    { position: [0, 0, 0], type: 'oak_stairs', properties: 'half=top,facing=north' },
    { position: [0, 0, 0], type: 'dirt' }, // 后写覆盖
  ]);
  assert.equal(get(grid, 0, 0, 0), 'minecraft:dirt');
  assert.equal(stats.blocks, 1);
  assert.equal(stats.skippedRecords, 0);
});

test('实现文件不含可执行的 Math.random / new Function（只允许出现在注释里）', () => {
  const strip = (text) =>
    text
      .split('\n')
      .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
      .filter((l) => !l.includes('[mc-build]'));
  const vb = strip(readFileSync(join(HERE, '..', 'src', 'voxelbuilder.mjs'), 'utf8'));
  const offenders = vb.filter((l) => /Math\.random\s*\(/.test(l) || /new Function/.test(l));
  assert.deepEqual(offenders, [], `voxelbuilder 不该有可执行的 Math.random / new Function: ${offenders.join(' | ')}`);
  const js = strip(readFileSync(join(HERE, '..', 'src', 'jsrun.mjs'), 'utf8'));
  assert.deepEqual(js.filter((l) => /new Function/.test(l)), [], 'jsrun 不许用 new Function');
  assert.ok(js.some((l) => /node:vm/.test(l)), 'jsrun 必须用 node:vm');
});

test('属性原样透传：不做大小写/合法性修复，也绝不兜底成 stone（差异 D5）', () => {
  // 同类实现文档自己教的 `stone_brick_slab?type=top` 在 1.13+ 是非法的（应为 half=top）。
  // 我们不做修复：原样进 palette，交给 L3 的 minecraft-data 校验硬报错。
  const g1 = runJsScript("builder.set(0,0,0,'stone_brick_slab?type=top');", { source: 'prop.js' });
  assert.deepEqual(g1.palette, ['minecraft:air', 'minecraft:stone_brick_slab[type=top]']);
  // 大小写也不修（修了就等于把脚本 bug 藏起来）
  const g2 = runJsScript("builder.set(0,0,0,'oak_stairs?FACING=NORTH');", { source: 'case.js' });
  assert.ok(g2.palette.includes('minecraft:oak_stairs[FACING=NORTH]'), JSON.stringify(g2.palette));
  // 拼错的方块名不会被悄悄换成 stone
  const g3 = runJsScript("builder.set(0,0,0,'cobblestone_walll');", { source: 'typo.js' });
  assert.deepEqual(g3.palette, ['minecraft:air', 'minecraft:cobblestone_walll']);
  assert.ok(!g3.palette.includes('minecraft:stone'), '不许静默兜底 stone');
  // 属性顺序只做排序，便于 palette 稳定去重
  const g4 = runJsScript("builder.set(0,0,0,'oak_stairs?half=top,facing=north');\nbuilder.set(1,0,0,'oak_stairs?facing=north,half=top');", { source: 'ord.js' });
  assert.deepEqual(g4.palette, ['minecraft:air', 'minecraft:oak_stairs[facing=north,half=top]'], '同状态不同顺序应合成一项');
});

test('grid.stats 里的诊断能浮出来（浮点坐标、未定义构件）', () => {
  const g = runJsScript(
    "builder.set(1.5, 0, 0, 'stone');\nbuilder.placeComponent('missing', 0, 0, 0);",
    { source: 'diag.js' },
  );
  assert.equal(g.stats.diagnosticsCounts.warn >= 2, true);
  assert.ok(g.stats.diagnostics.some((d) => d.message.includes('Floating point')));
  assert.ok(g.stats.diagnostics.some((d) => d.message.includes('not defined')));
  assert.ok(g.stats.diagnostics.length >= 2, '诊断完整保留');
});

test('JsRunError 的形状（cli 直接打印 message）', () => {
  const err = new JsRunError('出错了', { source: 'a/b.js', line: 7 });
  assert.ok(err instanceof Error);
  assert.equal(err.message, 'a/b.js: 第 7 行: 出错了');
  assert.equal(err.raw, '出错了');
  assert.equal(err.line, 7);
});

/* ============================== 汇总 ============================== */

for (const note of notes) console.log(note);
if (failures.length) {
  console.log('');
  for (const { name, err } of failures) {
    console.log(`FAIL ${name}`);
    console.log(`     ${err && err.message ? err.message : err}`);
    if (err && err.stack) console.log(err.stack.split('\n').slice(1, 4).join('\n'));
  }
  console.log('');
  console.log(`FAILED voxelbuilder: ${failures.length} 个用例失败 / 共 ${passed + failures.length}`);
  process.exit(1);
}
console.log(`（用例 ${passed} 个全部通过）`);
console.log('OK voxelbuilder');

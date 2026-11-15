#!/usr/bin/env node
/**
 * 地形系统自测（D24）：高度图快速路径 + 3D 密度场（悬垂/洞穴）。
 *
 *   node test/terrain.test.mjs   # 必须打印 OK terrain
 */

import assert from 'node:assert/strict';

import { VoxelBuilder } from '../src/voxelbuilder.mjs';
import { runJsScript } from '../src/jsrun.mjs';

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; } catch (err) { failures.push({ name, err }); }
}
const mustThrow = (fn, re, label) => assert.throws(fn, (err) => {
  assert.ok(err instanceof Error, `${label}: 抛的不是 Error 而是 ${err}`);
  assert.match(err.message, re, `${label}: 报错文案不匹配 -> ${err.message}`);
  return true;
}, label);

test('terrain：平地分层与格数精确（高度图路径）', () => {
  const b = new VoxelBuilder();
  const n = b.terrain(0, 0, 10, 10, 5, { amplitude: 0, depth: 4 });
  assert.equal(n, 500); // 10×10 列 × 5 层（y=1..5）
  assert.equal(b.get(5, 5, 5), 'grass_block', '顶层 > grass');
  assert.equal(b.get(5, 4, 5), 'dirt', '第二层 > dirt');
  assert.equal(b.get(5, 2, 5), 'dirt', '中层次仍是 dirt');
  assert.equal(b.get(5, 1, 5), 'stone', '底层 > stone');
  assert.equal(b.heightAt(5, 5), 5, 'heightAt 量到的地表高度');
});

test('terrain：起伏在幅度内，且重跑逐格一致（确定性）', () => {
  const run = () => {
    const b = new VoxelBuilder();
    b.terrain(0, 0, 24, 24, 5, { amplitude: 3, scale: 10, seed: 7 });
    return b;
  };
  const a = run();
  const b = run();
  assert.equal(JSON.stringify(a.voxels), JSON.stringify(b.voxels), '同脚本重跑逐格一致');
  for (let x = 0; x < 24; x++) {
    for (let z = 0; z < 24; z++) {
      const h = a.heightAt(x, z);
      assert.ok(h >= 2 && h <= 8, `地表 ${h} 超出 [topY−amp, topY+amp]`);
    }
  }
});

test('terrain：陡坡顶层换石（steepThreshold 生效）', () => {
  const flat = new VoxelBuilder();
  flat.terrain(0, 0, 12, 12, 4, { amplitude: 2, scale: 6, seed: 3, steepThreshold: 99 });
  const steep = new VoxelBuilder();
  steep.terrain(0, 0, 12, 12, 4, { amplitude: 2, scale: 6, seed: 3, steepThreshold: 1 });
  const countTop = (b, want) => {
    let c = 0;
    for (let x = 0; x < 12; x++) for (let z = 0; z < 12; z++) if (b.get(x, b.heightAt(x, z), z) === want) c++;
    return c;
  };
  assert.equal(countTop(flat, 'grass_block'), 144, 'threshold 99 → 顶层全草');
  assert.ok(countTop(steep, 'stone') > 0, 'threshold 1 → 有陡坡换成石');
});

test('terrain：water.level 以下灌水，且不覆盖地表', () => {
  const b = new VoxelBuilder();
  b.terrain(0, 0, 8, 8, 3, { amplitude: 0, depth: 2, water: { level: 5 } });
  assert.equal(b.get(4, 3, 4), 'grass_block', '地表原样');
  assert.equal(b.get(4, 4, 4), 'water');
  assert.equal(b.get(4, 5, 4), 'water');
});

test('terrain：overhang>0 出现悬垂（固体正下方是空气）', () => {
  const b = new VoxelBuilder();
  b.terrain(0, 0, 32, 32, 6, { amplitude: 3, scale: 8, seed: 5, overhang: 4 });
  let found = false;
  for (let x = 1; x < 31 && !found; x++) {
    for (let z = 1; z < 31 && !found; z++) {
      for (let y = 2; y <= 12; y++) {
        if (b.get(x, y, z) !== null && b.get(x, y - 1, z) === null) { found = true; break; }
      }
    }
  }
  assert.ok(found, '应存在悬垂结构（3D 密度路径生效）');
});

test('terrain：caves 挖洞（格数变少，地表仍在）', () => {
  const plain = new VoxelBuilder();
  const np = plain.terrain(0, 0, 24, 24, 6, { amplitude: 2, scale: 10, seed: 9, depth: 10 });
  const holed = new VoxelBuilder();
  const nh = holed.terrain(0, 0, 24, 24, 6, { amplitude: 2, scale: 10, seed: 9, depth: 10, caves: 1 });
  assert.ok(nh < np, `caves 应减少格数：${nh} < ${np}`);
  assert.ok(plain.heightAt(12, 12) === holed.heightAt(12, 12), '地表高度不受挖洞影响');
});

test('terrain：非法参数硬报错', () => {
  const b = new VoxelBuilder();
  mustThrow(() => b.terrain(0, 0, 4, 4, 3, { scale: 0 }), /scale 必须/, 'scale=0');
  mustThrow(() => b.terrain(0, 0, 4, 4, 3, { amplitude: 99 }), /amplitude/, 'amplitude=99');
  mustThrow(() => b.terrain(0, 0, 4, 4, 3, { overhang: 99 }), /overhang/, 'overhang=99');
  mustThrow(() => b.terrain(0, 0, 600, 600, 3), /262144/, '区域超上限');
});

test('terrain：与建筑配合——后写建筑按优先级覆盖地形', () => {
  const b = new VoxelBuilder();
  b.beginGroup('terrain', { priority: 10 });
  b.terrain(0, 0, 8, 8, 4, { amplitude: 0, depth: 4 });
  b.endGroup();
  b.beginGroup('house', { priority: 50 });
  b.fill(2, 4, 2, 6, 6, 6, 'oak_planks');
  b.endGroup();
  assert.equal(b.get(3, 4, 3), 'oak_planks', '建筑盖在地表上');
  assert.equal(b.get(0, 4, 0), 'grass_block', '没盖到的地表保持原样');
});

test('terrain：沙箱里可调用且确定性（runJsScript 集成）', () => {
  const src = "builder.terrain(0, 0, 10, 10, 3, { amplitude: 1, seed: 2 });";
  const g1 = runJsScript(src, { dataVersion: 3839 });
  const g2 = runJsScript(src, { dataVersion: 3839 });
  assert.deepEqual([...g1.data], [...g2.data]);
  assert.ok(g1.stats.blocks > 0);
});

/* ---------------- M3：生物群系 / 装饰器 / 洞穴风格 / 整平 ---------------- */

test('terrain：biomes 切换表层（desert=sand / snow=snow_block / plains=grass）', () => {
  const b = new VoxelBuilder();
  b.terrain(0, 0, 64, 64, 4, { amplitude: 0, seed: 5, biomes: ['plains', 'desert', 'snow'], biomeScale: 20 });
  const tops = new Set();
  for (let x = 0; x < 64; x++) for (let z = 0; z < 64; z++) tops.add(b.get(x, b.heightAt(x, z), z));
  assert.ok(tops.has('grass_block'), '应有 plains 表层');
  assert.ok(tops.has('sand'), '应有 desert 表层');
  assert.ok(tops.has('snow_block'), '应有 snow 表层');
});

test('terrain：decorate 树/草/矿 + reserve 区不长树', () => {
  const b = new VoxelBuilder();
  b.terrain(0, 0, 40, 40, 5, {
    amplitude: 0, depth: 14, seed: 7,
    decorate: [
      { kind: 'trees', density: 0.03, trunk: 'oak_log', leaves: 'oak_leaves', height: 4 },
      { kind: 'grass', density: 0.2, block: 'short_grass' },
      { kind: 'ores', coal: 0.05, iron: 0.02 },
    ],
  });
  let logs = 0, grass = 0, coal = 0;
  for (const v of b.voxels) {
    if (v.type === 'oak_log') logs++;
    if (v.type === 'short_grass') grass++;
    if (v.type === 'coal_ore') coal++;
  }
  assert.ok(logs > 0, '应有树');
  assert.ok(grass > 0, '应有草');
  assert.ok(coal > 0, '深层应有煤');

  const c = new VoxelBuilder();
  c.terrain(0, 0, 40, 40, 5, {
    amplitude: 0, seed: 7,
    decorate: [
      { kind: 'trees', density: 0.5, height: 3 },
      { kind: 'reserve', areas: [[0, 0, 40, 40]] },
    ],
  });
  assert.equal(c.voxels.filter((v) => v.type === 'oak_log').length, 0, 'reserve 区不该长树');
});

test('terrain：caveStyle spaghetti 与 cheese 形态不同', () => {
  const mk = (caveStyle) => {
    const b = new VoxelBuilder();
    b.terrain(0, 0, 40, 40, 6, { amplitude: 2, scale: 12, seed: 11, depth: 10, caves: 0.9, caveStyle });
    return b;
  };
  const cheese = mk('cheese'), spag = mk('spaghetti');
  assert.ok(cheese.voxels.length > 0 && spag.voxels.length > 0);
  assert.notEqual(cheese.voxels.length, spag.voxels.length, '两种风格挖出的格数应不同');
  // 形态差异：spaghetti 是细隧道（空气格水平邻居少），cheese 是洞厅（邻居多）
  const avgAirNeighbors = (b) => {
    const key = new Set(b.voxels.map((v) => v.position.join(',')));
    const solid = (x, y, z) => key.has([x, y, z].join(','));
    let air = 0, sum = 0;
    for (let y = 1; y < 10; y++) for (let z = 20; z < 40; z++) for (let x = 20; x < 40; x++) {
      if (solid(x, y, z)) continue;
      air++;
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) if (!solid(x + dx, y, z + dz)) sum++;
    }
    return air ? sum / air : 0;
  };
  assert.ok(avgAirNeighbors(spag) < avgAirNeighbors(cheese), 'spaghetti 的隧道应比 cheese 洞厅更细');
});

test('flattenArea：低洼填、高处削，高度精确到格', () => {
  const b = new VoxelBuilder();
  b.terrain(0, 0, 16, 16, 4, { amplitude: 2, scale: 8, seed: 3 });
  // 先抬后削：目标 7 高于地形最高点（4+2=6）→ 全区填；再削到 3
  const up = b.flattenArea(4, 4, 8, 8, 7, 'stone_bricks');
  assert.equal(up.targetY, 7);
  assert.ok(up.filled > 0);
  assert.equal(up.cleared, 0);
  for (let x = 4; x < 12; x++) for (let z = 4; z < 12; z++) {
    assert.equal(b.heightAt(x, z), 7, `(${x},${z}) 应抬到 7`);
    assert.equal(b.get(x, 7, z), 'stone_bricks', `(${x},${z}) 顶面应为石砖`);
  }
  const down = b.flattenArea(4, 4, 8, 8, 3, 'stone_bricks');
  assert.ok(down.cleared > 0);
  for (let x = 4; x < 12; x++) for (let z = 4; z < 12; z++) {
    assert.equal(b.heightAt(x, z), 3, `(${x},${z}) 应削到 3`);
    assert.ok(['air', null].includes(b.get(x, 4, z)), `(${x},${z}) 上方应清空，实际 ${b.get(x, 4, z)}`);
  }
  // 缺省目标 = 区域内最高点
  const auto = b.flattenArea(0, 0, 4, 4, undefined, 'stone_bricks');
  assert.ok(Number.isFinite(auto.targetY));
});

test('legalOverhang：自检区分合法悬垂与真悬空（3 合法 + 2 真悬空）', async () => {
  const { runJsScript } = await import('../src/jsrun.mjs');
  const { selfcheck } = await import('../src/selfcheck.mjs');
  const src = `
    builder.terrain(0, 0, 24, 24, 5, { amplitude: 3, scale: 9, seed: 2, overhang: 4, legalOverhang: true });
    builder.set(40, 6, 40, 'gold_block');   // 真悬空 1
    builder.set(42, 6, 40, 'gold_block');   // 真悬空 2
  `;
  const grid = runJsScript(src, { dataVersion: 3839 });
  assert.ok((grid.stats.legalOverhangs ?? []).length > 0, 'terrain 应标记合法悬垂');
  const r = selfcheck(grid, { dataVersion: 3839, writeFiles: false, views: [] });
  assert.ok(r.floating.legalUnsupported.count > 0, '应有合法悬垂被识别');
  assert.equal(r.floating.detached.count, 2, '两格真悬空必须被报出来');
  assert.ok(r.ok === false, '真悬空应让自检失败');
});

for (const f of failures) {
  console.error(`FAILED ${f.name}\n  ${f.err.message}`);
}
console.log(failures.length === 0 ? `OK terrain（${passed} 个用例）` : `terrain：${failures.length} 个用例失败`);
process.exit(failures.length === 0 ? 0 : 1);

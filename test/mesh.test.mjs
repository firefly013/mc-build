#!/usr/bin/env node
/** OBJ 导入自测（M5，实验性）：surface / solid / 上限 / 确定性。 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { VoxelBuilder } from '../src/voxelbuilder.mjs';
import { runJsScript } from '../src/jsrun.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = join(HERE, '..', 'tmp', 'mesh-test');
mkdirSync(TMP, { recursive: true });
const OBJ = join(TMP, 'cube.obj');
// 2×2×2 立方体（单位网格），面用四边形（解析器扇形三角化）
writeFileSync(OBJ, `v 0 0 0
v 2 0 0
v 2 0 2
v 0 0 2
v 0 2 0
v 2 2 0
v 2 2 2
v 0 2 2
f 1 2 3 4
f 5 8 7 6
f 1 5 6 2
f 2 6 7 3
f 3 7 8 4
f 4 8 5 1
`);

let passed = 0;
const failures = [];
function test(name, fn) { try { fn(); passed++; } catch (e) { failures.push({ name, err: e }); } }

test('importMesh surface：出壳、内部空', () => {
  const grid = runJsScript("builder.importMesh('./cube.obj', 0, 0, 0, { mode: 'surface' });", { dataVersion: 3839, importBase: TMP });
  assert.ok(grid.stats.blocks > 0);
  const g = grid;
  const at = (wx, wy, wz) => {
    const x = wx - g.origin.x, y = wy - g.origin.y, z = wz - g.origin.z;
    if (x < 0 || y < 0 || z < 0 || x >= g.size.x || y >= g.size.y || z >= g.size.z) return 'minecraft:air';
    return g.palette[g.data[x + z * g.size.x + y * g.size.x * g.size.z]];
  };
  assert.notEqual(at(0, 1, 0), 'minecraft:air', '壳上应有方块');
  assert.equal(at(1, 1, 1), 'minecraft:air', 'surface 模式内部应空');
});

test('importMesh solid：内部填充', () => {
  const grid = runJsScript("builder.importMesh('./cube.obj', 0, 0, 0, { mode: 'solid' });", { dataVersion: 3839, importBase: TMP });
  const g = grid;
  const at = (wx, wy, wz) => {
    const x = wx - g.origin.x, y = wy - g.origin.y, z = wz - g.origin.z;
    if (x < 0 || y < 0 || z < 0 || x >= g.size.x || y >= g.size.y || z >= g.size.z) return 'minecraft:air';
    return g.palette[g.data[x + z * g.size.x + y * g.size.x * g.size.z]];
  };
  assert.notEqual(at(1, 1, 1), 'minecraft:air', 'solid 模式内部应填实');
});

test('importMesh：确定性 / 上限 / 扩展名硬报错', () => {
  const src = "builder.importMesh('./cube.obj', 0, 0, 0, { mode: 'surface', scale: 1.5 });";
  const a = runJsScript(src, { dataVersion: 3839, importBase: TMP });
  const b = runJsScript(src, { dataVersion: 3839, importBase: TMP });
  assert.deepEqual([...a.data], [...b.data]);
  // 面数上限
  const vb = new VoxelBuilder();
  vb._meshLoader = () => ({ vertices: [[0, 0, 0]], triangles: Array.from({ length: 100001 }, () => [0, 0, 0]) });
  assert.throws(() => vb.importMesh('./x.obj', 0, 0, 0), /10 万上限/);
  // 扩展名
  assert.throws(
    () => runJsScript("builder.importMesh('./cube.txt', 0, 0, 0);", { dataVersion: 3839, importBase: TMP }),
    /只支持 \.obj/,
  );
  // 无装载器
  assert.throws(() => new VoxelBuilder().importMesh('./x.obj', 0, 0, 0), /需要宿主注入/);
});

for (const f of failures) console.error(`FAILED ${f.name}\n  ${f.err.message}`);
console.log(failures.length === 0 ? `OK mesh（${passed} 个用例）` : `mesh：${failures.length} 个用例失败`);
process.exit(failures.length === 0 ? 0 : 1);

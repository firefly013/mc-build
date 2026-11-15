#!/usr/bin/env node
/**
 * Sponge **v2** 输出自测（`node test/schem-v2.test.mjs` → 必须打印 `OK schem-v2`）。
 *
 * 背景：Baritone 的 Sponge 读取器只认 Version 1/2，不认 v3；WorldEdit 7.3.3 对 v1/v2 的
 * 格式探测还要求根 NBT tag 的名字叫 "Schematic"（老实现的怪癖）。本文件盯死这三件事：
 *   1. 字节级结构：根名 = "Schematic"；Version=2(INT)；PaletteMax(INT)=palette 长度；
 *      根下**没有**嵌套 Schematic/Blocks；BlockData 在根上（独立 NBT 解码器扫描，不复用 src）
 *   2. v2 / v3 同源等价：同一 grid 写两种格式 → readSchem 逐格状态串一致
 *   3. 方块实体：setSign 的文字随 v2 往返（虽然 Baritone 不读它，WE 读）
 *   4. 确定性：两次写入逐字节一致
 */

import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { writeSchem, writeSchemV2, readSchem, decodeNbtTyped } from '../src/schem.mjs';
import { createGrid, set } from '../src/ir.mjs';
import { runJsScript } from '../src/jsrun.mjs';

const DV = 3839;

let passed = 0;
const failures = [];
function test(name, fn) { try { fn(); passed++; } catch (e) { failures.push({ name, err: e }); } }

/* ---- 1. 字节级结构（独立 typed NBT 解码器扫描） ---- */

test('v2 结构：根名 Schematic / Version=2 / PaletteMax / 无嵌套 Schematic', () => {
  const g = createGrid({ x: 3, y: 2, z: 2 });
  set(g, 0, 0, 0, 'minecraft:stone_bricks');
  set(g, 1, 1, 1, 'minecraft:oak_stairs[facing=south,half=top]');
  const buf = writeSchemV2(g, { dataVersion: DV });

  const root = decodeNbtTyped(zlib.gunzipSync(buf));
  assert.equal(root.name, 'Schematic', `根 tag 名必须是 "Schematic"（WE 7.3.3 的探测怪癖），实际 "${root.name}"`);
  const v = root.value.v;
  assert.equal(v.Version.t, 3, 'Version 应是 INT');
  assert.equal(v.Version.v, 2);
  assert.equal(v.Width.t, 2, 'Width 应是 SHORT');
  assert.equal(v.Height.v, 2);
  assert.equal(v.Length.v, 2);
  assert.equal(v.PaletteMax.t, 3);
  assert.equal(v.PaletteMax.v, Object.keys(v.Palette.v).length, 'PaletteMax 应等于 palette 长度');
  assert.ok(v.BlockData && v.BlockData.t === 7, '根上应有 BlockData (BYTE_ARRAY)');
  assert.equal(v.Schematic, undefined, 'v2 根下不应有嵌套 Schematic');
  assert.equal(v.Blocks, undefined, 'v2 根下不应有 Blocks');
  assert.ok(v.BlockEntities, 'v2 根上应有 BlockEntities 列表');
});

/* ---- 2. v2 / v3 同源等价 ---- */

test('v2 与 v3 同一 grid：readSchem 逐格状态串一致', () => {
  const g = createGrid({ x: 4, y: 3, z: 2 });
  set(g, 0, 0, 0, 'minecraft:stone_bricks');
  set(g, 1, 0, 0, 'minecraft:oak_stairs[facing=south,half=top]');
  set(g, 3, 2, 1, 'minecraft:red_wall_banner[facing=south]');
  const v3buf = writeSchem(g, { dataVersion: DV });
  const v2buf = writeSchemV2(g, { dataVersion: DV });
  const a = readSchem(v3buf, {});
  const b = readSchem(v2buf, {});
  assert.deepEqual([...b.data], [...a.data], '方块索引数组应一致');
  const sa = a.palette.map((s) => s);
  const sb = b.palette.map((s) => s);
  assert.deepEqual(sb, sa, 'palette 状态串集合应一致');
  assert.equal(b.formatVersion, 2);
});

/* ---- 3. 方块实体：setSign 文字随 v2 往返 ---- */

test('v2 往返：告示牌文字保留（Baritone 不读它，但 WE 读）', () => {
  const grid = runJsScript(
    "builder.fill(0,0,0,2,0,2,'stone_bricks');\n" +
    "builder.setSign(1,1,2,['城南胡同'], { block: 'oak_wall_sign?facing=south' });\n",
    { dataVersion: DV },
  );
  const v2buf = writeSchemV2(grid, { dataVersion: DV });
  const back = readSchem(v2buf, {});
  const bes = back.blockEntities ?? [];
  assert.equal(bes.length, 1);
  assert.deepEqual(bes[0].front_text.slice(0, 1), ['城南胡同']);
});

/* ---- 4. 确定性 ---- */

test('v2 确定性：同一 grid 两次写入逐字节一致', () => {
  const g = createGrid({ x: 3, y: 1, z: 3 });
  set(g, 1, 0, 1, 'minecraft:gold_block');
  set(g, 2, 0, 2, 'minecraft:oak_stairs[facing=east]');
  const a = writeSchemV2(g, { dataVersion: DV });
  const b = writeSchemV2(g, { dataVersion: DV });
  assert.deepEqual([...b], [...a]);
});

/* ---- 收尾 ---- */

for (const f of failures) console.error(`FAILED ${f.name}\n  ${f.err.message}`);
console.log(failures.length === 0 ? `OK schem-v2（${passed} 个用例）` : `schem-v2：${failures.length} 个用例失败`);
process.exit(failures.length === 0 ? 0 : 1);

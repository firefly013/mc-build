#!/usr/bin/env node
/** 告示牌文字（D28）：方块实体 .schem 往返、pasteSchem 搬运与旋转。 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runJsScript } from '../src/jsrun.mjs';
import { readSchem, writeSchem } from '../src/schem.mjs';
import { VoxelBuilder } from '../src/voxelbuilder.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, 'fixtures');
const DV = 3839;
mkdirSync(FIX, { recursive: true });

let passed = 0;
const failures = [];
function test(name, fn) { try { fn(); passed++; } catch (e) { failures.push({ name, err: e }); } }

test('setSign：文字写进 .schem 的 BlockEntities 并能读回（4 行，不足补空）', () => {
  const g = runJsScript(
    "builder.fill(0,0,0,4,0,4,'stone_bricks');\n" +
    "builder.setSign(2,1,2,['城南','胡同','','mc-build']);\n" +
    "builder.setSign(3,1,2,['只有一行']);\n",
    { dataVersion: DV },
  );
  assert.equal(g.stats.blockEntities, 2, 'stats 里应有 2 个方块实体');
  const back = readSchem(writeSchem(g, { dataVersion: DV }), {});
  const bes = back.blockEntities ?? [];
  assert.equal(bes.length, 2);
  const one = bes.find((b) => b.x === 2 && b.y === 1 && b.z === 2);
  assert.deepEqual(one.front_text, ['城南', '胡同', '', 'mc-build']);
  const two = bes.find((b) => b.x === 3);
  assert.deepEqual(two.front_text, ['只有一行', '', '', '']);
  assert.equal(two.waxed, false);
});

test('setSign：5 行 / 被高优先级占用都硬报错（落空必须出声）', () => {
  assert.throws(
    () => runJsScript("builder.setSign(0,0,0,['1','2','3','4','5']);", { dataVersion: DV }),
    /1~4 行/,
  );
  assert.throws(
    () => runJsScript(
      "builder.beginGroup('keep',{priority:95});builder.set(0,0,0,'diamond_block');builder.endGroup();\n" +
      "builder.setSign(0,0,0,['x']);",
      { dataVersion: DV },
    ),
    /被更高优先级方块占着/,
  );
});

test('pasteSchem：把告示牌文字一起搬走（旋转时 rotation 属性跟着转）', () => {
  // 造一个带牌子（rotation=0）的资产
  const base = runJsScript(
    "builder.set(0,0,0,'oak_sign?rotation=0');\n" +
    "builder.setSign(0,0,0,['城南'], { block: 'oak_sign?rotation=0' });\n",
    { dataVersion: DV },
  );
  const asset = join(FIX, 'signpost.schem');
  writeFileSync(asset, writeSchem(base, { dataVersion: DV }));

  const moved = runJsScript(
    "builder.pasteSchem('./signpost.schem', 10, 0, 10);\n" +
    "if (builder.get(10, 0, 10) !== 'oak_sign?rotation=0') throw new Error('牌子没贴到');\n",
    { dataVersion: DV, importBase: FIX },
  );
  const back = readSchem(writeSchem(moved, { dataVersion: DV }), {});
  const ox = back.origin?.x ?? 0, oz = back.origin?.z ?? 0;
  const be = (back.blockEntities ?? []).find((b) => b.x + ox === 10 && b.z + oz === 10);
  assert.ok(be, '文字应随图章一起搬走');
  assert.deepEqual(be.front_text.slice(0, 1), ['城南']);

  const rotated = runJsScript(
    "builder.pasteSchem('./signpost.schem', 5, 0, 5, { rotateY: 90 });\n" +
    "if (builder.get(5, 0, 5) !== 'oak_sign?rotation=4') throw new Error('rotation 应 +4：' + builder.get(5, 0, 5));\n",
    { dataVersion: DV, importBase: FIX },
  );
  const rback = readSchem(writeSchem(rotated, { dataVersion: DV }), {});
  const rbe = (rback.blockEntities ?? [])[0];
  assert.deepEqual(rbe.front_text.slice(0, 1), ['城南'], '旋转后文字仍在');
});

test('setNbt：任意方块实体 NBT 完整往返（嵌套 list / byte 类型不退化）', () => {
  const g = runJsScript(
    "builder.set(0,0,0,'chest');\n" +
    "builder.setNbt(0,0,0,{ Lock: 'mc-build', Items: [{ Slot: {__byte: 0}, id: 'minecraft:coal', Count: {__byte: 5} }] });\n",
    { dataVersion: DV },
  );
  const back = readSchem(writeSchem(g, { dataVersion: DV }), {});
  const chest = (back.blockEntities ?? []).find((b) => b.id === 'minecraft:chest');
  assert.ok(chest, 'chest 的方块实体应保留');
  assert.equal(chest.nbt.Lock.v, 'mc-build');
  assert.equal(chest.nbt.Items.t, 9, 'Items 应是 LIST');
  assert.equal(chest.nbt.Items.elem, 10, '列表元素应是 COMPOUND');
  assert.equal(chest.nbt.Items.v[0].v.Slot.t, 1, 'Slot 应保持 BYTE（不能退化成 INT）');
  assert.equal(chest.nbt.Items.v[0].v.Slot.v, 0);
  assert.equal(chest.nbt.Items.v[0].v.Count.v, 5);
});

test('pasteSchem：任意 NBT 随图章迁移（不被丢/不被改写）', () => {
  const base = runJsScript(
    "builder.set(0,0,0,'barrel');\n" +
    "builder.setNbt(0,0,0,{ Lock: 'secret', Items: [{ Slot: {__byte:3}, id: 'minecraft:apple', Count: {__byte:2} }] });\n",
    { dataVersion: DV },
  );
  const asset = join(FIX, 'barrel.schem');
  writeFileSync(asset, writeSchem(base, { dataVersion: DV }));
  const moved = runJsScript(
    "builder.pasteSchem('./barrel.schem', 7, 2, 7);",
    { dataVersion: DV, importBase: FIX },
  );
  const back = readSchem(writeSchem(moved, { dataVersion: DV }), {});
  const be = (back.blockEntities ?? []).find((b) => b.id === 'minecraft:barrel');
  assert.ok(be, '木桶的 NBT 应随图章迁移');
  assert.equal(be.nbt.Lock.v, 'secret');
  assert.equal(be.nbt.Items.v[0].v.Slot.t, 1, 'byte 类型仍保留');
});

test('setNbt：空格子 / 非法参数硬报错', () => {
  assert.throws(() => runJsScript("builder.setNbt(0,0,0,{ Lock: 'x' });", { dataVersion: DV }), /还没有方块/);
  assert.throws(() => runJsScript("builder.set(0,0,0,'chest');builder.setNbt(0,0,0,[1,2]);", { dataVersion: DV }), /必须是一个对象/);
});

test('placeComponent：构件里的告示牌文字跟着实例走（含 rotateY）', () => {
  const g = runJsScript(
    "builder.defineComponent('gate', (b) => {\n" +
    "  b.fill(0, 0, 0, 4, 3, 1, 'stone_bricks');\n" +
    "  b.setSign(2, 1, 0, ['城南胡同'], { block: 'oak_wall_sign?facing=north' });\n" +
    "});\n" +
    "builder.placeComponent('gate', 10, 0, 10);\n" +
    "builder.placeComponent('gate', 30, 0, 10, {}, { rotateY: 90 });\n",
    { dataVersion: DV },
  );
  assert.equal(g.stats.blockEntities, 2, '两个实例各带一个告示牌实体');
  const back = readSchem(writeSchem(g, { dataVersion: DV }), {});
  const ox = back.origin?.x ?? 0, oz = back.origin?.z ?? 0;
  const texts = (back.blockEntities ?? []).map((b) => b.front_text[0]).sort();
  assert.deepEqual(texts, ['城南胡同', '城南胡同']);
  // rotateY=90：局部 (2,1,0) → (0,1,2)，世界 (30,1,12)
  const moved = (back.blockEntities ?? []).find((b) => b.x + ox === 30 && b.z + oz === 12);
  assert.ok(moved, `旋转后的牌子应在 (30,1,12)，实际 ${JSON.stringify((back.blockEntities ?? []).map((b) => [b.x + ox, b.z + oz]))}`);
});

for (const f of failures) console.error(`FAILED ${f.name}\n  ${f.err.message}`);
console.log(failures.length === 0 ? `OK signs（${passed} 个用例）` : `signs：${failures.length} 个用例失败`);
process.exit(failures.length === 0 ? 0 : 1);

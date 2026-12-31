#!/usr/bin/env node
/**
 * 跨文件复用自测（D20）：use() 导代码 + pasteSchem 导数据。
 *
 *   node test/imports.test.mjs   # 必须打印 OK imports
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runJsScript } from '../src/jsrun.mjs';
import { writeSchem } from '../src/schem.mjs';
import { createGrid, set as gridSet } from '../src/ir.mjs';
import { VoxelBuilder } from '../src/voxelbuilder.mjs';

const FIX = mkdtempSync(join(tmpdir(), 'mc-build-imports-'));
const OUTSIDE = mkdtempSync(join(tmpdir(), 'mc-build-imports-outside-'));
process.on('exit', () => {
  rmSync(FIX, { recursive: true, force: true });
  rmSync(OUTSIDE, { recursive: true, force: true });
});
const DV = 3839;

/* ---- 夹具（每次在临时目录生成，不写仓库） ---- */
writeFileSync(join(FIX, 'palette.js'), "return { HOT: 'red_concrete', COLD: 'blue_concrete' };\n");
writeFileSync(
  join(FIX, 'comps.js'),
  "builder.defineComponent('b2', (b) => b.fill(0, 0, 0, 1, 0, 1, 'gold_block'));\n",
);
writeFileSync(
  join(FIX, 'helper.ts'),
  'interface P { h: number }\nconst bump = (p: P): number => p.h + 1;\nreturn { bump };\n',
);
writeFileSync(join(FIX, 'counter.js'), "globalThis.__imp = (globalThis.__imp ?? 0) + 1;\nreturn { n: globalThis.__imp };\n");
writeFileSync(join(FIX, 'cyc-a.js'), "use('./cyc-b.js');\n");
writeFileSync(join(FIX, 'cyc-b.js'), "use('./cyc-a.js');\n");
writeFileSync(join(FIX, 'boom.js'), "builder.set(0, 0, 0);\n"); // 缺 type → 执行失败

// .schem 夹具：3×3×1 石砖墙，中间一格 air，右上两格金块点缀
const g = createGrid({ x: 3, y: 3, z: 1 });
for (let y = 0; y < 3; y++) {
  for (let x = 0; x < 3; x++) {
    if (x === 1 && y === 1) continue; // 窗洞（air）
    gridSet(g, x, y, 0, y === 2 ? 'minecraft:gold_block' : 'minecraft:stone_bricks');
  }
}
const SCHEM = join(FIX, 'gatehouse.schem');
writeFileSync(SCHEM, writeSchem(g, { dataVersion: DV }));

// 旋转测试夹具：单格楼梯（facing/half 都有）+ 4×1 非正方形墙段（验证占位宽深互换）
const gs = createGrid({ x: 1, y: 1, z: 1 });
gridSet(gs, 0, 0, 0, 'minecraft:oak_stairs[facing=north,half=top]');
writeFileSync(join(FIX, 'stairs.schem'), writeSchem(gs, { dataVersion: DV }));
const gw = createGrid({ x: 4, y: 1, z: 1 });
for (let x = 0; x < 4; x++) gridSet(gw, x, 0, 0, 'minecraft:stone_bricks');
writeFileSync(join(FIX, 'wallseg.schem'), writeSchem(gw, { dataVersion: DV }));

/* ---- 极简框架 ---- */
let passed = 0;
const failures = [];
const mustThrow = (fn, re, label) => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof Error, `${label}: 抛的不是 Error 而是 ${err}`);
    assert.match(err.message, re, `${label}: 报错文案不匹配 -> ${err.message}`);
    return true;
  }, label);
};
function test(name, fn) {
  try { fn(); passed++; } catch (err) { failures.push({ name, err }); }
}

/* ---- use() ---- */

test('use()：js 返回值 + 构件注册，同一个 builder', () => {
  const grid = runJsScript(
    "const p = use('./palette.js');\n" +
    "builder.set(0, 0, 0, p.HOT);\n" +
    "use('./comps.js');\n" +
    "builder.placeComponent('b2', 5, 0, 5);\n",
    { dataVersion: DV, importBase: FIX, source: 'main.js' },
  );
  assert.ok(grid.palette.includes('minecraft:red_concrete'), 'use() 返回值可用');
  assert.ok(grid.palette.includes('minecraft:gold_block'), '导入文件注册的构件可用');
  assert.deepEqual(grid.stats.imports, ['palette.js', 'comps.js'], 'stats.imports 记录导入清单');
});

test('use()：.ts 文件（Node 内置类型剥离）', () => {
  const grid = runJsScript(
    "const { bump } = use('./helper.ts');\n" +
    "builder.fill(0, 0, 0, 2, bump({ h: 0 }), 2, 'stone_bricks');\n", // h=1 → y 单层
    { dataVersion: DV, importBase: FIX },
  );
  assert.equal(grid.stats.blocks, 4);
});

test('use()：同一文件只执行一次（模块缓存）', () => {
  runJsScript(
    "const a = use('./counter.js');\nconst b = use('./counter.js');\n" +
    "if (a.n !== 1 || b.n !== 1) throw new Error('cache broken: ' + a.n + '/' + b.n);\n" +
    "builder.set(0, 0, 0, 'stone');\n",
    { dataVersion: DV, importBase: FIX },
  );
});

test('use()：循环 / 越界 / 绝对路径 / 缺文件 / 执行失败，全部硬报错', () => {
  mustThrow(() => runJsScript("use('./cyc-a.js');", { dataVersion: DV, importBase: FIX }), /循环导入/, 'cycle');
  mustThrow(() => runJsScript("use('../outside.js');", { dataVersion: DV, importBase: FIX }), /越出/, 'jail');
  mustThrow(() => runJsScript("use('C:/x.js');", { dataVersion: DV, importBase: FIX }), /相对路径/, 'abs');
  mustThrow(() => runJsScript("use('./nope.js');", { dataVersion: DV, importBase: FIX }), /找不到文件/, 'missing');
  mustThrow(
    () => runJsScript("use('./boom.js');", { dataVersion: DV, importBase: FIX }),
    /导入的文件执行失败.*boom\.js 第 1 行.*type 不合法/s,
    'boom（顺带验证报错带文件名与原文行号）',
  );
});

test('use()：不传 importBase 给明确指引，而不是 ReferenceError', () => {
  mustThrow(() => runJsScript("use('./x.js');", { dataVersion: DV }), /importBase|没有启用跨文件导入/, 'no base');
});

/* ---- 路径牢笼：根内符号链接按真实路径判定 ---- */

const evilDir = join(FIX, 'evil-link');
writeFileSync(join(OUTSIDE, 'evil.js'), "return { block: 'bedrock' };\n");
const evilGrid = createGrid({ x: 1, y: 1, z: 1 });
gridSet(evilGrid, 0, 0, 0, 'minecraft:bedrock');
writeFileSync(join(OUTSIDE, 'evil.schem'), writeSchem(evilGrid, { dataVersion: DV }));
writeFileSync(join(OUTSIDE, 'evil.png'), 'not a png');
writeFileSync(join(OUTSIDE, 'evil.obj'), 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
symlinkSync(OUTSIDE, evilDir, 'dir');

test('符号链接越界：use / pasteSchem / drawImage / importMesh 经指向根外的符号链接一律拒绝', () => {
  for (const [label, code, what] of [
    ['use', "use('./evil-link/evil.js');", 'use'],
    ['pasteSchem', "builder.pasteSchem('./evil-link/evil.schem', 0, 0, 0);", 'pasteSchem'],
    ['drawImage', "builder.drawImage('./evil-link/evil.png', 0, 0);", 'drawImage'],
    ['importMesh', "builder.importMesh('./evil-link/evil.obj', 0, 0);", 'importMesh'],
  ]) {
    assert.throws(
      () => runJsScript(code, { dataVersion: DV, importBase: FIX }),
      (err) => {
        assert.ok(err instanceof Error, `${label}: 抛的不是 Error 而是 ${err}`);
        assert.match(err.message, new RegExp(`\\[${what}\\] 只能引用牢笼内的文件`), `${label}: ${err.message}`);
        assert.match(err.message, /越出牢笼根目录/, `${label}: ${err.message}`);
        assert.ok(!err.message.includes(OUTSIDE), `${label} 不应泄漏根外绝对路径：${err.message}`);
        return true;
      },
      label,
    );
  }
});

test('符号链接越界：经指向根外的符号链接引用不存在的文件也拒绝（最近祖先真实路径校验）', () => {
  for (const code of [
    "use('./evil-link/missing.js');",
    "builder.pasteSchem('./evil-link/missing.schem', 0, 0, 0);",
  ]) {
    mustThrow(
      () => runJsScript(code, { dataVersion: DV, importBase: FIX }),
      /越出牢笼根目录/,
      code,
    );
  }
});

const okLink = join(FIX, 'ok-link');
mkdirSync(join(FIX, 'real-lib'));
writeFileSync(join(FIX, 'real-lib', 'helper.js'), "return { block: 'gold_block' };\n");
symlinkSync(join(FIX, 'real-lib'), okLink, 'dir');
test('符号链接根内：指向牢笼内的符号链接仍允许引用', () => {
  const grid = runJsScript(
    "const helper = use('./ok-link/helper.js');\nbuilder.set(0, 0, 0, helper.block);\n",
    { dataVersion: DV, importBase: FIX },
  );
  assert.ok(grid.palette.includes('minecraft:gold_block'));
});

test('use()：确定性——同脚本重跑逐格一致', () => {
  const src = "const p = use('./palette.js');\nbuilder.fill(0, 0, 0, 2, 0, 2, p.COLD);\n";
  const a = runJsScript(src, { dataVersion: DV, importBase: FIX });
  const b = runJsScript(src, { dataVersion: DV, importBase: FIX });
  assert.deepEqual(a.palette, b.palette);
  assert.deepEqual([...a.data], [...b.data]);
});

/* ---- pasteSchem ---- */

test('pasteSchem：图章语义 + 状态转换 + air 跳过', () => {
  const grid = runJsScript(
    "const n = builder.pasteSchem('./gatehouse.schem', 2, 1, 3);\n" +
    "if (n !== 8) throw new Error('pasted ' + n);\n" +
    "if (builder.get(3, 1, 3) !== 'stone_bricks') throw new Error('w0: ' + builder.get(3, 1, 3));\n" +
    "if (builder.get(4, 3, 3) !== 'gold_block') throw new Error('w1: ' + builder.get(4, 3, 3));\n" +
    "if (builder.get(3, 2, 3) !== null) throw new Error('窗洞应跳过');\n",
    { dataVersion: DV, importBase: FIX, source: 'paste.js' },
  );
  assert.equal(grid.stats.blocks, 8);
});

test('pasteSchem：strict 默认硬报错（丢格定位到资产与坐标）；strict:false 才允许丢格并审计', () => {
  mustThrow(
    () => runJsScript(
      "builder.beginGroup('keep', { priority: 95 });\n" +
      "builder.set(0, 0, 0, 'diamond_block');\n" +
      "builder.endGroup();\n" +
      "builder.pasteSchem('./gatehouse.schem', 0, 0, 0);\n",
      { dataVersion: DV, importBase: FIX },
    ),
    /1\/8 格没贴进去.*\(0,0,0\)/s,
    'strict 丢格',
  );
  const grid = runJsScript(
    "builder.beginGroup('keep', { priority: 95 });\n" +
    "builder.set(0, 0, 0, 'diamond_block');\n" +
    "builder.endGroup();\n" +
    "const n = builder.pasteSchem('./gatehouse.schem', 0, 0, 0, { strict: false });\n" +
    "if (n !== 7) throw new Error('pasted ' + n);\n" +
    "if (builder.get(0, 0, 0) !== 'diamond_block') throw new Error('被高优先级保护的那格不该被盖');\n",
    { dataVersion: DV, importBase: FIX },
  );
  assert.deepEqual(
    { assets: grid.stats.paste.assets, attempts: grid.stats.paste.attempts, placed: grid.stats.paste.placed, blocked: grid.stats.paste.blocked },
    { assets: 1, attempts: 8, placed: 7, blocked: 1 },
    '贴图审计对账',
  );
  assert.equal(grid.stats.paste.blockedSamples.length, 1);
});

test('pasteSchem：anchor center/bottom 的锚点偏移', () => {
  runJsScript(
    "builder.pasteSchem('./gatehouse.schem', 10, 0, 10, { anchor: 'center' });\n" +
    "const bb = builder.bounds();\n" +
    "if (bb.minX !== 9 || bb.maxX !== 11) throw new Error('center x: ' + bb.minX + '..' + bb.maxX);\n" +
    "if (bb.minY !== -1 || bb.maxY !== 1) throw new Error('center y: ' + bb.minY + '..' + bb.maxY);\n" +
    "if (bb.minZ !== 10 || bb.maxZ !== 10) throw new Error('center z: ' + bb.minZ + '..' + bb.maxZ);\n",
    { dataVersion: DV, importBase: FIX },
  );
  runJsScript(
    "builder.pasteSchem('./gatehouse.schem', 10, 2, 10, { anchor: 'bottom' });\n" +
    "const bb = builder.bounds();\n" +
    "if (bb.minY !== 2) throw new Error('bottom y: ' + bb.minY);\n" +
    "if (bb.minX !== 9 || bb.minZ !== 10) throw new Error('bottom xz: ' + bb.minX + ',' + bb.minZ);\n",
    { dataVersion: DV, importBase: FIX },
  );
});

test('pasteSchem：批量坐标数组（20 个院落）', () => {
  const positions = [];
  for (let i = 0; i < 20; i++) positions.push([i * 5, 0, 0]);
  const grid = runJsScript(
    `const n = builder.pasteSchem('./gatehouse.schem', ${JSON.stringify(positions)});\n` +
    `if (n !== ${20 * 8}) throw new Error('pasted ' + n);\n`,
    { dataVersion: DV, importBase: FIX },
  );
  assert.equal(grid.stats.blocks, 160);
  assert.equal(grid.stats.paste.assets, 20);
  assert.equal(grid.stats.paste.blocked, 0);
});

test('旋转一致性：构件 rotateY 与 .schem 贴图 rotateY 逐格一致（双向）', () => {
  const COMP = `
    builder.defineComponent('kw', (b) => {
      b.fill(0, 0, 0, 3, 0, 2, 'stone_bricks');
      b.set(1, 1, 0, 'oak_stairs?facing=north,half=top');
      b.set(2, 0, 1, 'oak_log?axis=x');
    });
  `;
  const norm = (grid) => {
    const cells = [];
    for (let y = 0; y < grid.size.y; y++) {
      for (let z = 0; z < grid.size.z; z++) {
        for (let x = 0; x < grid.size.x; x++) {
          const st = grid.palette[grid.data[x + z * grid.size.x + y * grid.size.x * grid.size.z]];
          if (st === 'minecraft:air') continue;
          cells.push({ wx: grid.origin.x + x, wy: grid.origin.y + y, wz: grid.origin.z + z, st });
        }
      }
    }
    const minX = Math.min(...cells.map((c) => c.wx));
    const minY = Math.min(...cells.map((c) => c.wy));
    const minZ = Math.min(...cells.map((c) => c.wz));
    return cells.map((c) => `${c.wx - minX},${c.wy - minY},${c.wz - minZ}=${c.st}`).sort().join('|');
  };
  const base = runJsScript(`${COMP}\nbuilder.placeComponent('kw', 0, 0, 0);`, { dataVersion: DV });
  writeFileSync(join(FIX, 'kw0.schem'), writeSchem(base, { dataVersion: DV }));

  for (const rot of [0, 90, 180, 270]) {
    const viaComponent = runJsScript(`${COMP}\nbuilder.placeComponent('kw', 0, 0, 0, {}, { rotateY: ${rot} });`, { dataVersion: DV });
    const viaPaste = runJsScript(
      `builder.pasteSchem('./kw0.schem', 0, 0, 0, { rotateY: ${rot} });`,
      { dataVersion: DV, importBase: FIX },
    );
    assert.equal(norm(viaPaste), norm(viaComponent), `rotateY=${rot}：构件旋转与贴图旋转必须逐格一致`);
  }
});

test('pasteSchem：rotateY 旋转——facing/axis 跟 placeComponent 同一份逻辑，占位最小角不动', () => {
  runJsScript(
    "if (builder.get(0, 0, 0) !== null) throw new Error('起点应为空');\n" +
    "builder.pasteSchem('./stairs.schem', 0, 0, 0, { rotateY: 90 });\n" +
    "if (builder.get(0, 0, 0) !== 'oak_stairs?facing=east,half=top') throw new Error('90: ' + builder.get(0, 0, 0));\n" +
    "builder.pasteSchem('./stairs.schem', 2, 0, 0, { rotateY: 180 });\n" +
    "if (builder.get(2, 0, 0) !== 'oak_stairs?facing=south,half=top') throw new Error('180: ' + builder.get(2, 0, 0));\n" +
    "builder.pasteSchem('./stairs.schem', 4, 0, 0, { rotateY: 270 });\n" +
    "if (builder.get(4, 0, 0) !== 'oak_stairs?facing=west,half=top') throw new Error('270: ' + builder.get(4, 0, 0));\n",
    { dataVersion: DV, importBase: FIX, source: 'rot.js' },
  );
});

test('pasteSchem：rotateY 90 占位宽深互换，最小角仍对齐', () => {
  runJsScript(
    "const n = builder.pasteSchem('./wallseg.schem', 0, 0, 0, { rotateY: 90 });\n" +
    "if (n !== 4) throw new Error('n=' + n);\n" +
    "const bb = builder.bounds();\n" +
    "if (bb.maxX - bb.minX + 1 !== 1 || bb.maxZ - bb.minZ + 1 !== 4) {\n" +
    "  throw new Error('4x1 转后应 1x4，实际 ' + (bb.maxX - bb.minX + 1) + 'x' + (bb.maxZ - bb.minZ + 1));\n" +
    "}\n" +
    "if (bb.minX !== 0 || bb.minZ !== 0) throw new Error('最小角应仍在 (0,0)');\n",
    { dataVersion: DV, importBase: FIX, source: 'rot2.js' },
  );
});

test('pasteSchem：rotateY 非法值硬报错', () => {
  mustThrow(
    () => runJsScript("builder.pasteSchem('./stairs.schem', 0, 0, 0, { rotateY: 45 });", { dataVersion: DV, importBase: FIX }),
    /rotateY 只支持/,
    'bad rotateY',
  );
});

test('pasteSchem：无装载器时明确报错', () => {
  const b = new VoxelBuilder();
  mustThrow(() => b.pasteSchem('./x.schem', 0, 0, 0), /需要宿主注入/, 'no loader');
});

/* ---- 收尾 ---- */

for (const f of failures) {
  console.error(`FAILED ${f.name}\n  ${f.err.message}`);
}
console.log(failures.length === 0 ? `OK imports（${passed} 个用例）` : `imports：${failures.length} 个用例失败`);
process.exit(failures.length === 0 ? 0 : 1);

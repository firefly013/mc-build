#!/usr/bin/env node
/** 施工平面自测：合批、坐标、空气、方块实体、超长命令、命令可还原体素。 */
import assert from 'node:assert/strict';

import { createGrid, set as setBlock } from '../src/ir.mjs';
import { MAX_COMMAND_CHARS, planPlacement } from '../src/emit.mjs';
import { runJsScript } from '../src/jsrun.mjs';
import { TAG } from '../src/schem.mjs';

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (e) {
    failures.push({ name, err: e });
  }
}

/** 把命令应用回 Map（key = 世界坐标），只用于验证覆盖关系。 */
function applyCommands(commands) {
  const cells = new Map();
  for (const command of commands) {
    const parts = command.text.split(' ');
    if (parts[0] === '/fill') {
      const [x1, y1, z1, x2, y2, z2] = parts.slice(1, 7).map(Number);
      const state = parts[7];
      for (let y = y1; y <= y2; y++) {
        for (let z = z1; z <= z2; z++) {
          for (let x = x1; x <= x2; x++) cells.set(`${x},${y},${z}`, state);
        }
      }
    } else if (parts[0] === '/setblock') {
      const [x, y, z] = parts.slice(1, 4).map(Number);
      cells.set(`${x},${y},${z}`, parts[4].split('{')[0]);
    } else {
      throw new Error(`未知命令：${command.text}`);
    }
  }
  return cells;
}

test('同料地面合并成一条 /fill', () => {
  const grid = runJsScript("builder.fill(0, 0, 0, 3, 1, 3, 'stone_bricks');", { source: 'test' });
  const plan = planPlacement(grid);
  assert.equal(plan.commands.length, 1);
  assert.equal(plan.commands[0].text, '/fill 0 0 0 2 0 2 minecraft:stone_bricks replace');
  assert.equal(plan.stats.fills, 1);
  assert.equal(plan.stats.setblocks, 0);
});

test('世界坐标 = 局部坐标 + 原点', () => {
  const grid = runJsScript("builder.set(0, 0, 0, 'stone');", { source: 'test' });
  const plan = planPlacement(grid, { origin: { x: 100, y: 64, z: -20 } });
  assert.deepEqual(plan.origin, { x: 100, y: 64, z: -20 });
  assert.equal(plan.commands[0].text, '/setblock 100 64 -20 minecraft:stone replace');
  assert.deepEqual(plan.forceload, { x1: 100, z1: -20, x2: 100, z2: -20 });
});

test('空气默认跳过；--clear-air 时写回去清场', () => {
  const grid = runJsScript("builder.walls(0, 0, 0, 3, 1, 3, 'stone');", { source: 'test' });
  const skip = planPlacement(grid);
  assert.ok(skip.blocks.every((block) => block.state !== 'minecraft:air'));

  const clear = planPlacement(grid, { clearAir: true });
  assert.ok(clear.commands.some((command) => command.text.includes('minecraft:air')));
  assert.equal(clear.blocks.length, 3 * 3);
});

test('方块实体逐格 setblock，带 NBT，不参与合批', () => {
  const grid = createGrid({ x: 2, y: 1, z: 1 });
  setBlock(grid, 0, 0, 0, 'minecraft:oak_sign');
  grid.blockEntities = [
    {
      x: 0,
      y: 0,
      z: 0,
      id: 'minecraft:sign',
      nbt: { front_text: { t: TAG.COMPOUND, v: { messages: { t: TAG.LIST, elem: TAG.STRING, v: [{ t: TAG.STRING, v: 'hi' }] } } } },
    },
  ];
  const plan = planPlacement(grid);
  const signs = plan.commands.filter((command) => command.text.includes('oak_sign'));
  assert.equal(signs.length, 1);
  assert.ok(signs[0].text.startsWith('/setblock 0 0 0 minecraft:oak_sign{'));
  assert.ok(signs[0].text.includes('"front_text"'));
  assert.equal(signs[0].state, 'minecraft:oak_sign');
  assert.deepEqual(signs[0].region, { x1: 0, y1: 0, z1: 0, x2: 0, y2: 0, z2: 0 });
  assert.equal(plan.stats.entities, 1);
});

test('超过 max-fill 时拆分，每块都不超限', () => {
  const grid = runJsScript("builder.fill(0, 0, 0, 9, 9, 9, 'stone');", { source: 'test' });
  const plan = planPlacement(grid, { maxFill: 100 });
  assert.equal(plan.stats.nonAir, 9 * 9 * 9);
  assert.ok(plan.commands.length >= 8);
  for (const command of plan.commands) {
    const [x1, y1, z1, x2, y2, z2] = command.text.split(' ').slice(1, 7).map(Number);
    assert.ok((x2 - x1 + 1) * (y2 - y1 + 1) * (z2 - z1 + 1) <= 100, command.text);
    assert.ok(command.text.includes('minecraft:stone '), command.text);
  }
  assert.equal(applyCommands(plan.commands).size, 9 * 9 * 9);
});

test('stats 声明命令字符上限 maxCommandChars（原版 256）', () => {
  const grid = runJsScript("builder.set(0, 0, 0, 'stone');", { source: 'test' });
  const plan = planPlacement(grid);
  assert.equal(plan.stats.maxCommandChars, MAX_COMMAND_CHARS);
  assert.equal(plan.stats.maxCommandChars, 256);
});

test('命令超过 256 字符：标出来，ok=false', () => {
  const grid = createGrid({ x: 1, y: 1, z: 1 });
  setBlock(grid, 0, 0, 0, `minecraft:stone[${'note='.repeat(50)}x]`);
  const plan = planPlacement(grid);
  assert.equal(plan.ok, false);
  assert.equal(plan.stats.tooLong, 1);
  assert.ok(plan.tooLong[0].length > 256);
});

test('命令能无损还原非空气体素', () => {
  const grid = runJsScript(
    [
      "builder.fill(0, 0, 0, 4, 0, 4, 'stone_bricks');",
      "builder.walls(0, 1, 0, 4, 3, 4, 'bricks');",
      "builder.set(2, 1, 0, 'glass');",
      "builder.set(2, 1, 1, 'air');",
      "builder.set(0, 2, 0, 'oak_stairs?facing=east');",
    ].join('\n'),
    { source: 'test' },
  );
  const origin = { x: 10, y: 20, z: 30 };
  const plan = planPlacement(grid, { origin });
  const cells = applyCommands(plan.commands);

  let checked = 0;
  for (let y = 0; y < grid.size.y; y++) {
    for (let z = 0; z < grid.size.z; z++) {
      for (let x = 0; x < grid.size.x; x++) {
        const state = grid.palette[grid.data[x + z * grid.size.x + y * grid.size.x * grid.size.z]];
        if (state === 'minecraft:air') continue;
        const world = `${x + origin.x},${y + origin.y},${z + origin.z}`;
        assert.equal(cells.get(world), state, `(${x},${y},${z})`);
        checked += 1;
      }
    }
  }
  assert.equal(checked, plan.stats.nonAir);
});

test('命令携带结构化 state 与世界坐标 region（下游校验不解析命令文本）', () => {
  const grid = runJsScript("builder.fill(0, 0, 0, 3, 1, 3, 'stone_bricks');", { source: 'test' });
  const plan = planPlacement(grid, { origin: { x: 10, y: 20, z: 30 } });
  const fill = plan.commands[0];
  assert.equal(fill.text, '/fill 10 20 30 12 20 32 minecraft:stone_bricks replace');
  assert.equal(fill.state, 'minecraft:stone_bricks');
  assert.deepEqual(fill.region, { x1: 10, y1: 20, z1: 30, x2: 12, y2: 20, z2: 32 });

  const single = planPlacement(runJsScript("builder.set(0, 0, 0, 'stone');", { source: 'test' }), {
    origin: { x: 100, y: 64, z: -20 },
  });
  assert.equal(single.commands[0].state, 'minecraft:stone');
  assert.deepEqual(single.commands[0].region, { x1: 100, y1: 64, z1: -20, x2: 100, y2: 64, z2: -20 });
});

test('region 覆盖恰好分区全部非空气体素（命令施工世界校验的唯一依据）', () => {
  const grid = runJsScript(
    [
      "builder.fill(0, 0, 0, 3, 1, 3, 'stone_bricks');",
      "builder.walls(0, 1, 0, 3, 2, 3, 'bricks');",
      "builder.set(1, 1, 1, 'glass');",
    ].join('\n'),
    { source: 'test' },
  );
  const origin = { x: 5, y: 10, z: 15 };
  const plan = planPlacement(grid, { origin });
  const coverage = new Map();
  for (const command of plan.commands) {
    const { x1, y1, z1, x2, y2, z2 } = command.region;
    for (let y = y1; y <= y2; y++) {
      for (let z = z1; z <= z2; z++) {
        for (let x = x1; x <= x2; x++) {
          const key = `${x},${y},${z}`;
          assert.ok(!coverage.has(key), `(${x},${y},${z}) 被多条命令覆盖——region 必须恰好分区`);
          coverage.set(key, command.state);
        }
      }
    }
  }
  let nonAir = 0;
  for (let y = 0; y < grid.size.y; y++) {
    for (let z = 0; z < grid.size.z; z++) {
      for (let x = 0; x < grid.size.x; x++) {
        const state = grid.palette[grid.data[x + z * grid.size.x + y * grid.size.x * grid.size.z]];
        if (state === 'minecraft:air') continue;
        nonAir += 1;
        const key = `${x + origin.x},${y + origin.y},${z + origin.z}`;
        assert.equal(coverage.get(key), state, `(${x},${y},${z}) region 状态与调色板不符`);
      }
    }
  }
  assert.equal(coverage.size, nonAir, '覆盖格数 = 非空气体素数（默认空气不进 region）');
});

for (const f of failures) console.error(`FAILED ${f.name}\n  ${f.err.message}`);
console.log(failures.length === 0 ? `OK emit（${passed} 个用例）` : `emit：${failures.length} 个用例失败`);
process.exit(failures.length === 0 ? 0 : 1);

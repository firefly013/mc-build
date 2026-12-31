#!/usr/bin/env node
/** 施工平面自测：合批、坐标、空气、方块实体、超长命令、命令可还原体素。 */
import assert from 'node:assert/strict';

import { createGrid, set as setBlock } from '../src/ir.mjs';
import { MAX_COMMAND_CHARS, planPlacement } from '../src/emit.mjs';
import { runJsScript } from '../src/jsrun.mjs';
import { TAG, completeStateString } from '../src/schem.mjs';
import { blocksByNameOf } from '../src/validate.mjs';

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
  assert.ok(skip.commands.every((command) => command.state !== 'minecraft:air'));
  assert.equal(skip.stats.air, 1);
  assert.equal(skip.stats.nonAir, 8);
  assert.equal(skip.stats.states, 1);

  const clear = planPlacement(grid, { clearAir: true });
  assert.ok(clear.commands.some((command) => command.text.includes('minecraft:air')));
  assert.equal(clear.blocks.length, 3 * 3);
  const airBlocks = clear.blocks.filter((block) => block.state === 'minecraft:air');
  assert.equal(airBlocks.length, 1);
  assert.ok(clear.blocks.every((block) => block.state !== 'minecraft:air' || block.fullState === 'minecraft:air'));
  assert.equal(clear.stats.air, 1);
  assert.equal(clear.stats.nonAir, 8);
  assert.equal(clear.stats.cells, 9);
  assert.equal(clear.stats.states, 2);
  assert.ok(clear.commands.some((command) => command.state === 'minecraft:air'));
});

test('--clear-air 把 air/cave_air/void_air 及其命名空间/裸名变体统一为 minecraft:air 并合并分组', () => {
  const grid = createGrid({ x: 5, y: 1, z: 1 });
  grid.palette = ['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air', 'air', 'minecraft:stone'];
  grid.data = Uint16Array.from([0, 1, 2, 3, 4]);
  grid.dataVersion = 3465;

  const clear = planPlacement(grid, { clearAir: true });
  assert.equal(clear.stats.cells, 5);
  assert.equal(clear.stats.air, 4);
  assert.equal(clear.stats.nonAir, 1);
  assert.equal(clear.stats.states, 2);
  assert.equal(clear.blocks.length, 5);
  for (const block of clear.blocks.slice(0, 4)) {
    assert.equal(block.state, 'minecraft:air');
    assert.equal(block.fullState, 'minecraft:air');
  }
  assert.equal(clear.blocks[4].state, 'minecraft:stone');
  assert.equal(clear.blocks[4].fullState, 'minecraft:stone');

  assert.equal(clear.commands.length, 2);
  const fill = clear.commands.find((command) => command.text.startsWith('/fill '));
  assert.ok(fill, '所有空气变体应合并进同一条 /fill');
  assert.equal(fill.text, '/fill 0 0 0 3 0 0 minecraft:air replace');
  assert.equal(fill.state, 'minecraft:air');
  assert.deepEqual(fill.region, { x1: 0, y1: 0, z1: 0, x2: 3, y2: 0, z2: 0 });
  const setblock = clear.commands.find((command) => command.text.startsWith('/setblock '));
  assert.equal(setblock.text, '/setblock 4 0 0 minecraft:stone replace');
  assert.equal(setblock.state, 'minecraft:stone');

  const skip = planPlacement(grid);
  assert.equal(skip.stats.air, 4);
  assert.equal(skip.stats.nonAir, 1);
  assert.equal(skip.stats.states, 1);
  assert.equal(skip.blocks.length, 1);
  assert.equal(skip.commands.length, 1);
  assert.equal(skip.commands[0].state, 'minecraft:stone');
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

test('部分状态：state 保持原始状态串，fullState 补全为完整规范状态，命令文本保持原始', () => {
  const grid = runJsScript("builder.fill(0, 0, 0, 2, 0, 0, 'oak_stairs?facing=east');", {
    source: 'test',
    dataVersion: 3465,
  });
  const plan = planPlacement(grid);
  const raw = 'minecraft:oak_stairs[facing=east]';
  const full = 'minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]';
  assert.equal(plan.commands.length, 1);
  assert.equal(plan.commands[0].text, `/fill 0 0 0 1 0 0 ${raw} replace`);
  assert.equal(plan.commands[0].state, raw);
  assert.ok(!plan.commands[0].text.includes('half='));
  assert.ok(!plan.commands[0].text.includes('waterlogged='));
  assert.equal(plan.blocks.length, 2);
  assert.ok(plan.blocks.every((block) => block.state === raw));
  assert.ok(plan.blocks.every((block) => block.fullState === full));
  assert.equal(plan.stats.states, 1);
  assert.equal(plan.stats.maxCommandLength, plan.commands[0].text.length);
});

test('部分状态保留已写属性值，fullState 属性顺序按 minecraft-data 稳定排列', () => {
  const raw0 = 'minecraft:oak_stairs[waterlogged=true,facing=west]';
  const raw1 = 'minecraft:oak_stairs[half=top]';
  const grid = createGrid({ x: 2, y: 1, z: 1 });
  setBlock(grid, 0, 0, 0, raw0);
  setBlock(grid, 1, 0, 0, raw1);
  grid.dataVersion = 3465;
  const plan = planPlacement(grid);
  const stateByX = new Map(plan.blocks.map((block) => [block.x, block.state]));
  const fullByX = new Map(plan.blocks.map((block) => [block.x, block.fullState]));
  assert.equal(stateByX.get(0), raw0);
  assert.equal(stateByX.get(1), raw1);
  assert.equal(fullByX.get(0), 'minecraft:oak_stairs[facing=west,half=bottom,shape=straight,waterlogged=true]');
  assert.equal(fullByX.get(1), 'minecraft:oak_stairs[facing=north,half=top,shape=straight,waterlogged=false]');
  const commandsByX = new Map(plan.commands.map((command) => [command.region.x1, command]));
  assert.equal(commandsByX.get(0).text, `/setblock 0 0 0 ${raw0} replace`);
  assert.equal(commandsByX.get(0).state, raw0);
  assert.equal(commandsByX.get(1).text, `/setblock 1 0 0 ${raw1} replace`);
  assert.equal(commandsByX.get(1).state, raw1);
});

test('裸名按默认补全到 fullState；state 保持原始；未知/非法/非原版命名空间原样保留', () => {
  const input = [
    'minecraft:oak_stairs',
    'minecraft:stone',
    'minecraft:not_a_real_block',
    'minecraft:oak_stairs[bogus=1]',
    'minecraft:oak_stairs[half=middle]',
    'minecraft:stone[facing=east]',
    'custom:oak_stairs',
    'custom:oak_stairs[facing=east]',
  ];
  const expectedFull = [
    'minecraft:oak_stairs[facing=north,half=bottom,shape=straight,waterlogged=false]',
    'minecraft:stone',
    'minecraft:not_a_real_block',
    'minecraft:oak_stairs[bogus=1]',
    'minecraft:oak_stairs[half=middle]',
    'minecraft:stone[facing=east]',
    'custom:oak_stairs',
    'custom:oak_stairs[facing=east]',
  ];
  const grid = createGrid({ x: input.length, y: 1, z: 1 });
  input.forEach((state, x) => setBlock(grid, x, 0, 0, state));
  grid.dataVersion = 3465;
  const plan = planPlacement(grid);
  const stateByX = new Map(plan.blocks.map((block) => [block.x, block.state]));
  const fullByX = new Map(plan.blocks.map((block) => [block.x, block.fullState]));
  const commandsByX = new Map(plan.commands.map((command) => [command.region.x1, command]));
  input.forEach((state, x) => {
    assert.equal(stateByX.get(x), state, `blocks[].state 应保持原始状态：${state}`);
    assert.equal(fullByX.get(x), expectedFull[x], `blocks[].fullState：${state}`);
    const command = commandsByX.get(x);
    assert.equal(command.text, `/setblock ${x} 0 0 ${state} replace`);
    assert.equal(command.state, state);
  });
});

test('completeStateString：只补全原版命名空间；未知/非法/无 dataVersion 原样返回', () => {
  const blocksByName = blocksByNameOf(3465)?.blocksByName;
  assert.ok(blocksByName, '1.20.1 方块表应可读');
  const defaults = 'facing=north,half=bottom,shape=straight,waterlogged=false';
  assert.equal(completeStateString('custom:oak_stairs', blocksByName), 'custom:oak_stairs');
  assert.equal(completeStateString('custom:oak_stairs[facing=east]', blocksByName), 'custom:oak_stairs[facing=east]');
  assert.equal(completeStateString('minecraft:oak_stairs', blocksByName), `minecraft:oak_stairs[${defaults}]`);
  assert.equal(completeStateString('oak_stairs', blocksByName), `oak_stairs[${defaults}]`);
  assert.equal(
    completeStateString('minecraft:oak_stairs[facing=east]', blocksByName),
    'minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]',
  );
  assert.equal(completeStateString('minecraft:oak_stairs[bogus=1]', blocksByName), 'minecraft:oak_stairs[bogus=1]');
  assert.equal(completeStateString('minecraft:oak_stairs[half=middle]', blocksByName), 'minecraft:oak_stairs[half=middle]');
  assert.equal(completeStateString('minecraft:oak_stairs', null), 'minecraft:oak_stairs');
  assert.equal(completeStateString('minecraft:oak_stairs[facing=east]', undefined), 'minecraft:oak_stairs[facing=east]');
});

test('完整状态与部分状态混合：state 保持各自原始文本，分组不误合并', () => {
  const rawPartial = 'minecraft:oak_stairs[facing=east]';
  const full = 'minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]';
  const grid = createGrid({ x: 3, y: 1, z: 1 });
  setBlock(grid, 0, 0, 0, rawPartial);
  setBlock(grid, 1, 0, 0, full);
  setBlock(grid, 2, 0, 0, full);
  grid.dataVersion = 3465;
  const plan = planPlacement(grid);
  assert.equal(plan.commands.length, 2);
  assert.equal(plan.stats.setblocks, 1);
  assert.equal(plan.stats.fills, 1);
  assert.equal(plan.stats.states, 2);
  const stateByX = new Map(plan.blocks.map((block) => [block.x, block.state]));
  const fullByX = new Map(plan.blocks.map((block) => [block.x, block.fullState]));
  assert.equal(stateByX.get(0), rawPartial);
  assert.equal(stateByX.get(1), full);
  assert.equal(stateByX.get(2), full);
  assert.ok(plan.blocks.every((block) => block.fullState === full));
  const byStart = new Map(plan.commands.map((command) => [command.region.x1, command]));
  assert.equal(byStart.get(0).text, `/setblock 0 0 0 ${rawPartial} replace`);
  assert.equal(byStart.get(0).state, rawPartial);
  assert.equal(byStart.get(1).text, `/fill 1 0 0 2 0 0 ${full} replace`);
  assert.equal(byStart.get(1).state, full);
});

test('外部未校验 .schem 的属性列表空白被去空白规范化，且等价状态合并分组', () => {
  const rawSpaced = 'minecraft:oak_stairs[facing = east, half = top]';
  const rawTight = 'minecraft:oak_stairs[facing=east,half=top]';
  const normalized = rawTight;
  const full = 'minecraft:oak_stairs[facing=east,half=top,shape=straight,waterlogged=false]';
  const grid = createGrid({ x: 2, y: 1, z: 1 });
  setBlock(grid, 0, 0, 0, rawSpaced);
  setBlock(grid, 1, 0, 0, rawTight);
  grid.dataVersion = 3465;

  const plan = planPlacement(grid);
  assert.equal(plan.commands.length, 1, '仅空白不同的等价状态应合并为一条命令');
  assert.equal(plan.commands[0].text, `/fill 0 0 0 1 0 0 ${normalized} replace`);
  assert.equal(plan.commands[0].state, normalized);
  assert.equal(plan.blocks.length, 2);
  assert.ok(plan.blocks.every((block) => block.state === normalized));
  assert.ok(plan.blocks.every((block) => block.fullState === full));
  assert.equal(plan.stats.states, 1);
  assert.ok(plan.commands.every((command) => !/\s/.test(command.text.split(' ')[7])));

  // 正常无空格状态不受影响
  const plain = planPlacement(runJsScript("builder.set(0, 0, 0, 'oak_stairs?facing=east');", { source: 'test', dataVersion: 3465 }));
  assert.equal(plain.commands[0].text, '/setblock 0 0 0 minecraft:oak_stairs[facing=east] replace');
  assert.equal(plain.commands[0].state, 'minecraft:oak_stairs[facing=east]');
});

test('dataVersion 缺失或不认识时 state 与 fullState 相同，不崩溃', () => {
  for (const dataVersion of [undefined, 999999]) {
    const grid = createGrid({ x: 2, y: 1, z: 1 });
    setBlock(grid, 0, 0, 0, 'minecraft:oak_stairs[facing=east]');
    setBlock(grid, 1, 0, 0, 'minecraft:oak_stairs');
    if (dataVersion !== undefined) grid.dataVersion = dataVersion;
    const plan = planPlacement(grid);
    const stateByX = new Map(plan.blocks.map((block) => [block.x, block.state]));
    const fullByX = new Map(plan.blocks.map((block) => [block.x, block.fullState]));
    assert.equal(stateByX.get(0), 'minecraft:oak_stairs[facing=east]');
    assert.equal(stateByX.get(1), 'minecraft:oak_stairs');
    assert.equal(fullByX.get(0), stateByX.get(0));
    assert.equal(fullByX.get(1), stateByX.get(1));
    const commandsByX = new Map(plan.commands.map((command) => [command.region.x1, command]));
    assert.equal(commandsByX.get(0).text, '/setblock 0 0 0 minecraft:oak_stairs[facing=east] replace');
    assert.equal(commandsByX.get(0).state, 'minecraft:oak_stairs[facing=east]');
    assert.equal(commandsByX.get(1).text, '/setblock 1 0 0 minecraft:oak_stairs replace');
    assert.equal(commandsByX.get(1).state, 'minecraft:oak_stairs');
  }
});

test('方块实体：命令与 state 保持原始状态串，fullState 补全为完整状态', () => {
  const grid = createGrid({ x: 1, y: 1, z: 1 });
  const raw = 'minecraft:oak_sign';
  setBlock(grid, 0, 0, 0, raw);
  grid.dataVersion = 3465;
  grid.blockEntities = [{
    x: 0,
    y: 0,
    z: 0,
    id: 'minecraft:sign',
    nbt: { foo: { t: TAG.STRING, v: 'x' } },
  }];
  const plan = planPlacement(grid);
  const full = 'minecraft:oak_sign[rotation=0,waterlogged=false]';
  assert.equal(plan.commands.length, 1);
  assert.ok(plan.commands[0].text.startsWith(`/setblock 0 0 0 ${raw}{`), plan.commands[0].text);
  assert.equal(plan.commands[0].state, raw);
  assert.equal(plan.blocks[0].state, raw);
  assert.equal(plan.blocks[0].fullState, full);
});

for (const f of failures) console.error(`FAILED ${f.name}\n  ${f.err.message}`);
console.log(failures.length === 0 ? `OK emit（${passed} 个用例）` : `emit：${failures.length} 个用例失败`);
process.exit(failures.length === 0 ? 0 : 1);

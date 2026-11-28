#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Image } from 'canvas';

import { createGrid, set } from '../src/ir.mjs';
import { validateGrid } from '../src/validate.mjs';
import { selfcheck, findFloating } from '../src/selfcheck.mjs';
import { writeSchem } from '../src/schem.mjs';
import { renderAscii, renderPng } from '../src/render.mjs';

const root = mkdtempSync(join(tmpdir(), 'mc-build-full-'));
const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.mjs');
const run = (args, expected = 0) => {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, expected, result.stderr || result.stdout);
  return result.stdout;
};

try {
  const palette = ['minecraft:air', ...Array.from({ length: 205 }, (_, i) => `minecraft:not_a_real_block_${i}`)];
  const grid = createGrid({ x: 205, y: 1, z: 1 });
  grid.palette = palette;
  grid.data.fill(1);
  const report = validateGrid(grid, { dataVersion: 3839 });
  assert.equal(report.errors.length, 205);
  assert.equal(report.badStates, 205);

  const checked = selfcheck(grid, { dataVersion: 3839, views: [], writeFiles: false });
  const illegal = checked.errors.find((error) => error.code === 'illegal-states');
  assert.equal(illegal.states.length, 205);
  assert.equal(illegal.total, 205);

  const floatingGrid = createGrid({ x: 15, y: 2, z: 1 });
  for (let i = 0; i < 7; i++) set(floatingGrid, i * 2, 1, 0, 'minecraft:stone');
  assert.equal(findFloating(floatingGrid).detached.clusters.length, 7);

  const badPath = join(root, 'bad.schem');
  writeFileSync(badPath, writeSchem(grid, { dataVersion: 3839, validate: false }));
  const checkJson = JSON.parse(run(['check', badPath, '--json'], 1));
  assert.equal(checkJson.invalidCount, 205);
  assert.equal(checkJson.invalid.length, 205);

  const script = join(root, 'groups.js');
  const lines = [];
  for (let i = 0; i < 31; i++) {
    lines.push(`builder.beginGroup('g${i}');`);
    lines.push(`builder.set(${i * 2}, 0, 0, 'stone');`);
    lines.push('builder.endGroup();');
  }
  writeFileSync(script, lines.join('\n'));
  const schem = join(root, 'groups.schem');
  const buildOut = run(['build', script, '-o', schem, '--mc', '1.20.6', '--group-report', '--no-selfcheck']);
  assert.match(buildOut, /g30/);
  assert.doesNotMatch(buildOut, /另有 \d+ 组/);

  run(['preview', schem, '-o', join(root, 'persp.png'), '--persp']);
  const previewJson = JSON.parse(run(['preview', schem, '--ascii', '--json']));
  assert.equal(previewJson.ascii, true);
  assert.ok(previewJson.asciiText.includes('# isometric silhouette'));

  const emitOut = run(['emit', schem, '--json']);
  const plan = JSON.parse(emitOut);
  assert.equal(plan.commands.length, 31);
  const emitText = run(['emit', schem]);
  assert.equal((emitText.match(/\/setblock/g) ?? []).length, 31);
  assert.doesNotMatch(emitText, /还有 \d+ 条/);

  const asciiGrid = createGrid({ x: 100, y: 1, z: 1 });
  for (let x = 0; x < 100; x++) set(asciiGrid, x, 0, 0, 'minecraft:stone');
  const ascii = renderAscii(asciiGrid, { view: 'main' });
  assert.ok(Math.max(...ascii.split('\n').map((line) => line.length)) > 72);

  const symbolGrid = createGrid({ x: 100, y: 1, z: 1 });
  symbolGrid.palette = ['minecraft:air', ...Array.from({ length: 100 }, (_, i) => `minecraft:block_${i}`)];
  for (let x = 0; x < 100; x++) symbolGrid.data[x] = x + 1;
  const symbolAscii = renderAscii(symbolGrid, { view: 'top' });
  const legend = symbolAscii.split('\n').find((line) => line.startsWith('# legend:')) ?? '';
  const symbols = legend.slice('# legend:'.length).trim().split(/\s{2,}/).map((entry) => entry.split('=')[0]);
  assert.equal(new Set(symbols).size, 100);

  const noSkip = selfcheck(asciiGrid, { dataVersion: 3839, views: [], writeFiles: false, asciiMaxBlocks: 1 });
  assert.ok(noSkip.ascii.length > 0);
  assert.ok(!noSkip.notes.some((note) => note.code === 'ascii-skipped'));

  const pngGrid = createGrid({ x: 50, y: 1, z: 1 });
  for (let x = 0; x < 50; x++) set(pngGrid, x, 0, 0, 'minecraft:stone');
  const png = renderPng(pngGrid, { view: 'top', zoom: 200, maxWidth: 20_000, maxHeight: 2_000 });
  const image = new Image();
  image.src = png;
  assert.ok(image.width > 8_000);

  console.log('OK full-output');
} finally {
  rmSync(root, { recursive: true, force: true });
}

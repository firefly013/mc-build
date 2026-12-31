#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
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

  // --manifest：写出与 --json 相同的结构化 JSON，stdout 仍是人类可读回执
  const relSchem = 'manifest-build.schem';
  const buildManifestPath = join(root, 'meta', 'build-manifest.json');
  const buildHuman = run(['build', script, '-o', relSchem, '--mc', '1.20.6', '--manifest', buildManifestPath]);
  const buildManifestText = readFileSync(buildManifestPath, 'utf8');
  const buildJsonText = run(['build', script, '-o', relSchem, '--mc', '1.20.6', '--json']);
  const buildManifest = JSON.parse(buildManifestText);
  assert.deepEqual(buildManifest, JSON.parse(buildJsonText));
  assert.equal(buildManifestText, buildJsonText);
  assert.match(buildHuman, /^OK build → manifest-build\.schem\n/);
  assert.doesNotMatch(buildHuman, /\.png|\.ascii/);
  assert.ok(!buildHuman.includes(root), '人类可读回执不出现绝对路径');
  assert.ok(buildManifest.selfcheck.images.length > 0);
  assert.ok(buildManifest.selfcheck.images.every((im) => im.path.startsWith(root) && im.path.endsWith('.png')));
  assert.ok(buildManifest.selfcheck.asciiPath.startsWith(root) && buildManifest.selfcheck.planPath.startsWith(root));
  assert.deepEqual(buildManifest.selfcheck.materials, [{ name: 'stone', count: 31 }]);

  // selfcheck.materials：按数量降序；--json stdout 与 manifest 字节一致
  const materialScript = join(root, 'materials.js');
  writeFileSync(materialScript, [
    "builder.set(0, 0, 0, 'stone');",
    "builder.set(1, 0, 0, 'stone');",
    "builder.set(2, 0, 0, 'stone');",
    "builder.set(3, 0, 0, 'stone');",
    "builder.set(0, 1, 0, 'oak_planks');",
    "builder.set(1, 1, 0, 'oak_planks');",
  ].join('\n'));
  const materialsManifestPath = join(root, 'meta', 'materials-manifest.json');
  const materialsJsonOut = run([
    'build', materialScript, '-o', 'materials-build.schem', '--mc', '1.20.6', '--views', 'main',
    '--json', '--manifest', materialsManifestPath,
  ]);
  const materialsManifestText = readFileSync(materialsManifestPath, 'utf8');
  assert.equal(materialsManifestText, materialsJsonOut);
  assert.deepEqual(JSON.parse(materialsJsonOut).selfcheck.materials, [
    { name: 'stone', count: 4 },
    { name: 'oak_planks', count: 2 },
  ]);

  // --no-selfcheck 成功路径也写 manifest
  const noSelfcheckManifestPath = join(root, 'meta', 'build-noselfcheck.json');
  const noSelfcheckHuman = run(['build', script, '-o', relSchem, '--mc', '1.20.6', '--no-selfcheck', '--manifest', noSelfcheckManifestPath]);
  assert.equal(JSON.parse(readFileSync(noSelfcheckManifestPath, 'utf8')).selfcheck, null);
  assert.match(noSelfcheckHuman, /^OK build → manifest-build\.schem\n/);

  // 编译失败提前退出时不写 manifest
  const badScript = join(root, 'bad-manifest.js');
  writeFileSync(badScript, "builder.set(0, 0, 0, 'not_a_real_block');\n");
  const failManifestPath = join(root, 'meta', 'should-not-exist.json');
  run(['build', badScript, '-o', join(root, 'bad-manifest.schem'), '--mc', '1.20.6', '--manifest', failManifestPath], 1);
  assert.equal(existsSync(failManifestPath), false, '失败路径不写 manifest');

  // --manifest 缺值 / 空串 / 后接 - 开头参数：按用法错误退出
  for (const extra of [['--manifest'], ['--manifest', ''], ['--manifest', '--json']]) {
    const badManifest = spawnSync(process.execPath, [cli, 'build', script, '-o', relSchem, ...extra], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(badManifest.status, 2, `参数 ${JSON.stringify(extra)} 应退出 2`);
    assert.match(badManifest.stderr, /--manifest 需要文件路径/);
  }

  // 编译失败（抛异常 / 语法错误）不写 manifest、不创建输出目录
  const throwScript = join(root, 'throw.js');
  writeFileSync(throwScript, "throw new Error('x');\n");
  const throwOutDir = join(root, 'never-created');
  const throwManifestDir = join(root, 'never-manifest-dir');
  run(['build', throwScript, '-o', join(throwOutDir, 'out.schem'), '--mc', '1.20.6', '--manifest', join(throwManifestDir, 'manifest.json')], 1);
  assert.equal(existsSync(throwOutDir), false, '编译失败不创建输出目录');
  assert.equal(existsSync(throwManifestDir), false, '编译失败不创建 manifest 目录');

  const syntaxScript = join(root, 'syntax-error.js');
  writeFileSync(syntaxScript, 'builder.set(;\n');
  const syntaxOutDir = join(root, 'never-created-syntax');
  run(['build', syntaxScript, '-o', join(syntaxOutDir, 'out.schem'), '--mc', '1.20.6', '--manifest', join(root, 'syntax-manifest.json')], 1);
  assert.equal(existsSync(syntaxOutDir), false, '语法错误不创建输出目录');
  assert.equal(existsSync(join(root, 'syntax-manifest.json')), false, '语法错误不写 manifest');

  // --manifest 只支持 build 与 preview；其它命令明确报错
  for (const badArgs of [
    ['check', schem, '--manifest', join(root, 'ignored-manifest.json')],
    ['assets', root, '--manifest', join(root, 'ignored-manifest.json')],
    ['emit', schem, '--manifest', join(root, 'ignored-manifest.json')],
    ['tutorial', '--manifest', join(root, 'ignored-manifest.json')],
    ['tutorial', 'build', '--manifest', join(root, 'ignored-manifest.json')],
    ['help', 'build', '--manifest', join(root, 'ignored-manifest.json')],
  ]) {
    const rejected = spawnSync(process.execPath, [cli, ...badArgs], { cwd: root, encoding: 'utf8' });
    assert.equal(rejected.status, 2, `应退出 2：${badArgs.join(' ')}\n${rejected.stderr}`);
    assert.match(rejected.stderr, /--manifest 只支持 build 与 preview/);
  }
  assert.equal(existsSync(join(root, 'ignored-manifest.json')), false);

  // 相对 --shots 目录：manifest / JSON 里的路径仍为绝对路径，文件落在该目录
  const shotsManifestPath = join(root, 'meta', 'shots-relative.json');
  const shotsJsonOut = run([
    'build', script, '-o', relSchem, '--mc', '1.20.6', '--views', 'main', '--shots', 'views',
    '--json', '--manifest', shotsManifestPath,
  ]);
  assert.equal(readFileSync(shotsManifestPath, 'utf8'), shotsJsonOut);
  const shotsSummary = JSON.parse(shotsJsonOut);
  const viewsDir = join(root, 'views');
  assert.equal(shotsSummary.selfcheck.images.length, 1);
  for (const im of shotsSummary.selfcheck.images) {
    assert.equal(isAbsolute(im.path), true, `PNG 路径应为绝对路径：${im.path}`);
    assert.ok(im.path.startsWith(viewsDir), `PNG 应落在 --shots 目录：${im.path}`);
    assert.ok(existsSync(im.path), `PNG 应存在：${im.path}`);
  }
  for (const key of ['asciiPath', 'planPath']) {
    const p = shotsSummary.selfcheck[key];
    assert.equal(isAbsolute(p), true, `${key} 应为绝对路径：${p}`);
    assert.ok(p.startsWith(viewsDir), `${key} 应落在 --shots 目录：${p}`);
    assert.ok(existsSync(p), `${key} 应存在：${p}`);
  }

  // preview 读取不存在的 .schem 失败时不写 manifest、不创建相关目录
  const missingPreviewManifest = join(root, 'missing-preview-dir', 'manifest.json');
  run(['preview', join(root, 'missing.schem'), '-o', join(root, 'never-preview.png'), '--manifest', missingPreviewManifest], 1);
  assert.equal(existsSync(missingPreviewManifest), false, '读 .schem 失败不写 manifest');
  assert.equal(existsSync(dirname(missingPreviewManifest)), false, '读 .schem 失败不创建 manifest 目录');
  assert.equal(existsSync(join(root, 'never-preview.png')), false);

  run(['preview', schem, '-o', join(root, 'persp.png'), '--persp']);
  const previewJson = JSON.parse(run(['preview', schem, '--ascii', '--json']));
  assert.equal(previewJson.ascii, true);
  assert.ok(previewJson.asciiText.includes('# isometric silhouette'));

  // preview --manifest：写出 shots（含完整 path），人类可读输出不出现绝对路径
  const previewManifestPath = join(root, 'meta', 'preview-manifest.json');
  const previewHuman = run(['preview', relSchem, '-o', 'manifest-preview.png', '--manifest', previewManifestPath]);
  const previewManifest = JSON.parse(readFileSync(previewManifestPath, 'utf8'));
  assert.equal(previewManifest.ok, true);
  assert.equal(previewManifest.out, join(root, 'manifest-preview.png'));
  assert.equal(previewManifest.shots.length, 1);
  assert.equal(previewManifest.shots[0].path, join(root, 'manifest-preview.png'));
  assert.match(previewHuman, /OK preview/);
  assert.doesNotMatch(previewHuman, /\.png/);
  assert.ok(!previewHuman.includes(root), 'preview 人类可读输出不出现绝对路径');

  // preview --ascii --manifest：out 为 null、shots 为空、asciiText 完整
  const asciiManifestPath = join(root, 'meta', 'preview-ascii-manifest.json');
  const asciiHuman = run(['preview', relSchem, '--ascii', '--manifest', asciiManifestPath]);
  const asciiManifest = JSON.parse(readFileSync(asciiManifestPath, 'utf8'));
  assert.equal(asciiManifest.ok, true);
  assert.equal(asciiManifest.out, null);
  assert.deepEqual(asciiManifest.shots, []);
  assert.equal(asciiManifest.ascii, true);
  assert.equal(asciiManifest.orbit, null);
  assert.equal(asciiManifest.asciiText, previewJson.asciiText);
  assert.equal(asciiHuman, `${asciiManifest.asciiText}\n`);

  // preview --json --manifest：stdout 与 manifest 字节一致
  const previewJsonManifestPath = join(root, 'meta', 'preview-json.json');
  const previewJsonOut = run(['preview', relSchem, '-o', 'manifest-preview.png', '--json', '--manifest', previewJsonManifestPath]);
  const previewJsonManifestText = readFileSync(previewJsonManifestPath, 'utf8');
  assert.equal(previewJsonManifestText, previewJsonOut);
  assert.deepEqual(JSON.parse(previewJsonManifestText), JSON.parse(previewJsonOut));

  const orbitManifestPath = join(root, 'meta', 'orbit-manifest.json');
  const orbitHuman = run(['preview', relSchem, '-o', 'orbit.png', '--orbit', '3', '--manifest', orbitManifestPath]);
  const orbitManifest = JSON.parse(readFileSync(orbitManifestPath, 'utf8'));
  assert.equal(orbitManifest.shots.length, 3);
  for (let i = 0; i < 3; i++) {
    assert.equal(orbitManifest.shots[i].path, join(root, `orbit.orbit0${i}.png`));
  }
  assert.match(orbitHuman, /帧 1\/3 · 方位/);
  assert.match(orbitHuman, /OK preview · 转盘 3 帧/);
  assert.doesNotMatch(orbitHuman, /\.png/);
  assert.ok(!orbitHuman.includes(root), 'orbit 人类可读输出不出现绝对路径');

  // 转盘 + --elevation + --ascii + --manifest：不再触发成对校验，写出 shots，stdout 无路径
  const orbitAsciiManifestPath = join(root, 'meta', 'orbit-ascii-manifest.json');
  const orbitAsciiHuman = run([
    'preview', relSchem, '-o', 'orbit-ascii.png', '--orbit', '2', '--elevation', '30',
    '--ascii', '--manifest', orbitAsciiManifestPath,
  ]);
  const orbitAsciiManifest = JSON.parse(readFileSync(orbitAsciiManifestPath, 'utf8'));
  assert.equal(orbitAsciiManifest.ok, true);
  assert.equal(orbitAsciiManifest.out, join(root, 'orbit-ascii.png'));
  assert.equal(orbitAsciiManifest.orbit, '2');
  assert.equal(orbitAsciiManifest.shots.length, 2);
  for (let i = 0; i < 2; i++) {
    assert.equal(orbitAsciiManifest.shots[i].elevation, 30);
    assert.equal(orbitAsciiManifest.shots[i].path, join(root, `orbit-ascii.orbit0${i}.png`));
    assert.ok(existsSync(orbitAsciiManifest.shots[i].path));
  }
  assert.equal(orbitAsciiManifest.ascii, true);
  assert.ok(orbitAsciiManifest.asciiText.includes('# isometric silhouette'));
  assert.match(orbitAsciiHuman, /帧 1\/2 · 方位 .*仰角 30°/);
  assert.match(orbitAsciiHuman, /OK preview · 转盘 2 帧（仰角 30°）/);
  assert.doesNotMatch(orbitAsciiHuman, /\.png/);
  assert.ok(!orbitAsciiHuman.includes(root), 'orbit+ascii 人类可读输出不出现绝对路径');

  // 转盘 PNG 渲染路径行为不变：同一仰角的逐帧字节与不带 --ascii 的转盘一致
  const orbitRefJson = JSON.parse(run(['preview', relSchem, '-o', 'orbit-ref.png', '--orbit', '2', '--elevation', '30', '--json']));
  assert.deepEqual(orbitRefJson.shots.map((s) => s.elevation), [30, 30]);
  assert.deepEqual(readFileSync(orbitRefJson.shots[0].path), readFileSync(orbitAsciiManifest.shots[0].path));

  const emitOut = run(['emit', schem, '--json']);
  const plan = JSON.parse(emitOut);
  assert.equal(plan.commands.length, 31);
  assert.equal(plan.stats.maxCommandChars, 256);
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

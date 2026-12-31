#!/usr/bin/env node
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

  // 非原版命名空间即使与原版方块同名，check 路径也必须报错（custom:stone / custom:oak_stairs）
  const nsGrid = createGrid({ x: 2, y: 1, z: 1 });
  set(nsGrid, 0, 0, 0, 'custom:stone');
  set(nsGrid, 1, 0, 0, 'custom:oak_stairs');
  const nsPath = join(root, 'bad-namespace.schem');
  writeFileSync(nsPath, writeSchem(nsGrid, { dataVersion: 3839, validate: false }));
  const nsCheckJson = JSON.parse(run(['check', nsPath, '--json'], 1));
  assert.equal(nsCheckJson.invalidCount, 2);
  assert.ok(nsCheckJson.invalid.every((err) => /非原版命名空间/.test(err.reason)), JSON.stringify(nsCheckJson.invalid));
  assert.ok(nsCheckJson.invalid.every((err) => !/未知方块/.test(err.reason)), JSON.stringify(nsCheckJson.invalid));
  const nsCheckHuman = run(['check', nsPath], 1);
  assert.match(nsCheckHuman, /FAIL/);
  assert.match(nsCheckHuman, /非原版命名空间/);

  // 含空白的属性列表：build 校验拒绝（退出 1），不产出 .schem
  for (const [file, code] of [
    ['space-in-prop.js', "builder.set(0, 0, 0, 'oak_stairs?facing = east');\n"],
    ['space-after-comma.js', "builder.set(0, 0, 0, 'oak_stairs?facing=east, half=top');\n"],
  ]) {
    writeFileSync(join(root, file), code);
    const outFile = file.replace(/\.js$/, '.schem');
    const spaced = spawnSync(process.execPath, [cli, 'build', file, '-o', outFile, '--mc', '1.20.6', '--no-selfcheck'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(spaced.status, 1, `${file}: ${spaced.stderr || spaced.stdout}`);
    assert.match(spaced.stderr, /palette 校验失败/, spaced.stderr);
    assert.match(spaced.stderr, /属性列表内不允许空白/, spaced.stderr);
    assert.equal(existsSync(join(root, outFile)), false, `${file}: 校验失败不应写出 .schem`);
  }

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

  // 编译失败错误按调用方传入的路径回显，不泄漏宿主绝对路径
  const relSubdir = join(root, 'sub');
  mkdirSync(relSubdir);
  writeFileSync(join(relSubdir, 'syntax-error.js'), 'builder.set(;\n');
  const relSyntax = spawnSync(process.execPath, [cli, 'build', 'sub/syntax-error.js', '-o', 'sub/out.schem', '--mc', '1.20.6'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(relSyntax.status, 1, relSyntax.stderr || relSyntax.stdout);
  assert.match(relSyntax.stderr, /mc-build: 编译失败：sub\/syntax-error\.js: 第 \d+ 行/);
  assert.ok(!relSyntax.stderr.includes(root), `stderr 不应泄漏绝对路径：${relSyntax.stderr}`);

  // use() / 素材装载失败按调用方相对路径回显，不泄漏宿主绝对路径
  const importErrors = [
    ['use-missing.js', "use('./missing-lib.js');\n", './missing-lib.js'],
    ['use-outside.js', "use('../outside.js');\n", '../outside.js'],
    ['image-missing.js', "builder.drawImage('nope.png', 0, 0);\n", 'nope.png'],
    ['schem-missing.js', "builder.pasteSchem('./nope.schem', 0, 0, 0);\n", './nope.schem'],
    ['mesh-missing.js', "builder.importMesh('./nope.obj', 0, 0);\n", './nope.obj'],
  ];
  for (const [file, code, shown] of importErrors) {
    writeFileSync(join(root, file), code);
    const failed = spawnSync(process.execPath, [cli, 'build', file, '-o', 'import-error-out.schem', '--mc', '1.20.6'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(failed.status, 1, `${file}: ${failed.stderr || failed.stdout}`);
    assert.ok(failed.stderr.includes(shown), `${file} 应回显用户相对路径 ${shown}：${failed.stderr}`);
    assert.ok(!failed.stderr.includes(root), `${file} 不应泄漏绝对路径：${failed.stderr}`);
    assert.equal(existsSync(join(root, 'import-error-out.schem')), false, `${file} 编译失败不写出 .schem`);
  }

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

  // --manifest 写失败（目标已是目录）：明确报错、退出 1、不打印堆栈；已写出的产物不回滚
  const manifestDirTarget = join(root, 'manifest-target-dir');
  mkdirSync(manifestDirTarget);
  const buildManifestFail = spawnSync(process.execPath, [
    cli, 'build', script, '-o', 'manifest-fail.schem', '--mc', '1.20.6', '--no-selfcheck', '--manifest', 'manifest-target-dir',
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(buildManifestFail.status, 1, buildManifestFail.stderr || buildManifestFail.stdout);
  assert.ok(buildManifestFail.stderr.includes('mc-build: 无法写 --manifest manifest-target-dir：'), buildManifestFail.stderr);
  assert.ok(!buildManifestFail.stderr.includes(root), `stderr 不应泄漏绝对路径：${buildManifestFail.stderr}`);
  assert.doesNotMatch(buildManifestFail.stderr, /^Error:/m);
  assert.doesNotMatch(buildManifestFail.stderr, /\n\s+at /);
  assert.equal(existsSync(join(root, 'manifest-fail.schem')), true, 'manifest 写失败不回滚已写出的 .schem');

  // --manifest 父路径是普通文件：mkdir 失败的错误同样不泄漏绝对路径
  writeFileSync(join(root, 'manifest-parent-file'), 'not a directory');
  const manifestParentFail = spawnSync(process.execPath, [
    cli, 'build', script, '-o', 'manifest-parent-fail.schem', '--mc', '1.20.6', '--no-selfcheck',
    '--manifest', 'manifest-parent-file/manifest.json',
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(manifestParentFail.status, 1, manifestParentFail.stderr || manifestParentFail.stdout);
  assert.ok(
    manifestParentFail.stderr.startsWith('mc-build: 无法写 --manifest manifest-parent-file/manifest.json：'),
    manifestParentFail.stderr,
  );
  assert.ok(!manifestParentFail.stderr.includes(root), `stderr 不应泄漏绝对路径：${manifestParentFail.stderr}`);
  assert.doesNotMatch(manifestParentFail.stderr, /^Error:/m);
  assert.doesNotMatch(manifestParentFail.stderr, /\n\s+at /);
  assert.equal(existsSync(join(root, 'manifest-parent-fail.schem')), true, 'manifest 写失败不回滚已写出的 .schem');

  // -o/--out 写失败：build / preview / emit 统一单行报错、退出 1、无绝对路径与堆栈
  const outDirTarget = join(root, 'out-target-dir');
  mkdirSync(outDirTarget);
  writeFileSync(join(root, 'out-parent-file'), 'not a directory');
  const outFailures = [
    ['build 目标已是目录', ['build', script, '-o', 'out-target-dir', '--mc', '1.20.6', '--no-selfcheck'], 'out-target-dir'],
    ['build 父路径是普通文件', ['build', script, '-o', 'out-parent-file/out.schem', '--mc', '1.20.6', '--no-selfcheck'], 'out-parent-file/out.schem'],
    ['preview 目标已是目录', ['preview', relSchem, '-o', 'out-target-dir'], 'out-target-dir'],
    ['preview 父路径是普通文件', ['preview', relSchem, '-o', 'out-parent-file/out.png'], 'out-parent-file/out.png'],
    ['emit 目标已是目录', ['emit', schem, '-o', 'out-target-dir'], 'out-target-dir'],
    ['emit 父路径是普通文件', ['emit', schem, '-o', 'out-parent-file/emit.json'], 'out-parent-file/emit.json'],
  ];
  for (const [label, args, userPath] of outFailures) {
    const res = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
    assert.equal(res.status, 1, `${label}: ${res.stderr || res.stdout}`);
    const ourLines = res.stderr.split('\n').filter((line) => line.startsWith('mc-build: '));
    assert.equal(ourLines.length, 1, `${label}: 应只有一行 mc-build 错误：${res.stderr}`);
    assert.ok(ourLines[0].startsWith(`mc-build: 无法写 ${userPath}：`), `${label}: ${res.stderr}`);
    assert.ok(!res.stderr.includes(root), `${label}: stderr 不应泄漏绝对路径：${res.stderr}`);
    assert.doesNotMatch(res.stderr, /^Error:/m, label);
    assert.doesNotMatch(res.stderr, /\n\s+at /, label);
    assert.equal(res.stdout, '', `${label}: 写失败不输出成功回执或 JSON`);
  }

  const previewManifestFail = spawnSync(process.execPath, [
    cli, 'preview', relSchem, '-o', 'manifest-fail-preview.png', '--manifest', manifestDirTarget,
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(previewManifestFail.status, 1, previewManifestFail.stderr || previewManifestFail.stdout);
  assert.ok(previewManifestFail.stderr.includes(`mc-build: 无法写 --manifest ${manifestDirTarget}：`), previewManifestFail.stderr);
  assert.doesNotMatch(previewManifestFail.stderr, /^Error:/m);
  assert.doesNotMatch(previewManifestFail.stderr, /\n\s+at /);
  assert.equal(existsSync(join(root, 'manifest-fail-preview.png')), true, 'manifest 写失败不回滚已写出的 PNG');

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

  // 自检包抛错（--shots 指向已存在普通文件）：退出 1、保留 .schem 已写出事实、不写 manifest、不输出成功回执
  writeFileSync(join(root, 'shots-is-file'), 'not a directory');
  const selfcheckFail = spawnSync(process.execPath, [
    cli, 'build', script, '-o', 'selfcheck-fail.schem', '--mc', '1.20.6', '--views', 'main',
    '--shots', 'shots-is-file', '--manifest', 'selfcheck-fail-manifest.json',
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(selfcheckFail.status, 1, selfcheckFail.stderr || selfcheckFail.stdout);
  assert.match(selfcheckFail.stderr, /自检包出错（\.schem 已写出）/);
  assert.ok(!selfcheckFail.stderr.includes(root), `stderr 不应泄漏绝对路径：${selfcheckFail.stderr}`);
  assert.equal(existsSync(join(root, 'selfcheck-fail.schem')), true, '自检失败时 .schem 已写出');
  assert.equal(existsSync(join(root, 'selfcheck-fail-manifest.json')), false, '自检失败不写 manifest');
  assert.equal(selfcheckFail.stdout, '', '自检失败不输出成功回执或 JSON');

  // assets 人类可读输出回显调用方传入的原始目录参数，JSON 结构语义不变
  const assetsDirName = 'asset-dir';
  mkdirSync(join(root, assetsDirName));
  writeFileSync(join(root, assetsDirName, 'sample.schem'), readFileSync(schem));
  const assetsHuman = run(['assets', `./${assetsDirName}`]);
  assert.ok(assetsHuman.startsWith(`资产清单：./${assetsDirName}\n`), assetsHuman);
  assert.ok(!assetsHuman.includes(root), 'assets 人类可读输出不出现绝对路径');
  const assetsJson = JSON.parse(run(['assets', `./${assetsDirName}`, '--json']));
  assert.equal(assetsJson.length, 1);
  assert.equal(assetsJson[0].kind, 'schem');
  assert.equal(assetsJson[0].file, 'sample.schem');

  // assets 错误输出（读失败与库内 use 失败）同样按相对路径回显，不泄漏宿主绝对路径
  const assetsErrDirName = 'asset-error-dir';
  mkdirSync(join(root, assetsErrDirName, 'broken.schem'), { recursive: true });
  writeFileSync(join(root, assetsErrDirName, 'use-missing.js'), "use('./missing-lib.js');\n");
  const assetsErrHuman = run(['assets', `./${assetsErrDirName}`]);
  assert.ok(!assetsErrHuman.includes(root), `assets 人类可读错误不应泄漏绝对路径：${assetsErrHuman}`);
  assert.match(assetsErrHuman, /broken\.schem/);
  assert.match(assetsErrHuman, /use-missing\.js/);
  assert.match(assetsErrHuman, /\.\/missing-lib\.js/);
  const assetsErrJson = JSON.parse(run(['assets', `./${assetsErrDirName}`, '--json']));
  assert.ok(assetsErrJson.every((item) => item.error && !item.error.includes(root)), JSON.stringify(assetsErrJson));

  // assets 目标不是目录：人类与 --json 同样单行友好报错、退出 1、无绝对路径/无堆栈
  writeFileSync(join(root, 'not-a-dir.txt'), 'x');
  for (const extra of [[], ['--json']]) {
    const res = spawnSync(process.execPath, [cli, 'assets', 'not-a-dir.txt', ...extra], { cwd: root, encoding: 'utf8' });
    assert.equal(res.status, 1, `${extra.join(' ')}: ${res.stderr || res.stdout}`);
    assert.ok(res.stderr.startsWith('mc-build: assets 需要目录：not-a-dir.txt（不是目录）\n'), res.stderr);
    assert.ok(!res.stderr.includes(root), `stderr 不应泄漏绝对路径：${res.stderr}`);
    assert.doesNotMatch(res.stderr, /^Error:/m);
    assert.doesNotMatch(res.stderr, /\n\s+at /);
    assert.equal(res.stderr.trim().split('\n').length, 1, `错误应为单行：${res.stderr}`);
    assert.equal(res.stdout, '');
  }

  // assets 缺失目录：同样退出 1 单行报错（不再打印用法或堆栈）
  const assetsMissing = spawnSync(process.execPath, [cli, 'assets', 'missing-assets-dir', '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(assetsMissing.status, 1, assetsMissing.stderr || assetsMissing.stdout);
  assert.equal(assetsMissing.stderr, 'mc-build: 目录不存在：missing-assets-dir\n');
  assert.equal(assetsMissing.stdout, '');

  // assets 目录权限不足（非 root 且文件系统确实拒绝读取时才断言）
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const lockedDir = join(root, 'locked-assets');
    mkdirSync(lockedDir);
    chmodSync(lockedDir, 0o000);
    let readable = true;
    try {
      readdirSync(lockedDir);
    } catch {
      readable = false;
    }
    try {
      if (!readable) {
        for (const extra of [[], ['--json']]) {
          const res = spawnSync(process.execPath, [cli, 'assets', './locked-assets', ...extra], { cwd: root, encoding: 'utf8' });
          assert.equal(res.status, 1, `${extra.join(' ')}: ${res.stderr || res.stdout}`);
          assert.ok(res.stderr.startsWith('mc-build: assets 无法读取目录 ./locked-assets：'), res.stderr);
          assert.ok(!res.stderr.includes(root), `stderr 不应泄漏绝对路径：${res.stderr}`);
          assert.doesNotMatch(res.stderr, /^Error:/m);
          assert.doesNotMatch(res.stderr, /\n\s+at /);
          assert.equal(res.stderr.trim().split('\n').length, 1, `错误应为单行：${res.stderr}`);
          assert.equal(res.stdout, '');
        }
      }
    } finally {
      chmodSync(lockedDir, 0o700);
    }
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

  // emit --clear-air：all 空气变体统一为 minecraft:air，命令/状态/分组/stats.states 一致
  const airGrid = createGrid({ x: 5, y: 1, z: 1 });
  airGrid.palette = ['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air', 'air', 'minecraft:stone'];
  airGrid.data = Uint16Array.from([0, 1, 2, 3, 4]);
  const airSchem = join(root, 'air-variants.schem');
  writeFileSync(airSchem, writeSchem(airGrid, { dataVersion: 3839, validate: false }));
  const airPlan = JSON.parse(run(['emit', airSchem, '--clear-air', '--json']));
  assert.equal(airPlan.stats.cells, 5);
  assert.equal(airPlan.stats.air, 4);
  assert.equal(airPlan.stats.nonAir, 1);
  assert.equal(airPlan.stats.states, 2);
  assert.equal(airPlan.blocks.length, 5);
  for (const block of airPlan.blocks.slice(0, 4)) {
    assert.equal(block.state, 'minecraft:air');
    assert.equal(block.fullState, 'minecraft:air');
  }
  const airFill = airPlan.commands.find((command) => command.text.startsWith('/fill '));
  assert.ok(airFill, JSON.stringify(airPlan.commands));
  assert.equal(airFill.text, '/fill 0 0 0 3 0 0 minecraft:air replace');
  assert.equal(airFill.state, 'minecraft:air');
  assert.equal(airPlan.commands.filter((command) => command.text.startsWith('/setblock ')).length, 1);
  assert.ok(airPlan.commands.every((command) => !/cave_air|void_air|\bair\b(?! replace)/.test(command.text)));

  const airSkipPlan = JSON.parse(run(['emit', airSchem, '--json']));
  assert.equal(airSkipPlan.stats.air, 4);
  assert.equal(airSkipPlan.stats.nonAir, 1);
  assert.equal(airSkipPlan.stats.states, 1);
  assert.equal(airSkipPlan.blocks.length, 1);
  assert.ok(airSkipPlan.commands.every((command) => command.state !== 'minecraft:air'));

  // emit 超长命令：计划对象仍成功生成（退出 0），不可执行性由 ok / tooLong / stats.maxCommandChars 表达
  const longGrid = createGrid({ x: 1, y: 1, z: 1 });
  set(longGrid, 0, 0, 0, `minecraft:stone[${'note='.repeat(50)}x]`);
  const longSchem = join(root, 'long-command.schem');
  writeFileSync(longSchem, writeSchem(longGrid, { dataVersion: 3839, validate: false }));
  const longEmitJson = JSON.parse(run(['emit', longSchem, '--json'], 0));
  assert.equal(longEmitJson.ok, false);
  assert.ok(Array.isArray(longEmitJson.tooLong) && longEmitJson.tooLong.length > 0);
  assert.ok(longEmitJson.tooLong[0].length > 256);
  assert.ok(longEmitJson.stats.tooLong >= 1);
  assert.equal(longEmitJson.stats.maxCommandChars, 256);
  assert.ok(longEmitJson.stats.maxCommandLength > 256);
  const longEmitHuman = run(['emit', longSchem], 0);
  assert.match(longEmitHuman, /^FAIL emit /);
  assert.match(longEmitHuman, /超过 256/);

  // emit 读文件失败仍非 0，参数错误仍为用法错误
  const missingEmit = spawnSync(process.execPath, [cli, 'emit', join(root, 'missing.schem')], { cwd: root, encoding: 'utf8' });
  assert.equal(missingEmit.status, 1, missingEmit.stderr || missingEmit.stdout);
  assert.match(missingEmit.stderr, /读 \.schem 失败/);
  const badOrigin = spawnSync(process.execPath, [cli, 'emit', schem, '--origin', 'x,y,z'], { cwd: root, encoding: 'utf8' });
  assert.equal(badOrigin.status, 2, badOrigin.stderr || badOrigin.stdout);
  assert.match(badOrigin.stderr, /--origin/);

  // --ground-seed 非法：用法错误退出 2，不是“自检包出错”，不写 .schem/manifest/成功回执
  const badSeed = spawnSync(process.execPath, [
    cli, 'build', script, '-o', 'bad-seed.schem', '--mc', '1.20.6',
    '--ground-seed', 'bad', '--manifest', 'bad-seed-manifest.json', '--json',
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(badSeed.status, 2, badSeed.stderr || badSeed.stdout);
  assert.match(badSeed.stderr, /--ground-seed 需要 6 个数字 x0,y0,z0,x1,y1,z1/);
  assert.doesNotMatch(badSeed.stderr, /自检包出错/);
  assert.equal(badSeed.stdout, '');
  assert.equal(existsSync(join(root, 'bad-seed.schem')), false, '用法错误不写出 .schem');
  assert.equal(existsSync(join(root, 'bad-seed-manifest.json')), false, '用法错误不写 manifest');

  // 合法 --ground-seed：解析后传给自检，悬空判定按声明的种子生效
  const seedScript = join(root, 'seed.js');
  writeFileSync(seedScript, [
    "builder.set(0, 0, 0, 'stone');",
    "builder.set(0, 6, 0, 'gold_block');",
  ].join('\n') + '\n');
  const seedDefault = JSON.parse(run(['build', seedScript, '-o', 'seed-default.schem', '--mc', '1.20.6', '--views', 'main', '--json']));
  assert.equal(seedDefault.selfcheck.floating.detached.count, 1);
  const seedWith = JSON.parse(run([
    'build', seedScript, '-o', 'seed-with.schem', '--mc', '1.20.6', '--views', 'main',
    '--ground-seed', '0,6,0,0,6,0', '--json',
  ]));
  assert.equal(seedWith.selfcheck.floating.detached.count, 0);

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

#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.mjs');
const run = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

const list = run(['tutorial', '--list']);
assert.equal(list.status, 0, list.stderr);
for (const id of ['overview', 'quickstart', 'coordinates', 'builder-api', 'build', 'preview', 'check', 'assets', 'emit', 'selfcheck', 'reuse', 'errors']) {
  assert.match(list.stdout, new RegExp(`\\b${id}\\b`));
}

const full = run(['tutorial']);
assert.equal(full.status, 0, full.stderr);
for (const text of [
  'mc-build build', 'mc-build preview', 'mc-build check', 'mc-build assets', 'mc-build emit',
  '--data-version', '--ground-seed', '--no-hanging-support', '--no-selfcheck', '--shots',
  '--shift-x', '--highlight-unconnected', '--max-fill', '--clear-air', '--manifest', '--import-root',
  'builder.fill', 'builder.pasteSchem', 'builder.defineComponent', 'builder.randomAt',
  'Math.random', '退出码', 'SELFCHECK',
]) assert.ok(full.stdout.includes(text), `完整教程缺少 ${text}`);

const build = run(['tutorial', 'build']);
assert.equal(build.status, 0, build.stderr);
assert.match(build.stdout, /--views/);
assert.match(build.stdout, /--timeout/);
assert.match(build.stdout, /--ground-seed/);
assert.match(build.stdout, /--import-root/);
assert.match(build.stdout, /默认 CLI 运行目录/);
assert.match(build.stdout, /只支持 build/);
assert.match(build.stdout, /无法读取目录/);
assert.match(build.stdout, /符号链接/);
assert.match(build.stdout, /根内符号链接按真实路径判定/);
assert.match(build.stdout, /指向根外的引用被拒绝/);
for (const field of ['selfcheck.images', 'selfcheck.asciiPath', 'selfcheck.planPath', 'selfcheck.materials']) {
  assert.ok(build.stdout.includes(field), `build 教程缺少带层级的字段 ${field}`);
}
assert.ok(!build.stdout.includes('selfcheck.images / asciiPath'), 'build 教程不应把嵌套字段写成顶层字段');
assert.ok(!build.stdout.includes('mc-build preview'), '单章不应混入其它命令章节');

const selfcheckTutorial = run(['tutorial', 'selfcheck']);
assert.equal(selfcheckTutorial.status, 0, selfcheckTutorial.stderr);
for (const field of ['selfcheck.images', 'selfcheck.asciiPath', 'selfcheck.planPath', 'selfcheck.materials']) {
  assert.ok(selfcheckTutorial.stdout.includes(field), `selfcheck 教程缺少带层级的字段 ${field}`);
}
assert.ok(!selfcheckTutorial.stdout.includes('（materials）'), 'selfcheck 教程不应把嵌套字段写成顶层字段');

const missing = run(['tutorial', 'not-a-chapter']);
assert.equal(missing.status, 2);
assert.match(missing.stderr, /未知教程章节/);

const tutorialHelp = run(['tutorial', '--help']);
assert.equal(tutorialHelp.status, 0, tutorialHelp.stderr);
assert.match(tutorialHelp.stdout, /--list/);
assert.equal(run(['help', 'tutorial']).stdout, tutorialHelp.stdout);

const buildHelp = run(['build', '--help']);
assert.equal(buildHelp.status, 0, buildHelp.stderr);
for (const flag of ['--mc', '--data-version', '--format', '--views', '--group-report', '--timeout', '--infer-states', '--ground-seed', '--no-hanging-support', '--no-selfcheck', '--shots', '--json', '--manifest', '--import-root']) {
  assert.ok(buildHelp.stdout.includes(flag), `build --help 缺少 ${flag}`);
}

const reuse = run(['tutorial', 'reuse']);
assert.equal(reuse.status, 0, reuse.stderr);
assert.match(reuse.stdout, /--import-root/);
assert.match(reuse.stdout, /导入根/);
assert.match(reuse.stdout, /符号链接/);
assert.match(reuse.stdout, /根内符号链接按真实路径判定/);
assert.match(reuse.stdout, /指向根外的引用被拒绝/);
const errors = run(['tutorial', 'errors']);
assert.equal(errors.status, 0, errors.stderr);
assert.match(errors.stdout, /--import-root 缺值/);
assert.match(errors.stdout, /--import-root 目录不存在/);
assert.match(errors.stdout, /非 build 命令使用 --import-root/);
assert.match(errors.stdout, /--import-root 无法读取目录/);

const alias = run(['help', 'preview']);
const direct = run(['preview', '-h']);
assert.equal(alias.status, 0, alias.stderr);
assert.equal(direct.status, 0, direct.stderr);
assert.equal(alias.stdout, direct.stdout);
for (const flag of ['--view', '--azimuth', '--elevation', '--eye', '--target', '--crop', '--orbit', '--persp', '--fov', '--shift-x', '--shift-y', '--ruler', '--highlight-group', '--highlight-unconnected', '--ascii', '--zoom', '--json', '--manifest']) {
  assert.ok(alias.stdout.includes(flag), `preview 帮助缺少 ${flag}`);
}

console.log('OK tutorial');

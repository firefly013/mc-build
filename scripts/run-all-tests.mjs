#!/usr/bin/env node
/**
 * 跑 test/ 下所有 *.test.mjs，每个文件独立进程。
 * 每个自测必须打印 `OK <module>`（契约 §6），否则算失败。
 */
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const testDir = join(here, '..', 'test');

let files;
try {
  files = readdirSync(testDir).filter((f) => f.endsWith('.test.mjs')).sort();
} catch {
  console.error(`找不到测试目录 ${testDir}`);
  process.exit(1);
}

if (files.length === 0) {
  console.error('test/ 下没有 *.test.mjs');
  process.exit(1);
}

let failed = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, [join(testDir, f)], { encoding: 'utf8' });
  const ok = r.status === 0 && /\bOK \S+/.test(r.stdout ?? '');
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${f}`);
  if (!ok) {
    failed++;
    if (r.stdout) console.log(indent(r.stdout));
    if (r.stderr) console.log(indent(r.stderr));
  }
}

function indent(s) {
  return s
    .trimEnd()
    .split('\n')
    .map((l) => '      ' + l)
    .join('\n');
}

console.log(`\n${files.length - failed}/${files.length} 通过`);
process.exit(failed === 0 ? 0 : 1);

#!/usr/bin/env node
/**
 * L3 自测：`node test/schem.test.mjs` → 必须打印 `OK schem`（契约 §6）。
 *
 * 覆盖：
 *   1. 正向：palette 合法 → validateGrid.ok
 *   2. 字节级结构：根无名 → 子复合 Schematic；Version/DataVersion=INT；Width/Height/Length=SHORT；
 *      Offset=INT_ARRAY[3]；Blocks.{Palette,DATA}；**没有 BlockPalette**；gzip 头
 *      —— 用本文件内**独立的** NBT 编解码器扫描，不复用 src/schem.mjs 的解码路径
 *   3. varint 索引顺序 x + z*W + y*W*L（定点 marker）
 *   4. 往返自检：逐格 diff 一致 + 尺寸/Offset/DataVersion 未被改动 + 铁律 8（空气边界不许被裁）
 *   5. lowConfidence 持久化（局部坐标、保序、向后兼容、畸形不致命）
 *   6. 交叉验证：nucleation、minecraft-block-reader 两个独立实现读我们的文件
 *   7. 负例：非法 palette → validateGrid.ok=false；writeSchem 抛错；`node src/validate.mjs` 退出码 1
 *   8. 其它：确定性、读不了必须抛、v2 平铺根兼容
 *
 * owner: io-smith（本文件由 format-libs 按 task-9 交付）
 */

import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import path from 'node:path';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createGrid, set, countNonAir, idx } from '../src/ir.mjs';
import minecraftData from 'minecraft-data';
import { writeSchem, readSchem, SchemError, SchemValidationError, ORIGIN_META_KEY, LOW_CONFIDENCE_META_KEY } from '../src/schem.mjs';
import { validateGrid, parseState, versionStringOfDataVersion } from '../src/validate.mjs';
import { Schematic as Nucleation } from 'nucleation';
import { read as mbrRead } from 'minecraft-block-reader';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DV_1_20_1 = 3465;
const DV_1_20_6 = 3839;

// ───────────────────────── 独立 NBT 编解码器（本文件私有，故意不复用 src/schem.mjs） ─────────────────────────

const T = { END: 0, BYTE: 1, SHORT: 2, INT: 3, LONG: 4, BYTE_ARRAY: 7, STRING: 8, LIST: 9, COMPOUND: 10, INT_ARRAY: 11 };

/** 解码 → {type, name, value}，compound 子项为 {type, value}。 */
function nbtDecode(buf) {
  let o = 0;
  const u8 = () => { if (o >= buf.length) throw new Error('NBT 提前结束'); return buf[o++]; };
  const u16 = () => { const v = buf.readUInt16BE(o); o += 2; return v; };
  const i32 = () => { const v = buf.readInt32BE(o); o += 4; return v; };
  const s = () => { const n = u16(); const v = buf.subarray(o, o + n).toString('utf8'); o += n; return v; };
  function payload(t) {
    switch (t) {
      case T.BYTE: return u8() << 24 >> 24;
      case T.SHORT: return u16() << 16 >> 16;
      case T.INT: return i32();
      case T.LONG: { const v = buf.readBigInt64BE(o); o += 8; return v; }
      case T.BYTE_ARRAY: { const n = i32(); const v = Buffer.from(buf.subarray(o, o + n)); o += n; return v; }
      case T.STRING: return s();
      case T.LIST: { const et = u8(); const n = i32(); const items = []; for (let i = 0; i < n; i++) items.push(payload(et)); return { elem: et, items }; }
      case T.COMPOUND: {
        const out = Object.create(null);
        for (;;) { const t2 = u8(); if (t2 === T.END) break; const nm = s(); out[nm] = { type: t2, value: payload(t2) }; }
        return out;
      }
      case T.INT_ARRAY: { const n = i32(); const a = []; for (let i = 0; i < n; i++) a.push(i32()); return a; }
      default: throw new Error(`本解码器不支持的 tag ${t}`);
    }
  }
  const type = u8();
  const name = s();
  return { type, name, value: payload(type), end: o };
}

/** 编码：{name, value:{K:{type,value}}} → Buffer（不压缩）。 */
function nbtEncode(root) {
  const chunks = [];
  const u8 = (v) => chunks.push(Buffer.from([v & 0xff]));
  const u16 = (v) => { const b = Buffer.allocUnsafe(2); b.writeUInt16BE(v & 0xffff); chunks.push(b); };
  const i32 = (v) => { const b = Buffer.allocUnsafe(4); b.writeInt32BE(v | 0); chunks.push(b); };
  const utf = (v) => { const b = Buffer.from(String(v), 'utf8'); u16(b.length); chunks.push(b); };
  function payload(t, v) {
    switch (t) {
      case T.SHORT: u16(v); break;
      case T.INT: i32(v); break;
      case T.STRING: utf(v); break;
      case T.BYTE_ARRAY: i32(v.length); chunks.push(Buffer.from(v)); break;
      case T.INT_ARRAY: i32(v.length); for (const n of v) i32(n); break;
      case T.LIST: u8(T.COMPOUND); i32(v.length); for (const el of v) { for (const [k, c] of Object.entries(el)) { u8(c.type); utf(k); payload(c.type, c.value); } u8(T.END); } break;
      case T.COMPOUND: for (const [k, c] of Object.entries(v)) { u8(c.type); utf(k); payload(c.type, c.value); } u8(T.END); break;
      default: throw new Error(`本编码器不支持的 tag ${t}`);
    }
  }
  u8(root.type ?? T.COMPOUND);
  utf(root.name ?? '');
  payload(T.COMPOUND, root.value);
  return Buffer.concat(chunks);
}

/** 递归找 key（用于证明某个字段名不存在）。 */
function findKey(node, key, hits = []) {
  if (Array.isArray(node)) { for (const el of node) findKey(el, key, hits); return hits; }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === key) hits.push(v);
      if (v && typeof v === 'object' && 'type' in v) findKey(v.value, key, hits);
      else findKey(v, key, hits);
    }
  }
  return hits;
}

function varints(buf, count) {
  const out = [];
  let i = 0;
  for (let n = 0; n < count; n++) {
    let v = 0; let shift = 0;
    for (;;) {
      if (i >= buf.length) throw new Error('varint 流提前结束');
      const b = buf[i++];
      v |= (b & 0x7f) << shift;
      if ((b & 0x80) !== 0x80) break;
      shift += 7;
    }
    out.push(v >>> 0);
  }
  assert.equal(i, buf.length, `varint 字节数应恰好用完（用了 ${i} / 共 ${buf.length}）`);
  return out;
}

/** 状态串规范化：命名空间+名字+排序后的属性（用于跨库比较，避免属性顺序差异）。 */
function canon(state) {
  const p = parseState(state);
  if (p.ok) return `${p.namespace}:${p.name}[${p.properties.map(([k, v]) => `${k}=${v}`).sort().join(',')}]`;
  return `RAW:${state}`;
}

// ───────────────────────── 迷你测试框架 ─────────────────────────

let passed = 0;
const failed = [];
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed.push([name, e]);
    console.log(`  ✗ ${name}\n      ${String(e.message).split('\n').slice(0, 4).join('\n      ')}`);
  }
}
function section(t) { console.log(`\n${t}`); }

// ───────────────────────── 测试网格 ─────────────────────────

const W = 7, H = 5, L = 6;
const ORIGIN = { x: -10, y: 64, z: 33 };
const MARKER = { x: 2, y: 3, z: 4 };
const MARKER_STATE = 'minecraft:chest[facing=north,type=single,waterlogged=false]';
const MATS = [
  'minecraft:stone',
  'minecraft:oak_stairs[facing=north,half=top,shape=straight,waterlogged=false]',
  'minecraft:water[level=3]',
  'minecraft:oak_leaves[distance=7,persistent=true]',
  MARKER_STATE,
];

function buildGrid() {
  const grid = createGrid({ x: W, y: H, z: L }, ORIGIN);
  // 只填内部：6 个面全是空气 → 用来验铁律 8（不许裁包围盒）
  for (let y = 1; y < H - 1; y++) {
    for (let z = 1; z < L - 1; z++) {
      for (let x = 1; x < W - 1; x++) {
        set(grid, x, y, z, MATS[(x * 3 + y * 5 + z * 7) % MATS.length]);
      }
    }
  }
  set(grid, MARKER.x, MARKER.y, MARKER.z, MARKER_STATE);
  return grid;
}

const main = async () => {
  const grid = buildGrid();
  const tmp = mkdtempSync(path.join(tmpdir(), 'mc-build-schem-'));
  const outPath = path.join(tmp, 'demo.schem');

  try {
    section('1. 正向校验（先把测试网格本身立住）');
    await check('palette 合法 → validateGrid.ok=true', () => {
      const r = validateGrid(grid, { dataVersion: DV_1_20_1 });
      assert.equal(r.ok, true, `不该有错误：${JSON.stringify(r.errors)}`);
      assert.equal(r.checked, grid.palette.length);
      assert.equal(r.version, '1.20.1');
    });
    await check(`非空气格数 = 内部体积 ${(W - 2) * (H - 2) * (L - 2)}`, () => {
      assert.equal(countNonAir(grid), (W - 2) * (H - 2) * (L - 2));
    });

    section('2. 写文件 + 字节级结构（独立 NBT 解码器扫描）');
    const buf = writeSchem(grid, { dataVersion: DV_1_20_1 });
    writeFileSync(outPath, buf);

    await check('写出的是 GZip（1f 8b）', () => {
      assert.equal(buf[0], 0x1f);
      assert.equal(buf[1], 0x8b);
    });

    const raw = zlib.gunzipSync(buf);
    const root = nbtDecode(raw);
    const sch = () => root.value.Schematic?.value;

    await check('根是无名 compound，且根名不是 "Schematic"（v3 嵌套，不是 v2 平铺）', () => {
      assert.equal(root.type, T.COMPOUND);
      assert.equal(root.name, '');
      assert.ok(root.value.Schematic, '根下必须有 Schematic 子复合');
      assert.equal(root.value.Schematic.type, T.COMPOUND);
    });

    await check('Version=INT 3；DataVersion=INT 3465', () => {
      assert.equal(sch().Version.type, T.INT);
      assert.equal(sch().Version.value, 3);
      assert.equal(sch().DataVersion.type, T.INT);
      assert.equal(sch().DataVersion.value, DV_1_20_1);
    });

    await check('Width/Height/Length 都是 SHORT（铁律 5）', () => {
      for (const [k, want] of [['Width', W], ['Height', H], ['Length', L]]) {
        assert.equal(sch()[k].type, T.SHORT, `${k} 必须是 short`);
        assert.equal(sch()[k].value, want);
      }
    });

    await check('Offset 恒为 [0,0,0]（局部 0 格落在玩家位置；写 origin 会让建筑飞走）', () => {
      assert.equal(sch().Offset.type, T.INT_ARRAY);
      assert.deepEqual(sch().Offset.value, [0, 0, 0]);
    });

    await check('origin 走 Metadata：mc-build.origin 是 int[3]', () => {
      const md = sch().Metadata?.value;
      assert.ok(md, '必须写 Metadata');
      assert.equal(md[ORIGIN_META_KEY].type, T.INT_ARRAY);
      assert.deepEqual(md[ORIGIN_META_KEY].value, [ORIGIN.x, ORIGIN.y, ORIGIN.z]);
      assert.equal(md.Tool.value, 'mc-build');
    });

    await check('故意不写 Metadata.WorldEdit.Origin / WEOffset*（语义未实测，碰了会静默改粘贴落点）', () => {
      const md = sch().Metadata.value;
      assert.equal(md.WorldEdit, undefined, 'WorldEdit.Origin 待真机验证后再以 --write-we-origin 加回');
      for (const k of ['WEOffsetX', 'WEOffsetY', 'WEOffsetZ', 'Origin']) {
        assert.equal(findKey(root, k).length, 0, `文件任何位置都不该出现 ${k}`);
      }
      assert.equal(findKey(root, 'WorldEdit').length, 0);
    });

    await check('字段名是 Blocks.Palette / Blocks.Data；BlockPalette 不存在（铁律 5）', () => {
      assert.equal(sch().Blocks.type, T.COMPOUND);
      assert.equal(sch().Blocks.value.Palette.type, T.COMPOUND);
      assert.equal(sch().Blocks.value.Data.type, T.BYTE_ARRAY);
      assert.equal(findKey(root, 'BlockPalette').length, 0, '任何位置都不允许出现 BlockPalette');
      assert.equal(findKey(root, 'Palette').length, 1, 'Palette 只应出现在 Blocks 里一次');
      assert.equal(findKey(root, 'BlockData').length, 0, 'v3 用 Blocks.Data，不用 v2 的 BlockData');
    });

    await check('Palette 覆盖全部 6 个状态且下标正确', () => {
      const pal = sch().Blocks.value.Palette.value;
      assert.deepEqual(Object.keys(pal).sort(), [...grid.palette].sort());
      for (const [state, tag] of Object.entries(pal)) {
        assert.equal(tag.type, T.INT);
        assert.equal(tag.value, grid.palette.indexOf(state));
      }
    });

    const dataBytes = sch().Blocks.value.Data.value;
    const decoded = varints(dataBytes, W * H * L);

    await check('Data 是 varint 流，长度 = W*H*L，且逐格与 IR 下标一致', () => {
      assert.equal(decoded.length, W * H * L);
      for (let i = 0; i < decoded.length; i++) assert.equal(decoded[i], grid.data[i], `data[${i}] 不一致`);
    });

    await check(`索引顺序是 x + z*W + y*W*L（marker 落在 index ${idx(grid, MARKER.x, MARKER.y, MARKER.z)}）`, () => {
      const i = idx(grid, MARKER.x, MARKER.y, MARKER.z);
      assert.equal(i, 2 + 4 * W + 3 * W * L, 'idx 公式应为 x + z*W + y*W*L');
      assert.equal(decoded[i], grid.palette.indexOf(MARKER_STATE), 'marker 的 varint 必须是 marker 状态的 palette 下标');
      // 反面：若按 y+z*H… 之类的错误顺序，这个位置不会是 marker
      assert.notEqual(decoded[i], grid.palette.indexOf('minecraft:stone'));
    });

    section('3. 往返自检（writeSchem → readSchem）');
    const back = readSchem(readFileSync(outPath), {});

    await check('尺寸逐位不变（铁律 8：禁止裁包围盒）', () => {
      assert.deepEqual({ ...back.size }, { x: W, y: H, z: L });
    });
    await check('Offset 恒为 [0,0,0] 且 origin 能从 Metadata 无损还原', () => {
      assert.deepEqual({ ...back.offset }, { x: 0, y: 0, z: 0 }, '写出的 Offset 必须是 [0,0,0]');
      assert.equal(back.originFrom, 'metadata', 'origin 应来自 Metadata，而不是 Offset');
      assert.deepEqual({ ...back.origin }, ORIGIN, 'origin 必须逐位还原');
    });
    await check('dataVersion 随文件带回来（cli.mjs 的 check 依赖它）', () => {
      assert.equal(back.dataVersion, DV_1_20_1);
      assert.equal(back.formatVersion, 3);
    });
    await check('逐格 diff 一致（全部 210 格）', () => {
      let diff = 0;
      for (let y = 0; y < H; y++) {
        for (let z = 0; z < L; z++) {
          for (let x = 0; x < W; x++) {
            const a = grid.palette[grid.data[idx(grid, x, y, z)]];
            const b = back.palette[back.data[idx(back, x, y, z)]];
            if (canon(a) !== canon(b)) diff++;
          }
        }
      }
      assert.equal(diff, 0, `有 ${diff} 格不一致`);
    });
    await check('空气边界确实还在（5×3×4 内部 + 全空气壳）', () => {
      assert.equal(countNonAir(back), (W - 2) * (H - 2) * (L - 2));
      assert.equal(back.palette[0], 'minecraft:air');
      assert.equal(back.palette[back.data[0]], 'minecraft:air');
    });
    await check('两次写入字节完全一致（确定性）', () => {
      assert.ok(writeSchem(grid, { dataVersion: DV_1_20_1 }).equals(buf));
    });

    section('4. lowConfidence 持久化（L2 不确定格子 → Metadata → preview --highlight）');
    // 故意选几个"局部坐标与 world 坐标不同"的点：若实现错把 world 坐标写进去，下面立刻炸
    const LOW = [{ x: 1, y: 2, z: 3 }, { x: 2, y: 3, z: 4 }, { x: 5, y: 3, z: 1 }];
    const lowPath = path.join(tmp, 'low.schem');
    const lowBuf = writeSchem(grid, { dataVersion: DV_1_20_1, lowConfidence: LOW });
    writeFileSync(lowPath, lowBuf);
    const lowRaw = nbtDecode(zlib.gunzipSync(lowBuf));

    await check('写侧：mc-build.lowConfidence 是平铺 int[3N]，按传入顺序', () => {
      const tag = lowRaw.value.Schematic.value.Metadata.value[LOW_CONFIDENCE_META_KEY];
      assert.ok(tag, `Metadata 里必须有 ${LOW_CONFIDENCE_META_KEY}`);
      assert.equal(tag.type, T.INT_ARRAY);
      assert.deepEqual(tag.value, LOW.flatMap((p) => [p.x, p.y, p.z]));
    });

    await check('兼容 L2 的真实对象形状：{x,y,z,reason,world,...} 只取 x/y/z', () => {
      // states.mjs 的 lowConfidence 是 [{x,y,z,reason,world,...}]，多出来的字段不该进文件
      const l2Shape = [
        { x: 1, y: 2, z: 3, reason: 'corner-tie', world: { x: 98, y: 62, z: 99 } },
        { x: 4, y: 1, z: 2, reason: 'weak-margin', score: 0.2 },
      ];
      const b = writeSchem(grid, { dataVersion: DV_1_20_1, lowConfidence: l2Shape });
      const tag = nbtDecode(zlib.gunzipSync(b)).value.Schematic.value.Metadata.value[LOW_CONFIDENCE_META_KEY];
      assert.deepEqual(tag.value, [1, 2, 3, 4, 1, 2], '只存 xyz，且 world 字段不得混入');
      assert.deepEqual(readSchem(b, {}).lowConfidence, [{ x: 1, y: 2, z: 3 }, { x: 4, y: 1, z: 2 }]);
    });

    await check('坐标语义钉死：存的是局部坐标，不是 world 坐标（origin 不参与）', () => {
      const tag = lowRaw.value.Schematic.value.Metadata.value[LOW_CONFIDENCE_META_KEY];
      assert.deepEqual(tag.value.slice(0, 3), [1, 2, 3]);
      assert.notDeepEqual(tag.value.slice(0, 3), [1 + ORIGIN.x, 2 + ORIGIN.y, 3 + ORIGIN.z], '不能把 origin 加进去');
    });

    await check('读侧：readSchem 无损读回 [{x,y,z}]，保序', () => {
      const g = readSchem(readFileSync(lowPath), {});
      assert.deepEqual(g.lowConfidence, LOW);
      assert.ok(g.lowConfidence.every((p) => Number.isInteger(p.x) && Number.isInteger(p.y) && Number.isInteger(p.z)));
    });

    await check('往返三条不变式不受影响：尺寸 / 逐格 / Offset 恒 0', () => {
      const g = readSchem(readFileSync(lowPath), {});
      assert.deepEqual({ ...g.size }, { x: W, y: H, z: L });
      assert.deepEqual({ ...g.offset }, { x: 0, y: 0, z: 0 });
      assert.deepEqual({ ...g.origin }, ORIGIN);
      let diff = 0;
      for (let i = 0; i < grid.data.length; i++) if (grid.data[i] !== g.data[i]) diff++;
      assert.equal(diff, 0);
    });

    await check('向后兼容：不传 lowConfidence 时不写该键，且与旧行为逐字节一致', () => {
      assert.equal(sch().Metadata.value[LOW_CONFIDENCE_META_KEY], undefined, '基础文件不该有这个键');
      assert.ok(writeSchem(grid, { dataVersion: DV_1_20_1 }).equals(buf), '输出必须与加此功能前完全一致');
      assert.equal(readSchem(readFileSync(outPath), {}).lowConfidence, undefined);
    });

    await check('显式空数组 = 不写；read→write 传递（grid.lowConfidence 自动保留）', () => {
      assert.equal(nbtDecode(zlib.gunzipSync(writeSchem(grid, { dataVersion: DV_1_20_1, lowConfidence: [] })))
        .value.Schematic.value.Metadata.value[LOW_CONFIDENCE_META_KEY], undefined);
      const g = readSchem(readFileSync(lowPath), {});
      const again = writeSchem(g, { dataVersion: DV_1_20_1 });   // 不再显式传
      assert.deepEqual(readSchem(again, {}).lowConfidence, LOW, 'read→write 不该丢掉它');
    });

    await check('畸形/非法输入：非整数坐标抛错；文件里畸形 int[] 不抛只丢标记', () => {
      assert.throws(() => writeSchem(grid, { dataVersion: DV_1_20_1, lowConfidence: [{ x: 1.5, y: 0, z: 0 }] }), SchemError);
      assert.throws(() => writeSchem(grid, { dataVersion: DV_1_20_1, lowConfidence: 'nope' }), SchemError);
      // 手工造一个长度非 3 倍数的键：readSchem 不能因此失败
      const pal = Object.create(null);
      grid.palette.forEach((s, i) => { pal[s] = { type: T.INT, value: i }; });
      const malformed = {
        name: '',
        value: {
          Schematic: {
            type: T.COMPOUND,
            value: {
              Version: { type: T.INT, value: 3 },
              DataVersion: { type: T.INT, value: DV_1_20_1 },
              Width: { type: T.SHORT, value: W },
              Height: { type: T.SHORT, value: H },
              Length: { type: T.SHORT, value: L },
              Offset: { type: T.INT_ARRAY, value: [0, 0, 0] },
              Blocks: {
                type: T.COMPOUND,
                value: {
                  Palette: { type: T.COMPOUND, value: pal },
                  Data: { type: T.BYTE_ARRAY, value: dataBytes },
                },
              },
              Metadata: {
                type: T.COMPOUND,
                value: { [LOW_CONFIDENCE_META_KEY]: { type: T.INT_ARRAY, value: [1, 2, 3, 4] } },
              },
            },
          },
        },
      };
      const g = readSchem(zlib.gzipSync(nbtEncode(malformed)), {});
      assert.equal(g.lowConfidence, undefined);
      assert.deepEqual({ ...g.size }, { x: W, y: H, z: L }, '畸形 Metadata 不该影响正常读取');
    });

    await check('外部工具不受影响：nucleation 与 MBR 仍能读带 lowConfidence 的文件', async () => {
      const bytes = readFileSync(lowPath);
      const nuc = Nucleation.fromData([...bytes]);
      const d = nuc.dimensions();
      assert.deepEqual([d.x, d.y, d.z], [W, H, L]);
      const r = await mbrRead(new Uint8Array(bytes));
      assert.equal(r.blocks.length, countNonAir(grid));
    });

    section('5. 写入规范化：裸名展开为完整状态串（读回仍宽容）');
    const DEFAULT_TILE_STAIRS = 'minecraft:deepslate_tile_stairs[facing=north,half=bottom,shape=straight,waterlogged=false]';
    const paletteOf = (buffer) => nbtDecode(zlib.gunzipSync(buffer)).value.Schematic.value.Blocks.value.Palette.value;

    await check('写出的 palette 不允许出现"该方块有属性、却写成裸名"的条目', () => {
      const g = createGrid({ x: 3, y: 1, z: 1 });
      set(g, 0, 0, 0, 'minecraft:oak_log');                 // 有 axis，却写裸名
      set(g, 1, 0, 0, 'minecraft:deepslate_tile_stairs');   // 有 facing/half/shape/waterlogged，却写裸名
      set(g, 2, 0, 0, 'minecraft:stone');                   // 本来就没有属性 → 仍是裸名
      const keys = Object.keys(paletteOf(writeSchem(g, { dataVersion: DV_1_20_6 })));
      const mc = minecraftData('1.20.6');
      const offenders = keys.filter((k) => !k.includes('[')
        && (mc.blocksByName[k.replace(/^minecraft:/, '')]?.states ?? []).length > 0);
      assert.deepEqual(offenders, [], `这些裸名其实有属性：${offenders.join(', ')}`);
      assert.ok(keys.includes('minecraft:oak_log[axis=y]'), `期望展开出 oak_log[axis=y]，实际 ${JSON.stringify(keys)}`);
      assert.ok(keys.includes(DEFAULT_TILE_STAIRS), '期望展开出默认完整态');
      assert.ok(keys.includes('minecraft:stone'), '无属性方块应保持裸名');
    });

    await check('展开撞车要合并下标：palette 无重复键、data 重映射、内容不丢', () => {
      const g = createGrid({ x: 2, y: 1, z: 1 });
      set(g, 0, 0, 0, 'minecraft:deepslate_tile_stairs');   // 裸名（= 默认态）
      set(g, 1, 0, 0, DEFAULT_TILE_STAIRS);                 // 同一个状态写全 → 展开后必然撞车
      assert.equal(g.palette.length, 3, '规范化前应有 air + 两个条目');
      const buf2 = writeSchem(g, { dataVersion: DV_1_20_6 });
      const keys = Object.keys(paletteOf(buf2));
      assert.deepEqual(keys.sort(), ['minecraft:air', DEFAULT_TILE_STAIRS].sort(), '两个条目应合并成一个');
      const back2 = readSchem(buf2, {});
      assert.equal(countNonAir(back2), 2, '两格都不能丢');
      assert.deepEqual([...back2.data].map((i) => back2.palette[i]), [DEFAULT_TILE_STAIRS, DEFAULT_TILE_STAIRS]);
      assert.deepEqual({ ...back2.size }, { x: 2, y: 1, z: 1 });
    });

    await check('读回宽容：别人写的裸名原样读回，不会被改写', () => {
      // 手工造一份 v3 文件，palette 里故意放裸名（本文件内的独立编码器）
      const hand = {
        name: '',
        value: {
          Schematic: {
            type: T.COMPOUND,
            value: {
              Version: { type: T.INT, value: 3 },
              DataVersion: { type: T.INT, value: DV_1_20_6 },
              Width: { type: T.SHORT, value: 2 },
              Height: { type: T.SHORT, value: 1 },
              Length: { type: T.SHORT, value: 1 },
              Offset: { type: T.INT_ARRAY, value: [0, 0, 0] },
              Blocks: {
                type: T.COMPOUND,
                value: {
                  Palette: { type: T.COMPOUND, value: { 'minecraft:air': { type: T.INT, value: 0 }, 'minecraft:oak_log': { type: T.INT, value: 1 } } },
                  Data: { type: T.BYTE_ARRAY, value: Buffer.from([0, 1]) },
                },
              },
            },
          },
        },
      };
      const back3 = readSchem(zlib.gzipSync(nbtEncode(hand)), {});
      assert.ok(back3.palette.includes('minecraft:oak_log'), '读侧必须原样保留裸名');
      assert.ok(!back3.palette.some((s) => s.startsWith('minecraft:oak_log[')), '读侧不该替别人展开');
    });

    await check('BlockEntities 是承重件：空列表必须存在（WE ≤7.3.6 用 getListTag 必填）', () => {
      const sch = nbtDecode(zlib.gunzipSync(writeSchem(grid, { dataVersion: DV_1_20_6 }))).value.Schematic.value;
      const be = sch.Blocks.value.BlockEntities;
      assert.ok(be, 'Blocks.BlockEntities 不能缺失：WE 7.3.3~7.3.6 会崩 NoSuchElementException');
      assert.equal(be.type, T.LIST);
      assert.equal(be.value.elem, T.COMPOUND, 'list<compound>（WE 的 getListTag 要的就是这个）');
      assert.equal(be.value.items.length, 0);
      assert.equal(sch.Entities.type, T.LIST, '根级 Entities 保留（真可选，但不是承重件）');
      assert.ok(sch.Blocks.value.Palette && sch.Blocks.value.Data, '顺带确认没被"清理"连带删掉');
    });

    section('6. 交叉验证 A：nucleation（独立实现，wasm）');
    await check('nucleation 能读我们的文件，且逐格状态一致', () => {
      const nuc = Nucleation.fromData([...readFileSync(outPath)]);
      const d = nuc.dimensions();
      assert.deepEqual([d.x, d.y, d.z], [W, H, L], `nucleation 读到尺寸 ${d.x}×${d.y}×${d.z}`);
      let diff = 0;
      const samples = [];
      for (let y = 0; y < H; y++) {
        for (let z = 0; z < L; z++) {
          for (let x = 0; x < W; x++) {
            const mine = grid.palette[grid.data[idx(grid, x, y, z)]];
            const theirs = nuc.getBlockString(x, y, z);
            if (canon(mine) !== canon(theirs)) { diff++; if (samples.length < 3) samples.push(`(${x},${y},${z}) ${mine} ≠ ${theirs}`); }
          }
        }
      }
      assert.equal(diff, 0, `${diff} 格不一致：${samples.join(' | ')}`);
    });

    section('6. 交叉验证 B：minecraft-block-reader（独立实现）');
    await check('MBR 能读我们的文件，非空气方块逐格一致', async () => {
      const bytes = readFileSync(outPath);
      const r = await mbrRead(new Uint8Array(bytes));
      // MBR 读侧会丢掉纯空气并重算包围盒 —— 按它的语义算期望值再比对
      let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let y = 0; y < H; y++) for (let z = 0; z < L; z++) for (let x = 0; x < W; x++) {
        if (grid.data[idx(grid, x, y, z)] === 0) continue;
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
      }
      assert.deepEqual([...r.size], [maxX - minX + 1, maxY - minY + 1, maxZ - minZ + 1], 'MBR 的裁剪包围盒应为非空气范围');
      assert.equal(r.blocks.length, countNonAir(grid), 'MBR 读到的非空气块数应等于我们的');

      const wantSet = new Set();
      for (let y = 0; y < H; y++) for (let z = 0; z < L; z++) for (let x = 0; x < W; x++) {
        if (grid.data[idx(grid, x, y, z)] === 0) continue;
        wantSet.add(`${canon(grid.palette[grid.data[idx(grid, x, y, z)]])}@${x - minX},${y - minY},${z - minZ}`);
      }
      const gotSet = new Set(r.blocks.map((b) => {
        const st = r.palette[b.state];
        const props = st.properties ? Object.entries(st.properties).map(([k, v]) => `${k}=${v}`).sort().join(',') : '';
        return `${st.id}[${props}]@${b.pos[0]},${b.pos[1]},${b.pos[2]}`;
      }));
      assert.equal(gotSet.size, wantSet.size, `集合大小不同：MBR ${gotSet.size} vs 期望 ${wantSet.size}`);
      for (const k of wantSet) assert.ok(gotSet.has(k), `MBR 缺少 ${k}`);
      for (const k of gotSet) assert.ok(wantSet.has(k), `MBR 多出 ${k}`);
    });

    section('7. 负例：非法 palette 必须报错，不许静默通过（铁律 7）');
    const bad = createGrid({ x: 5, y: 1, z: 1 }, { x: 0, y: 0, z: 0 });
    set(bad, 0, 0, 0, 'minecraft:not_a_real_block');                      // 方块不存在
    set(bad, 1, 0, 0, 'minecraft:oak_stairs[facing=sideways,half=top]');  // 枚举取值非法
    set(bad, 2, 0, 0, 'minecraft:oak_stairs[bogus=1,half=top]');          // 属性名不存在
    set(bad, 3, 0, 0, 'minecraft:water[level=99]');                       // 数值越界
    set(bad, 4, 0, 0, 'minecraft:oak_leaves[persistent=maybe]');          // bool 取值非法

    await check('validateGrid 给出 ok=false 与逐条原因', () => {
      const r = validateGrid(bad, { dataVersion: DV_1_20_1 });
      assert.equal(r.ok, false);
      const joined = r.errors.map((e) => `${e.state} :: ${e.reason}`).join('\n');
      assert.match(joined, /未知方块 "not_a_real_block"/);
      assert.match(joined, /属性 "facing" 的取值 "sideways" 非法/);
      assert.match(joined, /属性 "bogus" 不属于 oak_stairs/);
      assert.match(joined, /属性 "level" 的取值 "99" 非法/);
      assert.match(joined, /属性 "persistent" 是布尔/);
      assert.equal(r.errorCells, 5, '5 个格子都非法');
    });

    await check('无属性方块写了属性也要报错（stone[bogus=1]）', () => {
      const g = createGrid({ x: 1, y: 1, z: 1 });
      set(g, 0, 0, 0, 'minecraft:stone[bogus=1]');
      const r = validateGrid(g, { dataVersion: DV_1_20_1 });
      assert.equal(r.ok, false);
      assert.match(r.errors[0].reason, /没有方块状态/);
    });

    await check('非原版命名空间与缺 dataVersion 也报错', () => {
      const g = createGrid({ x: 1, y: 1, z: 1 });
      set(g, 0, 0, 0, 'create:cogwheel');
      assert.match(validateGrid(g, { dataVersion: DV_1_20_1 }).errors[0].reason, /非原版命名空间/);
      assert.match(validateGrid(g, {}).errors[0].reason, /无法确定目标版本/);
    });

    await check('非原版命名空间先于方块查找：custom:stone / custom:oak_stairs 也报错', () => {
      const g = createGrid({ x: 2, y: 1, z: 1 });
      set(g, 0, 0, 0, 'custom:stone');
      set(g, 1, 0, 0, 'custom:oak_stairs');
      const r = validateGrid(g, { dataVersion: DV_1_20_1 });
      assert.equal(r.ok, false);
      assert.equal(r.errors.length, 2);
      for (const err of r.errors) {
        assert.match(err.reason, /非原版命名空间/);
        assert.ok(!/未知方块/.test(err.reason), err.reason);
      }
    });

    await check('正常 minecraft: 命名空间与无属性裸名状态仍通过校验', () => {
      const g = createGrid({ x: 2, y: 1, z: 1 });
      set(g, 0, 0, 0, 'minecraft:stone');
      set(g, 1, 0, 0, 'minecraft:oak_stairs');
      const r = validateGrid(g, { dataVersion: DV_1_20_1 });
      assert.equal(r.ok, true, JSON.stringify(r.errors));
    });

    await check('属性列表内空白（属性名/值/逗号/括号周围）一律报错', () => {
      const spaced = [
        'minecraft:oak_stairs[facing = east]',
        'minecraft:oak_stairs[facing= east]',
        'minecraft:oak_stairs[facing =east]',
        'minecraft:oak_stairs[facing=east, half=top]',
        'minecraft:oak_stairs[facing=east ,half=top]',
        'minecraft:oak_stairs[ facing=east]',
        'minecraft:oak_stairs[facing=east ]',
        'minecraft:oak_stairs [facing=east]',
      ];
      for (const state of spaced) {
        const g = createGrid({ x: 1, y: 1, z: 1 });
        set(g, 0, 0, 0, state);
        const r = validateGrid(g, { dataVersion: DV_1_20_1 });
        assert.equal(r.ok, false, state);
        assert.match(r.errors[0].reason, /属性列表.*不允许空白/, `${state} => ${r.errors[0].reason}`);
      }
      const g = createGrid({ x: 1, y: 1, z: 1 });
      set(g, 0, 0, 0, 'minecraft:oak_stairs[facing=east,half=top]');
      assert.equal(validateGrid(g, { dataVersion: DV_1_20_1 }).ok, true);
    });

    await check('writeSchem 默认校验：非法 grid 直接抛 SchemValidationError', () => {
      assert.throws(() => writeSchem(bad, { dataVersion: DV_1_20_1 }), (e) => {
        assert.ok(e instanceof SchemValidationError);
        assert.ok(Array.isArray(e.errors) && e.errors.length >= 3);
        return true;
      });
    });

    await check('writeSchem 缺 dataVersion 直接抛（铁律 6）', () => {
      assert.throws(() => writeSchem(grid, {}), (e) => e instanceof SchemError && /dataVersion/.test(e.message));
      assert.throws(() => writeSchem(grid, { dataVersion: 0 }), SchemError);
    });

    const badPath = path.join(tmp, 'bad.schem');
    writeFileSync(badPath, writeSchem(bad, { dataVersion: DV_1_20_1, validate: false }));

    await check('`node src/validate.mjs <bad.schem>` 退出码 1（契约 §6 的 L3 验收项）', () => {
      const res = spawnSync(process.execPath, ['src/validate.mjs', badPath], { cwd: ROOT, encoding: 'utf8' });
      assert.equal(res.error, undefined, `spawn 失败：${res.error?.message}`);
      assert.equal(res.status, 1, `期望退出码 1，实际 ${res.status}\nstderr: ${res.stderr}`);
      assert.match(res.stderr, /未知方块/);
    });

    await check('`--json` 模式下退出码 1 且 ok=false', () => {
      const res = spawnSync(process.execPath, ['src/validate.mjs', badPath, '--json'], { cwd: ROOT, encoding: 'utf8' });
      assert.equal(res.status, 1);
      const out = JSON.parse(res.stdout);
      assert.equal(out.ok, false);
      assert.ok(out.errors.length >= 3);
    });

    await check('合法文件直接跑 validate.mjs 退出码 0', () => {
      const res = spawnSync(process.execPath, ['src/validate.mjs', outPath], { cwd: ROOT, encoding: 'utf8' });
      assert.equal(res.status, 0, `期望 0，实际 ${res.status}\nstderr: ${res.stderr}`);
      assert.match(res.stdout, /^OK /);
    });

    await check('cli.mjs check <bad.schem> 也退出码 1（cli 已存在时才跑）', () => {
      if (!existsSync(path.join(ROOT, 'src/cli.mjs'))) {
        console.log('      （src/cli.mjs 尚未就位，跳过；validate.mjs 的直接运行已覆盖退出码 1）');
        return;
      }
      const res = spawnSync(process.execPath, ['src/cli.mjs', 'check', badPath], { cwd: ROOT, encoding: 'utf8' });
      assert.equal(res.status, 1, `期望退出码 1，实际 ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    });

    section('8. 其它契约点');
    await check('读不了的文件必须抛，不返回空网格', () => {
      assert.throws(() => readSchem(Buffer.from('definitely not nbt')), SchemError);
      assert.throws(() => readSchem(Buffer.from([0x1f, 0x8b, 0x00, 0x01, 0x02])), SchemError);
      assert.throws(() => readSchem(Buffer.alloc(2)), SchemError);
      const truncated = buf.subarray(0, 40);
      assert.throws(() => readSchem(truncated), SchemError);
    });

    await check('v2 平铺根（根名 Schematic + Palette/BlockData）也能读', () => {
      const pal = Object.create(null);
      grid.palette.forEach((s, i) => { pal[s] = { type: T.INT, value: i }; });
      const v2 = {
        name: 'Schematic', // v2：根名就叫 Schematic
        value: {
          Version: { type: T.INT, value: 2 },
          DataVersion: { type: T.INT, value: DV_1_20_1 },
          Width: { type: T.SHORT, value: W },
          Height: { type: T.SHORT, value: H },
          Length: { type: T.SHORT, value: L },
          Offset: { type: T.INT_ARRAY, value: [ORIGIN.x, ORIGIN.y, ORIGIN.z] },
          Palette: { type: T.COMPOUND, value: pal },
          BlockData: { type: T.BYTE_ARRAY, value: dataBytes },
        },
      };
      const g2 = readSchem(zlib.gzipSync(nbtEncode(v2)), {});
      assert.deepEqual({ ...g2.size }, { x: W, y: H, z: L });
      assert.deepEqual({ ...g2.origin }, ORIGIN);
      assert.equal(g2.originFrom, 'offset', '外部文件没有 mc-build.origin 时，回退用 Offset');
      assert.equal(g2.formatVersion, 2);
      assert.equal(countNonAir(g2), countNonAir(grid));
    });

    await check('外部文件带 Metadata.WEOffset*（v1/v2 老写法）也能还原 origin', () => {
      const pal = Object.create(null);
      pal['minecraft:air'] = { type: T.INT, value: 0 };
      const legacy = {
        name: 'Schematic',
        value: {
          Version: { type: T.INT, value: 2 },
          Width: { type: T.SHORT, value: 1 },
          Height: { type: T.SHORT, value: 1 },
          Length: { type: T.SHORT, value: 1 },
          Palette: { type: T.COMPOUND, value: pal },
          BlockData: { type: T.BYTE_ARRAY, value: Buffer.from([0]) },
          Metadata: {
            type: T.COMPOUND,
            value: {
              WEOffsetX: { type: T.INT, value: 7 },
              WEOffsetY: { type: T.INT, value: -3 },
              WEOffsetZ: { type: T.INT, value: 11 },
            },
          },
        },
      };
      const g3 = readSchem(zlib.gzipSync(nbtEncode(legacy)), {});
      assert.deepEqual({ ...g3.origin }, { x: 7, y: -3, z: 11 });
      assert.equal(g3.originFrom, 'weoffset');
    });

    await check('DataVersion=3465 → 1.20.1；不认识的值返回 null', () => {
      assert.equal(versionStringOfDataVersion(DV_1_20_1), '1.20.1');
      assert.equal(versionStringOfDataVersion(999999), null);
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log('');
  if (failed.length > 0) {
    console.error(`FAIL schem：${failed.length} 项未过（通过 ${passed} 项）`);
    for (const [name, e] of failed) console.error(`  - ${name}: ${e.message}`);
    process.exit(1);
  }
  console.log(`（通过 ${passed} 项）`);
  console.log('OK schem');
};

main().catch((e) => {
  console.error('测试脚本内部错误：', e);
  process.exit(1);
});

/**
 * L3：VoxelGrid ⇄ `.schem`（Sponge Schematic **v3**）读写。见 README.md「分层契约」。
 *
 * 格式落点（每条都有实现侧证据）：
 *  - 根：**无名根** → 子复合 `Schematic`（v2 是平铺根且根名就叫 `Schematic`，别混）
 *    证据：WorldEdit SpongeSchematicV3Writer.java:63-65；EngineHub schematicjs loader.js:16-19
 *  - `Version`=3(int)、`DataVersion`(int, **必填**)、`Width`/`Height`/`Length`(**short**)、`Offset`(int[3])
 *  - `Blocks` = { `Palette`(状态串→下标, compound of int), `Data`(varint 字节流, byteArray), `BlockEntities`(list) }
 *    证据：spec v3 字段表 schematic-3.md:103/180-181；WorldEdit V3Writer:142/236-237；V3Reader:138/140/145
 *  - 字段名是 `Palette`；`BlockPalette` 在任何实现里都不存在（规范修订记录写错了）
 *  - 索引顺序 `x + z*Width + y*Width*Length`，与 IR 的 idx() 完全一致 → data 可直接搬运
 *  - 落盘 GZip
 *
 * `Offset` 的取值：**恒为 `[0,0,0]`**。
 *  - WE 粘贴落点公式（WorldEdit 源码级确认）：
 *    `world = (clipboard坐标 - clipboard.origin) + to`，`to` = 玩家放置点；
 *    且 v3 里 region 最小角 = `Offset + Origin` ⇒ **局部第 0 格落在 `玩家位置 + Offset`**。
 *  - 脚本用绝对世界坐标，origin 可能是 (103,60,102) 这种值。若把它写进 Offset，
 *    用户站在 (500,70,500) 敲 `//paste`，建筑会飞到 (603,130,602)——每次粘贴都会踩。
 *    人的预期是"建筑落在脚底下" ⇒ Offset 必须是 0。
 *  - "原本在世界哪个位置"改由 Metadata 承担，**完全不碰粘贴落点**：
 *    `Metadata["mc-build.origin"]` = int[3]（我们自己的无损来源，往返自检靠它还原 origin）。
 *    故意**不写** `Metadata.WorldEdit.Origin`——该键语义未经实测（是否影响普通 `//paste`），
 *    而它一旦被读就会静默破坏"落在脚下"。待"真实 WorldEdit 加载产物"验证通过后，
 *    再以显式开关 `--write-we-origin` 加回。见 buildMetadata 注释。
 *
 * 我们写的 Metadata 键（都在 `mc-build.*` 与 `Tool` 命名空间下，不碰 WE 的键）：
 *  - `mc-build.origin`         int[3]  —— 原始世界位置（信息用，不影响粘贴）
 *  - `mc-build.lowConfidence`  int[3N] —— L2 不确定格子，**局部 grid 坐标**，保序；缺省不写
 *  - `Tool` / `Name` / `Author` / `Description`
 *
 * owner: io-smith（本文件由 format-libs 按 task-9 交付）
 */

import zlib from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';
import { createGrid, intern } from './ir.mjs';
import { validateGrid, blocksByNameOf } from './validate.mjs';

export const SCHEM_VERSION = 3;

/** 我们把 IR 的 origin 存在 Metadata 的这个键里（int[3]），不占用 Offset。 */
export const ORIGIN_META_KEY = 'mc-build.origin';

/**
 * L2 `inferStates` 返回的 `lowConfidence` 格子，存在这个键里（平铺 int[3N]）。
 *
 * **坐标语义：局部（grid）坐标**，与渲染层 highlight、IR 的 `idx()` 同一套坐标系，
 * 与 `origin`（世界坐标）无关。这样即使之后改了粘贴/原点约定，这批标记依然有效。
 * 顺序按传入顺序保留。缺省时**不写这个键**（向后兼容）。
 */
export const LOW_CONFIDENCE_META_KEY = 'mc-build.lowConfidence';

/** NBT tag id。 */
export const TAG = Object.freeze({
  END: 0, BYTE: 1, SHORT: 2, INT: 3, LONG: 4, FLOAT: 5, DOUBLE: 6,
  BYTE_ARRAY: 7, STRING: 8, LIST: 9, COMPOUND: 10, INT_ARRAY: 11, LONG_ARRAY: 12,
});

/** 格式/结构错误（读不了、字段缺失、越界……）。cli.mjs 捕获后打印并退出 1。 */
export class SchemError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SchemError';
  }
}

/** 校验失败（铁律 7）。`.errors` 是有上限的 [{state, reason}]。 */
export class SchemValidationError extends Error {
  constructor(message, errors = []) {
    super(message);
    this.name = 'SchemValidationError';
    this.errors = errors;
  }
}

// ─────────────────────────── NBT 值构造 ───────────────────────────

const int = (v) => ({ t: TAG.INT, v });
const short = (v) => ({ t: TAG.SHORT, v });
const str = (v) => ({ t: TAG.STRING, v });
const byteArray = (v) => ({ t: TAG.BYTE_ARRAY, v });
const intArray = (v) => ({ t: TAG.INT_ARRAY, v });
const compound = (v) => ({ t: TAG.COMPOUND, v });
const list = (elem, v) => ({ t: TAG.LIST, elem, v });
const byte = (v) => ({ t: TAG.BYTE, v });

// ─────────────────────────── NBT 编码 ───────────────────────────

class ByteWriter {
  constructor(cap = 8192) {
    this.buf = Buffer.allocUnsafe(cap);
    this.len = 0;
  }

  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const next = Buffer.allocUnsafe(cap);
    this.buf.copy(next, 0, 0, this.len);
    this.buf = next;
  }

  u8(v) { this.ensure(1); this.buf[this.len++] = v & 0xff; }
  u16(v) { this.ensure(2); this.buf.writeUInt16BE(v & 0xffff, this.len); this.len += 2; }
  i32(v) { this.ensure(4); this.buf.writeInt32BE(v | 0, this.len); this.len += 4; }
  i64(v) { this.ensure(8); this.buf.writeBigInt64BE(BigInt(v), this.len); this.len += 8; }
  f32(v) { this.ensure(4); this.buf.writeFloatBE(v, this.len); this.len += 4; }
  f64(v) { this.ensure(8); this.buf.writeDoubleBE(v, this.len); this.len += 8; }

  /** NBT 字符串：uint16 字节长度 + UTF-8。 */
  utf(s) {
    const b = Buffer.from(String(s), 'utf8');
    if (b.length > 0xffff) throw new SchemError(`NBT 字符串过长（${b.length} 字节）`);
    this.u16(b.length);
    this.bytes(b);
  }

  bytes(b) { this.ensure(b.length); b.copy(this.buf, this.len); this.len += b.length; }

  toBuffer() { return Buffer.from(this.buf.subarray(0, this.len)); }
}

function writePayload(w, tag) {
  switch (tag.t) {
    case TAG.BYTE: w.u8(tag.v); break;
    case TAG.SHORT: w.u16(tag.v); break;
    case TAG.INT: w.i32(tag.v); break;
    case TAG.LONG: w.i64(tag.v); break;
    case TAG.FLOAT: w.f32(tag.v); break;
    case TAG.DOUBLE: w.f64(tag.v); break;
    case TAG.BYTE_ARRAY: {
      const b = Buffer.isBuffer(tag.v) ? tag.v : Buffer.from(tag.v);
      w.i32(b.length);
      w.bytes(b);
      break;
    }
    case TAG.STRING: w.utf(tag.v); break;
    case TAG.LIST: {
      w.u8(tag.elem);
      w.i32(tag.v.length);
      for (const el of tag.v) writePayload(w, el);
      break;
    }
    case TAG.COMPOUND: {
      for (const [k, v] of Object.entries(tag.v)) writeTag(w, k, v);
      w.u8(TAG.END);
      break;
    }
    case TAG.INT_ARRAY: {
      w.i32(tag.v.length);
      for (const n of tag.v) w.i32(n);
      break;
    }
    case TAG.LONG_ARRAY: {
      w.i32(tag.v.length);
      for (const n of tag.v) w.i64(n);
      break;
    }
    default:
      throw new SchemError(`不支持的 NBT tag: ${tag.t}`);
  }
}

function writeTag(w, name, tag) {
  w.u8(tag.t);
  w.utf(name);
  writePayload(w, tag);
}

/**
 * 编码一棵以 root（compound）为根的 NBT 树（**不压缩**）。
 * @param {{type?:number,name:string,value:object}} root
 * @returns {Buffer}
 */
export function encodeNbt(root) {
  const tag = root.type === TAG.COMPOUND || root.type === undefined
    ? compound(root.value)
    : root;
  const w = new ByteWriter();
  writeTag(w, root.name ?? '', tag);
  return w.toBuffer();
}

// ─────────────────────────── NBT 解码 ───────────────────────────

class ByteReader {
  constructor(buf) { this.buf = buf; this.off = 0; }

  need(n) {
    if (this.off + n > this.buf.length) {
      throw new SchemError(`NBT 数据在偏移 ${this.off} 处意外结束（还差 ${n - (this.buf.length - this.off)} 字节）`);
    }
  }

  u8() { this.need(1); return this.buf[this.off++]; }
  u16() { this.need(2); const v = this.buf.readUInt16BE(this.off); this.off += 2; return v; }
  i32() { this.need(4); const v = this.buf.readInt32BE(this.off); this.off += 4; return v; }
  i64() { this.need(8); const v = this.buf.readBigInt64BE(this.off); this.off += 8; return v; }
  f32() { this.need(4); const v = this.buf.readFloatBE(this.off); this.off += 4; return v; }
  f64() { this.need(8); const v = this.buf.readDoubleBE(this.off); this.off += 8; return v; }
  bytes(n) { this.need(n); const v = Buffer.from(this.buf.subarray(this.off, this.off + n)); this.off += n; return v; }

  utf() {
    const n = this.u16();
    return this.bytes(n).toString('utf8');
  }
}

function readPayload(r, t) {
  switch (t) {
    case TAG.BYTE: return r.u8() << 24 >> 24;
    case TAG.SHORT: return r.u16() << 16 >> 16;
    case TAG.INT: return r.i32();
    case TAG.LONG: return r.i64();
    case TAG.FLOAT: return r.f32();
    case TAG.DOUBLE: return r.f64();
    case TAG.BYTE_ARRAY: { const n = r.i32(); return r.bytes(n); }
    case TAG.STRING: return r.utf();
    case TAG.LIST: {
      const elem = r.u8();
      const n = r.i32();
      if (n < 0) throw new SchemError(`NBT list 长度为负（${n}）`);
      const out = [];
      for (let i = 0; i < n; i++) out.push(readPayload(r, elem));
      return out;
    }
    case TAG.COMPOUND: {
      const out = Object.create(null);
      for (;;) {
        const t2 = r.u8();
        if (t2 === TAG.END) break;
        const name = r.utf();
        out[name] = readPayload(r, t2);
      }
      return out;
    }
    case TAG.INT_ARRAY: {
      const n = r.i32();
      if (n < 0) throw new SchemError(`NBT int array 长度为负（${n}）`);
      const out = new Array(n);
      for (let i = 0; i < n; i++) out[i] = r.i32();
      return out;
    }
    case TAG.LONG_ARRAY: {
      const n = r.i32();
      if (n < 0) throw new SchemError(`NBT long array 长度为负（${n}）`);
      const out = new Array(n);
      for (let i = 0; i < n; i++) out[i] = r.i64();
      return out;
    }
    default:
      throw new SchemError(`未知 NBT tag 类型 ${t}`);
  }
}

/**
 * 解码 NBT（**不自动解压**）。返回带类型信息的树：{ type, name, value }，
 * 其中 compound → 无原型对象，list → 数组，byteArray → Buffer，其余为 JS 原始值。
 */
/** 读带类型的 payload（结构与 encoder 的 tag 完全一致）——用于无损保留 BlockEntities。 */
function readPayloadTag(r, t) {
  switch (t) {
    case TAG.BYTE: return { t, v: r.u8() << 24 >> 24 };
    case TAG.SHORT: return { t, v: r.u16() << 16 >> 16 };
    case TAG.INT: return { t, v: r.i32() };
    case TAG.LONG: return { t, v: r.i64() };
    case TAG.FLOAT: return { t, v: r.f32() };
    case TAG.DOUBLE: return { t, v: r.f64() };
    case TAG.BYTE_ARRAY: { const n = r.i32(); return { t, v: Buffer.from(r.bytes(n)) }; }
    case TAG.STRING: return { t, v: r.utf() };
    case TAG.LIST: {
      const elem = r.u8();
      const n = r.i32();
      if (n < 0) throw new SchemError(`NBT list 长度为负（${n}）`);
      const v = [];
      for (let i = 0; i < n; i++) v.push(readPayloadTag(r, elem));
      return { t, elem, v };
    }
    case TAG.COMPOUND: {
      const v = Object.create(null);
      for (;;) {
        const t2 = r.u8();
        if (t2 === TAG.END) break;
        const name = r.utf();
        v[name] = readPayloadTag(r, t2);
      }
      return { t, v };
    }
    case TAG.INT_ARRAY: {
      const n = r.i32();
      const v = new Array(n);
      for (let i = 0; i < n; i++) v[i] = r.i32();
      return { t, v };
    }
    case TAG.LONG_ARRAY: {
      const n = r.i32();
      const v = new Array(n);
      for (let i = 0; i < n; i++) v[i] = r.i64();
      return { t, v };
    }
    default:
      throw new SchemError(`未知 NBT tag 类型 ${t}`);
  }
}

/** 解出**带类型**的 NBT 树（保留 byte/short/int 的区别，可原样再编码）。 */
export function decodeNbtTyped(buf) {
  const r = new ByteReader(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
  const type = r.u8();
  if (type !== TAG.COMPOUND) throw new SchemError(`NBT 根不是 compound（tag=${type}）`);
  const name = r.utf();
  const value = readPayloadTag(r, TAG.COMPOUND);
  return { type: TAG.COMPOUND, name, value };
}

/**
 * 普通 JS 值 → NBT tag（脚本侧写方块实体用，D28）。
 * 规则：string→STRING；整数→INT；小数→DOUBLE；boolean→BYTE；数组→LIST（元素类型取首项）；
 * 对象→COMPOUND（null/undefined 键跳过）。要精确控制类型用转义对象：
 *   {__byte:1} {__short:2} {__long:3} {__float:1.5} {__double:2.5}
 *   {__byteArray:[...]} {__intArray:[...]}
 */
export function plainToNbtTag(v) {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) {
    const tags = v.map(plainToNbtTag).filter(Boolean);
    const elem = tags.length ? tags[0].t : TAG.STRING;
    return { t: TAG.LIST, elem, v: tags };
  }
  if (typeof v === 'object') {
    if ('__byte' in v) return { t: TAG.BYTE, v: Number(v.__byte) | 0 };
    if ('__short' in v) return { t: TAG.SHORT, v: Number(v.__short) | 0 };
    if ('__long' in v) return { t: TAG.LONG, v: BigInt(v.__long) };
    if ('__float' in v) return { t: TAG.FLOAT, v: Number(v.__float) };
    if ('__double' in v) return { t: TAG.DOUBLE, v: Number(v.__double) };
    if ('__byteArray' in v) return { t: TAG.BYTE_ARRAY, v: Buffer.from(v.__byteArray) };
    if ('__intArray' in v) return { t: TAG.INT_ARRAY, v: v.__intArray.map(Number) };
    const out = Object.create(null);
    for (const [k, val] of Object.entries(v)) {
      const tag = plainToNbtTag(val);
      if (tag) out[k] = tag;
    }
    return { t: TAG.COMPOUND, v: out };
  }
  if (typeof v === 'string') return { t: TAG.STRING, v };
  if (typeof v === 'boolean') return { t: TAG.BYTE, v: v ? 1 : 0 };
  if (typeof v === 'number') return Number.isInteger(v) ? { t: TAG.INT, v } : { t: TAG.DOUBLE, v };
  if (typeof v === 'bigint') return { t: TAG.LONG, v };
  return { t: TAG.STRING, v: String(v) };
}

export function decodeNbt(buf) {
  const r = new ByteReader(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
  const type = r.u8();
  if (type !== TAG.COMPOUND) throw new SchemError(`NBT 根不是 compound（tag=${type}）`);
  const name = r.utf();
  const value = readPayload(r, TAG.COMPOUND);
  return { type: TAG.COMPOUND, name, value, bytesRead: r.off };
}

// ─────────────────────────── varint ───────────────────────────

/** Minecraft VarInt（LEB128，无符号）：7 位一组，最高位续位。下标 ≤65535 时 ≤3 字节。 */
export function writeVarint(w, value) {
  let v = value >>> 0;
  for (;;) {
    if ((v & ~0x7f) === 0) { w.u8(v); return; }
    w.u8((v & 0x7f) | 0x80);
    v >>>= 7;
  }
}

/** 解码 varint 字节流。返回 Int32Array（长度 = count）。 */
export function readVarints(buf, count) {
  const out = new Int32Array(count);
  let i = 0;
  for (let n = 0; n < count; n++) {
    let value = 0;
    let shift = 0;
    for (;;) {
      if (i >= buf.length) throw new SchemError(`varint 流在 ${i} 字节处提前结束（需要 ${count} 个值）`);
      const b = buf[i++];
      value |= (b & 0x7f) << shift;
      if ((b & 0x80) !== 0x80) break;
      shift += 7;
      if (shift > 28) throw new SchemError(`varint 过大（偏移 ${i}，疑似文件损坏）`);
    }
    out[n] = value >>> 0;
  }
  if (i !== buf.length) throw new SchemError(`Data 长度与尺寸不符：解码 ${count} 个值用了 ${i} 字节，共 ${buf.length} 字节`);
  return out;
}

// ─────────────────────────── 写 ───────────────────────────

function requireDataVersion(v) {
  if (!Number.isInteger(v) || v <= 0) {
    throw new SchemError(
      `writeSchem: 必须显式传入合法的 dataVersion（拿到 ${JSON.stringify(v)}）。` +
      '契约铁律 6：禁止用库默认值（nucleation 默认 1343 = 1.12.2 是陷阱）。例：1.20.1 → 3465',
    );
  }
  return v;
}

function checkDimension(name, v) {
  if (!Number.isInteger(v) || v <= 0) throw new SchemError(`writeSchem: ${name} 非法（${v}）`);
  if (v > 0xffff) throw new SchemError(`writeSchem: ${name}=${v} 超出 unsigned short 上限 65535`);
  return v;
}

/**
 * 归一化 lowConfidence：`[{x,y,z}]`（**局部坐标**）→ 平铺 int[3N]。
 * 返回 null 表示"不写这个键"（未传 / 空数组）。
 */
function normalizeLowConfidence(list, where) {
  if (list === undefined || list === null) return null;
  if (!Array.isArray(list)) {
    throw new SchemError(`writeSchem: ${where} 必须是 [{x,y,z}] 数组（拿到 ${typeof list}）`);
  }
  if (list.length === 0) return null;
  const flat = new Array(list.length * 3);
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (!p || !Number.isInteger(p.x) || !Number.isInteger(p.y) || !Number.isInteger(p.z)) {
      throw new SchemError(`writeSchem: ${where}[${i}] 必须是整数局部坐标 {x,y,z}（拿到 ${JSON.stringify(p)}）`);
    }
    flat[i * 3] = p.x;
    flat[i * 3 + 1] = p.y;
    flat[i * 3 + 2] = p.z;
  }
  return flat;
}

/**
 * 混和基数还原方块的**默认属性键值对**，顺序与 minecraft-data 的 block.states 一致。
 *
 * minecraft-data 里扁平化（1.13+）方块的 stateId = minStateId + Σ(index_i × Π_{j>i} num_values_j)，
 * 所以 `defaultState - minStateId` 可以按 num_values 从后往前逐位除回来，得到每个属性的下标。
 * bool 的下标约定：0 = 'true'，1 = 'false'（与 prismarine-schematic `states.js` 的 parseValue 一致；
 * 已用已知原版默认值交叉验证：oak_log→axis=y、oak_leaves→distance=7,persistent=false、water→level=0）。
 *
 * @returns {[string,string][]|null} 无属性方块返回 []；缺默认状态无法还原时返回 null
 */
function defaultProperties(block) {
  const states = block.states ?? [];
  if (states.length === 0) return [];
  if (!Number.isInteger(block.defaultState) || !Number.isInteger(block.minStateId)) return null;
  let rest = block.defaultState - block.minStateId;
  const idx = new Array(states.length);
  for (let i = states.length - 1; i >= 0; i--) {
    const n = states[i].num_values || 1;
    idx[i] = rest % n;
    rest = Math.floor(rest / n);
  }
  return states.map((s, i) => {
    const raw = Array.isArray(s.values) && s.values.length > 0
      ? s.values[idx[i]]
      : (s.type === 'bool' ? (idx[i] === 0 ? 'true' : 'false') : String(idx[i]));
    return [s.name, String(raw)];
  });
}

/**
 * 状态串头部 → 原版方块名：只接受无命名空间或 `minecraft:` 前缀。
 * 其它命名空间返回 null——原版方块表不描述它们，不能套用同名方块补全。
 */
function vanillaBlockName(head) {
  const colon = head.indexOf(':');
  if (colon === -1) return head;
  return head.slice(0, colon) === 'minecraft' ? head.slice(colon + 1) : null;
}

/** 裸名 → 完整默认状态串；无属性/未知方块/非原版命名空间/无法还原时原样返回。 */
export function expandBareState(state, blocksByName) {
  if (typeof state !== 'string' || state.includes('[')) return state;
  if (!blocksByName) return state;
  const name = vanillaBlockName(state);
  if (name === null) return state;
  const block = blocksByName[name];
  if (!block) return state;
  const props = defaultProperties(block);
  if (props === null || props.length === 0) return state;
  return `${state}[${props.map(([key, value]) => `${key}=${value}`).join(',')}]`;
}

/** 校验属性取值是否落在 minecraft-data 对该属性的定义内（bool / 枚举 / 整数）。 */
function isValidPropertyValue(def, value) {
  if (def.type === 'bool') return value === 'true' || value === 'false';
  if (Array.isArray(def.values) && def.values.length > 0) {
    return def.values.some((allowed) => String(allowed) === value);
  }
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n < (def.num_values ?? 0);
}

/**
 * 把方块状态串补全为**完整规范状态**：包含全部属性与默认值，属性顺序按
 * minecraft-data 的 block.states；已写出的属性值保留；裸名沿用 expandBareState。
 * 只补全原版命名空间（`minecraft:` 前缀或无命名空间）。
 *
 * 未知方块名/未知属性/非法取值/畸形状态/非原版命名空间/无法还原默认值时
 * **原样返回**，不猜测、不抛错——交给校验层或调用方处理。
 *
 * 与 expandBareState 的区别：本函数还补全只写了一部分属性的状态串，
 * 供施工计划输出 blocks[].fullState；`.schem` 写出仍走 expandBareState（只展开裸名）。
 *
 * @param {string} state
 * @param {object|null|undefined} blocksByName minecraft-data 的 blocksByName
 * @returns {string}
 */
export function completeStateString(state, blocksByName) {
  if (typeof state !== 'string' || !blocksByName) return state;
  const open = state.indexOf('[');
  if (open === -1) return expandBareState(state, blocksByName);
  if (!state.endsWith(']')) return state;
  const propText = state.slice(open + 1, -1);
  if (propText.length === 0 || propText.includes('[') || propText.includes(']')) return state;
  const head = state.slice(0, open);
  const name = vanillaBlockName(head);
  if (name === null) return state;
  const block = blocksByName[name];
  if (!block) return state;
  const defs = block.states ?? [];
  if (defs.length === 0) return state;
  const defaults = defaultProperties(block);
  if (defaults === null) return state;

  const provided = new Map();
  for (const raw of propText.split(',')) {
    const pair = raw.trim();
    const eq = pair.indexOf('=');
    if (eq === -1) return state;
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (key.length === 0 || value.length === 0 || provided.has(key)) return state;
    const def = defs.find((d) => d.name === key);
    if (!def || !isValidPropertyValue(def, value)) return state;
    provided.set(key, value);
  }

  const props = defaults.map(([key, fallback]) => `${key}=${provided.get(key) ?? fallback}`);
  return `${head}[${props.join(',')}]`;
}

/**
 * 写入前的 palette 规范化（Sponge 规范只说"**没有属性**的方块可以省方括号"，
 * 没说可以省掉默认属性；裸名的含义还依赖读取端版本的默认值，所以不写裸名）。
 *
 *  1. 有属性的方块：裸名 → 完整默认状态串
 *  2. 展开后可能与已有条目**撞车**（真实数据里就有：chinese-hall 同时有
 *     `minecraft:deepslate_tile_stairs` 与它的默认完整态），此时合并下标并重映射 data，
 *     保证写出的 Palette 无重复键（重复键会让 NBT compound 覆盖，data 指到空下标）
 *
 * 读取端仍然宽容：别人写的裸名照读（见 readSchem）。
 * @returns {{palette:string[], remap:Int32Array, expandedCount:number, mergedCount:number}}
 */
export function normalizePalette(palette, dataVersion) {
  const info = blocksByNameOf(dataVersion);
  const out = [];
  const seen = new Map();
  const remap = new Int32Array(palette.length);
  let expandedCount = 0;
  let mergedCount = 0;
  for (let i = 0; i < palette.length; i++) {
    const raw = palette[i];
    const state = expandBareState(raw, info?.blocksByName);
    if (state !== raw) expandedCount++;
    let ni = seen.get(state);
    if (ni === undefined) {
      ni = out.length;
      out.push(state);
      seen.set(state, ni);
    } else {
      mergedCount++;   // 本条目与已有条目同态（裸名展开撞上完整态时会发生）
    }
    remap[i] = ni;
  }
  return { palette: out, remap, expandedCount, mergedCount };
}

/**
 * 组装 Metadata：origin 走这里（不占 Offset），名字/作者可选。
 *
 * 故意**不写** `Metadata.WorldEdit.Origin`：那个键的语义（是否也参与普通 `//paste` 的落点）
 * 本机没有 MC 服务端可验证，而它一旦被读就会静默破坏"建筑落在脚下"。
 * 等补上"真实 WorldEdit 加载一次产物"的验证、确认它只影响 `-o` 之后，
 * 再以显式开关 `--write-we-origin` 加回。原始位置没丢：`mc-build.origin` 里都有。
 */
function buildMetadata(origin, lowConfidence, metadata = {}) {
  const md = Object.create(null);
  if (metadata.name) md.Name = str(metadata.name);
  if (metadata.author) md.Author = str(metadata.author);
  if (metadata.description) md.Description = str(metadata.description);
  md.Tool = str('mc-build');
  md[ORIGIN_META_KEY] = intArray([origin.x | 0, origin.y | 0, origin.z | 0]);
  const lc = normalizeLowConfidence(lowConfidence, 'lowConfidence');
  if (lc) md[LOW_CONFIDENCE_META_KEY] = intArray(lc);
  return md;
}

/** 组装 Sponge v3 的 NBT 树（未压缩）。 */
/** 告示牌四行的 JSON 文本组件（1.20+ 的 front_text.messages 是字符串列表）。 */
function signTextTag(lines) {
  const msgs = Array.from({ length: 4 }, (_, i) => {
    const t = lines?.[i] ?? '';
    return str(JSON.stringify({ text: String(t) }));
  });
  return compound({
    messages: list(TAG.STRING, msgs),
    color: str('black'),
    has_glowing_text: byte(0),
  });
}

/** grid.blockEntities（局部坐标）→ Sponge v3 的 BlockEntities 列表（D28）。
 *  优先用 `be.nbt`（带类型的完整 NBT，原样写回）；老式 sign 记录（front_text 数组）走兼容分支。 */
function buildBlockEntities(grid) {
  const out = [];
  for (const be of grid.blockEntities ?? []) {
    const pos = intArray([be.x | 0, be.y | 0, be.z | 0]);
    const id = be.id ?? (be.kind === 'sign' ? 'minecraft:sign' : 'minecraft:unknown');
    const body = Object.create(null);
    if (be.nbt && typeof be.nbt === 'object') Object.assign(body, be.nbt);
    if (!be.nbt && (id === 'minecraft:sign' || be.kind === 'sign')) {
      body.front_text = signTextTag(be.front_text ?? be.text ?? []);
      body.back_text = signTextTag(be.back_text ?? []);
      body.is_waxed = byte(be.waxed ? 1 : 0);
    }
    out.push(compound({ Id: str(id), Pos: pos, ...body }));
  }
  return out;
}

/**
 * v2 / v3 共用的方块负载：palette 规范化 + varint 方块数据。
 * 两种格式的 **palette 字符串、varint 数组、索引顺序完全一致**
 * （`x + z*W + y*W*L`，与 `src/ir.mjs` 相同），差的只是外面那层 NBT 结构。
 */
function buildPayload(grid, dataVersion) {
  const { x: W, y: H, z: L } = grid.size;
  checkDimension('Width', W);
  checkDimension('Height', H);
  checkDimension('Length', L);

  const n = W * H * L;
  if (!grid.data || grid.data.length !== n) {
    throw new SchemError(`writeSchem: data 长度 ${grid.data?.length} ≠ Width*Height*Length=${n}`);
  }

  // 写入前规范化 palette：裸名 → 完整默认状态串，并合并撞车条目（见 normalizePalette 注释）
  const { palette: filePalette, remap } = normalizePalette(grid.palette, dataVersion);

  const paletteTag = Object.create(null);
  for (let i = 0; i < filePalette.length; i++) {
    const state = filePalette[i];
    if (typeof state !== 'string' || state.length === 0) {
      throw new SchemError(`writeSchem: palette[${i}] 不是合法状态串（${JSON.stringify(state)}）`);
    }
    paletteTag[state] = int(i);
  }

  const w = new ByteWriter(Math.max(1024, n + 512));
  for (let i = 0; i < n; i++) {
    const pi = grid.data[i];
    if (pi >= grid.palette.length) {
      throw new SchemError(`writeSchem: data[${i}]=${pi} 超出 palette 长度 ${grid.palette.length}`);
    }
    writeVarint(w, remap[pi]);
  }

  return {
    W, H, L, n,
    filePalette,
    paletteTag,
    dataBytes: w.toBuffer(),
    origin: grid.origin ?? { x: 0, y: 0, z: 0 },
  };
}

function buildSchematicNbt(grid, { dataVersion, lowConfidence, metadata } = {}) {
  const { W, H, L, paletteTag, dataBytes, origin } = buildPayload(grid, dataVersion);

  const blocks = {
    Palette: compound(paletteTag),
    Data: byteArray(dataBytes),

    // ⚠️ 这个空列表**不是冗余，是承重的，别删**：
    //   WorldEdit 7.3.3 / 7.3.4 / 7.3.5 / 7.3.6 用 `blockContainer.getListTag("BlockEntities")`（**必填**），
    //   缺了这个 tag 直接崩 `java.util.NoSuchElementException: No tag under the name 'BlockEntities' exists`；
    //   7.3.7 起才改为 `findListTag`（可省）。Sponge 规范写它是可选，但老版 WE 比规范严。
    //   真机实测（WE 7.3.3 与 7.3.19 全矩阵，含"删掉我们的 BlockEntities → 崩"的反向验证）。
    // D28：告示牌文字（setSign）作为方块实体写进来；空列表是老版 WE 的承重 tag（见上）
    BlockEntities: list(TAG.COMPOUND, buildBlockEntities(grid)),
  };

  const schematic = {
    Version: int(SCHEM_VERSION),
    DataVersion: int(dataVersion),
    Width: short(W),
    Height: short(H),
    Length: short(L),
    // 恒为 0：局部第 0 格落在"玩家位置 + Offset"，写 origin 会让建筑在粘贴时飞走
    Offset: intArray([0, 0, 0]),
    Blocks: compound(blocks),

    // 根级 Entities 在 WE 7.3.3 与 7.3.19 上缺失都能读（真·可选），保留它是为了对齐规范示例与其他读取端；
    // 与上面 BlockEntities 不同，它不是承重的。
    Entities: list(TAG.COMPOUND, []),
    Metadata: compound(buildMetadata(origin, lowConfidence, metadata)),
  };

  return { type: TAG.COMPOUND, name: '', value: { Schematic: compound(schematic) } };
}

/**
 * Sponge **v2**（Baritone 的 Sponge 读取器只认 Version 1/2，不认 v3）。
 *
 * 结构差异（相对 v3）：
 *   - 没有 `Schematic` / `Blocks` 两层嵌套，所有字段在根上
 *   - `Blocks.Data` → 根级 `BlockData`
 *   - 多一个 `PaletteMax`（实现里普遍取 palette 长度）
 *   - `BlockEntities` 在根上
 * 负载（palette 字符串 + varint）与 v3 完全一致。
 *
 * 注意：Baritone 的 `SpongeSchematic` 只读方块状态，**不读 BlockEntities**——
 * 用 `#build` 盖出来的匾额/灯谜文字会是空的；要保留文字请用 WorldEdit `//schem load` + `//paste`。
 */
function buildSchematicV2Nbt(grid, { dataVersion, lowConfidence, metadata } = {}) {
  const { W, H, L, filePalette, paletteTag, dataBytes, origin } = buildPayload(grid, dataVersion);

  const root = {
    Version: int(2),
    DataVersion: int(dataVersion),
    Width: short(W),
    Height: short(H),
    Length: short(L),
    Offset: intArray([0, 0, 0]),
    PaletteMax: int(filePalette.length),
    Palette: compound(paletteTag),
    BlockData: byteArray(dataBytes),
    BlockEntities: list(TAG.COMPOUND, buildBlockEntities(grid)),
    Entities: list(TAG.COMPOUND, []),
    Metadata: compound(buildMetadata(origin, lowConfidence, metadata)),
  };

  // ⚠️ 根 tag 的名字必须叫 "Schematic"：WE 7.3.3 的 detectOldSpongeSchematic 对 v1/v2
  //    校验 `rootEntry.name() == "Schematic"`（老实现的怪癖，v3 反而不看名字）；
  //    Baritone 的读取器不看名字。名字错了 WE 的 findByFile 直接返回 NULL。
  return { type: TAG.COMPOUND, name: 'Schematic', value: root };
}

/**
 * 把 VoxelGrid 写成 `.schem`（Sponge v3），返回**已 GZip 压缩**的 Buffer。
 *
 * @param {import('./ir.mjs').VoxelGrid} grid
 * @param {{dataVersion:number, validate?:boolean, lowConfidence?:{x:number,y:number,z:number}[],
 *          metadata?:{name?:string,author?:string,description?:string}}} opts
 *   `dataVersion` 必填（铁律 6）。`validate` 默认 **true**：内部先跑 validateGrid，非法状态抛
 *   SchemValidationError（铁律 7，绝不静默写入）；要写故意非法的文件（负例测试）传 `{validate:false}`。
 *   `lowConfidence` 是 **局部（grid）坐标**；省略时回退到 `grid.lowConfidence`（readSchem 读回来的），
 *   两者都没有/为空则**不写该 Metadata 键**（与加这个功能之前逐字节一致）。
 * @returns {Buffer}
 */
export function writeSchem(grid, opts = {}) {
  if (!grid || typeof grid !== 'object' || !grid.size || !grid.palette || !grid.data) {
    throw new SchemError('writeSchem: 第一个参数必须是 VoxelGrid');
  }
  const dataVersion = requireDataVersion(opts.dataVersion);
  const lowConfidence = opts.lowConfidence ?? grid.lowConfidence;
  if (opts.validate !== false) {
    const report = validateGrid(grid, { dataVersion });
    if (!report.ok) {
      throw new SchemValidationError(
        `writeSchem: palette 校验失败（${report.errors.length} 条）`,
        report.errors,
      );
    }
  }
  return zlib.gzipSync(encodeNbt(buildSchematicNbt(grid, { dataVersion, lowConfidence, metadata: opts.metadata })));
}

/** 写文件。返回 { bytes, path }。 */
export function writeSchemFile(grid, filePath, opts = {}) {
  const buf = writeSchem(grid, opts);
  writeFileSync(filePath, buf);
  return { bytes: buf.length, path: filePath };
}

/**
 * 把 VoxelGrid 写成 **Sponge v2** `.schem`（Baritone 能读），返回 GZip Buffer。
 * 校验、dataVersion 要求与 `writeSchem` 完全一致；只是 NBT 外层不同。
 */
export function writeSchemV2(grid, opts = {}) {
  if (!grid || typeof grid !== 'object' || !grid.size || !grid.palette || !grid.data) {
    throw new SchemError('writeSchemV2: 第一个参数必须是 VoxelGrid');
  }
  const dataVersion = requireDataVersion(opts.dataVersion);
  const lowConfidence = opts.lowConfidence ?? grid.lowConfidence;
  if (opts.validate !== false) {
    const report = validateGrid(grid, { dataVersion });
    if (!report.ok) {
      throw new SchemValidationError(
        `writeSchemV2: palette 校验失败（${report.errors.length} 条）`,
        report.errors,
      );
    }
  }
  return zlib.gzipSync(encodeNbt(buildSchematicV2Nbt(grid, { dataVersion, lowConfidence, metadata: opts.metadata })));
}

/** 写 Sponge v2 文件。返回 { bytes, path }。 */
export function writeSchemV2File(grid, filePath, opts = {}) {
  const buf = writeSchemV2(grid, opts);
  writeFileSync(filePath, buf);
  return { bytes: buf.length, path: filePath };
}

// ─────────────────────────── 读 ───────────────────────────

function mustNumber(v, what) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  throw new SchemError(`readSchem: 字段 ${what} 缺失或不是数字（${JSON.stringify(v)}）`);
}

/**
 * 读回 `Metadata["mc-build.lowConfidence"]`（平铺 int[3N]）→ `[{x,y,z}]`（**局部坐标**，保序）。
 * 缺失/为空/畸形（长度非 3 的倍数、含非整数）→ undefined。
 * Metadata 是可选信息，畸形时**不抛**——不能让一个提示性字段把整个文件变成"读不了"。
 */
function readLowConfidence(md) {
  if (!md || typeof md !== 'object') return undefined;
  const raw = md[LOW_CONFIDENCE_META_KEY];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length % 3 !== 0) return undefined;
  const out = [];
  for (let i = 0; i < raw.length; i += 3) {
    const [x, y, z] = [raw[i], raw[i + 1], raw[i + 2]];
    if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z)) return undefined;
    out.push({ x, y, z });
  }
  return out;
}

function asInt3(v) {
  return Array.isArray(v) && v.length >= 3 ? { x: Number(v[0]) | 0, y: Number(v[1]) | 0, z: Number(v[2]) | 0 } : null;
}

/** 文件里的 `Offset`（int[3]）；缺省 [0,0,0]（规范：可缺省）。 */
function readFileOffset(schematic, container) {
  return asInt3(container.Offset ?? schematic.Offset) ?? { x: 0, y: 0, z: 0 };
}

/**
 * 还原 IR 的 origin（cell(0,0,0) 的世界坐标）。
 * 优先 `Metadata["mc-build.origin"]`（我们自己写的，无损）；
 * 否则回退到 `Offset`（外部文件只有这个位置信息），再退 `Metadata.WEOffsetX/Y/Z`（v1/v2）。
 */
function readOrigin(schematic) {
  const md = schematic.Metadata;
  if (md && typeof md === 'object') {
    const ours = asInt3(md[ORIGIN_META_KEY]);
    if (ours) return { origin: ours, from: 'metadata' };
  }
  const off = asInt3(schematic.Offset);
  if (off) return { origin: off, from: 'offset' };
  if (md && typeof md === 'object' && typeof md.WEOffsetX === 'number') {
    return { origin: { x: md.WEOffsetX | 0, y: (md.WEOffsetY ?? 0) | 0, z: (md.WEOffsetZ ?? 0) | 0 }, from: 'weoffset' };
  }
  return { origin: { x: 0, y: 0, z: 0 }, from: 'default' };
}

/**
 * 读 `.schem` → VoxelGrid。**读不了就抛 SchemError**（cli.mjs 捕获后打印并退出 1），
 * 不返回空网格。返回的 grid 额外带 `dataVersion` / `formatVersion` 字段。
 *
 * 兼容范围：Sponge v3（嵌套根 + `Blocks.{Palette,Data}`）与 v2（平铺根 + `Palette`/`BlockData`）。
 *
 * @param {Buffer|Uint8Array|ArrayBuffer} input
 * @param {{dataVersion?:number}} [opts] 文件里没有 DataVersion 时的兜底值
 */
export function readSchem(input, opts = {}) {
  let buf = Buffer.isBuffer(input) ? input
    : input instanceof ArrayBuffer ? Buffer.from(input)
      : ArrayBuffer.isView(input) ? Buffer.from(input.buffer, input.byteOffset, input.byteLength)
        : null;
  if (!buf) throw new SchemError('readSchem: 输入必须是 Buffer / Uint8Array / ArrayBuffer');

  if (buf.length < 3) throw new SchemError(`readSchem: 文件太小（${buf.length} 字节）`);
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      buf = zlib.gunzipSync(buf);
    } catch (e) {
      throw new SchemError(`readSchem: GZip 解压失败（${e.message}）`);
    }
  }

  const root = decodeNbt(buf);
  const inner = root.value.Schematic;
  if (inner !== undefined && (typeof inner !== 'object' || inner === null)) {
    throw new SchemError('readSchem: 根下的 Schematic 不是 compound');
  }
  const schematic = inner ?? root.value;   // v3 嵌套 / v2 平铺
  const blocks = (schematic.Blocks && typeof schematic.Blocks === 'object') ? schematic.Blocks : schematic;

  const W = mustNumber(schematic.Width, 'Width');
  const H = mustNumber(schematic.Height, 'Height');
  const L = mustNumber(schematic.Length, 'Length');
  if (!Number.isInteger(W) || !Number.isInteger(H) || !Number.isInteger(L) || W <= 0 || H <= 0 || L <= 0) {
    throw new SchemError(`readSchem: 尺寸非法（${W}×${H}×${L}）`);
  }
  const n = W * H * L;

  const paletteTag = blocks.Palette;
  if (!paletteTag || typeof paletteTag !== 'object') throw new SchemError('readSchem: 缺少 Palette 字段');
  const dataTag = blocks.Data ?? blocks.BlockData;
  if (!dataTag) throw new SchemError('readSchem: 缺少 Data（v3）或 BlockData（v2）字段');
  if (!Buffer.isBuffer(dataTag)) throw new SchemError('readSchem: Data 不是 byte array');

  // 文件 palette：下标 → 状态串
  const fileStates = [];
  let maxIndex = -1;
  for (const [state, piRaw] of Object.entries(paletteTag)) {
    const pi = mustNumber(piRaw, `Palette["${state}"]`);
    if (!Number.isInteger(pi) || pi < 0) throw new SchemError(`readSchem: Palette["${state}"]=${piRaw} 不是非负整数下标`);
    if (pi > 0xffff) throw new SchemError(`readSchem: palette 下标 ${pi} 超出 65535`);
    if (fileStates[pi] !== undefined) throw new SchemError(`readSchem: palette 下标 ${pi} 重复（${fileStates[pi]} / ${state}）`);
    fileStates[pi] = state;
    if (pi > maxIndex) maxIndex = pi;
  }
  if (fileStates.length === 0) throw new SchemError('readSchem: Palette 为空');

  const varints = readVarints(dataTag, n);

  // 映射进我们的 IR（palette[0] 恒为 air、无重复项）
  const { origin, from: originFrom } = readOrigin(schematic);
  const grid = createGrid({ x: W, y: H, z: L }, origin);
  const remap = new Int32Array(maxIndex + 1).fill(-1);
  for (let i = 0; i <= maxIndex; i++) {
    if (fileStates[i] === undefined) continue;
    remap[i] = intern(grid, fileStates[i]);
  }
  for (let i = 0; i < n; i++) {
    const fi = varints[i];
    if (fi > maxIndex || remap[fi] < 0) {
      throw new SchemError(`readSchem: data[${i}]=${fi} 在 palette 里没有对应项`);
    }
    grid.data[i] = remap[fi];
  }

  grid.dataVersion = typeof schematic.DataVersion === 'number' ? schematic.DataVersion
    : (opts.dataVersion ?? null);
  grid.formatVersion = typeof schematic.Version === 'number' ? schematic.Version : null;
  grid.paletteSize = fileStates.length;
  grid.offset = readFileOffset(schematic, blocks);   // 文件里的原始 Offset（写出去的是 [0,0,0]）
  grid.originFrom = originFrom;                      // 'metadata' | 'offset' | 'weoffset' | 'default'
  grid.lowConfidence = readLowConfidence(schematic.Metadata);   // [{x,y,z}] 局部坐标；没有则 undefined
  // [D28] 方块实体：**完整 NBT 保留**——带类型解一遍（byte/short/int 原样），
  // 写回时逐字段原样编码；告示牌额外给出 front_text 文本方便脚本/测试读取。
  const typed = decodeNbtTyped(buf);
  const tRoot = typed.value.v;
  const tSchem = tRoot.Schematic ? tRoot.Schematic.v : tRoot;
  const tBlocks = tSchem.Blocks ? tSchem.Blocks.v : tSchem;
  const tBe = tBlocks.BlockEntities;
  if (tBe && Array.isArray(tBe.v) && tBe.v.length) {
    const readLines = (node) => {
      const msgs = node?.v?.messages?.v;
      if (!Array.isArray(msgs)) return [];
      return msgs.map((m) => {
        try {
          const o = JSON.parse(String(m.v ?? m));
          return typeof o?.text === 'string' ? o.text : String(m.v ?? m);
        } catch { return String(m.v ?? m); }
      });
    };
    const beOut = [];
    for (const node of tBe.v) {
      const fields = node?.v;
      if (!fields) continue;
      const pos = fields.Pos?.v;
      if (!Array.isArray(pos) || pos.length !== 3) continue;
      const id = String(fields.Id?.v ?? '');
      if (!id) continue;
      const nbt = Object.create(null);
      for (const [k, tagNode] of Object.entries(fields)) {
        if (k === 'Id' || k === 'Pos') continue;
        nbt[k] = tagNode;
      }
      const rec = { x: pos[0] | 0, y: pos[1] | 0, z: pos[2] | 0, id, nbt };
      if (id.includes('sign')) {
        rec.front_text = readLines(fields.front_text);
        rec.back_text = readLines(fields.back_text);
        rec.waxed = !!fields.is_waxed?.v;
      }
      beOut.push(rec);
    }
    if (beOut.length) {
      Object.defineProperty(grid, 'blockEntities', {
        value: beOut, enumerable: false, writable: true, configurable: true,
      });
    }
  }
  return grid;
}

/** 供测试/工具用：编码一根 NBT（不压缩），给 fixture 造 BlockEntities 检查用。 */
export { encodeNbt as _encodeNbt };

/** 读文件。读不了抛 SchemError。 */
export function readSchemFile(filePath, opts = {}) {
  try {
    return readSchem(readFileSync(filePath), opts);
  } catch (e) {
    if (e instanceof SchemError) throw e;
    throw new SchemError(`readSchem: 无法读取文件 ${filePath}（${e.message}）`);
  }
}

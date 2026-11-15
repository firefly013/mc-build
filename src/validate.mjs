/**
 * palette 校验：用 `minecraft-data` 逐条核实方块状态。见 README.md「分层契约」。
 *
 * 只报告，不修正。返回结构（cli.mjs 依赖）：
 *   { ok: boolean, errors: [{ state, reason }] }
 * `ok === false` 时调用方打印前若干条并以退出码 1 结束。
 *
 * 为什么要自己校验：`nucleation` 与 `mcschematic` 都不校验，非法状态会被静默写进文件。
 * 这里补的正是那个洞——非法必须报错，不许静默通过。
 *
 * 语法非法、方块不存在、属性名不存在、属性取值不在枚举内、目标版本没有方块状态……
 * 全部是 error，不是 warning。
 *
 * owner: io-smith（本文件由 format-libs 按 task-9 交付）
 */

import minecraftData from 'minecraft-data';

/** minecraft-data 的版本表（pc 平台，含 dataVersion ⇄ 版本串映射）。 */
const PC_VERSIONS = minecraftData.versions.pc;

/** errors 上限：契约铁律 10 —— 给 agent 看的东西必须有上限，绝不逐格罗列。 */
export const MAX_ERRORS = 200;

const MD_VERSION = (() => {
  try {
    return minecraftData.versions.pc?.[0]?.minecraftVersion ?? '?';
  } catch {
    return '?';
  }
})();

/** DataVersion → 版本串；找不到返回 null。 */
export function versionStringOfDataVersion(dataVersion) {
  const hit = PC_VERSIONS.find((v) => v.dataVersion === dataVersion);
  return hit ? hit.minecraftVersion : null;
}

/** 版本串 → DataVersion；找不到返回 null。 */
export function dataVersionOfVersion(version) {
  const hit = PC_VERSIONS.find((v) => v.minecraftVersion === version);
  return hit ? hit.dataVersion : null;
}

/**
 * 取目标版本的方块表。校验与 minecraft-data 的访问都留在本模块，
 * 写入端（schem.mjs）只拿这张表做"裸名 → 默认完整状态串"的展开。
 * @returns {{version:string, blocksByName:object}|null} dataVersion 不认识时返回 null
 */
export function blocksByNameOf(dataVersion) {
  const version = Number.isInteger(dataVersion) ? versionStringOfDataVersion(dataVersion) : null;
  if (!version) return null;
  return { version, blocksByName: minecraftData(version).blocksByName };
}

/** 最近若干个已知 DataVersion，用于报错时给出提示。 */
function nearDataVersions(dataVersion, n = 5) {
  const sorted = [...PC_VERSIONS].sort((a, b) => a.dataVersion - b.dataVersion);
  const near = sorted.filter((v) => v.dataVersion > 0);
  const idx = near.findIndex((v) => v.dataVersion >= dataVersion);
  const from = Math.max(0, (idx === -1 ? near.length : idx) - n);
  return near.slice(from, from + n).map((v) => `${v.dataVersion}=${v.minecraftVersion}`);
}

// ─────────────────────────── 状态串解析 ───────────────────────────

const NS_RE = /^[a-z0-9_.-]+$/;
const NAME_RE = /^[a-z0-9_/.-]+$/;
const PROP_RE = /^[a-z0-9_]+$/;
const VALUE_RE = /^[a-z0-9_.:+-]+$/;

/**
 * 严格解析完整方块状态串：`namespace:name` 或 `namespace:name[k=v,k2=v2]`。
 * @returns {{ok:true, namespace:string, name:string, properties:[string,string][]} | {ok:false, reason:string}}
 */
export function parseState(state) {
  if (typeof state !== 'string') return { ok: false, reason: `不是字符串（${typeof state}）` };
  const s = state.trim();
  if (s.length === 0) return { ok: false, reason: '空字符串' };
  if (s !== state) return { ok: false, reason: `首尾有空白（"${state}"）` };

  const bracket = s.indexOf('[');
  const head = bracket === -1 ? s : s.slice(0, bracket);

  let propText = null;
  if (bracket !== -1) {
    if (!s.endsWith(']')) return { ok: false, reason: `缺少结尾的 "]"（"${s}"）` };
    propText = s.slice(bracket + 1, s.length - 1);
    if (propText.length === 0) return { ok: false, reason: '"[]" 里没有属性；无属性方块请写裸名' };
  }

  const colon = head.indexOf(':');
  if (colon === -1) return { ok: false, reason: `缺少命名空间（应形如 minecraft:stone，"${head}"）` };
  const namespace = head.slice(0, colon);
  const name = head.slice(colon + 1);
  if (!NS_RE.test(namespace)) return { ok: false, reason: `命名空间非法（"${namespace}"）` };
  if (!NAME_RE.test(name)) return { ok: false, reason: `方块名非法（"${name}"）` };

  const properties = [];
  const seen = new Set();
  if (propText !== null) {
    for (const raw of propText.split(',')) {
      const pair = raw.trim();
      if (pair.length === 0) return { ok: false, reason: `属性列表里有空项（"${s}"）` };
      const eq = pair.indexOf('=');
      if (eq === -1) return { ok: false, reason: `属性 "${pair}" 不是 key=value` };
      const k = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1).trim();
      if (!PROP_RE.test(k)) return { ok: false, reason: `属性名非法（"${k}"）` };
      if (!VALUE_RE.test(v)) return { ok: false, reason: `属性值非法（${k}="${v}"）` };
      if (seen.has(k)) return { ok: false, reason: `属性 "${k}" 重复` };
      seen.add(k);
      properties.push([k, v]);
    }
  }

  return { ok: true, namespace, name, properties };
}

// ─────────────────────────── 单状态校验 ───────────────────────────

function listValues(values, limit = 12) {
  const shown = values.slice(0, limit).join(', ');
  return values.length > limit ? `${shown}, …（共 ${values.length} 个）` : shown;
}

/**
 * 校验单个状态串。
 * @returns {string|null} null = 合法；否则是原因
 */
export function validateState(state, { version, mcData }) {
  const parsed = parseState(state);
  if (!parsed.ok) return `状态串语法非法：${parsed.reason}`;
  const { namespace, name, properties } = parsed;

  const block = mcData.blocksByName[name];
  if (!block) {
    if (namespace !== 'minecraft') {
      return `非原版命名空间 "${namespace}"（minecraft-data 只收录原版方块，目标版本 ${version}）`;
    }
    return `未知方块 "${name}"（${version} 中不存在）`;
  }

  if (properties.length === 0) return null;

  const defs = block.states ?? [];
  if (defs.length === 0) {
    return `方块 "${name}" 在 ${version} 没有方块状态，但写了 ${properties.length} 个属性`;
  }

  for (const [k, v] of properties) {
    const def = defs.find((d) => d.name === k);
    if (!def) {
      return `属性 "${k}" 不属于 ${name}（可用：${listValues(defs.map((d) => d.name))}）`;
    }
    if (def.type === 'bool') {
      if (v !== 'true' && v !== 'false') return `属性 "${k}" 是布尔，取值只能是 true/false（拿到 "${v}"）`;
      continue;
    }
    if (Array.isArray(def.values) && def.values.length > 0) {
      if (!def.values.includes(v)) {
        return `属性 "${k}" 的取值 "${v}" 非法（可选：${listValues(def.values.map(String))}）`;
      }
      continue;
    }
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n >= def.num_values) {
      return `属性 "${k}" 取值 "${v}" 非法（应为 0..${def.num_values - 1} 的整数）`;
    }
  }
  return null;
}

// ─────────────────────────── palette / grid 校验 ───────────────────────────

/**
 * 校验一组状态串。
 * @param {string[]} palette
 * @param {{dataVersion:number}} opts
 * @returns {{ok:boolean, errors:{state:string,reason:string}[], dataVersion:number|null, version:string|null, checked:number, truncated:boolean}}
 */
export function validatePalette(palette, opts = {}) {
  const dataVersion = opts.dataVersion ?? null;
  const version = Number.isInteger(dataVersion) ? versionStringOfDataVersion(dataVersion) : null;
  const errors = [];
  if (!Array.isArray(palette)) {
    return { ok: false, errors: [{ state: '<palette>', reason: 'palette 不是数组' }], dataVersion, version, checked: 0, truncated: false };
  }
  if (version === null) {
    return {
      ok: false,
      errors: [{
        state: '<grid>',
        reason: `无法确定目标版本：DataVersion=${JSON.stringify(dataVersion)} 不在 minecraft-data ${MD_VERSION} 的版本表里` +
          `（最近的已知值：${nearDataVersions(Number(dataVersion) || 0).join('、')}）`,
      }],
      dataVersion,
      version,
      checked: 0,
      truncated: false,
    };
  }

  const mcData = minecraftData(version);
  const seen = new Set();
  const badStateSet = new Set();   // 内部用：错误列表会被截断，但统计要准
  let bad = 0;
  for (let i = 0; i < palette.length; i++) {
    const state = palette[i];
    if (typeof state !== 'string') {
      bad++;
      if (errors.length < MAX_ERRORS) errors.push({ state: `<palette[${i}]>`, reason: `不是字符串（${typeof state}）` });
      continue;
    }
    if (seen.has(state)) {
      bad++;
      badStateSet.add(state);
      if (errors.length < MAX_ERRORS) errors.push({ state, reason: 'palette 里重复出现（契约 §2 不允许重复项）' });
      continue;
    }
    seen.add(state);
    const reason = validateState(state, { version, mcData });
    if (reason) {
      bad++;
      badStateSet.add(state);
      if (errors.length < MAX_ERRORS) errors.push({ state, reason });
    }
  }

  return {
    ok: bad === 0,
    errors,
    dataVersion,
    version,
    checked: palette.length,
    badStates: bad,
    badStateSet,
    truncated: bad > errors.length,
  };
}

/**
 * 校验整个 VoxelGrid（palette + 结构不变量 + 数据下标）。
 * @param {import('./ir.mjs').VoxelGrid} grid
 * @param {{dataVersion?:number}} opts 省略时用 grid.dataVersion（readSchem 会带上）
 * @returns {{ok:boolean, errors:{state:string,reason:string}[], dataVersion:number|null, version:string|null,
 *            checked:number, errorCells:number, truncated:boolean}}
 */
export function validateGrid(grid, opts = {}) {
  const structural = [];
  const push = (state, reason) => { if (structural.length < MAX_ERRORS) structural.push({ state, reason }); };

  if (!grid || typeof grid !== 'object') {
    return {
      ok: false,
      errors: [{ state: '<grid>', reason: '不是 VoxelGrid 对象' }],
      dataVersion: null, version: null, checked: 0, errorCells: 0, truncated: false,
    };
  }

  const dataVersion = opts.dataVersion ?? grid.dataVersion ?? null;

  // 结构不变量（契约 §2）
  const size = grid.size ?? {};
  const { x: W, y: H, z: L } = size;
  if (![W, H, L].every((v) => Number.isInteger(v) && v > 0)) {
    push('<grid>', `size 非法（${JSON.stringify(size)}）`);
  }
  if (!Array.isArray(grid.palette) || grid.palette.length === 0) {
    push('<grid>', 'palette 缺失或为空');
  } else {
    if (grid.palette[0] !== 'minecraft:air') {
      push('<grid>', `palette[0] 必须是 'minecraft:air'（实际 ${JSON.stringify(grid.palette[0])}）`);
    }
    const n = Number.isInteger(W) && Number.isInteger(H) && Number.isInteger(L) ? W * H * L : null;
    if (n !== null && grid.data && grid.data.length !== n) {
      push('<grid>', `data 长度 ${grid.data.length} ≠ Width*Height*Length=${n}`);
    }
    if (grid.data) {
      let bad = 0;
      for (let i = 0; i < grid.data.length; i++) {
        if (grid.data[i] >= grid.palette.length) bad++;
      }
      if (bad > 0) push('<data>', `${bad} 个格子的 palette 下标越界（≥ palette.length=${grid.palette.length}）`);
    }
  }

  const base = validatePalette(Array.isArray(grid.palette) ? grid.palette : [], { dataVersion });

  // 结构错误排在前面；两者都保留
  const errors = [...structural, ...base.errors].slice(0, MAX_ERRORS);
  const allErrors = structural.length + (base.badStates ?? base.errors.length);

  // 非法状态影响了多少格（只给计数，不逐格罗列；用未截断的 badStateSet 统计，保证数字准确）
  let errorCells = 0;
  if (Array.isArray(grid.palette) && grid.data && base.ok === false && base.badStateSet) {
    const badIdx = new Set();
    for (let i = 0; i < grid.palette.length; i++) {
      if (base.badStateSet.has(grid.palette[i])) badIdx.add(i);
    }
    if (badIdx.size > 0) {
      for (let i = 0; i < grid.data.length; i++) if (badIdx.has(grid.data[i])) errorCells++;
    }
  }

  return {
    ok: allErrors === 0,
    errors,
    dataVersion: base.dataVersion ?? dataVersion,
    version: base.version ?? null,
    checked: base.checked ?? 0,
    errorCells,
    badStates: base.badStates ?? 0,
    truncated: allErrors > errors.length,
  };
}

// ─────────────────────────── 文件级 check（供 cli.mjs / 直接运行复用） ───────────────────────────

/**
 * `check` 的核心：读 .schem → 校验。读不了时返回 ok:false（不抛），便于统一打印。
 * @param {Buffer|Uint8Array} buf
 * @param {{dataVersion?:number}} [opts]
 */
export async function checkSchemBuffer(buf, opts = {}) {
  const { readSchem, SchemError } = await import('./schem.mjs');
  const { countNonAir, histogram } = await import('./ir.mjs');
  let grid;
  try {
    grid = readSchem(buf, opts);
  } catch (e) {
    const reason = e instanceof SchemError ? e.message : `解析失败：${e.message}`;
    return { ok: false, errors: [{ state: '<file>', reason }], grid: null, dataVersion: null, version: null, checked: 0, errorCells: 0, truncated: false };
  }
  const report = validateGrid(grid, opts);
  return {
    ...report,
    grid,
    nonAir: countNonAir(grid),
    histogram: histogram(grid),
    formatVersion: grid.formatVersion,
  };
}

/** 把 report 渲染成给 agent 看的文本（有上限，铁律 10）。 */
export function formatReport(report, limit = 20) {
  const lines = [];
  const shown = report.errors.slice(0, limit);
  for (const e of shown) lines.push(`  ✗ ${e.state}: ${e.reason}`);
  const hidden = report.errors.length - shown.length;
  if (hidden > 0) lines.push(`  … 另有 ${hidden} 条同类错误已省略`);
  if (report.truncated) lines.push(`  （错误总数 ${report.badStates ?? report.errors.length} 已截断到 ${MAX_ERRORS} 条上限）`);
  return lines.join('\n');
}

// ─────────────────────────── 直接运行：node src/validate.mjs <file.schem> ───────────────────────────

function parseArgv(argv) {
  const out = { file: null, dataVersion: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--data-version') out.dataVersion = Number(argv[++i]);
    else if (a.startsWith('--data-version=')) out.dataVersion = Number(a.slice('--data-version='.length));
    else if (!a.startsWith('-') && out.file === null) out.file = a;
    else return { error: `未知参数 ${a}` };
  }
  if (out.file === null) return { error: '用法：node src/validate.mjs <file.schem> [--data-version N] [--json]' };
  if (out.dataVersion !== null && !Number.isInteger(out.dataVersion)) return { error: '--data-version 必须是整数' };
  return out;
}

async function main() {
  const args = parseArgv(process.argv.slice(2));
  if (args.error) {
    process.stderr.write(args.error + '\n');
    process.exit(2);
  }
  const { readFileSync } = await import('node:fs');
  let buf;
  try {
    buf = readFileSync(args.file);
  } catch (e) {
    process.stderr.write(`读 .schem 失败：${e.message}\n`);
    process.exit(1);
  }
  const report = await checkSchemBuffer(buf, args.dataVersion === null ? {} : { dataVersion: args.dataVersion });
  const out = {
    file: args.file,
    ok: report.ok,
    formatVersion: report.formatVersion ?? null,
    dataVersion: report.dataVersion,
    mcVersion: report.version,
    paletteSize: report.checked,
    nonAir: report.nonAir ?? null,
    errorCells: report.errorCells ?? 0,
    errors: report.errors,
  };
  if (args.json) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  } else if (report.ok) {
    process.stdout.write(`OK ${args.file}（palette ${report.checked} 项，非空气 ${report.nonAir} 格，DataVersion ${report.dataVersion} = ${report.version}）\n`);
  } else {
    process.stderr.write(`校验失败 ${args.file}：${report.errors.length} 条错误\n${formatReport(report)}\n`);
  }
  process.exit(report.ok ? 0 : 1);
}

// ESM import 守卫：只有被直接执行时才跑 CLI，被 import 时绝不能动 process/exit。
import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    process.stderr.write(`内部错误：${e?.stack ?? e}\n`);
    process.exit(1);
  });
}

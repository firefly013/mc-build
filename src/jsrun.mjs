/**
 * JS 脚本执行层 —— `node:vm` + 超时，把 AI 写的体素脚本跑成 `VoxelGrid`。
 *
 * owner: eval-smith（task-11）
 *
 * 执行层的取舍——脚本绝不直接 `new Function` 塞进宿主：
 *   常见做法：`new Function('builder', code)`（零隔离、无超时、出错静默返回 []）
 *   本实现：`vm.runInNewContext(code, ctx, { timeout })`，新上下文，**不给**
 *           require / process / fetch / Buffer，脚本只拿到 host 注入的 builder（外加
 *           一个 `Math`（random 被换成抛错）与一个被收集的 `console`）。
 *
 * 另外三件事（同类实现没有或做得不一样）：
 *   1. markdown 围栏剥离照旧，但**保住行号**：用 `lineOffset` 把 vm 报的行号映射回
 *      用户提交的原文行号，所以「第 N 行」是原文的行号。
 *   2. **非确定性入口全部拦掉**：`Math.random()`、`Date.now()`、`new Date()`、
 *      `performance.now()`、`crypto.randomUUID()`/`getRandomValues()` 一律抛错，
 *      报错里说明原因并给出替代方案（`builder.randomAt/pickAt`）。
 *      只禁"每次跑都可能不同"的入口：`Date.parse` / `Date.UTC` 是纯函数，保留。
 *      本项目要求同一脚本重跑逐格一致。
 *   3. `builder.voxels` → `VoxelGrid`（src/ir.mjs）：坐标可能为负，按实际包围盒平移到
 *      非负局部坐标，原 bbox 记在 `grid.origin`；air 不占格子。
 */

import vm from 'node:vm';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep, win32 } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { VoxelBuilder } from './voxelbuilder.mjs';
import { createGrid, set as gridSet, countNonAir, histogram } from './ir.mjs';
import { readSchemFile, plainToNbtTag } from './schem.mjs';
import { loadImagePixels, rasterizeText } from './imaging.mjs';
import { loadObjTriangles } from './mesh.mjs';

export const DEFAULT_TIMEOUT_MS = 5000;
const MAX_CELLS = 2 ** 28; // 268M 格：超过就明确报错，别把内存打爆

/** 带来源与行号的执行错误。cli.mjs 捕获后打印 `编译失败：${e.message}`。 */
export class JsRunError extends Error {
  /**
   * @param {string} raw 不含位置的说明
   * @param {{source?:string|null, line?:number|null, kind?:string}} [info]
   */
  constructor(raw, info = {}) {
    const source = info.source ?? null;
    const line = info.line ?? null;
    const head = (source ? `${source}: ` : '') + (line != null ? `第 ${line} 行: ` : '');
    super(head + raw);
    this.name = 'JsRunError';
    this.raw = raw;
    this.source = source;
    this.line = line;
    this.kind = info.kind ?? 'script';
  }
}

/* ------------------------------------------------------------------ *
 * 1. markdown 围栏剥离（照同类实现逻辑，另外算出 lineOffset 保住行号）
 * ------------------------------------------------------------------ */

/**
 * @param {string} code
 * @returns {{code:string, lineOffset:number}} lineOffset = 剥离后第 1 行对应原文的行号 - 1
 */
export function stripMarkdownFences(code) {
  const text = String(code ?? '');
  if (!text.includes('```')) return { code: text, lineOffset: 0 };

  // 同类实现：先把所有成对的 ``` 块取出来拼接
  const first = /```(?:javascript|js)?\s*([\s\S]*?)```/.exec(text);
  if (first) {
    const bodyStart = first.index + first[0].indexOf(first[1]);
    const lineOffset = text.slice(0, bodyStart).split('\n').length - 1;
    const matches = text.match(/```(?:javascript|js)?\s*([\s\S]*?)```/g);
    // 同类实现这里会把围栏行替换成 ''，于是拼接结果最前面多一个空行——那会让行号整体偏移 1。
    // 去掉开头换行，body 的第 1 行就是第一行代码，lineOffset 正好是它前面有几行。
    const body = matches.map((m) => m.replace(/```(?:javascript|js)?|```/g, '')).join('\n').replace(/^\n+/, '');
    return { code: body, lineOffset };
  }

  // 同类实现：只有一个未闭合的围栏
  const openMatch = /```(?:javascript|js)?\s*([\s\S]*?)$/.exec(text);
  if (openMatch && openMatch[1]) {
    const bodyStart = openMatch.index + openMatch[0].indexOf(openMatch[1]);
    return { code: openMatch[1], lineOffset: text.slice(0, bodyStart).split('\n').length - 1 };
  }
  return { code: text, lineOffset: 0 };
}

/* ------------------------------------------------------------------ *
 * 2. 沙箱上下文
 * ------------------------------------------------------------------ */

/**
 * 非确定性入口的统一报错（说明为什么 + 给替代方案）。
 * 本项目要求「同一脚本重跑逐格一致」，凡是每次运行都可能给不同值的 API 都要拦。
 */
function nondeterminismError(what, alternative) {
  return new Error(
    `禁用 ${what}：本沙箱要求同一脚本重跑结果完全一致（否则 .schem 无法复现、diff 也没法做）。` +
      `脚本不需要知道"现在几点"或"随机是多少"——要变化请用 ${alternative}`,
  );
}

/** 把 `Math.random` 换成抛错版本；其余照常。冻结，脚本改不动。 */
function makeSafeMath() {
  const safe = Object.create(null);
  for (const key of Object.getOwnPropertyNames(Math)) safe[key] = Math[key];
  safe.random = function random() {
    throw nondeterminismError('Math.random()', 'builder.randomAt(x, y, z) 或 builder.pickAt(x, y, z, items)（位置确定性随机）');
  };
  return Object.freeze(safe);
}

/**
 * 时间源一律禁掉：`Date.now()` / `new Date()` / `performance.now()`。
 * `Date.parse` / `Date.UTC` 是纯函数（不依赖"现在"），保留。
 */
function makeSafeDate() {
  const boom = () => {
    throw nondeterminismError('Date / 时间源', 'builder.randomAt(x, y, z)（位置确定性随机）');
  };
  const SafeDate = function Date() {
    boom();
  };
  for (const key of Object.getOwnPropertyNames(Date)) {
    if (key === 'now' || key === 'length' || key === 'name' || key === 'prototype') continue;
    try {
      SafeDate[key] = Date[key]; // parse / UTC 保留
    } catch {
      /* 只读属性，忽略 */
    }
  }
  SafeDate.now = boom;
  SafeDate.prototype = Date.prototype;
  return Object.freeze(SafeDate);
}

/** `performance.now()` 是同一类时间源。 */
function makeSafePerformance() {
  return Object.freeze({
    now() {
      throw nondeterminismError('performance.now()', 'builder.randomAt(x, y, z)');
    },
    timeOrigin: 0,
  });
}

/** `crypto.randomUUID()` / `getRandomValues()` 也是随机源（`process` 本来就拿不到）。 */
function makeSafeCrypto() {
  const boom = () => {
    throw nondeterminismError('crypto 随机源', '固定字符串 + 坐标，例如 `pillar_${x}_${z}`');
  };
  return Object.freeze({ randomUUID: boom, getRandomValues: boom, random: boom });
}

/**
 * 完整收集脚本自己的 console 输出。
 *
 * `stats.console` 是**已经格式化好的字符串数组**，调用方直接拼就能打印
 * （`process.stdout.write('  [脚本] ' + line)`），不会出现 `[object Object]`；
 * 机器可读的结构另放在 `stats.consoleEntries`（`[{level, message}]`）。
 * `warn` / `error` 带 `[warn]` / `[error]` 前缀，方便一眼看出是告警还是普通调试。
 */
function makeSafeConsole(sink) {
  const push = (level, prefix) => (...args) => {
    const message = formatConsoleArgs(args);
    sink.push({ level, message, text: prefix + message });
  };
  const noop = () => {};
  return Object.freeze({
    log: push('log', ''),
    info: push('info', ''),
    debug: push('debug', ''),
    dir: push('log', ''),
    table: push('log', ''),
    trace: push('log', '[trace] '),
    warn: push('warn', '[warn] '),
    error: push('error', '[error] '),
    group: push('log', '[group] '),
    groupEnd: noop,
  });
}

/** Node console.log 的排版：多个参数空格分隔，字符串原样，其余尽量人类可读。 */
function formatConsoleArgs(args) {
  return args.map((a) => inspectValue(a)).join(' ');
}

/** 把任意值变成一行可读文本；不抛异常，也不截断。 */
function inspectValue(value) {
  let text;
  try {
    if (typeof value === 'string') text = value;
    else if (value === null) text = 'null';
    else if (value === undefined) text = 'undefined';
    else if (typeof value === 'bigint') text = `${value}n`;
    else if (typeof value === 'function') text = `[Function: ${value.name || 'anonymous'}]`;
    else if (typeof value === 'object') {
      if (typeof value.toJSON === 'function') text = JSON.stringify(value);
      else text = JSON.stringify(value);
      if (text === undefined) text = Array.isArray(value) ? `[${value.length} 项]` : '[object]';
    } else text = String(value);
  } catch {
    // 循环引用、BigInt 混在对象里等
    try {
      text = Array.isArray(value) ? `[数组 ${value.length} 项]` : '[不可序列化对象]';
    } catch {
      text = '[不可序列化对象]';
    }
  }
  return text;
}

/**
 * 建沙箱全局：host 只注入 builder / Math / console。
 * 没有 require / process / fetch / Buffer / globalThis.process（新上下文天然没有）。
 */
export function createSandbox(builder, opts = {}) {
  const consoleSink = [];
  const context = {
    builder,
    Math: makeSafeMath(),
    Date: makeSafeDate(),
    performance: makeSafePerformance(),
    crypto: makeSafeCrypto(),
    console: makeSafeConsole(consoleSink),
  };
  context.__consoleSink = consoleSink; // host 侧读取用；脚本能看见但不构成能力
  return context;
}

/**
 * 构件作用域防线（契约「落空必须出声」）。
 *
 * `defineComponent` 的构建函数拿到的 `b` 是**局部坐标系**的小 builder；误用全局
 * `builder` 不报错的话，构件会掉到世界原点，只有 `stats.origin` 突变露馅（实测）。
 * 这里在 `placeComponent` 执行 buildFn 期间把沙箱全局的 `builder` 换成一个
 * 访问即抛错的哨兵——构件里碰全局直接炸出友好报错，执行完恢复。
 *
 * 嵌套构件也覆盖：内层 buildFn 同样运行在外层 placeComponent 的哨兵窗口内。
 */
export function guardComponentScope(builder, context) {
  const globalBuilderGuard = new Proxy(
    {},
    {
      get() {
        throw new Error(
          '[VoxelBuilder] 构件内使用了全局 builder —— defineComponent 的构建函数里必须用参数 b' +
            '（局部坐标系，跟着 placeComponent 的位置走）。全局 builder 的坐标是世界坐标，' +
            '构件里误用会把方块放到 (0,0,0) 原点。',
        );
      },
    },
  );
  const rawPlace = builder.placeComponent.bind(builder);
  builder.placeComponent = (...args) => {
    const prev = context.builder;
    context.builder = globalBuilderGuard;
    try {
      return rawPlace(...args);
    } finally {
      context.builder = prev;
    }
  };
}

/* ------------------------------------------------------------------ *
 * 2.5 跨文件复用（D20–D22）：use() 导代码，pasteSchem/drawImage 的宿主装载器
 * ------------------------------------------------------------------ */

const MAX_IMPORT_DEPTH = 8;
const IMPORT_EXTS = /\.(js|ts)$/i;

/** 路径是否位于目录内（根目录本身也算在内，兼容 `/` 这类以分隔符结尾的根）。 */
function isWithinJail(path, jailDir) {
  const root = jailDir.endsWith(sep) ? jailDir : jailDir + sep;
  return path === jailDir || path.startsWith(root);
}

/**
 * 真实路径解析（牢笼判定用）：目标存在时用 realpathSync；
 * 目标不存在（复制/装载缺失文件等）时，对最近可解析的祖先做 realpath 后拼回剩余段，
 * 防止「路径中间是指向根外的符号链接、末段文件不存在」绕过词法检查。
 */
function realPathForCheck(target) {
  try {
    return realpathSync(target);
  } catch {
    // 目标不存在或路径不可解析：逐级向上找最近的真实祖先
  }
  let current = target;
  const rest = [];
  for (;;) {
    const parent = dirname(current);
    if (parent === current) return target; // 到根仍不可解析：退回词法路径
    rest.unshift(basename(current));
    current = parent;
    try {
      return resolve(realpathSync(current), ...rest);
    } catch {
      // 该祖先也不存在/不可解析，继续向上
    }
  }
}

/**
 * 路径牢笼：路径相对【主脚本所在目录】解析（baseDir），
 * 但不许越出【牢笼根】（jailDir，通常 = 项目根 / CLI 运行目录，build 可用 --import-root 指定）。
 * 两者缺省相同（直接调 runJsScript 的测试/文档验证保持旧行为）。
 * 越界判定同时覆盖词法路径与真实路径：根内的符号链接按真实路径判定，指向根外的引用一律拒绝。
 */
function resolveInsideJail(baseDir, request, what, jailDir = baseDir) {
  if (typeof request !== 'string' || !request.trim()) {
    throw new Error(`[${what}] 参数必须是相对路径字符串（相对主脚本所在目录）`);
  }
  // 同时认 POSIX 与 Windows 的绝对路径：脚本可能跨平台书写（如 C:/x.js），
  // 在 POSIX 上它不是绝对路径，但也不该被当成牢笼内的相对路径去解析。
  if (isAbsolute(request) || win32.isAbsolute(request)) {
    throw new Error(`[${what}] 只接受相对路径（相对主脚本所在目录），收到绝对路径 ${request}`);
  }
  const jailRoot = realOrResolve(jailDir);
  const target = resolve(baseDir, request);
  const jailError = () => new Error(
    `[${what}] 只能引用牢笼内的文件：${request} 解析为 ${relative(baseDir, target)}，越出牢笼根目录`,
  );
  if (!isWithinJail(target, jailRoot)) throw jailError();
  // 词法上在根内还不够：目标（或其最近存在的祖先）经符号链接解析后的真实路径也必须在根内。
  if (!isWithinJail(realPathForCheck(target), jailRoot)) throw jailError();
  return target;
}

/** 存在的路径取真实路径（解开符号链接，与物理 cwd 一致）；不存在时退回 resolve，保持调用方原有行为。 */
function realOrResolve(path) {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    // 路径不存在时保留 resolve 结果：缺文件由读取处报错，不在这里改变语义
    return abs;
  }
}

/** 错误文案里的宿主绝对路径换回调用方给出的相对路径（只改文案，不改变失败行为）。 */
function withDisplayPath(text, absPath, shownPath) {
  return String(text ?? '').split(absPath).join(shownPath);
}

/** .ts → .js：Node 内置类型剥离（strip 模式用空格占位，**行号/列号保持不变**）。
 *  只支持可擦除语法；enum / namespace / 构造器参数属性会硬报错，不静默转换。 */
function stripTs(code, relPath) {
  const emit = process.emit;
  process.emit = function (em, ev, ...rest) {
    if (ev === 'warning') return true; // 吞掉 Type Stripping 的实验警告，不污染回执
    return emit.call(process, em, ev, ...rest);
  };
  try {
    return stripTypeScriptTypes(code, { mode: 'strip' });
  } catch (err) {
    throw new Error(
      `[use] ${relPath} 类型剥离失败：${err.message}` +
      `（只支持可擦除 TS：类型注解 / interface / type 可以；enum / namespace / 参数属性不行）`,
    );
  } finally {
    process.emit = emit;
  }
}

/**
 * [mc-build D20] 沙箱全局 `use(relativePath)` —— 跨文件导代码，只有这一种形式。
 *
 * 语义（对写 Python 的人最不意外）：
 *   - 路径相对主脚本所在目录、不许越界；只接受 .js / .ts（.ts 类型剥离）；
 *   - 文件在**同一个沙箱上下文**执行（同一个 builder、同一个 use、同一套阉割版全局），
 *     顶层 `return` 的值就是 use() 的返回值；顶层调 builder.defineComponent(...) 注册
 *     构件、不 return，也完全可以；
 *   - 标识符走全局动态解析（不作为参数传入）——构件作用域哨兵对导入文件同样生效；
 *   - 同一文件只执行一次（缓存）；循环导入 / 超深导入硬报错；
 *   - 读文件是确定性的，不破坏「重跑逐格一致」；错误带相对路径与行号。
 */
function makeUseApi({ context, baseDir, deadline, imports, jailDir = baseDir }) {
  const cache = new Map();
  const stack = [];

  return function use(request) {
    const target = resolveInsideJail(baseDir, request, 'use', jailDir);
    if (cache.has(target)) return cache.get(target);
    if (!IMPORT_EXTS.test(target)) {
      throw new Error(`[use] 只支持 .js / .ts 文件，收到 ${request}（要贴 .schem 请用 builder.pasteSchem）`);
    }
    if (stack.includes(target)) {
      const cycle = [...stack.slice(stack.indexOf(target)), target]
        .map((p) => relative(baseDir, p)).join(' -> ');
      throw new Error(`[use] 循环导入：${cycle}`);
    }
    if (stack.length >= MAX_IMPORT_DEPTH) {
      throw new Error(`[use] 导入深度超过 ${MAX_IMPORT_DEPTH}：${[...stack, target].map((p) => relative(baseDir, p)).join(' -> ')}`);
    }

    const rel = relative(baseDir, target);
    let raw;
    try {
      raw = readFileSync(target, 'utf8');
    } catch {
      throw new Error(`[use] 找不到文件：${request}（相对主脚本目录解析为 ${rel}）`);
    }
    const remaining = deadline();
    if (remaining <= 0) {
      throw new Error(`[use] 主脚本时间预算已用完，无法导入 ${rel}`);
    }

    imports.list.push(rel);
    stack.push(target);
    try {
      // 包一层 IIFE 让顶层 return 合法（TS 的 strip 解析器也因此在函数体内接受 return /
      // interface）。前缀不换行：代码第 N 行 = 包装后第 N 行，报错行号直接就是原文行号。
      // 标识符走全局动态解析（不作为参数传入）——构件作用域哨兵对导入文件同样生效。
      let wrapped = '(function(){' + raw + '\n})()';
      if (/\.ts$/i.test(target)) wrapped = stripTs(wrapped, rel);
      const result = vm.runInContext(wrapped, context, {
        timeout: remaining,
        filename: target,
        displayErrors: true,
      });
      cache.set(target, result);
      return result;
    } catch (err) {
      const line = lineFromStack(err && err.stack, target);
      const where = line != null ? ` 第 ${line} 行` : '';
      const name = err && err.name ? err.name : 'Error';
      const detail = withDisplayPath(err && err.message ? err.message : err, target, rel);
      throw new Error(`[use] 导入的文件执行失败 —— ${rel}${where}: ${name}: ${detail}`);
    } finally {
      stack.pop();
    }
  };
}

/** `builder.pasteSchem` 的宿主装载器：牢笼解析 + readSchemFile。 */
function makeSchemLoader(baseDir, jailDir = baseDir) {
  return (request) => {
    const target = resolveInsideJail(baseDir, request, 'pasteSchem', jailDir);
    if (!/\.schem$/i.test(target)) {
      throw new Error(`[pasteSchem] 只支持 .schem 文件，收到 ${request}`);
    }
    try {
      return readSchemFile(target);
    } catch (err) {
      throw new Error(`[pasteSchem] 读取 ${request} 失败：${withDisplayPath(err?.message ?? err, target, request)}`);
    }
  };
}

/** `builder.drawImage` 的宿主装载器：牢笼解析 + 读 PNG（同步）。 */
function makeImageLoader(baseDir, jailDir = baseDir) {
  return (request) => {
    const target = resolveInsideJail(baseDir, request, 'drawImage', jailDir);
    if (!/\.png$/i.test(target)) {
      throw new Error(`[drawImage] 只支持 .png 文件，收到 ${request}（别的格式请先转 PNG）`);
    }
    try {
      return loadImagePixels(target);
    } catch (err) {
      throw new Error(`[drawImage] 读取 ${request} 失败：${withDisplayPath(err?.message ?? err, target, request)}`);
    }
  };
}

/** `builder.importMesh` 的宿主装载器（实验性，M5）：牢笼解析 + OBJ 解析。 */
function makeMeshLoader(baseDir, jailDir = baseDir) {
  return (request) => {
    const target = resolveInsideJail(baseDir, request, 'importMesh', jailDir);
    if (!/\.obj$/i.test(target)) {
      throw new Error(`[importMesh] 只支持 .obj 文件，收到 ${request}（实验性：仅 v + f）`);
    }
    try {
      return loadObjTriangles(target);
    } catch (err) {
      throw new Error(`[importMesh] 读取 ${request} 失败：${withDisplayPath(err?.message ?? err, target, request)}`);
    }
  };
}

/* ------------------------------------------------------------------ *
 * 3. voxels → VoxelGrid
 * ------------------------------------------------------------------ */

const isAirType = (type) => {
  const t = String(type ?? '').trim().toLowerCase();
  return t === 'air' || t === 'minecraft:air';
};

/** 语义别名（全大写，如 WALL_STONE）：原样保留，不猜映射（契约 §1.1）。 */
const isSemanticAlias = (type) => /[A-Z]/.test(type) && type === type.toUpperCase();

/**
 * `facing=north,half=top` → `facing=north,half=top`（只按键排序，**不改写内容**）。
 *
 * 刻意不做的事（契约「落空必须出声」）：
 *   - 不校验属性名/值是否合法（那是 L3 的 minecraft-data 校验任务）
 *   - **不做大小写修复**：同类实现 exporter 那套"清洗 + 静默兜底 stone"我们不抄，
 *     写错 `type=top`（应为 `half=top`）就该被校验层硬报错，而不是被我们悄悄改成合法值
 *   - **不清理空白**：`?facing = east` / `?facing=east, half=top` 里的空白原样交给
 *     校验层硬报错（Minecraft 状态串不接受空白），这里不静默改写成合法状态
 *   - 只排序是为了 palette 稳定去重，不改变合法状态的语义
 */
export function normalizeProperties(properties) {
  if (!properties) return '';
  const parts = String(properties)
    .split(',')
    .filter((p) => p !== '');
  parts.sort();
  return parts.join(',');
}

/** 一个 voxel 记录 → palette 里的完整方块状态字符串。 */
export function voxelStateString(v) {
  const raw = String(v.type ?? '').trim();
  if (!raw) {
    // 正常路径下 set() 已经拦住了空 type；这里是最后一道防线，绝不静默兜底 stone
    throw new JsRunError(
      `voxel (${v.x}, ${v.y}, ${v.z}) 没有 type：不允许静默兜底 stone（见 voxelbuilder.mjs 差异清单 D5）`,
      { source: null, kind: 'voxel' },
    );
  }
  let name;
  if (isSemanticAlias(raw)) {
    name = raw; // WALL_STONE 这类语义别名：原样交给后面的层，不在这里猜（L3 会校验出来）
  } else {
    const lower = raw.toLowerCase();
    name = lower.includes(':') ? lower : `minecraft:${lower}`;
  }
  const props = normalizeProperties(v.properties);
  return props ? `${name}[${props}]` : name;
}

/**
 * `builder.voxels` → `{ grid, stats }`。
 * - 同一格后写覆盖先写（`set()` 只在写入被接受时才 push，所以按顺序重放就是最终状态）
 * - `air` 不占格子（IR 默认就是空气），也不参与包围盒
 * - 坐标可能为负：包围盒最小值进 `grid.origin`，局部坐标恒为非负
 */
export function voxelsToGrid(voxels, opts = {}) {
  const source = opts.source ?? null;
  /** @type {Map<string, any>} */
  const final = new Map();
  let skipped = 0;
  for (const v of voxels ?? []) {
    if (!v || !Array.isArray(v.position) || v.position.length < 3) {
      skipped++;
      continue;
    }
    const [x, y, z] = v.position.map((n) => Math.floor(Number(n)));
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      skipped++;
      continue;
    }
    final.set(`${x},${y},${z}`, { x, y, z, type: v.type, mode: v.mode ?? null, properties: v.properties ?? null });
  }

  const kept = [];
  const modes = new Map();
  const unresolved = new Set();
  let airCount = 0;
  for (const v of final.values()) {
    if (isAirType(v.type)) {
      airCount++;
      continue;
    }
    kept.push(v);
    if (v.mode) modes.set(`${v.x},${v.y},${v.z}`, v.mode);
    if (isSemanticAlias(String(v.type ?? ''))) unresolved.add(String(v.type).trim());
  }

  if (kept.length === 0) {
    throw new JsRunError(
      `脚本没有放置任何非空气方块（voxels ${final.size} 格：air ${airCount} 格）——检查脚本是不是没写 builder.set/…，或只写了 air`,
      { source },
    );
  }

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const v of kept) {
    if (v.x < minX) minX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.z < minZ) minZ = v.z;
    if (v.x > maxX) maxX = v.x;
    if (v.y > maxY) maxY = v.y;
    if (v.z > maxZ) maxZ = v.z;
  }
  const size = { x: maxX - minX + 1, y: maxY - minY + 1, z: maxZ - minZ + 1 };
  const cells = size.x * size.y * size.z;
  if (cells > MAX_CELLS) {
    throw new JsRunError(
      `脚本产出的包围盒过大: ${size.x}x${size.y}x${size.z} = ${cells} 格（上限 ${MAX_CELLS}）`,
      { source },
    );
  }

  const grid = createGrid(size, { x: minX, y: minY, z: minZ });
  const modeCounts = new Map();
  for (const v of kept) {
    gridSet(grid, v.x - minX, v.y - minY, v.z - minZ, voxelStateString(v));
    if (v.mode) modeCounts.set(v.mode, (modeCounts.get(v.mode) ?? 0) + 1);
  }

  const stats = {
    source,
    origin: { x: minX, y: minY, z: minZ },
    size: { ...size },
    blocks: kept.length,
    airFiltered: airCount,
    skippedRecords: skipped,
    paletteSize: grid.palette.length,
    nonAir: countNonAir(grid),
    histogram: [...histogram(grid).entries()],
    modes: [...modeCounts.entries()],
    unresolvedAliases: [...unresolved].sort(),
    groups: opts.groups ?? null,
    components: opts.components ?? null,
  };
  return { grid, stats };
}

/* ------------------------------------------------------------------ *
 * 4. 执行
 * ------------------------------------------------------------------ */

/**
 * 从错误栈里取行号。**只认我们自己传进去的 filename**，绝不退回到"栈里第一个
 * :line:col"——那会命中宿主自己的文件（jsrun.mjs:117 之类），给出一个看着像样、
 * 实际错误的行号，比没有行号更坏（契约「不许静默算错」）。
 *
 * V8 的两种格式：
 *   - 运行期错误：`at Object.<anonymous> (script.js:12:5)` → filename:line:col
 *   - 语法错误：  `script.js:2\nconst = ;\n      ^`       → filename:line（没有列号）
 */
function lineFromStack(stack, filename) {
  if (!stack || !filename) return null;
  const esc = String(filename).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const withCol = new RegExp(`${esc}:(\\d+):(\\d+)`).exec(stack);
  if (withCol) return Number(withCol[1]);
  const noCol = new RegExp(`${esc}:(\\d+)`).exec(stack);
  if (noCol) return Number(noCol[1]);
  return null;
}

function toJsRunError(err, info) {
  const { source, timeoutMs } = info;
  if (err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
    return new JsRunError(`脚本执行超时（>${timeoutMs}ms）：可能有死循环`, { source, kind: 'timeout' });
  }
  const line = lineFromStack(err && err.stack, source);
  const name = err && err.name ? err.name : 'Error';
  const msg = err && err.message ? err.message : String(err);
  return new JsRunError(`${name}: ${msg}`, { source, line, kind: 'script' });
}

/**
 * 跑一段 AI 写的 JS 体素脚本 → `VoxelGrid`。
 *
 * 返回的 grid 上挂了一个**不可枚举**属性 `grid.stats`（IR 形状不变，Object.keys /
 * JSON.stringify / deepEqual 都看不到），含 blocks / paletteSize / histogram /
 * modes / unresolvedAliases / diagnostics / console 等，供 cli 出回执与警告：
 *   - `stats.blocks === 0` 不会出现（那种情况直接抛错）
 *   - `stats.unresolvedAliases` 非空 = 脚本用了 WALL_STONE 这类语义别名，L3 会校验失败
 *   - `stats.diagnostics` = builder 收集的警告（浮点坐标、未定义构件、ROOF_ 解析等，有上限）
 *   - `stats.console` = 脚本里 console.* 的输出，**字符串数组，直接拼就能打印**
 *     （`[脚本] ${line}` 不会变成 [object Object]）；结构化版本在 `stats.consoleEntries`
 *     （`[{level, message}]`），`warn`/`error` 在字符串里带 `[warn]`/`[error]` 前缀
 *
 * @param {string} code
 * @param {{dataVersion?:number, source?:string, timeoutMs?:number}} [opts]
 * @returns {import('./ir.mjs').VoxelGrid & {stats:any}}
 */
export function runJsScript(code, opts = {}) {
  const source = opts.source ?? 'script.js';
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const started = Date.now();

  const { code: clean, lineOffset } = stripMarkdownFences(code);
  if (!clean.trim()) {
    throw new JsRunError('脚本是空的（剥离 markdown 围栏后没有可执行代码）', { source, kind: 'empty' });
  }

  const builder = new VoxelBuilder();
  const context = createSandbox(builder);
  guardComponentScope(builder, context);

  // [D20–D22] 跨文件复用：代码导入 use() + 数据导入装载器（pasteSchem / drawImage）。
  //   路径【相对主脚本所在目录】解析（opts.scriptDir），牢笼根 = opts.importBase
  //   （CLI build 传 --import-root 或 CLI 运行目录：scenes/ 下的脚本既能 use('./lib.js')，
  //   也能 use('../assets/x.js')；符号链接按真实路径解开，与物理 cwd 基准一致）。不传 scriptDir
  //   时两者相同（直接调 runJsScript 的测试/文档验证行为不变）。文字栅格化（drawText）不走文件系统。
  const imports = { list: [] };
  if (opts.importBase) {
    const jailDir = realOrResolve(opts.importBase);
    const baseDir = opts.scriptDir ? realOrResolve(opts.scriptDir) : jailDir;
    if (!isWithinJail(baseDir, jailDir)) {
      throw new Error('[use] 主脚本目录必须在牢笼根（importBase）之内（build 用 --import-root 指定包含主脚本目录的根）');
    }
    const deadline = () => timeoutMs - (Date.now() - started);
    context.use = makeUseApi({ context, baseDir, deadline, imports, jailDir });
    builder._schemLoader = makeSchemLoader(baseDir, jailDir);
    builder._imageLoader = makeImageLoader(baseDir, jailDir);
    builder._meshLoader = makeMeshLoader(baseDir, jailDir);
  } else {
    context.use = () => {
      throw new Error('[use] 当前环境没有启用跨文件导入（缺主脚本目录）。CLI 的 build 会自动启用；直接调 runJsScript 请传 opts.importBase。');
    };
  }
  builder._textRaster = rasterizeText;

  try {
    vm.runInNewContext(clean, context, {
      timeout: timeoutMs,
      filename: source,
      lineOffset,
      displayErrors: true,
    });
  } catch (err) {
    throw toJsRunError(err, { source, timeoutMs });
  }

  const { grid, stats } = voxelsToGrid(builder.voxels, {
    source,
    groups: builder.groupCounter,
    components: builder.components.size,
  });
  stats.dataVersion = opts.dataVersion ?? null; // L1 用不到，先收着（契约 §1.6 由 L3 落盘时用）
  stats.durationMs = Date.now() - started;
  stats.timeoutMs = timeoutMs;
  stats.lineOffset = lineOffset;
  stats.imports = imports.list;
  stats.componentList = builder.listComponents();
  stats.legalOverhangs = builder._legalOverhangs ? [...builder._legalOverhangs] : [];
  // [D28] 告示牌方块实体：世界坐标 → grid 局部坐标，挂到 grid 上供 writeSchem 写入
  if (builder.blockEntities?.length) {
    const be = builder.blockEntities.map((b) => {
      let nbt = b.nbt;
      if (b.plain && nbt) {
        // 脚本侧（setNbt）给的是普通 JS 对象：转成带类型 tag；pasteSchem 传的是 typed，原样
        const converted = plainToNbtTag(nbt);
        nbt = converted?.v;
      }
      return {
        x: b.x - stats.origin.x, y: b.y - stats.origin.y, z: b.z - stats.origin.z,
        id: b.id, nbt, front_text: b.front_text, back_text: b.back_text, waxed: b.waxed,
      };
    });
    Object.defineProperty(grid, 'blockEntities', { value: be, enumerable: false, writable: true, configurable: true });
    stats.blockEntities = be.length;
  } else {
    stats.blockEntities = 0;
  }
  stats.paste = builder._pasteAudit ?? null;
  // [D25] 分组统计：从 positionMap（最终生效状态）回溯 groupId。
  //   stats.groups = [{ name, blocks, paletteSize, bbox }]（小，可进 JSON）
  //   stats.groupNames / stats.groupIndex（Uint32Array，0=无分组；非枚举，不进 JSON）
  //   --group-report / --highlight-group 靠它，不需要重跑脚本。
  {
    const groupNames = [];
    const groupSeen = new Map();
    const groupStat = [];
    for (const [, d] of builder.positionMap) {
      const g = d.groupId ?? null;
      if (!groupSeen.has(g)) {
        groupSeen.set(g, groupNames.length);
        groupNames.push(g);
        groupStat.push({ name: g, blocks: 0, palette: new Set(), bbox: null });
      }
    }
    const groupIndex = new Uint32Array(grid.data.length);
    const { x: SW, y: SH, z: SL } = grid.size;
    for (const [key, d] of builder.positionMap) {
      if (String(d.type).toLowerCase() === 'air') continue;
      const [wx, wy, wz] = key.split(',').map(Number);
      const lx = wx - stats.origin.x, ly = wy - stats.origin.y, lz = wz - stats.origin.z;
      if (lx < 0 || ly < 0 || lz < 0 || lx >= SW || ly >= SH || lz >= SL) continue;
      const gi = groupSeen.get(d.groupId ?? null);
      groupIndex[lx + lz * SW + ly * SW * SL] = gi + 1;
      const gs = groupStat[gi];
      gs.blocks++;
      gs.palette.add(`${d.type}${d.properties ? `?${d.properties}` : ''}`);
      const b = gs.bbox;
      if (!b) gs.bbox = { minX: wx, minY: wy, minZ: wz, maxX: wx, maxY: wy, maxZ: wz };
      else {
        if (wx < b.minX) b.minX = wx;
        if (wx > b.maxX) b.maxX = wx;
        if (wy < b.minY) b.minY = wy;
        if (wy > b.maxY) b.maxY = wy;
        if (wz < b.minZ) b.minZ = wz;
        if (wz > b.maxZ) b.maxZ = wz;
      }
    }
    stats.groupNames = groupNames;
    stats.groups = groupStat.map((g) => ({
      name: g.name,
      blocks: g.blocks,
      paletteSize: g.palette.size,
      bbox: g.bbox,
    }));
    Object.defineProperty(stats, 'groupIndex', {
      value: groupIndex, enumerable: false, writable: false, configurable: true,
    });
  }
  stats.diagnostics = builder.diagnostics;
  stats.diagnosticsCounts = { ...builder._diagCounts };
  // stats.console 是**字符串数组**（已格式化，直接可打印）；结构化版本在 consoleEntries
  const consoleSink = context.__consoleSink;
  stats.console = consoleSink.map((e) => e.text);
  stats.consoleEntries = consoleSink.map((e) => ({ level: e.level, message: e.message }));
  stats.fenced = lineOffset > 0 || clean !== String(code ?? '');

  Object.defineProperty(grid, 'stats', {
    value: stats,
    enumerable: false,
    writable: false,
    configurable: true,
  });
  // 契约铁律 6：DataVersion 必须显式。管线里（selfcheck / cli check）会读 grid.dataVersion，
  // 所以传进来就挂在 grid 上；同样不可枚举，IR 形状（size/origin/palette/data）不变。
  if (opts.dataVersion != null) {
    Object.defineProperty(grid, 'dataVersion', {
      value: opts.dataVersion,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }
  return grid;
}

export default { runJsScript, stripMarkdownFences, voxelsToGrid, createSandbox, guardComponentScope, JsRunError, DEFAULT_TIMEOUT_MS };

#!/usr/bin/env node
/**
 * mc-build CLI —— 完整教程见 `mc-build tutorial`。
 *
 * owner: Lead。
 *
 * 定位：**独立项目，产出 .schem 即终点**。它把"LLM 写脚本 → 自检 → 改 → 自检
 * → 产出成熟建筑格式（.schem, Sponge v3）"整条链做扎实；盖进世界交给玩家自己
 * （Baritone / Litematica / WorldEdit 导入皆可）。本工具不连服务器、不做施工。
 *
 * 依赖各层导出：
 *   src/jsrun.mjs        runJsScript(code, opts) -> VoxelGrid   （node:vm 执行 JS 脚本）
 *   src/selfcheck.mjs    出图 + 客观检查（自检包）
 *   src/schem.mjs        writeSchem(grid, opts) -> Buffer ; readSchem(buf, opts) -> VoxelGrid
 *   src/validate.mjs     validateGrid(grid, opts) -> { ok, errors }
 *   src/render.mjs       renderPng(grid, opts) -> Buffer ; renderAscii(grid, opts) -> string
 *
 * 退出码：0 成功（emit 生成计划即成功，即使 ok=false）；1 编译/校验/读写/自检失败；2 用法错误。
 */

import { readFileSync, writeFileSync, mkdirSync, statSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, resolve, basename } from 'node:path';
import { TUTORIAL_HELP, listTutorialChapters, renderCommandHelp, renderTutorial } from './tutorial.mjs';

const USAGE = `mc-build —— LLM 写的脚本 → 标准建筑文件（.schem）

用法：
  mc-build build   <script.js>  -o <out.schem> [--mc VERSION] [--format schem|schem2] [--views top,south,east] [--group-report] [--timeout MS] [--import-root DIR] [--json] [--manifest FILE]
  mc-build preview <in.schem>   -o <out.png>   [--view NAME | --azimuth D --elevation D | --eye x,y,z --target x,y,z] [--crop x0,y0,z0,x1,y1,z1] [--orbit N] [--persp [--fov D]] [--shift-x D --shift-y D] [--ruler [STEP]] [--ascii] [--zoom N] [--json] [--manifest FILE]
  mc-build check   <in.schem>   [--json]
  mc-build assets  <dir>        [--json]
  mc-build emit    <in.schem>   [--origin x,y,z] [--clear-air] [--max-fill N] [--json] [-o FILE]
  mc-build tutorial [章节 id] [--list]
  mc-build help    [命令]

说明：
  build   把 **JavaScript** 脚本编译成 .schem (Sponge v3)。
          脚本由 node:vm 执行，全局只有 \`builder\` 和 \`use()\`；完整 API 用 \`mc-build tutorial builder-api\` 查询。
          禁止 Math.random()——要随机请用 builder.randomAt(x,y,z)，否则同脚本重跑结果不同。
          --format schem2 写 Sponge **v2** .schem（Baritone 的 #build 能读；v3 它不认）。
                          v2 与 v3 方块数据完全一致，只是 NBT 外层不同；WorldEdit 两种都读。
          --views 覆盖自检出图视角（默认 6 视角；所有场景完整出图）。
          --timeout MS 脚本执行时限（默认 5000；百万格级自建场景按需放宽，超时仍是硬错误）。
          --import-root DIR 跨文件导入根目录（牢笼根），仅 build 支持；默认 CLI 运行目录，
                          相对路径按 CLI 当前目录解析；目标为符号链接时按真实路径作为导入根；
                          根内符号链接按真实路径判定，指向根外的引用被拒绝。
                          use() / pasteSchem / drawImage / importMesh 的路径仍相对主脚本
                          所在目录解析，只要求不越出此目录；主脚本目录必须在该目录之内。
                          缺值/空值/后接 - 开头参数按用法错误退出 2；不存在、不是目录或
                          不可读时单行报错退出 1（回显传入路径，不泄漏绝对路径、不打印堆栈）。
          --group-report 额外输出**分组统计**（每组格数/palette/悬空/不连通）与贴图审计。
          --manifest FILE 把本命令 --json 会输出的同一个结构化 JSON 写到文件（父目录自动创建）；
                          stdout 仍按是否加 --json 输出。人类可读输出不打印自动生成的图片/ASCII 路径
                          （build 首行仍回显传入的 -o）；build 的 selfcheck 含 images / asciiPath /
                          planPath / materials 等结构化字段。写失败（如目标已是目录）以退出码 1 报错，
                          已写出的产物不回滚。
          自检包抛错时以退出码 1 结束（.schem 已写出），不写 manifest、不输出成功回执或 JSON。
  preview 出等距 PNG。**可以自选任意角度**：
            --view <名字>          用预设（main / south / east / north / west / top / iso-nw …）
            --ruler [STEP]         俯视图叠加坐标标尺（STEP 缺省按尺寸取 50/100）——整城审查用
            --crop x0,y0,z0,x1,y1,z1   定点取景：只渲染这个世界坐标盒（含端点）——审查单体/院落用
            --highlight-group <name>   高亮指定分组（橙色）
            --highlight-unconnected    高亮与地面不连通的格（红色），与 group 高亮同图可区分
            --azimuth D --elevation D  自定义正交相机。方位角 0=北(-z)、90=东(+x)、180=南(+z)；
                                   仰角 0=平视、90=俯视。两者都要给。
            --persp                切**透视**投影（默认正交——判断开间大小要用正交）；
                                   透视只适用于等轴/自定义角度视图，立面与俯视预设不参与。
                                   --fov 20..100 视场角（默认 40，越大透视越强；40≈50mm 全画幅）。
            --shift-x D --shift-y D 镜头移位：不转相机、按画面宽/高的比例平移取景框
                                   （正值 = 框向右/上移，内容向左/下移；范围 [-2,2]）。
            --eye x,y,z --target x,y,z  自由相机（世界坐标，按 .schem 的 origin 自动换算）：
                                   站在 eye 看向 target。配合 --persp 时取景窗口固定，
                                   --fov 真正控制构图（不会被自动取景吃掉）；正交下方向即构图。
            --orbit N              绕一圈渲 N 帧（写 <base>.orbit00.png …），默认仰角 30°（可另给 --elevation）
            --ascii                额外打印 ASCII 侧影（给看不了图的调用方兜底）
            --manifest FILE        把与 --json 相同的结构化 JSON 写到文件（含 shots 的完整 path）；
                                   人类可读输出不打印自动生成的图片路径；写失败以退出码 1 报错，
                                   已写出的产物不回滚
  check   校验 palette 合法性并报统计与异常簇（不逐格罗列）。
  assets  扫描目录下的 .js 构件库与 .schem 成品，输出资产清单
          （构件名称/尺寸/格数/锚点，成品的尺寸/palette；构件库列出依赖）。
  emit    把 .schem 变成**施工计划**：命令序列 + 方块清单。
          命令执行器用 /fill + /setblock（需要 op）；手工执行器逐块放置。
          --origin x,y,z   局部 (0,0,0) 放在世界的哪个坐标（默认用文件里的 origin）
          --clear-air      空气也写（清场）；默认只写非空气方块
          --max-fill N     单条 /fill 的方块上限（默认 32768，原版硬限制）
          命令超过 256 字符时不静默截断：仍生成计划并以退出码 0 结束，
          由计划内的 ok / tooLong / stats.maxCommandChars 表达不可执行性。

  本工具**不做施工**：产出 .schem 即终点，导入游戏交给玩家
  （Baritone / Schematica / Litematica / WorldEdit 均可加载 Sponge v3）。

设计取舍：
  · **不自己造 DSL**：语言用 JavaScript，引擎用 Node 的 vm。LLM 对 JavaScript 的
    分布最熟，写出来的脚本能直接跑；换一套自造语法等于凭空增加出错面。
  · **不静默兜底**：同类实现把认不出的方块名悄悄换成 stone，错字永远暴露不了。我们硬报错。

退出码：0 成功（emit 生成计划即成功，即使 ok=false） · 1 编译/校验/读写/自检失败 · 2 用法错误
`;

function die(msg, code = 2) {
  process.stderr.write(`mc-build: ${msg}\n`);
  if (code === 2) process.stderr.write(`\n${USAGE}`);
  process.exit(code);
}

function parseArgs(argv) {
  const [verb, ...rest] = argv;
  const out = { verb, positional: [], flags: {} };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '-o' || a === '--out') {
      out.flags.out = rest[++i];
    } else if (a === '--data-version') {
      out.flags.dataVersion = Number(rest[++i]);
    } else if (a === '--mc') {
      out.flags.mc = rest[++i];
    } else if (a === '--zoom') {
      out.flags.zoom = Number(rest[++i]);
    } else if (a === '--persp') {
      out.flags.persp = true;
    } else if (a === '--fov') {
      out.flags.fov = Number(rest[++i]);
    } else if (a === '--shift-x') {
      out.flags.shiftX = Number(rest[++i]);
    } else if (a === '--shift-y') {
      out.flags.shiftY = Number(rest[++i]);
    } else if (a === '--eye') {
      out.flags.eye = rest[++i];
    } else if (a === '--target') {
      out.flags.target = rest[++i];
    } else if (a === '--views') {
      out.flags.views = rest[++i];
    } else if (a === '--format') {
      out.flags.format = rest[++i];
    } else if (a === '--highlight-group') {
      out.flags.highlightGroup = rest[++i];
    } else if (a === '--highlight-unconnected') {
      out.flags.highlightUnconnected = true;
    } else if (a === '--group-report') {
      out.flags.groupReport = true;
    } else if (a === '--ruler') {
      const next = rest[i + 1];
      if (next !== undefined && /^\d+$/.test(next)) { out.flags.ruler = Number(next); i++; }
      else out.flags.ruler = true;
    } else if (a === '--infer-states') {
      out.flags.inferStates = true;
    } else if (a === '--ascii') {
      out.flags.ascii = true;
    } else if (a === '--highlight') {
      out.flags.highlight = true;
    } else if (a === '--json') {
      out.flags.json = true;
    } else if (a === '--manifest') {
      const v = rest[i + 1];
      if (v === undefined || v.trim() === '' || v.startsWith('-')) die('--manifest 需要文件路径');
      out.flags.manifest = v;
      i++;
    } else if (a === '--import-root') {
      const v = rest[i + 1];
      if (v === undefined || v.trim() === '' || v.startsWith('-')) die('--import-root 需要目录路径');
      out.flags.importRoot = v;
      i++;
    } else if (a === '--origin') {
      out.flags.origin = rest[++i];
    } else if (a === '--clear-air') {
      out.flags.clearAir = true;
    } else if (a === '--max-fill') {
      out.flags.maxFill = Number(rest[++i]);
    } else if (a === '--crop') {
      out.flags.crop = rest[++i];
    } else if (a === '--timeout') {
      out.flags.timeoutMs = Number(rest[++i]);
    } else if (a === '--ground-seed') {
      const v = rest[++i];
      out.flags.groundSeed = out.flags.groundSeed ? [].concat(out.flags.groundSeed, v) : [v];
    } else if (a === '--no-hanging-support') {
      out.flags.hangingSupport = false;
    } else if (a === '--no-selfcheck') {
      out.flags.noSelfcheck = true;
    } else if (a === '--shots') {
      out.flags.shots = rest[++i];
    } else if (a === '--view') {
      out.flags.view = rest[++i];
    } else if (a === '--azimuth') {
      out.flags.azimuth = rest[++i];
    } else if (a === '--elevation') {
      out.flags.elevation = rest[++i];
    } else if (a === '--orbit') {
      out.flags.orbit = rest[++i];
    } else if (a.startsWith('-')) {
      die(`未知参数 ${a}`);
    } else {
      out.positional.push(a);
    }
  }
  return out;
}

function writeOut(path, buf) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, buf);
}

function writeJson(path, value) {
  writeOut(path, JSON.stringify(value, null, 2) + '\n');
}

/** 把错误文本里的绝对路径换回调用方给出的路径（pairs 按长路径在前的顺序替换），不泄漏宿主目录。 */
function withUserPath(text, pairs) {
  let out = String(text ?? '');
  for (const [absPath, rawPath] of pairs) out = out.split(absPath).join(rawPath);
  return out;
}

/** 写文件失败：单行错误、回显调用方路径、退出 1，不抛未捕获堆栈。 */
function writeFailed(label, path, e) {
  const abs = resolve(path);
  const reason = withUserPath(e?.message ?? e, [
    [abs, path],
    [dirname(abs), dirname(path)],
  ]);
  process.stderr.write(`mc-build: 无法写 ${label}${path}：${reason}\n`);
  process.exit(1);
}

/** build / preview 写 --manifest：失败时给明确错误并以退出码 1 结束，不抛未捕获堆栈。 */
function writeManifest(path, value) {
  try {
    writeJson(path, value);
  } catch (e) {
    writeFailed('--manifest ', path, e);
  }
}

/** CLI 产物写入（build -o / preview -o / emit -o）：与 --manifest 同样的友好错误。 */
function writeOutOrDie(path, buf) {
  try {
    writeOut(path, buf);
  } catch (e) {
    writeFailed('', path, e);
  }
}

function writeJsonOrDie(path, value) {
  try {
    writeJson(path, value);
  } catch (e) {
    writeFailed('', path, e);
  }
}

/** `--import-root`：必须是存在且可读取的目录，返回真实绝对路径；目标错误单行 stderr、退出 1，不泄漏绝对路径或堆栈。 */
function resolveImportRoot(raw) {
  const abs = resolve(raw);
  const fail = (message) => {
    process.stderr.write(`mc-build: ${message}\n`);
    process.exit(1);
  };
  const readReason = (e) => withUserPath(e?.message ?? e, [
    [abs, raw],
    [dirname(abs), dirname(raw)],
  ]);
  let stats;
  try {
    stats = statSync(abs);
  } catch (e) {
    if (e?.code === 'ENOENT') fail(`--import-root 目录不存在：${raw}`);
    fail(`--import-root 无法读取目录 ${raw}：${readReason(e)}`);
  }
  if (!stats.isDirectory()) fail(`--import-root 需要目录：${raw}（不是目录）`);
  try {
    readdirSync(abs); // 真正读取目录项：仅有 stat 权限（如 chmod 111）不算可读
  } catch (e) {
    fail(`--import-root 无法读取目录 ${raw}：${readReason(e)}`);
  }
  try {
    return realpathSync(abs); // 牢笼比较使用真实路径，与主脚本目录（物理 cwd）基准一致
  } catch (e) {
    fail(`--import-root 无法读取目录 ${raw}：${readReason(e)}`);
  }
}

/**
 * 目标版本。契约铁律 6 要求 DataVersion 显式，所以这里不依赖任何库的默认值。
 *
 * 默认钉 1.21.11（DataVersion 4671）—— 本机 minecraft-data@3.111.0 支持的最高版本。
 * 常用对应关系（来自 minecraft-data，不要凭记忆写）：
 *   1.20.4 → 3700   1.21 → 3953    1.21.4 → 4189
 *   1.21.5 → 4325   1.21.8 → 4440  1.21.9 → 4554   1.21.11 → 4671
 */
const DEFAULT_MC_VERSION = '1.21.11';

/** `--mc <版本号>` 优先；其次 `--data-version <数字>`。都不给就用默认。 */
async function resolveDataVersion(flags) {
  if (flags.dataVersion != null) {
    if (!Number.isFinite(flags.dataVersion) || flags.dataVersion <= 0) {
      die(`--data-version 非法：${flags.dataVersion}`);
    }
    return flags.dataVersion;
  }
  const target = flags.mc ?? DEFAULT_MC_VERSION;
  const mcd = (await import('minecraft-data')).default;
  const entry = mcd.versions.pc.find((v) => v.minecraftVersion === target);
  if (!entry) {
    const known = mcd.versions.pc
      .filter((v) => v.releaseType === 'release')
      .map((v) => v.minecraftVersion)
      .join(', ');
    die(`--mc 不认识版本 "${target}"。已知版本：${known}\n（也可以直接用 --data-version 给数字）`);
  }
  return entry.dataVersion;
}

async function cmdBuild(args) {
  const src = args.positional[0];
  const out = args.flags.out;
  if (!src || !out) die('build 需要 <script.js> 和 -o <out.schem>');

  const dataVersion = await resolveDataVersion(args.flags);

  let text;
  try {
    text = readFileSync(src, 'utf8');
  } catch (e) {
    process.stderr.write(`mc-build: 读不到脚本 ${src}: ${e.message}\n`);
    process.exit(1);
  }

  const { runJsScript } = await import('./jsrun.mjs');
  const { validateGrid } = await import('./validate.mjs');
  const { writeSchem, writeSchemV2 } = await import('./schem.mjs');

  if (args.flags.timeoutMs !== undefined && (!Number.isFinite(args.flags.timeoutMs) || args.flags.timeoutMs <= 0)) {
    die('--timeout 需要正数毫秒（例如 --timeout 20000）');
  }

  const format = String(args.flags.format ?? 'schem').toLowerCase();
  if (!['schem', 'schem2', 'v3', 'v2'].includes(format)) {
    die('--format 只支持 schem（Sponge v3，默认）或 schem2（Sponge v2，Baritone 可读）');
  }
  const isV2 = format === 'schem2' || format === 'v2';

  // 浮空作品（浮岛/飞廊）：--ground-seed x0,y0,z0,x1,y1,z1 声明"这些块算地面"，可重复。
  // 参数解析/校验必须在自检之外完成：非法输入按用法错误退出 2，不落成"自检包出错"。
  let groundSeeds = null;
  if (args.flags.groundSeed != null) {
    groundSeeds = [].concat(args.flags.groundSeed).map((v) => {
      const n = String(v).split(',').map(Number);
      if (n.length !== 6 || n.some((x) => !Number.isFinite(x))) {
        die(`--ground-seed 需要 6 个数字 x0,y0,z0,x1,y1,z1，收到 ${v}`);
      }
      return { x0: n[0], y0: n[1], z0: n[2], x1: n[3], y1: n[4], z1: n[5] };
    });
  }

  const importBase = args.flags.importRoot === undefined ? process.cwd() : resolveImportRoot(args.flags.importRoot);

  let grid;
  const resolvedSrc = resolve(src);
  try {
    // [D25] 路径【相对主脚本所在目录】解析（写脚本时最直觉），牢笼根 = --import-root 或 CLI 运行目录：
    // scenes/ 下的脚本既能 use('./lib.js')，也能 use('../assets/x.js')，但都不许越出牢笼根；
    // 主脚本所在目录必须位于牢笼根之内（jsrun 校验）。
    grid = runJsScript(text, {
      dataVersion,
      source: resolvedSrc,
      importBase,
      scriptDir: dirname(resolvedSrc),
      timeoutMs: args.flags.timeoutMs,
    });
  } catch (e) {
    process.stderr.write(`mc-build: 编译失败：${withUserPath(e?.message ?? e, [[resolvedSrc, src]])}\n`);
    process.exit(1);
  }

  // 脚本自己的 log() 输出，原样带给调用方（自检时很有用）。
  // **必须避开 --json**：否则 stdout 混进人类可读的行，调用方 JSON.parse 直接炸。
  // console 本身也进 --json 的 payload，所以要拿还是拿得到。
  const scriptConsole = grid.stats?.console ?? [];
  if (!args.flags.json) {
    for (const line of scriptConsole) process.stdout.write(`  [脚本] ${line}\n`);
  }

  let inferStats = null;
  let lowConfidence = [];
  if (args.flags.inferStates) {
    const { inferStates } = await import('./states.mjs');
    const r = inferStates(grid, { dataVersion });
    grid = r.grid;
    inferStats = r.stats ?? null;
    lowConfidence = r.lowConfidence ?? [];
  }

  // 引擎只做诊断、不替用户兜底。同类实现 同类项目 会把认不出的方块名**静默换成 stone**，
  // 于是它自己代码里的错字（'cobbl石'、'cut_iron'）永远暴露不了，建筑里悄悄多出一堆石头。
  // 我们的策略相反：引擎把可疑之处记进 diagnostics，这里全部提到 stderr 上。
  const warnings = [];
  const st = grid.stats ?? {};
  for (const a of st.unresolvedAliases ?? []) {
    warnings.push(
      `脚本用了语义别名 "${a}"，引擎不认识，它会原样写进 palette —— 后续校验必然失败。` +
        `请改用真实方块名。`
    );
  }
  for (const d of st.diagnostics ?? []) {
    const s = typeof d === 'string' ? d : [d.code, d.message].filter(Boolean).join(' ') || JSON.stringify(d);
    warnings.push(s);
  }

  // 静默成功是最坏的失败模式。全空的 .schem 一定是个错误，必须挡住。
  const nonAir = grid.data.reduce((n, v2) => n + (v2 !== 0 ? 1 : 0), 0);
  if (nonAir === 0) {
    process.stderr.write(
      `mc-build: 产出 0 格方块——这不是一个可用的建筑文件。\n` +
        `  最常见的原因：\n` +
        `    1. 脚本里的循环范围/条件对所有格子都不成立（边界写反、坐标算错）。\n` +
        `    2. 只调用了 builder.set/get，没有真正写入任何方块。\n` +
        `    3. 写入的坐标全部落在同一个位置，被后面的覆盖。\n` +
        `  建议：先在脚本里用 builder.log() 打印你的边界和计数，看它们是不是你预期的值。\n`
    );
    process.exit(1);
  }

  // 契约铁律 7：palette 必须逐条校验，非法就报错，不许静默通过。
  const v = validateGrid(grid, { dataVersion });
  if (!v.ok) {
    process.stderr.write(`mc-build: palette 校验失败（${v.errors.length} 条）：\n`);
    for (const err of v.errors) {
      process.stderr.write(`  - ${err.state}: ${err.reason}\n`);
    }
    process.exit(1);
  }

  let buf;
  try {
    // validate:false —— 上面已经用 validateGrid 校验过，且这里的错误报告更友好
    // （列出前 20 条并以退出码 1 结束）。不重复校验。
    // 不变式：cli.mjs 保证只有 validateGrid 通过后才会调 writeSchem。
    // writeSchem 自己的默认校验仍然开着，保护其它调用方。
    buf = isV2
      ? writeSchemV2(grid, { dataVersion, validate: false, lowConfidence })
      : writeSchem(grid, { dataVersion, validate: false, lowConfidence });
  } catch (e) {
    process.stderr.write(`mc-build: 写 ${isV2 ? 'Sponge v2' : 'Sponge v3'} .schem 失败：${e.message}\n`);
    process.exit(1);
  }
  writeOutOrDie(out, buf);

  // ---- 自检包：默认开启 -------------------------------------------------------
  // 这是我们相对于先行者的**唯一**差异化——让模型看得见自己盖了什么。
  // 默认开，因为子代理的迭代回路是"写 → build → 看图 → 改"；少一步
  // （还要单独跑 preview）就多一次"忘了看图就交卷"的机会，而那正是要防的事。
  // 用 --no-selfcheck 关掉。
  let sc = null;
  if (!args.flags.noSelfcheck) {
    const { selfcheck } = await import('./selfcheck.mjs');
    const shotsArg = args.flags.shots ?? (dirname(out) || '.');
    const shotsDir = resolve(shotsArg);
    const views = args.flags.views
      ? String(args.flags.views).split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    try {
      sc = selfcheck(grid, {
        dataVersion,
        outDir: shotsDir,
        basename: basename(out).replace(/\.schem$/i, ''),
        views,
        ruler: args.flags.groupReport ? true : args.flags.ruler,
        legalOverhangs: new Set(grid.stats?.legalOverhangs ?? []),
        groundSeeds,
        // 吊挂方向校验（chain 只认上方支撑）。--no-hanging-support 关掉
        hangingSupport: args.flags.hangingSupport !== false,
      });
    } catch (e) {
      process.stderr.write(`mc-build: 自检包出错（.schem 已写出）：${withUserPath(e?.message ?? e, [[shotsDir, shotsArg]])}\n`);
      process.exit(1);
    }
  }

  // [D25] 分组报告：per-group 格数 / palette / 悬空 / 不连通 + 贴图审计
  let groupReport = null;
  if (args.flags.groupReport) {
    const st = grid.stats ?? {};
    const names = st.groupNames ?? [];
    const gi = st.groupIndex;
    const W = grid.size.x, L = grid.size.z;
    const per = names.map(() => ({ unsupported: 0, detached: 0 }));
    const tally = (cells, key) => {
      if (!gi) return;
      for (const c of cells ?? []) {
        const g = gi[c.x + c.z * W + c.y * W * L];
        if (g > 0) per[g - 1][key]++;
      }
    };
    tally(sc?.floating?.unsupported?.cells, 'unsupported');
    tally(sc?.floating?.detached?.cells, 'detached');
    groupReport = (st.groups ?? []).map((g, i) => ({
      name: g.name ?? '(未分组)',
      blocks: g.blocks,
      paletteSize: g.paletteSize,
      bbox: g.bbox,
      unsupported: per[i].unsupported,
      detached: per[i].detached,
    })).sort((a, b) => b.blocks - a.blocks);
  }

  const summary = {
    ok: true,
    out: resolve(out),
    bytes: buf.length,
    format: isV2 ? 'schem2' : 'schem',
    formatLabel: isV2 ? 'Sponge v2 (Baritone)' : 'Sponge v3',
    dataVersion,
    size: grid.size,
    origin: grid.origin,
    paletteSize: grid.palette.length,
    nonAir,
    inferred: args.flags.inferStates,
    inferStats,
    // 契约铁律 10：只给计数与异常簇，绝不逐格罗列。
    lowConfidenceCount: lowConfidence.length,
    warnings,
    scriptConsole,
    paste: grid.stats?.paste ?? null,
    blockEntities: grid.stats?.blockEntities ?? 0,
    groups: grid.stats?.groups ?? null,
    groupReport,
    selfcheck: sc
      ? {
          ok: sc.ok,
          errors: sc.errors,
          warnings: sc.warnings,
          floating: sc.floating,
          images: sc.images,
          asciiPath: sc.asciiPath,
          planPath: sc.planPath,
          materials: sc.stats.materials,
        }
      : null,
  };

  if (args.flags.manifest != null) writeManifest(args.flags.manifest, summary);

  if (args.flags.json) {
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  } else {
    process.stdout.write(
      `OK build → ${out}\n` +
        `  ${buf.length} 字节 · ${summary.size.x}x${summary.size.y}x${summary.size.z} · ` +
        `${summary.nonAir} 格 · palette ${summary.paletteSize} 项 · ${summary.formatLabel} · DataVersion ${dataVersion}\n` +
        (summary.inferred
          ? `  状态推断：已启用${inferStats ? ` · ${JSON.stringify(inferStats)}` : ''}\n`
          : '')
    );
    if (lowConfidence.length) {
      process.stdout.write(`  ⚠ ${lowConfidence.length} 格推断置信度低，建议 preview 高亮查看\n`);
    }
    for (const w of warnings) process.stderr.write(`mc-build: ⚠ ${w}\n`);

    if (sc) {
      const { formatReceipt } = await import('./selfcheck.mjs');
      process.stdout.write('\n' + formatReceipt(sc) + '\n');
    }

    if (groupReport) {
      process.stdout.write(`\n分组报告（${groupReport.length} 组）：\n`);
      process.stdout.write(`  ${'组名'.padEnd(26)}${'格数'.padStart(8)}  palette  无支撑  不连通\n`);
      for (const g of groupReport) {
        process.stdout.write(
          `  ${String(g.name).padEnd(26)}${String(g.blocks).padStart(8)}${String(g.paletteSize).padStart(9)}` +
          `${String(g.unsupported).padStart(8)}${String(g.detached).padStart(8)}\n`,
        );
      }
    }
    if (grid.stats?.blockEntities) {
      process.stdout.write(`\n方块实体：${grid.stats.blockEntities} 个（NBT 完整写入 .schem 的 BlockEntities）\n`);
    }
    const pa = grid.stats?.paste;
    if (pa) {
      process.stdout.write(
        `\n贴图审计：${pa.assets} 次贴图 · 尝试 ${pa.attempts} 格 · 贴入 ${pa.placed} 格 · 丢失 ${pa.blocked} 格` +
        (pa.blocked ? `\n  失败样本：${pa.blockedSamples.map((s) => `${s.asset}(${s.x},${s.y},${s.z})`).join(' ')}` : '') + '\n',
      );
    }
  }
  process.exit(0);
}

/** 从 --view / --azimuth / --elevation 得到传给渲染器的 view 参数。 */
function cameraArg(args) {
  const hasAz = args.flags.azimuth !== undefined;
  const hasEl = args.flags.elevation !== undefined;
  if (!hasAz && !hasEl) return args.flags.view ? { view: args.flags.view } : {};

  if (hasAz !== hasEl) {
    die('--azimuth 和 --elevation 必须一起给（只想用预设就用 --view <名字>）');
  }
  const azimuth = Number(args.flags.azimuth);
  const elevation = Number(args.flags.elevation);
  if (!Number.isFinite(azimuth) || !Number.isFinite(elevation)) {
    die(`--azimuth/--elevation 需要数字，收到 ${args.flags.azimuth} / ${args.flags.elevation}`);
  }
  return { view: { azimuth, elevation } };
}

async function cmdPreview(args) {
  const src = args.positional[0];
  const out = args.flags.out;
  if (!src) die('preview 需要 <in.schem>');

  const { readSchem } = await import('./schem.mjs');
  const { renderPng, renderAscii, VIEW_NAMES } = await import('./render.mjs');

  let grid;
  try {
    grid = readSchem(readFileSync(src), {});
  } catch (e) {
    process.stderr.write(`mc-build: 读 .schem 失败：${e.message}\n`);
    process.exit(1);
  }

  // --highlight 把 L2 标出的低置信度格子画成醒目颜色。
  // 它比"结果好不好看"信息量大得多：模型一眼就能看到"哪片推断没把握"。
  // 数据来自 build --infer-states 写进 Metadata 的记录。
  let highlight;
  if (args.flags.highlight) {
    highlight = grid.lowConfidence;
    if (!highlight || highlight.length === 0) {
      process.stderr.write(
        `mc-build: --highlight 但文件里没有 lowConfidence 记录。\n` +
          `  它由 \`build --infer-states\` 写入；没用那个开关构建过就没有。\n`
      );
      highlight = undefined;
    } else {
      process.stderr.write(`mc-build: 高亮 ${highlight.length} 格低置信度推断\n`);
    }
  }

  // [M4] 双色高亮：--highlight-group（橙）/ --highlight-unconnected（红）
  const extraHl = [];
  if (args.flags.highlightGroup) {
    const names = grid.stats?.groupNames ?? [];
    const idx = names.indexOf(args.flags.highlightGroup);
    if (idx < 0) {
      const preview = names.filter(Boolean).join(' / ');
      die(`--highlight-group 找不到分组 "${args.flags.highlightGroup}"。脚本里有：${preview || '(没有分组)'}`);
    }
    const gi = grid.stats.groupIndex;
    const W = grid.size.x, L = grid.size.z;
    if (gi) {
      for (let i = 0; i < gi.length; i++) {
        if (gi[i] !== idx + 1) continue;
        const y = Math.floor(i / (W * L));
        const rem = i % (W * L);
        extraHl.push({ x: rem % W, y, z: Math.floor(rem / W), color: '#ff9500' });
      }
    }
  }
  if (args.flags.highlightUnconnected) {
    const { findFloating } = await import('./selfcheck.mjs');
    const f = findFloating(grid);
    for (const c of f.detached.cells ?? []) extraHl.push({ ...c, color: '#ff2d55' });
    process.stderr.write(`mc-build: 高亮 ${f.detached.count} 格不连通\n`);
  }
  if (extraHl.length) highlight = [...(highlight ?? []), ...extraHl];

  const shots = [];

  // 参数冲突当场报错，别让"两个都给"变成行为不明
  if (args.flags.view && (args.flags.azimuth !== undefined || args.flags.orbit !== undefined)) {
    die('--view 和 --azimuth/--orbit 不能一起用：要么选预设，要么自己给角度');
  }
  if (args.flags.orbit !== undefined && args.flags.azimuth !== undefined) {
    die('--orbit 本身就是绕一圈，不用再给 --azimuth（想调俯仰就只给 --elevation）');
  }
  if (args.flags.persp && args.flags.view && ['north', 'south', 'east', 'west', 'top'].includes(String(args.flags.view))) {
    die('--persp 只适用于等轴/自定义角度视图：立面（north/south/east/west）和俯视（top）是平面正投影，不参与透视');
  }
  if ((args.flags.shiftX !== undefined || args.flags.shiftY !== undefined) && args.flags.view && ['north', 'south', 'east', 'west', 'top'].includes(String(args.flags.view))) {
    die('--shift-x/--shift-y 只适用于等轴/自定义角度视图：立面/俯视是专用布局，不参与镜头移位');
  }
  // 自由相机 [D23]：eye/target 成对，且与角度类参数互斥（方向只能有一个来源）
  if ((args.flags.eye !== undefined) !== (args.flags.target !== undefined)) {
    die('--eye 和 --target 必须一起给（自由相机：站在哪、看向哪）');
  }
  if (args.flags.eye !== undefined && (args.flags.view || args.flags.azimuth !== undefined || args.flags.elevation !== undefined || args.flags.orbit !== undefined)) {
    die('--eye/--target 和 --view / --azimuth / --elevation / --orbit 不能一起用：视线方向要么由 eye→target 定，要么由角度定');
  }

  const parseXYZ = (raw, flag) => {
    const parts = String(raw).split(',').map((s) => Number(s.trim()));
    if (parts.length !== 3 || !parts.every(Number.isFinite)) {
      die(`${flag} 需要 "x,y,z" 三个数字，收到 ${JSON.stringify(raw)}`);
    }
    return parts;
  };
  const eye = args.flags.eye !== undefined ? parseXYZ(args.flags.eye, '--eye') : undefined;
  const target = args.flags.target !== undefined ? parseXYZ(args.flags.target, '--target') : undefined;

  // [D30] 定点取景：世界坐标 [x0,y0,z0,x1,y1,z1]（含端点），转成 .schem 局部坐标。
  let crop;
  if (args.flags.crop !== undefined) {
    const parts = String(args.flags.crop).split(',').map((x) => Number(x.trim()));
    if (parts.length !== 6 || !parts.every(Number.isFinite)) {
      die('--crop 需要 6 个数字：x0,y0,z0,x1,y1,z1（世界坐标，含端点）');
    }
    const oX = grid.origin?.x ?? 0, oY = grid.origin?.y ?? 0, oZ = grid.origin?.z ?? 0;
    const x0 = Math.min(parts[0], parts[3]) - oX, x1 = Math.max(parts[0], parts[3]) - oX;
    const y0 = Math.min(parts[1], parts[4]) - oY, y1 = Math.max(parts[1], parts[4]) - oY;
    const z0 = Math.min(parts[2], parts[5]) - oZ, z1 = Math.max(parts[2], parts[5]) - oZ;
    crop = { x0, y0, z0, x1, y1, z1 };
  }

  // ---- 转盘：绕一圈若干帧 ---------------------------------------------------
  if (args.flags.orbit !== undefined) {
    const n = Number(args.flags.orbit);
    if (!Number.isInteger(n) || n < 2 || n > 72) die('--orbit 需要 2..72 的整数');
    if (!out) die('--orbit 需要 -o <out.png>（会写成 <base>.orbit00.png 等）');
    const elevation = args.flags.elevation !== undefined ? Number(args.flags.elevation) : 30;
    const base = out.replace(/\.png$/i, '');
    for (let i = 0; i < n; i++) {
      const azimuth = Math.round(((360 / n) * i) * 100) / 100;
      const png = renderPng(grid, { zoom: args.flags.zoom, highlight, persp: args.flags.persp, ...(args.flags.fov == null ? {} : { fov: args.flags.fov }), shiftX: args.flags.shiftX, shiftY: args.flags.shiftY, eye, target, crop, view: { azimuth, elevation } });
      const p = `${base}.orbit${String(i).padStart(2, '0')}.png`;
      writeOutOrDie(p, png);
      shots.push({ azimuth, elevation, path: resolve(p), bytes: png.length });
      if (!args.flags.json) {
        process.stdout.write(`  帧 ${i + 1}/${n} · 方位 ${String(azimuth).padStart(6)}° 仰角 ${elevation}°\n`);
      }
    }
    if (!args.flags.json) {
      process.stdout.write(`OK preview · 转盘 ${n} 帧（仰角 ${elevation}°）\n`);
    }
  } else if (out) {
    const png = renderPng(grid, { zoom: args.flags.zoom, highlight, persp: args.flags.persp, ...(args.flags.fov == null ? {} : { fov: args.flags.fov }), shiftX: args.flags.shiftX, shiftY: args.flags.shiftY, ruler: args.flags.ruler, crop, eye, target, ...cameraArg(args) });
    writeOutOrDie(out, png);
    shots.push({ path: resolve(out), bytes: png.length });
    if (!args.flags.json) process.stdout.write(`OK preview · ${png.length} 字节\n`);
  }

  // 转盘模式下 --elevation 合法（只调俯仰，不需要 --azimuth）；ASCII 侧影不跟转盘角度走，
  // 与未给 --elevation 时一致用预设主视角，避免误走成对校验。
  const asciiText = args.flags.ascii
    ? renderAscii(grid, args.flags.orbit !== undefined ? {} : cameraArg(args))
    : null;
  if (asciiText != null && !args.flags.json) process.stdout.write(`${asciiText}\n`);
  if (!out && !args.flags.ascii) {
    die(`preview 需要 -o <out.png> 或 --ascii。可用预设视角：${VIEW_NAMES.join(' / ')}`);
  }

  const payload = { ok: true, out: out ? resolve(out) : null, ascii: !!args.flags.ascii, asciiText, orbit: args.flags.orbit ?? null, shots };
  if (args.flags.manifest != null) writeManifest(args.flags.manifest, payload);
  if (args.flags.json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  }
  process.exit(0);
}

async function cmdCheck(args) {
  const src = args.positional[0];
  if (!src) die('check 需要 <in.schem>');

  const { readSchem } = await import('./schem.mjs');
  const { validateGrid } = await import('./validate.mjs');
  const { histogram } = await import('./ir.mjs');

  let grid;
  try {
    grid = readSchem(readFileSync(src), {});
  } catch (e) {
    process.stderr.write(`mc-build: 读 .schem 失败：${e.message}\n`);
    process.exit(1);
  }

  const v = validateGrid(grid, { dataVersion: grid.dataVersion });
  const hist = [...histogram(grid).entries()];

  const report = {
    ok: v.ok,
    size: grid.size,
    origin: grid.origin,
    paletteSize: grid.palette.length,
    nonAir: grid.data.reduce((n, x) => n + (x !== 0 ? 1 : 0), 0),
    distinctStates: hist.length,
    invalidCount: v.errors.length,
    invalid: v.errors,
  };

  if (args.flags.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(
      `${v.ok ? 'OK' : 'FAIL'} ${src}\n` +
        `  ${report.size.x}x${report.size.y}x${report.size.z} · ${report.nonAir} 格 · ` +
        `palette ${report.paletteSize} 项 · 用到 ${report.distinctStates} 种状态\n`
    );
    if (!v.ok) {
      process.stdout.write(`  非法状态 ${v.errors.length} 条：\n`);
      for (const err of report.invalid) process.stdout.write(`    - ${err.state}: ${err.reason}\n`);
    }
  }
  process.exit(v.ok ? 0 : 1);
}

async function cmdAssets(args) {
  const dirArg = args.positional[0];
  if (!dirArg) die('assets 需要 <dir>（扫描目录下的 .js 构件库与 .schem 成品）');
  const { readdirSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { runJsScript } = await import('./jsrun.mjs');
  const { readSchemFile } = await import('./schem.mjs');
  const dir = resolve(dirArg);
  // 目标错误（不存在 / 不是目录 / 读取失败）统一单行 stderr + 退出 1；--json 同样走这条，
  // 不输出半成品 JSON，也不泄漏宿主绝对路径或堆栈。
  const failTarget = (message) => {
    process.stderr.write(`mc-build: ${message}\n`);
    process.exit(1);
  };
  const readReason = (e) => withUserPath(e?.message ?? e, [[dir, dirArg]]);
  let stats;
  try {
    stats = statSync(dir);
  } catch (e) {
    if (e?.code === 'ENOENT') failTarget(`目录不存在：${dirArg}`);
    failTarget(`assets 无法读取目录 ${dirArg}：${readReason(e)}`);
  }
  if (!stats.isDirectory()) failTarget(`assets 需要目录：${dirArg}（不是目录）`);
  let files;
  try {
    files = readdirSync(dir).filter((f) => /\.(js|ts|schem)$/i.test(f) && !/\.test\./i.test(f)).sort();
  } catch (e) {
    failTarget(`assets 无法读取目录 ${dirArg}：${readReason(e)}`);
  }
  const items = [];
  for (const f of files) {
    const abs = join(dir, f);
    if (/\.schem$/i.test(f)) {
      try {
        const grid = readSchemFile(abs);
        let nonAir = 0;
        for (let i = 0; i < grid.data.length; i++) if (grid.data[i] !== 0) nonAir++;
        items.push({ kind: 'schem', name: f.replace(/\.schem$/i, ''), file: f, size: grid.size, blocks: nonAir, paletteSize: grid.palette.length });
      } catch (e) {
        items.push({
          kind: 'schem',
          name: f,
          file: f,
          error: withUserPath(e?.message ?? e, [[abs, f], [dir, dirArg]]),
        });
      }
      continue;
    }
    try {
      // 构件库可能一个方块都不放（只有 defineComponent）——垫一块石头满足"非空产出"，
      // 只为拿到 componentList，块本身不影响清单。
      const g = runJsScript(`use(${JSON.stringify('./' + f)});\nbuilder.set(0, 0, 0, 'stone');`, { importBase: dir, source: `assets/${f}` });
      items.push({
        kind: 'lib',
        name: f.replace(/\.(js|ts)$/i, ''),
        file: f,
        components: g.stats.componentList ?? [],
        imports: (g.stats.imports ?? []).filter((x) => x !== f),
        blocks: g.stats.blocks,
        paletteSize: g.palette.length,
      });
    } catch (e) {
      items.push({ kind: 'lib', name: f, file: f, error: withUserPath(e?.message ?? e, [[dir, dirArg]]) });
    }
  }
  if (args.flags.json) {
    process.stdout.write(JSON.stringify(items, null, 2) + '\n');
    return;
  }
  const totalComponents = items.reduce((n, it) => n + (it.components?.length ?? 0), 0);
  const totalSchematics = items.filter((it) => it.kind === 'schem').length;
  process.stdout.write(`资产清单：${dirArg}\n  ${items.length} 个文件 · ${totalComponents} 个构件 · ${totalSchematics} 个 .schem 成品\n\n`);
  for (const it of items) {
    if (it.error) {
      process.stdout.write(`  ✖ ${it.kind === 'lib' ? '库  ' : '成品'} ${it.file}: ${it.error}\n`);
      continue;
    }
    if (it.kind === 'schem') {
      process.stdout.write(`  成品 ${it.name.padEnd(16)} ${it.size.x}x${it.size.y}x${it.size.z} · ${it.blocks} 格 · palette ${it.paletteSize} 项\n`);
    } else {
      const comps = it.components
        .map((c) => (c.size ? `${c.name} ${c.size.x}x${c.size.y}x${c.size.z}(${c.count ?? '?'}格)` : `${c.name} ?`))
        .join(' · ');
      process.stdout.write(
        `  库   ${it.name.padEnd(16)} 构件 ${it.components.length} 个${comps ? `：${comps}` : ''}` +
        (it.imports?.length ? ` · 依赖 ${it.imports.join(',')}` : '') + '\n',
      );
    }
  }
}

async function cmdEmit(args) {
  const src = args.positional[0];
  if (!src) die('emit 需要 <in.schem>');

  const { readSchem } = await import('./schem.mjs');
  const { MAX_COMMAND_CHARS, planPlacement } = await import('./emit.mjs');

  let grid;
  try {
    grid = readSchem(readFileSync(src), {});
  } catch (e) {
    process.stderr.write(`mc-build: 读 .schem 失败：${e.message}\n`);
    process.exit(1);
  }

  let origin = grid.origin;
  if (args.flags.origin != null) {
    const parts = String(args.flags.origin).split(',').map(Number);
    if (parts.length !== 3 || !parts.every(Number.isFinite)) die(`--origin 要 x,y,z（收到 ${args.flags.origin}）`);
    origin = { x: parts[0], y: parts[1], z: parts[2] };
  }
  const maxFill = args.flags.maxFill;
  if (maxFill != null && (!Number.isInteger(maxFill) || maxFill <= 0)) die('--max-fill 要是正整数');

  const plan = planPlacement(grid, {
    origin,
    clearAir: args.flags.clearAir === true,
    ...(maxFill == null ? {} : { maxFill }),
  });

  if (args.flags.out != null) writeJsonOrDie(args.flags.out, plan);
  if (args.flags.json) {
    process.stdout.write(JSON.stringify(plan, null, 2) + '\n');
  } else {
    const s = plan.stats;
    process.stdout.write(
      `${plan.ok ? 'OK' : 'FAIL'} emit ${src} → 原点 ${plan.origin.x},${plan.origin.y},${plan.origin.z}\n` +
        `  ${plan.size.x}x${plan.size.y}x${plan.size.z} · ${s.nonAir}/${s.cells} 格 · ${s.states} 种状态 · ` +
        `${s.fills} fill + ${s.setblocks} setblock = ${s.commands} 条命令` +
        (s.entities > 0 ? `（含方块实体 ${s.entities}）` : '') +
        '\n' +
        `  最长命令 ${s.maxCommandLength} 字符` +
        (s.tooLong > 0 ? ` · ✖ ${s.tooLong} 条超过 ${MAX_COMMAND_CHARS}` : '') +
        '\n',
    );
    for (const command of plan.commands) process.stdout.write(`  ${command.text}\n`);
  }
  // 计划对象已成功生成即退出 0：超长命令的不可执行性由计划内的 ok / tooLong / stats.maxCommandChars 表达。
  process.exit(0);
}

const rawArgv = process.argv.slice(2);
const rawVerb = rawArgv[0];
const rawRest = rawArgv.slice(1);
const commandNames = new Set(['build', 'preview', 'check', 'assets', 'emit']);

if (rawVerb !== 'build' && rawVerb !== 'preview' && rawRest.includes('--manifest')) {
  die('--manifest 只支持 build 与 preview');
}
if (rawVerb !== 'build' && rawRest.some((arg) => arg === '--import-root' || arg.startsWith('--import-root='))) {
  die('--import-root 只支持 build');
}

if (rawVerb === 'tutorial') {
  if (rawRest.includes('--help') || rawRest.includes('-h')) {
    process.stdout.write(`${TUTORIAL_HELP}\n`);
    process.exit(0);
  }
  const list = rawRest.includes('--list');
  const unknownFlag = rawRest.find((arg) => arg.startsWith('-') && arg !== '--list');
  const positional = rawRest.filter((arg) => !arg.startsWith('-'));
  if (unknownFlag != null || (list && positional.length > 0) || (!list && positional.length > 1)) {
    process.stderr.write('mc-build: tutorial 用法：mc-build tutorial [章节 id] [--list]\n');
    process.exit(2);
  }
  try {
    process.stdout.write(`${list ? listTutorialChapters() : renderTutorial(positional[0])}\n`);
    process.exit(0);
  } catch (error) {
    process.stderr.write(`mc-build: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}

if (rawVerb === 'help') {
  if (rawRest.length === 0) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (rawRest.length !== 1) {
    process.stderr.write('mc-build: help 用法：mc-build help [build|preview|check|assets|emit]\n');
    process.exit(2);
  }
  try {
    process.stdout.write(`${renderCommandHelp(rawRest[0])}\n`);
    process.exit(0);
  } catch (error) {
    process.stderr.write(`mc-build: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}

if (commandNames.has(rawVerb) && rawRest.some((arg) => arg === '--help' || arg === '-h')) {
  process.stdout.write(`${renderCommandHelp(rawVerb)}\n`);
  process.exit(0);
}

const args = parseArgs(rawArgv);
switch (args.verb) {
  case 'build':
    await cmdBuild(args);
    break;
  case 'preview':
    await cmdPreview(args);
    break;
  case 'check':
    await cmdCheck(args);
    break;
  case 'assets':
    await cmdAssets(args);
    break;
  case 'emit':
    await cmdEmit(args);
    break;
  case undefined:
  case '-h':
  case '--help':
  case 'help':
    process.stdout.write(USAGE);
    process.exit(0);
    break;
  default:
    die(`未知动词 ${args.verb}`);
}

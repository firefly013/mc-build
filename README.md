<div align="center">

# mc-build

**让大模型自己看见它盖的房子**

把 LLM 写的 JavaScript 脚本编译成标准 Minecraft 建筑文件（`.schem` · Sponge v3），<br/>
并在每一次编译时，把成品渲染成六个视角的 PNG 交回给模型。

</div>

<div align="center">

<img src="https://img.shields.io/badge/license-GPL--3.0-blue?style=flat" alt="License" />
<img src="https://img.shields.io/badge/node-%E2%89%A522.13-brightgreen?style=flat&logo=nodedotjs" alt="Node" />
<img src="https://img.shields.io/badge/tests-14%2F14%20passing-success?style=flat" alt="Tests" />
<img src="https://img.shields.io/badge/Minecraft-1.20.6-62B47A?style=flat" alt="Minecraft" />
<img src="https://img.shields.io/badge/format-Sponge%20v3-orange?style=flat" alt="Format" />

</div>

<div align="center">
  <em>不连服务器 · 不做施工 · 产出 <code>.schem</code> 即终点</em>
</div>

---

## 目录

- [一句话说清它解决的问题](#一句话说清它解决的问题)
- [效果预览](#效果预览)
- [核心特性](#核心特性)
- [架构](#架构)
- [分层契约](#分层契约)
- [快速开始](#快速开始)
- [CLI 参考](#cli-参考)
- [命令行内置教程](#命令行内置教程)
- [Builder API 速查](#builder-api-速查)
- [自检产物](#自检产物)
- [项目结构](#项目结构)
- [测试](#测试)
- [设计取舍](#设计取舍)
- [贡献](#贡献)
- [致谢](#致谢)
- [许可证](#许可证)

---

## 一句话说清它解决的问题

「让 LLM 写 JavaScript 生成体素建筑」这条路已经有不少人在走。但这类工具交给模型的自检接口，
通常长这个样子：

```
## Validation
Use validate_code to test code in sandbox.
Returns: { valid: true/false, blockCount: N, error: "..." }
```

**模型知道自己写的代码跑没跑通，却不知道自己盖出来长什么样。** 看建筑的是人。

而「自检直到满意为止」这个流程，**没有图就无法判断「满意」**。

于是本项目的全部差异化浓缩成一句话：

> **每次编译都出图，让模型自己看。**

实测过一个反例：一座**四面没有门窗**的房子，客观检查全部通过（`SELFCHECK OK`），
只有打开正立面图才看得出来。**视觉与客观检查缺一不可。**

---

## 效果预览

一条命令，同时拿到建筑文件与六张可审查的图：

<p align="center">
  <img src="./assets/hero.png" width="70%" alt="等距主视角" />
</p>

<p align="center">
  <img src="./assets/views.png" width="95%" alt="四立面 + 俯视平面图" />
</p>

每张图顶部自带**事实栏**：网格尺寸、非空气格数、材料种数、悬空格数、楼梯数、不连通格数。
模型不需要读日志，看图即可判断哪儿不对。

同一个 `VoxelGrid` 还能吐 ASCII 侧影，给看不了图的调用方兜底：

```
# isometric silhouette | view main | grid 19x13x19 | origin -2,0,-2 | non-air 1176
# legend: S=stone_bricks  D=dark_oak_planks  (+10 more)
# camera: azimuth 135° (东南) · elevation 35.264° · orthographic 3D
                                                 AAAAA
                                     AAAAAAAAAAAAAAAAA
                                 AAAAAAAAAAAAAAAAAAAAAAA
                           AAAAAAAAAAAAAKKKKAAAAAAAADDDDAAAAA
                     AAAAAAAAAAAAAAAAAAAKKKKAAAADDAAAAAAAAAAAAA
            AADDAAAAADDAAAAAAAAAAAAADDDDAAAAAAAAAAAAAAAAAADDAAAAAAA
            BBBBWWWWWDDDDDDDDDDAAAAAAAAAAAAAAAAADDAAAAAAAAAAAAABBBB
    BBBBBBBBBBBBPPGGGGGWWWWDDDDAAAAAAAAADDAAAAAAAAAAAAAAWWWWWDDBBBBBBBBBBBB
BBBBBBBBBBBBBSSSPPGGGGGGGWWWWWWWWAAAAAAAAAAAAAAAAAWWWWDDDDWWWWWSSSBBBBBBBBBBBB
```

---

## 核心特性

| | 特性 | 说明 |
|---|---|---|
| 🖼️ | **出图即闸门** | 每次 `build` 自动产出 6 视角 PNG（等距主视角 + 四立面 + 俯视平面），全部确定性渲染 |
| 🧾 | **ASCII 兜底** | 同一份体素数据可输出等距 ASCII 侧影与平面图，纯文本调用方也能审图 |
| 🛡️ | **不静默兜底** | 认不出的方块名硬报错，绝不悄悄换成 `stone`；palette 用 `minecraft-data` 逐条核实 |
| 🎯 | **确定性** | `Math.random()` / `Date.now()` / `performance.now()` 全部拦掉并报错，改用 `builder.randomAt()`；同脚本重跑字节级一致 |
| 🧱 | **完整建筑原语** | 填充、墙体、屋顶、柱、球、环、贝塞尔、楼梯、文字、像素画、OBJ 网格、构件复用 |
| 📐 | **正交/透视双投影** | 判断开间大小用正交，看空间感切透视；支持自由相机 `--eye` / `--target` |
| 📦 | **双格式产出** | Sponge **v3**（WorldEdit）与 **v2**（Baritone `#build` 能读，v3 它不认） |
| 🧩 | **分组与构件** | `beginGroup` / `endGroup` 分组统计与高亮，`defineComponent` 定义可复用构件 |
| 🧭 | **施工计划** | `emit` 把成品变成 `/fill` + `/setblock` 命令或方块清单，命令与手工两种执行器共用 |
| 🔍 | **客观自检** | 合法性、全空、悬空、与地面不连通、楼梯支撑，全部给出**坐标簇**而非笼统计数 |

---

## 架构

```mermaid
flowchart TD
    A["building.js<br/>LLM 生成的脚本"] --> B["jsrun.mjs<br/>node:vm 沙箱 · 超时 · 确定性约束"]
    B --> C["VoxelGrid (L1)<br/>形状 + 材料"]
    C --> D["states.mjs (L2)<br/>楼梯 / 连接件朝向推导"]
    D --> E["VoxelGrid<br/>完整方块状态"]
    E --> F["validate.mjs<br/>minecraft-data 逐条核实"]
    E --> H["render.mjs<br/>等距 PNG + ASCII"]
    E --> G["schem.mjs (L3)<br/>Sponge v3 / v2"]
    F --> K["selfcheck.mjs<br/>客观检查 + 出图闸门"]
    H --> K
    K --> L["SELFCHECK OK / FAIL<br/>+ 异常坐标簇"]
    G --> I[("out.schem")]
    H --> J["6 视角 PNG"]
```

数据流只有一条主干：**脚本 → `VoxelGrid` → 成品**。
`VoxelGrid` 是唯一跨层接口，索引顺序 `x + z*W + y*W*L` 与 Sponge v3 完全一致，
所以导出时 `data` 数组可直接搬运，不需要任何重排。

---

## 分层契约

| 层 | 模块 | 输入 → 输出 | 硬约束 |
|---|---|---|---|
| **L0 执行** | `jsrun.mjs` | 脚本文本 → `VoxelGrid` | 不给 `require` / `process` / `fetch` / `Buffer`；超时硬中断 |
| **L1 建筑** | `voxelbuilder.mjs` | 原语调用 → 形状与材料 | 不猜方块状态，状态由 L2 补 |
| **L2 状态** | `states.mjs` | `VoxelGrid` → 带状态 `VoxelGrid` | **只看体素，禁止读表达式** |
| **L3 序列化** | `schem.mjs` | `VoxelGrid` ⇄ `.schem` | 不渲染、不做语义校验 |

三条铁律：

1. **越界不抛异常**——`set` 越界静默忽略，`get` 越界返回空气。脚本会大面积越界求值，这是正常的。
2. **L2 不许回看源码**——状态推导只能基于体素邻域，不得依赖生成脚本里的表达式。
3. **每层只报告，不修正**——`validate.mjs` 发现非法状态时返回 `{ ok: false, errors }`，绝不偷偷替换。

---

## 快速开始

要求 **Node.js ≥ 22.13**（`.ts` 导入依赖内置的 `stripTypeScriptTypes`）。

```bash
git clone https://github.com/firefly013/mc-build.git
cd mc-build
npm install          # canvas 有预编译包；minecraft-data 提供方块表
```

写一个 `house.js`（下面是精简版，完整版见 [`examples/house.js`](./examples/house.js)，
后文的产物数字均出自完整版）：

```js
/* 江南小筑 —— 一座带院墙与门廊的两层小楼 */
builder.fill(-2, 0, -2, 17, 0, 17, 'stone_bricks');          // 地基

builder.walls(-2, 1, -2, 17, 3, 17, 'bricks');               // 院墙
builder.setDoor(7, 1, 16, 'dark_oak_door?facing=south');

builder.fill(2, 1, 2, 13, 1, 13, 'spruce_planks');           // 一层地板
builder.walls(2, 2, 2, 13, 8, 13, 'white_terracotta');       // 两层墙体
builder.setDoor(7, 2, 13, 'spruce_door?facing=south');
builder.fill(4, 5, 13, 6, 6, 13, 'glass_pane');              // 窗

builder.fill(2, 5, 2, 13, 5, 13, 'dark_oak_planks');         // 楼板
builder.drawRoofBounds(1, 8, 1, 14, 14, 4, 'straight',       // 庑殿顶
  'dark_oak_stairs', { gable: 'dark_oak_planks' });
builder.set(3, 1, 13, 'lantern');                            // 檐下灯
```

一条命令拿到全部产物：

```bash
node src/cli.mjs build examples/house.js -o out/house.schem --mc 1.20.6
```

```
OK build → out/house.schem
  645 字节 · 19x13x19 · 1176 格 · palette 16 项 · Sponge v3 · DataVersion 3839

SELFCHECK OK  19x13x19 · origin -2,0,-2
  坐标口径：以下异常位置均为**世界坐标**（= 局部 + origin -2,0,-2）
  方块 1176 格 · palette 16 项 · 材料 12 种（stone_bricks 361 · dark_oak_planks 213 · white_terracotta 192 · bricks 142 · spruce_planks 130 · dark_oak_stairs 117 · glass_pane 10 · stone_brick_slab 3 · dark_oak_door 2 · dark_oak_slab 2 · lantern 2 · spruce_door 2）
  合法性：palette 全部通过校验（目标版本 1.20.6）
  悬空：下方无支撑 220 格 · 与地面不连通 0 格（落地 1176 格） · 单面悬挂 11 格（只有一个邻块，观感悬）
  楼梯：103 格下方无支撑（外沿 102 · 内部 1；判据=同级四邻有无空格）
  · [stairs-unsupported] 103 格楼梯下方无支撑（外沿 102 · 内部 1）。挑檐、以及跨在空屋身上的屋面都属正常；后果是：走 --infer-states 时这些格子推不出朝向会留默认值，JS 路线显式写状态则无影响
         13 格  x1..1 y8..8 z1..13
         13 格  x13..13 y8..8 z1..13
          9 格  x3..3 y9..9 z3..11
          9 格  x11..11 y9..9 z3..11
          9 格  x4..4 y10..10 z3..11
          9 格  x10..10 y10..10 z3..11
          9 格  x6..6 y11..11 z3..11
          9 格  x8..8 y11..11 z3..11
          9 格  x7..7 y12..12 z3..11
          1 格  x3..3 y9..9 z1..1
          1 格  x11..11 y9..9 z1..1
          1 格  x3..3 y9..9 z13..13
          1 格  x11..11 y9..9 z13..13
          1 格  x4..4 y10..10 z1..1
          1 格  x10..10 y10..10 z1..1
          1 格  x4..4 y10..10 z13..13
          1 格  x10..10 y10..10 z13..13
          1 格  x6..6 y11..11 z1..1
          1 格  x8..8 y11..11 z1..1
          1 格  x6..6 y11..11 z13..13
          1 格  x8..8 y11..11 z13..13
          1 格  x7..7 y12..12 z1..1
          1 格  x7..7 y12..12 z13..13
  · [unsupported] 220 格下方直接是空气（挑檐/悬挑会命中，属正常；看簇的位置判断是不是设计意图）
         81 格  x3..11 y5..5 z3..11
         18 格  x4..5 y10..10 z3..11
         18 格  x9..10 y10..10 z3..11
         15 格  x1..2 y8..8 z1..13
         15 格  x12..13 y8..8 z1..13
          9 格  x3..3 y9..9 z3..11
          9 格  x11..11 y9..9 z3..11
          9 格  x6..6 y11..11 z3..11
          9 格  x8..8 y11..11 z3..11
          9 格  x7..7 y12..12 z3..11
          4 格  x3..6 y4..4 z13..13
          4 格  x8..11 y4..4 z13..13
          2 格  x4..5 y10..10 z1..1
          2 格  x9..10 y10..10 z1..1
          2 格  x4..5 y10..10 z13..13
          2 格  x9..10 y10..10 z13..13
          1 格  x7..7 y2..2 z13..13
          1 格  x7..7 y4..4 z12..12
          1 格  x3..3 y9..9 z1..1
          1 格  x11..11 y9..9 z1..1
          1 格  x3..3 y9..9 z13..13
          1 格  x11..11 y9..9 z13..13
          1 格  x6..6 y11..11 z1..1
          1 格  x8..8 y11..11 z1..1
          1 格  x6..6 y11..11 z13..13
          1 格  x8..8 y11..11 z13..13
          1 格  x7..7 y12..12 z1..1
          1 格  x7..7 y12..12 z13..13
  出图（6 视角，均确定性）：
      main   247KB  sha 3963196cc8e905ce438a97650418f19ed75f7f11354b10f46c09a305681ef937  覆盖 43.4%
      south  24KB  sha 929de25fda272d0526166c275084c567d6744e5b95c4ff51d10eba74aaf8568c  覆盖 55.4%
      east   24KB  sha 4b0c84ff9d5e3700f806802d4fd768c9b8c6a7517c69679d6e9d14a8573619a8  覆盖 67.8%
      north  24KB  sha 447acde21f48a60350ff1cafb588eb4786e747ad44d583d875b22feefb481b6a  覆盖 55.4%
      west   24KB  sha 2fe24e7e18151fcf7a9f7187d6757746888c5812cfb05311d3929438cbfe4fd7  覆盖 67.8%
      top    24KB  sha 2bb493985dcaaf51744b7cc3a7712b56664c63256d2b421b3280e1d9da6f2801  覆盖 93.6%
  ASCII 侧影：已生成
  平面图：已生成
```

把 `out/house.schem` 丢进游戏的 `schematics/` 目录，
用 **Litematica / Schematica / WorldEdit** 加载即可。本工具到此为止，不碰你的存档。

---

## CLI 参考

脚本 console、诊断、校验错误、自检异常簇、分组报告和施工计划都完整输出，不设条数或字符上限。ASCII 按自然尺寸生成；资源或格式超限明确失败，不截断后继续；施工命令超过 256 字符同样不截断，退出码仍为 0，不可执行性由计划内字段表达（见 `emit`）。

退出码：`0` 成功（`emit` 成功生成计划即为 0，即使计划内 `ok` 为 `false`、`tooLong` 非空）；`1` 编译、校验、读写失败或自检包出错（含 `assets` 目标不存在/不是目录/不可读、`--import-root` 不存在/不是目录/不可读、`-o/--out` 与 `--manifest` 写入失败）；`2` 用法错误（含 `--ground-seed` 不是 6 个数字 `x0,y0,z0,x1,y1,z1`、`--import-root` 缺值/空值/后接 `-` 开头参数、`--import-root` 用于 `build` 以外的命令）。

路径相关错误回显调用方传入的相对路径或参数，不泄漏宿主绝对路径；回显本身不改变错误语义与退出码。编译失败回显脚本路径；`use()` 找不到文件或越界、`pasteSchem` / `drawImage` / `importMesh` 读取失败回显传入的相对路径；`assets` 人类可读首行回显传入的目录参数，其 `.schem` 读取失败与库导入失败的错误也回显传入的相对路径（JSON 结构与语义不变）；自检包错误与 `--manifest` 写入失败（含父目录创建失败）回显传入的 `--shots` / `--manifest` 路径；`-o/--out` 写入失败回显传入的路径（`--orbit` 回显由其派生的帧路径）；`--ground-seed` 非法回显收到的参数值；`--import-root` 目标错误回显传入的目录参数，主脚本目录不在 `--import-root` 之内以编译失败退出 1。`assets` 目标不存在/不是目录/不可读、`--import-root` 不存在/不是目录/不可读、`-o/--out` 与 `--manifest` 写入失败均单行输出到 stderr（如 `mc-build: assets 需要目录：<dir>（不是目录）`、`mc-build: --import-root 目录不存在：<dir>`、`mc-build: --import-root 需要目录：<dir>（不是目录）`、`mc-build: --import-root 无法读取目录 <dir>：<原因>`；`--json` 下同样如此，不输出半成品 JSON），退出 1，不打印堆栈。

完整官方级教程已经内置到命令行，不依赖外部文档：

```bash
mc-build tutorial --list        # 列出章节
mc-build tutorial builder-api   # 查 Builder API
mc-build tutorial preview       # 查完整 preview 教程
mc-build tutorial               # 输出完整教程
mc-build build --help           # 命令帮助
mc-build help emit              # help 别名
```

```
mc-build build   <script.js>  -o <out.schem> [--mc VERSION] [--format schem|schem2]
                              [--views top,south,east] [--group-report] [--timeout MS]
                              [--import-root DIR] [--json] [--manifest FILE]
mc-build preview <in.schem>   -o <out.png>   [--view NAME | --azimuth D --elevation D
                              | --eye x,y,z --target x,y,z] [--crop x0,y0,z0,x1,y1,z1]
                              [--orbit N] [--persp [--fov D]] [--ruler [STEP]] [--ascii]
                              [--manifest FILE]
mc-build check   <in.schem>   [--json]
mc-build assets  <dir>        [--json]
mc-build emit    <in.schem>   [--origin x,y,z] [--clear-air] [--max-fill N] [--json] [-o FILE]
```

### `build` —— 编译并自检

| 参数 | 说明 |
|---|---|
| `--mc VERSION` | 目标 Minecraft 版本，默认 `1.21.11`（也可用 `--data-version` 直接给数字） |
| `--format schem\|schem2` | `schem` 写 Sponge **v3**；`schem2` 写 **v2**（Baritone 的 `#build` 只认 v2） |
| `--views a,b,c` | 覆盖默认 6 视角；所有场景都完整出图，不因体素数量自动删视角 |
| `--timeout MS` | 脚本执行时限，默认 5000（超时是硬错误） |
| `--import-root DIR` | 跨文件导入根目录（牢笼根），仅 `build` 支持（其它子命令传入按用法错误退出 2）；默认 CLI 运行目录，相对路径按 CLI 当前目录解析，目标为符号链接时按真实路径作为导入根；根内符号链接按真实路径判定，指向根外的引用被拒绝。`use()` / `pasteSchem` / `drawImage` / `importMesh` 的路径仍相对主脚本所在目录解析，只要求不越出此目录；主脚本目录必须在该目录之内。缺值/空值/后接 `-` 开头参数按用法错误退出 2；不存在/不是目录/不可读单行报错退出 1 |
| `--group-report` | 输出分组统计（每组格数 / palette / 悬空 / 不连通）与贴图审计 |
| `--json` | 结构化输出，便于 agent 解析 |
| `--manifest FILE` | 把与 `--json` 相同的结构化 JSON 写到文件（父目录自动创建），含 `selfcheck.images` / `selfcheck.asciiPath` / `selfcheck.planPath` / `selfcheck.materials` 等字段；`--no-selfcheck` 时 `selfcheck` 为 `null`；stdout 仍按是否 `--json` 输出；编译或校验失败时不写；写入失败（如目标已是目录）以退出码 1 报错，已写出的产物不回滚 |

人类可读回执不打印自动生成的图片/ASCII 路径（出图只列视角、大小、哈希与覆盖率，ASCII 侧影与平面图只标已生成）；
`build` 首行仍回显传入的 `-o`。需要出图路径、ASCII 路径、材料清单等完整信息时用 `--json` 或 `--manifest FILE`。

自检包抛错时不会静默放行：stderr 输出 `mc-build: 自检包出错（.schem 已写出）：...`，退出码 1，不写 manifest、不输出成功回执或 JSON（`.schem` 已写出）。
`--manifest` 写入失败时输出 `mc-build: 无法写 --manifest <路径>：<原因>`，退出码 1，不打印堆栈；已写出的产物不回滚。
`-o/--out` 写入失败（如目标已是目录或父路径是普通文件）与 `--manifest` 同风格：输出 `mc-build: 无法写 <传入路径>：<原因>`，退出码 1，不打印堆栈；已写出的产物不回滚。
校验层只接受原版命名空间：非 `minecraft:` 命名空间先于方块名查找被拒绝，即使方块名与原版同名（如 `custom:stone`、`custom:oak_stairs`）也判非法；属性列表内及括号周围不允许空白（如 `oak_stairs?facing = east`、`facing=east, shape=straight`），build 校验失败退出 1 且不写出 `.schem`。
`--ground-seed` 需要 6 个数字 `x0,y0,z0,x1,y1,z1`；非法参数在运行脚本与自检前按用法错误退出 2，不写出 `.schem`、不写 manifest。
`--import-root` 只支持 `build`：`preview` / `check` / `assets` / `emit` / `tutorial` / `help` 等传入（含 `--import-root=...` 写法）按用法错误退出 2（`mc-build: --import-root 只支持 build`），不执行命令。`build` 的 `--import-root` 缺值、空值或后接 `-` 开头参数按用法错误退出 2（在运行脚本前）；目标不存在/不是目录/不可读（无法列出目录项）时单行 stderr 报错退出 1（`mc-build: --import-root 目录不存在：<dir>` / `mc-build: --import-root 需要目录：<dir>（不是目录）` / `mc-build: --import-root 无法读取目录 <dir>：<原因>`），不泄漏绝对路径、不打印堆栈。目标为符号链接时按真实路径作为导入根比较（主脚本目录同样按真实路径），因此可以用指向真实工作区的符号链接指定根；根内符号链接按真实路径判定，指向根外的引用被拒绝。`-o`、`--manifest`、`--shots` 等相对路径仍按 CLI 当前目录解析，不随 `--import-root` 改变；不传时导入根仍是 CLI 当前目录。主脚本目录不在 `--import-root` 之内时编译失败退出 1。
`emit` 只在方块清单的 `fullState` 里提供补全全部属性后的完整规范状态，`blocks[].state`、`commands[].state` 与 `commands[].text` 保持蓝图原始状态串（属性列表空白去空白规范化除外，见 `emit`）；`.schem` 写出与自检产物不变（写出仍只展开原版命名空间的裸名，不做部分状态补全，见 `emit`）。

### `preview` —— 任意角度出图

| 参数 | 说明 |
|---|---|
| `--view NAME` | 预设：`main` / `north` / `south` / `east` / `west` / `top` / `iso-nw` … |
| `--azimuth D --elevation D` | 自定义正交相机。方位角 `0`=北(-z)、`90`=东(+x)、`180`=南(+z)；仰角 `0`=平视、`90`=俯视 |
| `--persp [--fov D]` | 切换透视投影，`--fov 20..100`（默认 40 ≈ 50mm 全画幅） |
| `--eye x,y,z --target x,y,z` | 自由相机，站在 `eye` 看向 `target`（世界坐标，按 origin 自动换算） |
| `--crop x0,y0,z0,x1,y1,z1` | 只渲染这个世界坐标盒（含端点），审查单体 / 院落用 |
| `--ruler [STEP]` | 俯视图叠加坐标标尺，整城审查用 |
| `--highlight-group NAME` | 高亮指定分组（橙色） |
| `--highlight-unconnected` | 高亮与地面不连通的格（红色） |
| `--orbit N` | 绕一圈渲 N 帧，写 `<base>.orbit00.png` … |
| `--ascii` | 额外打印完整 ASCII 侧影，不按固定行列数降采样 |
| `--manifest FILE` | 把与 `--json` 相同的结构化 JSON 写到文件（父目录自动创建），含 `out` / `asciiText` / `shots`（每张图的完整路径）等字段；`--json` 仍照常输出；写入失败（如目标已是目录）以退出码 1 报错，已写出的产物不回滚 |

人类可读输出不打印自动生成的图片路径（单图只报字节数，转盘逐帧只报帧号、方位与仰角）；
需要每张图的完整路径时用 `--json` 或 `--manifest FILE`。
`--manifest` 写入失败时输出 `mc-build: 无法写 --manifest <路径>：<原因>`，退出码 1，不打印堆栈；已写出的产物不回滚。
`-o/--out` 写入失败（如目标已是目录或父路径是普通文件）同样输出 `mc-build: 无法写 <传入路径>：<原因>`，退出码 1，不打印堆栈；已写出的产物不回滚。
`--orbit` 可单独配合 `--elevation D` 调整俯仰（默认 30°），不需要成对给 `--azimuth`。

**为什么默认正交**：判断开间大小、比例是否走样，正交才不会骗人。要看空间感再切 `--persp`。

### `emit` —— 施工计划

把 `.schem` 翻译成施工计划，两种消费者共用同一份计划：

- 命令执行器：`/fill` + `/setblock`（需要 op，瞬间完成）；
- 手工执行器：逐块放置（以玩家身份，需要材料）。

同一原始状态文本的格子会贪心合并成长方体，所以一片同料地面是一条 `/fill`，而不是几千条 `/setblock`。
实测 `examples/house.js`（1176 格、15 种状态）：**48 条 fill + 13 条 setblock**。

| 参数 | 说明 |
|---|---|
| `--origin x,y,z` | 局部 `(0,0,0)` 放在世界的哪个坐标；默认用文件里的 origin |
| `--clear-air` | 空气也写（清场）：所有空气变体（`air` / `cave_air` / `void_air` 及其 `minecraft:` 前缀写法）统一为 `minecraft:air`；默认只写非空气方块 |
| `--max-fill N` | 单条 `/fill` 的方块上限，默认 32768（原版硬限制） |
| `--json` | 输出完整计划（命令、方块清单、统计） |
| `-o FILE` | 把计划写成 JSON 文件；写入失败与 `--manifest` 同风格：单行 `mc-build: 无法写 <传入路径>：<原因>`、退出 1、不打印堆栈，已写出的产物不回滚 |

计划里的命令是 `{ text, state, region }`，方块是 `{ x, y, z, state, fullState, entity? }`：

- `commands[].text`、`commands[].state` 与 `blocks[].state` 都保持蓝图原始状态串（可能只声明部分属性）：命令文本不写默认属性，命令长度与 256 限制按 `text` 计，`stats.maxCommandLength` 是当前最长命令长度；命令按原始状态文本分组，原始写法不同的状态不合并；`stats.states` 统计原始状态去重数。
- 除 `--clear-air` 对空气的统一外，原始状态串的唯一规范化例外是属性列表空白：来自外部未校验 `.schem` 的状态若在括号两侧或属性列表内带空白（如 `oak_stairs[facing = east]`），`emit` 先去空白（`oak_stairs[facing=east]`）再进入命令文本、`state`、`fullState`、分组与 `stats.states`，仅空白不同的写法合并为同一分组，确保属性列表空白不进入命令（不产出由此导致的含空格无效命令）。`build` 的校验层则直接拒绝这类状态（`oak_stairs?facing = east`、`facing=east, shape=straight` 等，退出码 1 且不写出 `.schem`）。
- `--clear-air` 时所有空气变体（`minecraft:air` / `minecraft:cave_air` / `minecraft:void_air` 及 `air` / `cave_air` / `void_air` 裸名写法）在 `commands[].text`、`commands[].state`、`blocks[].state` / `fullState`、分组与 `stats.states` 统计中统一为 `minecraft:air` 并合并为同一组；`stats.air` / `nonAir` / `cells` 口径不变。非 `--clear-air` 仍跳过空气（`stats.air` 照常计数，但不进入命令、方块清单与 `stats.states`）。
- `blocks[].fullState` 是补全全部属性与默认值后的完整规范状态：属性顺序按目标版本方块数据（minecraft-data）的属性顺序，已写出的合法属性值保留，其余补默认值。下游用原始 `state` 做声明属性的子集比较，不把游戏自动计算的属性（楼梯 `shape`、`waterlogged`、栅栏/红石连接、树叶 `distance` 等）当作硬目标；需要完整状态的消费者（如下游施工前快照）使用 `fullState`。
- `fullState` 补全只认原版命名空间（`minecraft:` 或无命名空间）：遇到未知方块、未知或非法属性、非 `minecraft:` 命名空间，或目标 DataVersion 缺失/不认识（没有对应 minecraft-data）时，`fullState === state`，不崩溃、不猜测。
- 这一补全只发生在 `emit` 计划的 `fullState` 里；`.schem` 写出与自检产物不变（写出只对原版命名空间的裸名做默认展开，不做部分状态补全）。

原版聊天包最长 256 字符：`stats.maxCommandChars` 固定为 256，`stats.maxCommandLength` 是当前最长命令；
超长命令不会被截断，而是列进 `tooLong`（同时 `ok` 为 `false`、`stats.tooLong` 计数）。`emit` 只要成功生成计划就退出码 0，不可执行性由计划内的 `ok`、`tooLong`、`stats.maxCommandChars`（配合 `stats.maxCommandLength`）表达，人类可读输出首行显示 `FAIL emit`；读 `.schem` 失败、`-o` 写入失败退出码 1（`-o` 写入失败输出单行 `mc-build: 无法写 <传入路径>：<原因>`，不打印堆栈，已写出的产物不回滚）；参数错误退出码 2。

`emit` 只产出计划，**不连接服务器、不执行任何命令**——执行由调用方决定。

---

## 命令行内置教程

CLI 内置教程覆盖快速开始、坐标与区间、完整 Builder API、五个命令的全部参数、SELFCHECK、相机、资产复用、施工计划和排错。内容集中在 `src/tutorial.mjs`，命令帮助与教程共用同一真源。

```bash
mc-build tutorial --list
mc-build tutorial build
mc-build tutorial errors
```

---

## Builder API 速查

脚本运行在 `node:vm` 新上下文里，全局只有 `builder` 与 `use()`。

**基础几何**

| 方法 | 说明 |
|---|---|
| `fill(x1, y1, z1, x2, y2, z2, type)` | 实心长方体；**终点不包含**（同 `slice`），某轴起点===终点时按单层 |
| `set(x, y, z, typeStr, opts?)` | 单格写入 |
| `get(x, y, z)` | 读单格；没有方块或越界返回 null |
| `walls(x1, y1, z1, x2, y2, z2, type)` | 四面墙（无顶无底） |
| `line(x1, y1, z1, x2, y2, z2, type)` | 三维直线 |
| `terrain(x1, z1, x2, z2, topY, opts?)` | 地形起伏 |
| `flattenArea(x, z, w, d, targetY, block)` | 整平区域 |

**建筑构件**

| 方法 | 说明 |
|---|---|
| `drawRoofBounds(x1, y, z1, x2, z2, height, style, type, opts?)` | 屋顶，`opts.gable` 决定山墙材料 |
| `drawPyramid(x, y, z, baseSize, height, type, opts?)` | 金字塔 / 攒尖顶 |
| `drawPolyRoof(x, y, z, radius, height, sides, style, type)` | 多边形攒尖顶 |
| `setDoor(x, y, z, doorType)` | 门，自动清出通路 |
| `drawSpiralStairs(x, y, z, radius, height, type, opts?)` | 螺旋楼梯 |
| `drawHanging(x, y, z, opts?)` | 悬挂物（灯笼等） |

**曲面与曲线**

| 方法 | 说明 |
|---|---|
| `drawSphere(x, y, z, radius, type, opts?)` | 球 |
| `drawEllipsoid(x, y, z, rx, ry, rz, type, opts?)` | 椭球 |
| `drawCylinder(x, y, z, radius, height, type, opts?)` | 圆柱 |
| `drawTorus(x, y, z, R, r, type, opts?)` | 圆环 |
| `drawPolygon(x, y, z, radius, sides, height, type, opts?)` | 多边形棱柱 |
| `drawBezier(points, type, width?)` | 贝塞尔曲线 |

**素材与复用**

| 方法 | 说明 |
|---|---|
| `drawText(text, x, y, z, block, opts?)` | 文字栅格化成方块（4× 超采样降采样，细笔画不消失） |
| `drawImage(path, x, y, z, opts?)` | 图片转方块（1 像素 = 1 方块，最近邻配色） |
| `importMesh(path, x, y, z, opts?)` | OBJ 三角网格（实验性） |
| `pasteSchem(path, x, y, z, opts?)` | 粘贴已有 `.schem` |
| `defineComponent(name, buildFn, meta?)` | 定义可复用构件 |
| `placeComponent(name, x, y, z, params?, opts?)` | 摆放构件 |

**分组、随机与杂项**

| 方法 | 说明 |
|---|---|
| `beginGroup(name?, opts?)` / `endGroup()` | 分组，供统计与高亮 |
| `randomAt(x, y, z, seed?)` | **位置确定性**随机（替代 `Math.random()`） |
| `pickAt(x, y, z, items, seed?)` | 位置确定性地从数组中挑一项 |
| `scatter(...)` / `scatter3D(...)` | 按密度散布 |
| `setSign(x, y, z, lines, opts?)` | 告示牌（作为方块实体写入） |
| `setNbt(x, y, z, nbt)` | 写入方块实体 NBT |
| `markLegalOverhang(x, y, z)` | 标记「合法悬挑」，不计入悬空告警 |
| `use('./lib.js')` | 跨文件导入构件（路径必须落在导入根内；默认 CLI 运行目录，仅 `build` 支持 `--import-root DIR` 指定） |

> 跨文件路径（`use()` / `pasteSchem` / `drawImage` / `importMesh`）都相对主脚本所在目录解析，不许越出导入根（默认 CLI 运行目录；仅 `build` 支持 `--import-root DIR`，可指定工作区根，例如从 `build/blueprints/house` 引用 `../../library/...`）；主脚本目录必须在导入根之内；根内符号链接按真实路径判定，指向根外的引用被拒绝。

> ⚠️ `Math.random()`、`Date.now()`、`new Date()`、`performance.now()` 一律抛错并给出替代方案——
> 否则同一个脚本重跑会得到不同的房子。

---

## 自检产物

`SELFCHECK` 是整条链的闸门，一次调用同时产出客观结论与可看的图。

**客观检查（有 `error` 就是没通过）**

- palette 中每个方块状态都在目标版本的 `minecraft-data` 表里，非法项给**坐标簇**；只接受原版命名空间，非 `minecraft:` 命名空间先于方块名查找被拒绝（即使与原版方块同名，如 `custom:stone`），属性列表内及括号周围空白同样判非法
- 全空检测
- 尺寸 / 非空气格数 / palette / 材料统计
- 悬空检测（三种口径）：**下方无支撑**、**与地面不连通**、**单面悬挂**
- 楼梯支撑检测：区分「外沿无支撑」（挑檐，正常）与「内部无支撑」（往往是真的错）

```
✖ [detached] 145 格与地面完全不连通（整块飘着）
        81 格  x3..11 y5..5 z3..11
✖ [stairs-unsupported] 103 格楼梯下方无支撑（外沿 102 · 内部 1）
        13 格  x1..1 y8..8 z1..13
```

坐标一律是**世界坐标**（= 局部 + origin），可以直接拿去 `--crop` 复查。

**出图产物**：等距主视角 + 四立面 + 俯视平面，全部**确定性渲染**（无随机、无时间，
颜色映射是纯函数，同一输入渲两次字节级一致——有测试常驻守着这条）。
人类可读回执不列自动生成的图片/ASCII 路径；图片与 ASCII 的完整路径、材料清单（`selfcheck.images` / `selfcheck.asciiPath` / `selfcheck.planPath` / `selfcheck.materials`）在 `--json` 或 `--manifest` 的结构化结果里。
自检包自身抛错时不会静默放行：`.schem` 已写出，stderr 输出 `mc-build: 自检包出错（.schem 已写出）：...`，退出码 1，不写 manifest、不输出成功回执或 JSON。

---

## 项目结构

```
mc-build/
├── src/
│   ├── cli.mjs            # 命令行入口：build / preview / check / assets / emit
│   ├── jsrun.mjs          # L0 执行层：node:vm 沙箱 + 超时 + 确定性约束
│   ├── voxelbuilder.mjs   # L1 建筑原语（33 个公开成员）
│   ├── ir.mjs             # VoxelGrid —— 唯一跨层接口
│   ├── states.mjs         # L2 状态层：楼梯 / 连接件朝向推导
│   ├── validate.mjs       # palette 校验（minecraft-data）
│   ├── schem.mjs          # L3 序列化：Sponge v3 / v2 读写
│   ├── render.mjs         # 预览渲染：等距 PNG + ASCII
│   ├── selfcheck.mjs      # 自检包：客观检查 + 出图
│   ├── imaging.mjs        # 图片解码 / 文字栅格化（宿主侧）
│   ├── mesh.mjs           # OBJ 三角网格（实验性）
│   ├── emit.mjs           # 施工计划：命令序列 + 方块清单
│   ├── tutorial.mjs       # 内置教程与命令帮助的唯一真源
│   └── blockcolors.mjs    # 方块近似色表（像素画映射）
├── test/                  # 14 套测试，纯 node:test，零框架依赖
├── scripts/run-all-tests.mjs
├── examples/house.js      # 上文的江南小筑
├── assets/                # README 用图
├── LICENSE                # GPL-3.0
└── package.json
```

---

## 测试

```bash
npm test
```

```
PASS  emit.test.mjs          PASS  full-output.test.mjs   PASS  imaging.test.mjs
PASS  imports.test.mjs       PASS  mesh.test.mjs          PASS  render.test.mjs
PASS  schem-v2.test.mjs      PASS  schem.test.mjs         PASS  selfcheck.test.mjs
PASS  signs.test.mjs         PASS  states.test.mjs        PASS  terrain.test.mjs
PASS  tutorial.test.mjs      PASS  voxelbuilder.test.mjs

14/14 通过
```

覆盖的关键不变量：

- **确定性**：同一输入渲两次，PNG 字节级一致
- **沙箱**：`require` / `process` / `fetch` 拿不到；非确定性 API 抛错
- **格式**：v3 与 v2 的 NBT 外层差异、`BlockEntities` 承重 tag、varint 索引顺序
- **校验**：非法方块名 / 属性名 / 属性值、非 `minecraft:` 命名空间、属性列表空白全部报错，且不被静默替换
- **状态推导**：楼梯 `facing` / `shape` / `half` 的四邻拟合
- **格子越界**：`set` 静默忽略、`get` 返回空气，不抛异常

---

## 设计取舍

**不自己造 DSL。** 语言用 JavaScript，引擎用 Node 的 `vm`。
LLM 对 JavaScript 的训练分布最熟，写出来的脚本能直接跑；换一套自造语法，
等于凭空多一层要教给模型的东西，也多一层出错面。

**不静默兜底。** 不少同类工具会把认不出的方块名悄悄换成 `stone`，于是错字永远暴露不了。
本项目硬报错：**错误必须打断编译**，否则模型会拿着一张「看起来还行」的图继续改错。

**出图必须与客观检查同时在场。** 只有客观检查，会放过四面没有门窗的房子；
只有图，会被漂亮的角度骗过去。两者缺一不可。

**默认正交投影。** 透视会压缩远处的开间，让 3 格和 4 格看起来差不多。
比例审查必须是正交，空间感审查才切透视。

**产出即终点。** 不做施工、不连服务器、不动机器人。`emit` 只把成品翻译成命令或方块清单，
执行（`/fill` 还是逐块放）是调用方的事，本项目不碰。
`.schem` 交给玩家，导入与建造是玩家自己的事。

---

## 贡献

欢迎任何形式的贡献：

- 🐛 **报告 Bug** —— 尤其是「图看起来不对但检查通过」这类，最有价值
- 💡 **功能建议** —— 新的建筑原语、新的自检口径
- 🔧 **代码优化** —— 渲染性能、状态推导算法
- 📝 **文档补充** —— 示例建筑、使用技巧

提交 PR 前请确保 `npm test` 全绿。

---

## 致谢

- 同定位的若干「LLM → 体素 / Minecraft」开源项目 —— 本项目在设计 `VoxelBuilder` 的 API 面时
  横向对比过它们的能力与踩过的坑（`src/voxelbuilder.mjs` 头部的取舍清单记录了其中一部分），
  但**代码为本项目自研**，没有代码级的上游。
- [`PrismarineJS/minecraft-data`](https://github.com/PrismarineJS/minecraft-data) — 方块状态表的唯一事实来源。
- [`Automattic/node-canvas`](https://github.com/Automattic/node-canvas) — 服务端 PNG 渲染。
- WorldEdit / Sponge Schematic 规范 — `.schem` v3 字段语义以 WorldEdit 实现为准（规范修订记录有笔误）。

---

## 许可证

本项目采用 [GNU General Public License v3.0](./LICENSE) 发布。

<div align="center">
  <sub>Built for models that need to see what they build.</sub>
</div>

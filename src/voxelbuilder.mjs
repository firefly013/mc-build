/**
 * VoxelBuilder —— 本项目自研的体素构建 API（33 个公开成员：constructor + 32 方法）。
 *
 * 定位：给 LLM 生成体素脚本用的建筑级原语集合。设计时横向对比过若干同定位的
 *      「LLM → 体素 / Minecraft」项目的 API 能力面，取长补短；**代码为本项目自研**。
 * 许可：**GPL-3.0**（见仓库 LICENSE）。
 *
 * 原则：**API 面稳定，但绝不静默吞错。**
 * 下面逐条列出「常见做法 / 本项目怎么做 / 为什么」，每条都是实测得出的，不是推断。
 *
 * ── 设计取舍清单（对照同类项目的常见做法） ─────────────────────────────────
 * D1. 执行层：不把脚本 `new Function` 进宿主。常见做法（零隔离、无超时、
 *     出错静默返回 []）在这里被替换成 `src/jsrun.mjs` 的 `node:vm` + 5s 超时，
 *     出错抛异常并带**原文行号**。本文件只剩纯 API。
 * D2. `Math.random`：常见实现 8 处在 scatter3D / drawHanging / drawHangingRing 里直接用它
 *     （每次重跑结果都不同）。→ 全部换成 `this.randomAt(...)` 的位置哈希，
 *     同一 (x,y,z[,i]) 永远同值。
 * D3. `parseType` 的 `:` 切分：原 `type.split(':')` 会把 `minecraft:oak_planks`
 *     拆成 `type='minecraft'` + `mode='oak_planks'`（命名空间被毁，随后被 exporter
 *     的兜底换成 stone）。→ 只有「`:` 左边是 vanilla 命名空间 `minecraft`」时才当命名空间
 *     整串保留，其余按同类实现语义当 mode 分隔符：
 *       `minecraft:oak_planks` → 命名空间；`stone:noise` / `WALL_STONE:noise` → type + mode。
 *     取舍：模组命名空间（`create:cogwheel`）会被当 mode 拆开 → palette 里出现 `create`，
 *     由 L3 的 minecraft-data 校验**硬报错**（本项目 palette 本来就只收 vanilla 方块）。
 * D4. `parseType` 的 `?` 切分：原 `type.split('?')[1]` 只取第二段，`a?b?c` 里 `c` 直接丢。
 *     → 只按**第一个** `?` 切，剩下的全部留在 properties 里（不丢信息，交给校验层报错）。
 * D5. `parseType` 的兜底：常见实现对 undefined/null 只 `console.warn` 然后**静默变成 stone**。
 *     → 硬报错（`set()` 会把坐标也带上）。理由同契约「落空必须出声」：
 *       `builder.set(x,y,z)` 少写 type 是脚本 bug，不该悄悄变成一堵石墙。
 *       （有些实现会在导出阶段把"非法方块名 → stone"兜底掉，本项目不这么做，由 L3 的
 *        minecraft-data 校验硬报错。）
 * D6. `get(x,y,z)`：常见实现只返回 `data.type`，**属性全丢**（`oak_stairs?facing=north`
 *     读回来只有 `oak_stairs`）。→ 返回输入语法的完整串 `type[:mode][?props]`，
 *     自检层可以逐格读回比对。
 * D7. `placeComponent` 的 rotateY：常见实现只旋转 `facing`。→ 另外旋转 `axis`
 *     （90/270 时 x↔z，180 不变，y 不变），并对**未处理的旋转敏感属性**（如 `rotation=`）
 *     给出诊断，避免"静默转错"。`half` / `shape` 不旋转：rotateY 是绕竖直轴旋转，
 *     上下（half）与"角在朝向的哪一侧"（shape，旋转保手性）都不变。
 * D8. 诊断输出：常见实现直接 `console.warn/log`，其中 `placeComponent` 是**逐格**打
 *     "Rotated facing: ..."（一个大构件刷几千行，违反契约 §1.10 回执必须有上限）。
 *     → 全部收集进 `builder.diagnostics`（上限 20 条 + 全量计数），placeComponent 改成
 *       每次调用汇总一条；由调用方（`jsrun.mjs` → `grid.stats.diagnostics`）决定怎么报。
 * D9. `placeComponent` 重建 typeStr：原 `` `${type}?${properties}` `` 会把 `mode` 丢掉。
 *     → 按 `type:mode?props` 还原，mode 不再丢。
 * D10. 未解析的语义别名（`WALL_STONE` 这类全大写、且不在 `ROOF_*` 映射表里的）
 *      **原样保留**，不做猜测映射（契约 §1.1：禁止发明）；`jsrun` 会把它们列进
 *      `stats.unresolvedAliases`，L3 校验时会硬报错。
 * D11. `setDoor` 拼属性：原 `doorType + ',half=lower'`，doorType 不带 `?` 时会拼成
 *      `oak_door,half=lower`（整串被当方块名 → 非法名静默流进产物）。
 *      → 按 `?` 正确拼接（`oak_door?half=lower`）。
 * D12. `drawRoofBounds` 的 `style`：同类实现 6 个值只参与"参数写反"检测，几何**完全相同**
 *      （看着能配置、其实是摆设，比报错更坏）。→ 只保留真正实现的 `straight`，
 *      其余 5 个（gable/curve/arch/gambrel/pyramid）**明确报未实现**，报错里给替代方案
 *      （山墙用 `options.gable`、要别的形状用 `drawPolyRoof`）。参数写反的检测原样保留。
 * D13. `drawPolyRoof` 的尖顶材料：同类实现 `solidType.split('_')[0] + '_fence'` →
 *      `dark_oak_planks` 得到 `dark_fence`、`stone_bricks` 得到 `stone_fence`（都不存在）。
 *      → 从**楼梯基名**取（`dark_oak_stairs` → `dark_oak_fence`）；该材料没有栏杆就退回
 *      实心块（同类实现注释本来就写着 "if available"，只是从没实现这个 if）。
 * D14. 同类"拼名字"还有两处：`_drawRoofImpl` / `drawPolyRoof` 的实心兜底
 *      `.replace('_stairs','s').replace('ss','s')`（`mossy_stone_brick_stairs` →
 *      `mosy_stone_bricks`），以及 `drawSpiralStairs` 内圈的 `_stairs → _planks`
 *      （`stone_brick_stairs` → `stone_brick_planks`）。→ 三处合并成一张表 + 共用解析器
 *      （`STAIR_MATERIALS` / `resolveStairMaterials` / `solidMaterialFor`），查不到就退回
 *      一定合法的名字，不再猜；反查不出楼梯的实心材料**报错**，不再产出 `实心方块?facing=`。
 *      顺带用 minecraft-data 1.20.6 把表里的名字全核对了一遍：同类实现的 `deepslate_stairs` /
 *      `deepslate_slab` 根本不存在（原版是 `cobbled_deepslate_*`），已改正；
 *      `stone_brick_fence` 也不存在（原版是 `stone_brick_wall`），所以 stone_brick 系
 *      尖顶走"退回实心块"分支。测试里有一条常驻核对：引擎产出的每个名字都必须在
 *      目标版本里真实存在。
 * D15. `options.ridge`（屋脊）悬空：同类实现 `peakY = y + Math.floor(halfWidth * slopeRatio)`，
 *      偶数宽再 `peakY + 1`，但真实屋脊面在它下面 1~2 格 → 整条屋脊飘在空中
 *      （实测 16 格；文档 §6.1 的房子 20 格，自检报 `detached`）。
 *      → 屋脊的 Y 改成**从本次屋顶真正放下的方块里取屋脊列最高点 + 1**（一定压在屋脊面上、
 *      与地面连通）；找不到就 `_warn` 并跳过，绝不硬放悬空方块。材料不限（实心/半砖都行）。
 * D16. `:mode` 后缀（`stone:noise` / `WALL_STONE:noise`）：同类实现解析并记录，但**不改变
 *      产出**（半实现）。→ **直接报错**。半实现的语法留在解析器里就是陷阱：模型以为
 *      加了噪声，实际什么都没发生，还查不出为什么。命名空间（`minecraft:oak_planks`）
 *      不受影响。取代 D9 的"保留 mode"——mode 已不可能存在。
 * D17. `line()`：同类实现直接插值 `x1 + (x2-x1)*i/n`，斜率非整数时产出小数坐标，被 set()
 *      auto-floor 后落点不可控、还刷一串警告（文档曾教用户"自己写整数 DDA"绕过）。
 *      → 内部就是整数 DDA（n = max(|dx|,|dy|,|dz|)，逐轴 round），任何斜率都落整数格、
 *      重跑逐格一致；两点重合（n=0）直接 set 一格（同类实现会产出 NaN 坐标）。
 * D18. **区间语义：闭区间 → 半开区间**（2026-10-24 用户拍板）。`fill` / `walls` / `clear` /
 *      `scatter` / `scatter3D` / `drawRoofBounds` 的终点**不再包含**：
 *      `fill(0,0,0,5,3,5)` 从 6×4×6=144 格变为 5×3×5=75 格，终点即尺寸。
 *      理由：闭区间是"以为 fill 是尺寸"这一最高频误用的根源，且与 JS 的 slice/Range
 *      惯例相反——为"顺着 LLM 训练分布"而生的 API 不该逆着分布设计区间。
 *      `line` 例外：它是连线不是区间，两端点都画（柱子顶端必须存在）。
 *      同类实现普遍保持闭区间不动；这是本项目对 API 语义的主动变更。
 * D19. **测量原语（同类实现没有，mc-build 新增）**：`heightAt(x, z)` 查一列最高已放置
 *      （非空气）方块的 Y，空列返回 -1（同 indexOf 惯例，`heightAt(x,z)+1` 不会踩
 *      null 运算的坑）；`bounds()` 返回非空气方块的包围盒 `{minX..maxZ}`，空场景返回
 *      null。理由：bpy 式"量完再盖"——派生坐标（墙顶、接缝、邻接位置）让脚本基于
 *      已放置的几何继续盖，而不是靠 JS 变量自己记账。构件里同样可用（局部 builder
 *      也是 VoxelBuilder，测的是构件局部坐标）。查询坐标按 Math.round 对齐（同 get）。
 * D20. **跨文件复用（同类实现没有，mc-build 新增，用户拍板）**：沙箱全局 `use('./lib.js'|'./lib.ts')`
 *      ——单一导入形式（写 Python 的人不用分 CommonJS/ESM；.ts 用 Node 内置类型剥离，
 *      只支持可擦除语法），文件在**同一沙箱上下文**执行、顶层 return 值即 use() 返回值、
 *      同文件只执行一次；以及 `pasteSchem(path, x, y, z)` —— 把已有 .schem 当**图章**贴进来
 *      （包围盒最小角对齐、逐格过 set、优先级仲裁照常、返回实际贴上的格数）。
 *      路径牢笼：只允许主脚本目录内的相对路径，循环/越界/找不到全部硬报错。
 *      use 与 _schemLoader 由 jsrun 注入（本类保持无 fs）。
 * D21. `drawText(text, x, y, z, block, options)`（同类实现没有）：文字 → 方块。清晰度策略：
 *      1 方块 = 1 像素是 MC 的物理上限，文字按 4× 目标高度**超采样**渲染再做覆盖率
 *      盒式降采样，最终墨迹高度**精确等于** options.height（细笔画按覆盖率保留，
 *      不整条消失）。支持 \n 多行（行距 1 格）。字体走系统字体（默认雅黑，CJK 可用）。
 * D22. `drawImage(path, x, y, z, options)`（同类实现没有）：PNG → 方块，**1 像素 = 1 方块**
 *      （不做插值美化），alpha<128 跳过；颜色按 RGB 最近邻自动配方块（src/blockcolors.mjs
 *      近似色表，options.palette 可限制子集）。同步零依赖解码（node:zlib + defilter），
 *      只吃 PNG——像素画就该用 PNG，且沙箱无 async。超 1M 格硬报错。
 *      三者的宿主能力（_schemLoader / _textRaster / _imageLoader）由 jsrun 注入。
 * D24. `terrain(x1,z1,x2,z2,topY,options)`（同类实现没有）：地形生成——**传统高度图**与
 *      **3D 密度场（悬垂/洞穴/拱门）是同一个函数的两个档位**：`overhang:0` 走高度图
 *      快速路径（每列一次 fbm 噪声），`overhang>0` 走 3D 密度（每体素一次噪声，
 *      solid ⇔ (h(x,z)−y) + overhang·(2n−1) > 0）。每列从 y0=topY−amplitude−depth 实心
 *      填到地表，按离地表距离分层（top/mid/deep），陡坡顶层换石（假山观感），
 *      `water.level` 以下的地表以上灌水。噪声是坐标哈希（seed+坐标）→ 重跑逐格一致。
 *      区域半开（同 fill），每脚本最多 262144 列；大场景建议单独产 .schem 资产再
 *      pasteSchem（复用资产管线，避免顶到 5s 时限）。
 * D25. **资产管线硬化（同类实现没有）**：
 *      - `defineComponent(name, buildFn, meta?)`：带元数据（size/anchor/facing/surfaces），
 *        size 缺省时**自动干跑一次**（默认参数）量出包围盒与格数；
 *        `listComponents()` / `getComponent(name)` 按名称查询，不靠人记变量名。
 *      - `pasteSchem` 支持 `anchor:'origin'|'center'|'bottom'`、批量坐标数组、
 *        `strict`（默认 **true**：任何一格贴不进去就硬报错并给坐标——大场景里静默丢格是灾难）。
 *      - 贴图审计：`_pasteAudit` 累计 attempts/placed/blocked + 前若干个失败样本，
 *        jsrun 会把它挂到 `grid.stats.paste` 上，build 回执里能对账。
 *
 * D26. 地形增强：`terrain` 的 biomes/decorate/caves/caveStyle、`flattenArea`、
 *      `markLegalOverhang`（见各方法注释）。
 * D27. `importMesh`（实验性，OBJ 仅 v+f，surface/solid 两档）。
 * D28. 方块实体：`setSign` / `setNbt`，`.schem` 的 BlockEntities **带类型**往返
 *      （byte/short 不退化）；`pasteSchem` 连 NBT 一起搬。
 * D29. `placeComponent` 搬方块实体：坐标按同一份 rotateY 变换，NBT 原样——构件里的
 *      告示牌/箱子文字不能在放置时静默丢失。
 *
 * ── 本文件里出现的方法名都真实存在 ────────────────────────────────────
 * （同类项目曾出现文档教模型调一个**不存在**的方法 `drawRoof(...)`，而代码里只有
 *  `drawRoofBounds` / `drawPolyRoof` —— 模型照写必炸。本项目文档/注释里出现的每个
 *  `builder.<名字>(` 都有实现，由 `test/voxelbuilder.test.mjs` 自动核对。）
 *
 * 输出：本类只维护 `voxels` / `positionMap`；`voxels` → `VoxelGrid`（`src/ir.mjs`）的转换
 *       在 `jsrun.mjs` 里做，便于执行层与本类各自演进。
 */

import { get as irGet, AIR as IR_AIR } from './ir.mjs';
import { nearestBlock } from './blockcolors.mjs';

/* ── [mc-build D20–D22] 共享小工具 ─────────────────────────────────────── */

/** IR 状态串 `minecraft:oak_stairs[facing=north,half=top]` → set() 输入 `oak_stairs?facing=north,half=top`。 */
function stateToTypeStr(state) {
    let s = String(state);
    if (s.startsWith('minecraft:')) s = s.slice('minecraft:'.length);
    const bi = s.indexOf('[');
    return bi === -1 ? s : s.slice(0, bi) + '?' + s.slice(bi + 1, s.length - 1);
}

/**
 * 平面语义（drawText / drawImage 共用）。i = 内容横向，j = 内容纵向（j=0 是最上行）。
 *   'xy'：竖直面（固定 z），从 +z（南）侧读——面向南看北，屏幕右 = +x。
 *   'xz'：铺地（固定 y），俯视、北在上——行 0 = 北 = 小 z。
 *   'yz'：侧墙（固定 x），从 +x（东）侧读。
 */
function planeOffset(plane, h, i, j) {
    if (plane === 'xy') return [i, h - 1 - j, 0];
    if (plane === 'xz') return [i, 0, j];
    if (plane === 'yz') return [0, h - 1 - j, i];
    throw new Error(`plane 只支持 'xy' / 'xz' / 'yz'（收到 ${plane}）`);
}

/** RGBA 覆盖率盒式重采样（drawImage 的 scale 缩放用；纯数学，不依赖 canvas）。 */
function resampleRgba(src, sw, sh, tw, th) {
    const out = new Uint8Array(tw * th * 4);
    for (let ty = 0; ty < th; ty++) {
        const y0 = Math.floor((ty * sh) / th), y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * sh) / th));
        for (let tx = 0; tx < tw; tx++) {
            const x0 = Math.floor((tx * sw) / tw), x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * sw) / tw));
            let r = 0, g = 0, b = 0, a = 0, n = 0;
            for (let y = y0; y < y1 && y < sh; y++) {
                for (let x = x0; x < x1 && x < sw; x++) {
                    const o = (y * sw + x) * 4;
                    r += src[o]; g += src[o + 1]; b += src[o + 2]; a += src[o + 3]; n++;
                }
            }
            const o = (ty * tw + tx) * 4;
            if (n) {
                out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n);
                out[o + 2] = Math.round(b / n); out[o + 3] = Math.round(a / n);
            }
        }
    }
    return out;
}

/**
 * [mc-build D7 共享] 旋转"朝向类"属性——placeComponent 与 pasteSchem 用同一份逻辑，
 * 保证同一张资产"构件摆出来"和"贴出来"朝向严格一致。
 *
 *   facing= : 四向表旋转；表里没有的值（如 up/down）绕竖直轴旋转本就不变
 *   axis=   : 90/270 时 x↔z（沿 +X 的轴转 90° 后指向 +Z）；180 不变；y 不变
 *   half=   : **不转**。它是上下半，绕竖直轴（Y）旋转不改变上下
 *   shape=  : **不转**。它描述"角在朝向的哪一侧"，旋转保手性，左右关系不变
 *   rotation= : 告示牌/旗帜那种 0-15 档（D28 起处理）：每 90° 加 4（mod 16）
 *
 * @returns {{properties:string, facingPair:string|null, axisPair:string|null}}
 */
function rotateProperties(properties, rotateY, unhandled) {
    let facingPair = null;
    let axisPair = null;
    if (properties && rotateY !== 0) {
        const facingMatch = properties.match(/facing=(\w+)/);
        if (facingMatch) {
            const FACING_ROTATION = {
                90: { north: 'east', east: 'south', south: 'west', west: 'north' },
                180: { north: 'south', east: 'west', south: 'north', west: 'east' },
                270: { north: 'west', east: 'north', south: 'east', west: 'south' },
            };
            const newFacing = FACING_ROTATION[rotateY]?.[facingMatch[1]] || facingMatch[1];
            facingPair = `${facingMatch[1]}->${newFacing}`;
            properties = properties.replace(/facing=\w+/, `facing=${newFacing}`);
        }
        const axisMatch = properties.match(/axis=(\w+)/);
        if (axisMatch && (rotateY === 90 || rotateY === 270)) {
            const swapped = { x: 'z', z: 'x', y: 'y' }[axisMatch[1]] || axisMatch[1];
            axisPair = `${axisMatch[1]}->${swapped}`;
            properties = properties.replace(/axis=\w+/, `axis=${swapped}`);
        }
        const rotMatch = properties.match(/rotation=(\d+)/);
        if (rotMatch && (rotateY === 90 || rotateY === 180 || rotateY === 270)) {
            const n = Number(rotMatch[1]);
            properties = properties.replace(/rotation=\d+/, `rotation=${(n + (rotateY / 90) * 4) % 16}`);
        } else if (rotMatch && unhandled && rotateY === 0) {
            /* rotation 0° 不需要处理 */
        }
    }
    return { properties, facingPair, axisPair };
}

/* ── [mc-build D24] 确定性值噪声（坐标哈希 + smoothstep 插值；同 seed 同坐标永远同值） ── */

function hash2i(x, y, seed) {
    let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 1442695041);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function hash3i(x, y, z, seed) {
    let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(z | 0, 1274126177) ^ Math.imul(seed | 0, 1442695041);
    h = Math.imul(h ^ (h >>> 13), 1103515245);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const fade = (t) => t * t * (3 - 2 * t);

/** 值噪声 2D，返回 0..1（均值 0.5）。 */
function valueNoise2(x, z, seed) {
    const x0 = Math.floor(x), z0 = Math.floor(z);
    const u = fade(x - x0), v = fade(z - z0);
    const a = hash2i(x0, z0, seed), b = hash2i(x0 + 1, z0, seed);
    const c = hash2i(x0, z0 + 1, seed), d = hash2i(x0 + 1, z0 + 1, seed);
    return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
}

/** 值噪声 3D，返回 0..1。 */
function valueNoise3(x, y, z, seed) {
    const x0 = Math.floor(x), y0 = Math.floor(y), z0 = Math.floor(z);
    const u = fade(x - x0), v = fade(y - y0), w = fade(z - z0);
    const l = (a, b, t) => a * (1 - t) + b * t;
    const c000 = hash3i(x0, y0, z0, seed), c100 = hash3i(x0 + 1, y0, z0, seed);
    const c010 = hash3i(x0, y0 + 1, z0, seed), c110 = hash3i(x0 + 1, y0 + 1, z0, seed);
    const c001 = hash3i(x0, y0, z0 + 1, seed), c101 = hash3i(x0 + 1, y0, z0 + 1, seed);
    const c011 = hash3i(x0, y0 + 1, z0 + 1, seed), c111 = hash3i(x0 + 1, y0 + 1, z0 + 1, seed);
    const x00 = l(c000, c100, u), x10 = l(c010, c110, u);
    const x01 = l(c001, c101, u), x11 = l(c011, c111, u);
    return l(l(x00, x10, v), l(x01, x11, v), w);
}

/** 分形叠加（octaves 层，逐层半幅、双频），返回 0..1（均值 0.5）。 */
function fbm2(x, z, seed, octaves) {
    let amp = 1, freq = 1, sum = 0, norm = 0;
    for (let i = 0; i < octaves; i++) {
        sum += valueNoise2(x * freq, z * freq, seed + i * 101) * amp;
        norm += amp;
        amp *= 0.5;
        freq *= 2;
    }
    return sum / norm;
}

/* ── [mc-build D12–D15] 材料名解析：绝不"拼"出不存在的方块 ──────────────
 * 同类实现有三处各自拼名字，都会产出**不存在的方块名**（不是报错，是一个字符串）：
 *   drawPolyRoof 尖顶：`solidType.split('_')[0] + '_fence'` → dark_oak_planks → `dark_fence`
 *   drawPolyRoof 实心：`baseType.replace('_stairs','s').replace('ss','s')` → `mangroves` / `mosy_stone_bricks`
 *   _drawRoofImpl 实心：同上；drawSpiralStairs 内圈：`_stairs → _planks` → `stone_brick_planks`
 * 这里合并成**一份表 + 两个解析函数**，三个地方共用；查不到就退回"一定合法"的名字，
 * 不再猜。目标版本里到底有没有这些方块由 L3 的 minecraft-data 校验兜底。
 */

/**
 * [mc-build D18] 半开区间规范化：返回 [lo, hi)，hi > lo 恒成立。
 * 正常情况 hi = max(a,b)（终点不含）；退化（a===b）时 hi = lo+1（该轴视为单层），
 * 使 `fill(0,0,0,6,0,6)` 是 6×1×6 的地板而不是空集——每轴尺寸 = max(终点-起点, 1)。
 */
function halfOpenRange(a, b) {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    return [lo, hi > lo ? hi : lo + 1];
}

/** 楼梯 → 实心 / 半砖材料（同类实现两张内联表的并集 + 补齐 1.20.6 常见楼梯）。 */
export const STAIR_MATERIALS = {    oak_stairs: { solid: 'oak_planks', slab: 'oak_slab' },
    spruce_stairs: { solid: 'spruce_planks', slab: 'spruce_slab' },
    birch_stairs: { solid: 'birch_planks', slab: 'birch_slab' },
    jungle_stairs: { solid: 'jungle_planks', slab: 'jungle_slab' },
    acacia_stairs: { solid: 'acacia_planks', slab: 'acacia_slab' },
    dark_oak_stairs: { solid: 'dark_oak_planks', slab: 'dark_oak_slab' },
    mangrove_stairs: { solid: 'mangrove_planks', slab: 'mangrove_slab' },
    cherry_stairs: { solid: 'cherry_planks', slab: 'cherry_slab' },
    crimson_stairs: { solid: 'crimson_planks', slab: 'crimson_slab' },
    warped_stairs: { solid: 'warped_planks', slab: 'warped_slab' },
    bamboo_stairs: { solid: 'bamboo_planks', slab: 'bamboo_slab' },
    bamboo_mosaic_stairs: { solid: 'bamboo_mosaic', slab: 'bamboo_mosaic_slab' },
    stone_stairs: { solid: 'stone', slab: 'stone_slab' },
    cobblestone_stairs: { solid: 'cobblestone', slab: 'cobblestone_slab' },
    mossy_cobblestone_stairs: { solid: 'mossy_cobblestone', slab: 'mossy_cobblestone_slab' },
    stone_brick_stairs: { solid: 'stone_bricks', slab: 'stone_brick_slab' },
    mossy_stone_brick_stairs: { solid: 'mossy_stone_bricks', slab: 'mossy_stone_brick_slab' },
    brick_stairs: { solid: 'bricks', slab: 'brick_slab' },
    sandstone_stairs: { solid: 'sandstone', slab: 'sandstone_slab' },
    smooth_sandstone_stairs: { solid: 'smooth_sandstone', slab: 'smooth_sandstone_slab' },
    red_sandstone_stairs: { solid: 'red_sandstone', slab: 'red_sandstone_slab' },
    nether_brick_stairs: { solid: 'nether_bricks', slab: 'nether_brick_slab' },
    red_nether_brick_stairs: { solid: 'red_nether_bricks', slab: 'red_nether_brick_slab' },
    quartz_stairs: { solid: 'quartz_block', slab: 'quartz_slab' },
    prismarine_stairs: { solid: 'prismarine', slab: 'prismarine_slab' },
    dark_prismarine_stairs: { solid: 'dark_prismarine', slab: 'dark_prismarine_slab' },
    purpur_stairs: { solid: 'purpur_block', slab: 'purpur_slab' },
    // [mc-build D14] 同类实现写的是 `deepslate_stairs` / `deepslate_slab`——这两个方块
    // **不存在**（原版叫 cobbled_deepslate_*）。用 minecraft-data 1.20.6 核对后改成真名。
    cobbled_deepslate_stairs: { solid: 'cobbled_deepslate', slab: 'cobbled_deepslate_slab' },
    deepslate_brick_stairs: { solid: 'deepslate_bricks', slab: 'deepslate_brick_slab' },
    deepslate_tile_stairs: { solid: 'deepslate_tiles', slab: 'deepslate_tile_slab' },
    polished_deepslate_stairs: { solid: 'polished_deepslate', slab: 'polished_deepslate_slab' },
    polished_blackstone_stairs: { solid: 'polished_blackstone', slab: 'polished_blackstone_slab' },
    polished_blackstone_brick_stairs: { solid: 'polished_blackstone_bricks', slab: 'polished_blackstone_brick_slab' },
    cut_copper_stairs: { solid: 'cut_copper', slab: 'cut_copper_slab' },
};

/** 实心材料 → 楼梯（由上面的表反查，替掉同类实现那串 .replace 猜测）。 */
const SOLID_TO_STAIR = new Map();
for (const [stair, entry] of Object.entries(STAIR_MATERIALS)) {
    if (!SOLID_TO_STAIR.has(entry.solid)) SOLID_TO_STAIR.set(entry.solid, stair);
}

/**
 * 有对应 `_fence` 的楼梯基名。
 * **实测核对过**（minecraft-data 1.20.6 的全部 `*_fence`）：acacia / bamboo / birch /
 * cherry / crimson / dark_oak / jungle / mangrove / nether_brick / oak / spruce / warped。
 * 注意 `stone_brick` **没有** fence（原版是 `stone_brick_wall`），所以它走"退回实心块"分支；
 * 目标版本里到底有没有由 L3 的 minecraft-data 校验兜底。
 */
export const FENCE_BASES = new Set([
    'oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry',
    'bamboo', 'crimson', 'warped', 'nether_brick',
]);

/** 去掉命名空间与 `?属性`，得到裸方块名。 */
const bareBlockName = (type) => String(type ?? '').replace(/^minecraft:/, '').replace(/\?.*$/, '').trim();

/**
 * 解析屋顶/楼梯的材料组合。
 * @returns {{stairType:string|null, solidType:string, known:boolean}}
 *   `stairType === null` = 传进来的是实心材料、且反查不到对应楼梯（调用方应报错，
 *   否则会产出 `实心方块?facing=east` 这种非法状态）。
 */
function resolveStairMaterials(type) {
    const base = bareBlockName(type);
    const entry = STAIR_MATERIALS[base];
    if (entry) return { stairType: base, solidType: entry.solid, known: true };
    if (base.endsWith('_stairs')) {
        // 未知楼梯：实心部分退回楼梯本身（一定合法），不猜
        return { stairType: base, solidType: base, known: false };
    }
    return { stairType: SOLID_TO_STAIR.get(base) ?? null, solidType: base, known: false };
}

/** 实心材料：已知楼梯用映射，其余原样（一定是合法名字，不做 'stone' 兜底）。 */
function solidMaterialFor(type) {
    const base = bareBlockName(type);
    const entry = STAIR_MATERIALS[base];
    return entry ? entry.solid : base;
}

/**
 * 尖顶材料：有栏杆用栏杆，没有就退回实心材料。
 * 同类实现注释写的是 "Use fence for tip if available"，但从没实现这个 if。
 */
function finialMaterialFor(stairType, solidType) {
    const base = bareBlockName(stairType).replace(/_stairs$/, '');
    return FENCE_BASES.has(base) ? `${base}_fence` : solidType;
}

// 测试要用（`test/voxelbuilder.test.mjs` 逐条核对产出的方块名在目标版本里存在）
export { resolveStairMaterials, solidMaterialFor, finialMaterialFor, bareBlockName };

/** drawRoofBounds 认识的 style 名（同类实现 6 个）。 */
const ROOF_STYLES = ['straight', 'curve', 'arch', 'gambrel', 'gable', 'pyramid'];
/** 真正实现了几何差异的 style（只有 straight；同类实现 6 个产出完全相同的几何）。 */
const IMPLEMENTED_ROOF_STYLES = new Set(['straight']);

/**
 * [mc-build D12] `drawRoofBounds` 的 style 校验。
 * 同类实现把 6 个 style 只用于"参数写反"检测，几何一模一样——"看起来能配置、其实是摆设"
 * 比报错更坏，所以除 `straight` 之外一律**明确报未实现**（契约：落空必须出声）。
 */
function assertRoofStyle(style, type) {
    if (ROOF_STYLES.includes(type) && !ROOF_STYLES.includes(style)) {
        throw new Error(
            `[VoxelBuilder] drawRoof Argument Error: It looks like you swapped 'style' and 'type'. ` +
                `Correct order: style, material.`,
        );
    }
    if (!ROOF_STYLES.includes(style)) {
        throw new Error(
            `[VoxelBuilder] drawRoofBounds 不认识的 style '${style}'（可用：${[...IMPLEMENTED_ROOF_STYLES].join(', ')}）`,
        );
    }
    if (!IMPLEMENTED_ROOF_STYLES.has(style)) {
        throw new Error(
            `[VoxelBuilder] drawRoofBounds 的 style='${style}' 未实现：同类实现这 6 个 style 只参与参数校验，` +
                `产出的几何完全相同（等于没生效）。请用 style='straight'（矩形坡屋顶，山墙用 options.gable 封），` +
                `想要别的形状用 drawPolyRoof('cone'|'dome'|'curve'|'steep') 或手工叠层。`,
        );
    }
}

export class VoxelBuilder {
    constructor() {
        this.voxels = []; // Stores { position, type, mode?, properties?, groupId?, priority? }
        this.positionMap = new Map(); // For O(1) lookups: "x,y,z" -> { type, priority }
        this.components = new Map(); // Component templates: name -> [{dx, dy, dz, type, properties}]
        this.currentGroupId = null; // Current group being built
        this.groupCounter = 0; // Auto-increment group IDs
        this.currentPriority = 0; // Default priority for current group
        this._noiseSeed = 12345; // Fixed seed for deterministic noise
        this.diagnostics = []; // [mc-build] 有上限的诊断（替代同类实现直接 console.*）
        this._diagLimit = 20; // [mc-build]
        this._diagCounts = { warn: 0, note: 0 }; // [mc-build] 全量计数（即使超过上限也记）
    }

    /**
     * [mc-build] 收集一条诊断。最多保留 `_diagLimit` 条正文，超出只计数，
     * 保证回执有上限（契约 §1.10）。同类实现此处是直接 console.warn / console.log。
     */
    _diag(kind, message) {
        this._diagCounts[kind === 'warn' ? 'warn' : 'note']++;
        if (this.diagnostics.length < this._diagLimit) {
            this.diagnostics.push({ kind, message });
        } else if (this.diagnostics.length === this._diagLimit) {
            this.diagnostics.push({ kind: 'info', message: `（诊断已达上限 ${this._diagLimit} 条，后续同类省略，计数见 diagnosticsCounts）` });
        }
    }

    /** [mc-build] */
    _warn(message) {
        this._diag('warn', message);
    }

    /** [mc-build] */
    _note(message) {
        this._diag('note', message);
    }

    /**
     * Position-based deterministic random number generator.
     * Same position always returns the same "random" value.
     * Use this instead of Math.random() to ensure consistent results across re-executions.
     * 
     * @param {number} x, y, z - Position coordinates
     * @param {number} seed - Optional additional seed for variation (default: 0)
     * @returns {number} - Value between 0 and 1 (like Math.random())
     * 
     * @example
     * // Pick random material for each position (consistent across re-runs)
     * const materials = ['stone_bricks', 'mossy_stone_bricks', 'cobblestone'];
     * const mat = materials[Math.floor(builder.randomAt(x, y, z) * materials.length)];
     */
    randomAt(x, y, z, seed = 0) {
        // Hash function that produces consistent results for same inputs
        const hash = (x * 374761393 + y * 668265263 + z * 1274126177 + seed * 1103515245) >>> 0;
        const s = Math.sin(hash) * 43758.5453123;
        return s - Math.floor(s);
    }

    /**
     * Pick a random item from an array based on position.
     * Same position always picks the same item.
     * 
     * @param {number} x, y, z - Position coordinates
     * @param {Array} items - Array of items to pick from
     * @param {number} seed - Optional seed for variation
     * @returns {*} - One item from the array
     * 
     * @example
     * const mat = builder.pickAt(x, y, z, ['stone_bricks', 'mossy_stone_bricks', 'cobblestone']);
     */
    pickAt(x, y, z, items, seed = 0) {
        if (!items || items.length === 0) return null;
        const index = Math.floor(this.randomAt(x, y, z, seed) * items.length);
        return items[index];
    }

    /**
     * Simple 3D noise function for organic shapes
     * @param {number} x, y, z - Position
     * @param {number} scale - Noise scale (smaller = smoother)
     * @returns {number} - Value between -1 and 1
     */
    _noise3D(x, y, z, scale = 1) {
        // Simple pseudo-random noise based on position
        const sx = x * scale + this._noiseSeed;
        const sy = y * scale + this._noiseSeed * 1.3;
        const sz = z * scale + this._noiseSeed * 0.7;
        
        // Hash function for pseudo-random
        const hash = (n) => {
            const s = Math.sin(n) * 43758.5453123;
            return s - Math.floor(s);
        };
        
        // Combine multiple frequencies for more natural look
        const n1 = hash(sx * 12.9898 + sy * 78.233 + sz * 37.719);
        const n2 = hash(sx * 39.346 + sy * 11.135 + sz * 83.155) * 0.5;
        const n3 = hash(sx * 73.156 + sy * 52.235 + sz * 9.346) * 0.25;
        
        return (n1 + n2 + n3) / 1.75 * 2 - 1; // Normalize to -1 to 1
    }

    /**
     * Apply noise to a distance value for organic shapes
     * @param {number} dist - Original distance
     * @param {number} x, y, z - Position for noise sampling
     * @param {Object} noiseOptions - { amount: 0-1, scale: 0.1-1, seed: number }
     * @returns {number} - Modified distance
     */
    _applyNoise(dist, x, y, z, noiseOptions) {
        if (!noiseOptions || noiseOptions.amount === 0) return dist;
        
        const amount = noiseOptions.amount || 0.3;
        const scale = noiseOptions.scale || 0.3;
        
        if (noiseOptions.seed !== undefined) {
            this._noiseSeed = noiseOptions.seed;
        }
        
        const noise = this._noise3D(x, y, z, scale);
        return dist + noise * amount;
    }

    /**
     * Clear the entire canvas or a specific region
     * @param {number} x1, y1, z1, x2, y2, z2 - Optional bounds. If omitted, clears internal state.
     */
    clear(x1, y1, z1, x2, y2, z2) {
        if (x1 === undefined) {
            // Reset everything
            this.voxels = [];
            this.positionMap.clear();
            this.currentGroupId = null;
            this.groupCounter = 0;
            return;
        }

        // Clear specific region by filling with AIR
        // We use a high priority to ensure it overwrites everything
        const prevPriority = this.currentPriority;
        this.currentPriority = 1000;
        this.fill(x1, y1, z1, x2, y2, z2, 'AIR');
        this.currentPriority = prevPriority;
    }

    /**
     * Parse type string with optional properties: "oak_stairs?facing=north"
     *
     * [mc-build] 与同类实现的差异见文件头 D3 / D4 / D5 / D16：
     *   - `?` 只按第一个问号切（同类实现 split('?')[1] 会丢掉后面的一切）
     *   - `minecraft:` 命名空间整串保留（同类实现会把 minecraft:oak_planks 拆坏）
     *   - 其余 `名字:mode` 后缀**报错**（D16：同类实现解析了也不生效）
     *   - undefined/null/空串硬报错（同类实现静默兜底 stone）
     */
    parseType(typeStr) {
        // [mc-build D5] 不再静默兜底 stone：少写 type 是脚本 bug，必须出声
        if (typeStr === undefined || typeStr === null || String(typeStr).trim() === '') {
            throw new Error(
                '[VoxelBuilder] type 为空：不允许静默兜底 stone，请显式给方块名（如 stone / oak_stairs?facing=north）',
            );
        }

        // Ensure it's a string
        let type = String(typeStr).trim();
        let mode = null;
        let properties = null;

        // 1. Handle Properties (using ?)  [mc-build D4] 只切第一个 '?'
        const qIdx = type.indexOf('?');
        if (qIdx >= 0) {
            properties = type.slice(qIdx + 1); // Keep standard format "facing=north,half=top"
            type = type.slice(0, qIdx);
        }

        // 2. Handle Mode (using :)  [mc-build D3]
        //    只有「左边不是命名空间」时才把 ':' 当 mode 分隔符。
        //    [mc-build] mode 后缀（'stone:noise'）在同类实现是"解析记录但不改变产出"的半实现。
        //    按契约「落空必须出声」，这里直接报错——半实现的语法留在解析器里就是陷阱。
        //    命名空间不受影响：minecraft:oak_planks → 整串保留。
        const cIdx = type.indexOf(':');
        if (cIdx > 0) {
            const left = type.slice(0, cIdx);
            const right = type.slice(cIdx + 1);
            const isVanillaNamespace = left.toLowerCase() === 'minecraft';
            if (!isVanillaNamespace && right) {
                throw new Error(
                    `[VoxelBuilder] 不支持 '${left}:${right}' 这种 名字:mode 后缀：它不会改变产出` +
                        `（同类实现遗留的半实现语法，解析了也不生效）。` +
                        `要有机起伏请用几何方法的 { noise: { amount, scale } } 选项；` +
                        `要写命名空间请用 'minecraft:名字'。`,
                );
            }
        }

        // 3. Normalize Type
        if (type === type.toUpperCase()) {
            // It's already uppercase, likely semantic
        } else {
            type = type.toLowerCase();
        }

        return { type, mode, properties };
    }

    /**
     * Get the block type at a specific position.
     *
     * [mc-build D6] 同类实现只返回 `data.type`，属性全丢
     * （`oak_stairs?facing=north` 读回来只有 `oak_stairs`，自检层没法比对）。
     * 这里返回**输入语法**的完整串：`type[:mode][?properties]`。
     */
    get(x, y, z) {
        const key = `${Math.round(x)},${Math.round(y)},${Math.round(z)}`;
        const data = this.positionMap.get(key);
        if (!data) return null;
        return `${data.type}${data.mode ? `:${data.mode}` : ''}${data.properties ? `?${data.properties}` : ''}`;
    }

    /**
     * [mc-build D19] 测量原语（同类实现没有）：查 (x, z) 这一列**最高已放置**（非空气）
     * 方块的 Y。air 不算（`clear` 出来的不算"有东西"）；空列返回 **-1**（同 indexOf
     * 惯例，`heightAt(x,z)+1` 在空列上落到 y=0，不会踩 null 运算的坑）。
     *
     * 为什么要有它（bpy 式"量完再盖"）：派生坐标（墙顶、接缝、邻接位置）让脚本
     * 从已放置的几何出发，而不是靠 JS 变量自己记账。构件里同样可用——局部
     * builder 也是 VoxelBuilder，测的是构件局部坐标。查询坐标按 Math.round
     * 对齐（与 `get` 的约定一致）。
     */
    heightAt(x, z) {
        const cx = Math.round(x);
        const cz = Math.round(z);
        let top = -1;
        for (const [key, data] of this.positionMap) {
            if (data.type.toLowerCase() === 'air') continue;
            const parts = key.split(',');
            if (+parts[0] !== cx || +parts[2] !== cz) continue;
            const vy = +parts[1];
            if (vy > top) top = vy;
        }
        return top;
    }

    /**
     * [mc-build D19] 测量原语（同类实现没有）：当前**非空气**方块的轴对齐包围盒
     * `{ minX, minY, minZ, maxX, maxY, maxZ }`；空场景返回 **null**（用前判空）。
     * 典型用法：紧贴已有建筑接着盖——`bounds().maxX + 1` 就是接缝。
     */
    bounds() {
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        let any = false;
        for (const [key, data] of this.positionMap) {
            if (data.type.toLowerCase() === 'air') continue;
            const [vx, vy, vz] = key.split(',').map(Number);
            any = true;
            if (vx < minX) minX = vx;
            if (vx > maxX) maxX = vx;
            if (vy < minY) minY = vy;
            if (vy > maxY) maxY = vy;
            if (vz < minZ) minZ = vz;
            if (vz > maxZ) maxZ = vz;
        }
        return any ? { minX, minY, minZ, maxX, maxY, maxZ } : null;
    }

    /**
     * [mc-build D20] 数据导入：把已有 .schem 当**图章**贴进来——文件的包围盒最小角
     * 对齐到 (x, y, z)，非空气格逐个过 `set()`（优先级仲裁照常：贴不进高优先级区域的
     * 格子不计入返回值）。路径相对主脚本所在目录、不许越界（宿主注入 `_schemLoader`
     * 负责读取与牢笼，本类保持无 fs）。返回实际贴上的格数。
     *
     * `options.rotateY`（0/90/180/270，默认 0）：绕竖直轴旋转资产——**占位包围盒最小角
     * 仍在 (x, y, z)**（90/270 时占位宽深互换），facing/axis 属性与 placeComponent 用
     * 同一份旋转逻辑（D7），同一资产"贴出来"和"构件摆出来"朝向严格一致。
     *
     * 注意：容器/实体的 NBT 不参与粘贴（IR 只有方块状态）；外来 .schem 里目标版本
     * 不认识的方块名会在 L3 校验时硬报错，不静默兜底。
     */
    /**
     * [mc-build D20/D25] 数据导入：把已有 .schem 当**图章**贴进来。
     *
     * 三种调用形式：
     *   pasteSchem(path, x, y, z, options?)          — 单个放置
     *   pasteSchem(path, [[x,y,z], [x,y,z], ...], options?) — 批量放置（同一资产多处落）
     *
     * `options`：
     *   - `rotateY: 0|90|180|270`：绕竖直轴旋转（facing/axis 与 placeComponent 共用
     *     同一份逻辑 D7；90/270 宽深互换）。
     *   - `anchor: 'origin'|'center'|'bottom'`：锚点对齐。origin = 包围盒最小角
     *     （默认）；center = 包围盒中心；bottom = XZ 包围盒中心 + 底面。
     *   - `strict`（默认 **true**）：任何一格被更高优先级挡掉都**硬报错并给出坐标**——
     *     大场景里静默丢格是灾难。显式传 `strict:false` 才允许丢格（会计入审计并告警）。
     *
     * 审计：`_pasteAudit` 累计 { assets, attempts, placed, blocked, blockedSamples }，
     * jsrun 挂到 `grid.stats.paste`，build 回执可对账"预期 vs 实际"。
     * 容器/实体 NBT 不参与粘贴；外来 .schem 的未知方块名会在 L3 校验硬报错。
     */
    pasteSchem(path, x, y, z, options = {}) {
        if (typeof this._schemLoader !== 'function') {
            throw new Error(
                '[VoxelBuilder] pasteSchem 需要宿主注入 _schemLoader（runJsScript 会自动注入）。' +
                '直接用 VoxelBuilder 的测试请自行赋值 builder._schemLoader = (path) => VoxelGrid。',
            );
        }
        if (typeof path !== 'string' || !path.trim()) {
            throw new Error("pasteSchem: 第一个参数是 .schem 路径（相对主脚本所在目录），例如 pasteSchem('./gatehouse.schem', 0, 0, 0)");
        }
        // 批量形式：第二个参数是坐标数组（[[x,y,z], ...]）
        if (Array.isArray(x)) {
            if (!x.length || !Array.isArray(x[0])) {
                throw new Error('pasteSchem: 批量放置需要 [[x,y,z], ...] 形式的坐标数组');
            }
            const opts = y ?? {};
            let total = 0;
            for (const pos of x) {
                if (!Array.isArray(pos) || pos.length !== 3 || !pos.every((n) => Number.isFinite(Number(n)))) {
                    throw new Error(`pasteSchem: 批量坐标里有一项不是 [x,y,z]：${JSON.stringify(pos)}`);
                }
                total += this._pasteOnce(path, Number(pos[0]), Number(pos[1]), Number(pos[2]), opts);
            }
            return total;
        }
        if (![x, y, z].every((n) => Number.isFinite(Number(n)))) {
            throw new Error(`pasteSchem: 坐标必须是三个数字（收到 ${x}, ${y}, ${z}）`);
        }
        return this._pasteOnce(path, Number(x), Number(y), Number(z), options ?? {});
    }

    /** pasteSchem 的单次实现（批量/单个共用）。 */
    _pasteOnce(path, x, y, z, options) {
        const rotateY = options.rotateY === undefined ? 0 : options.rotateY;
        if (![0, 90, 180, 270].includes(rotateY)) {
            throw new Error(`pasteSchem: rotateY 只支持 0 / 90 / 180 / 270（收到 ${options.rotateY}）`);
        }
        const anchor = options.anchor ?? 'origin';
        if (!['origin', 'center', 'bottom'].includes(anchor)) {
            throw new Error(`pasteSchem: anchor 只支持 'origin' / 'center' / 'bottom'（收到 ${options.anchor}）`);
        }
        const strict = options.strict !== false;
        const grid = this._schemLoader(path);
        if (!grid || !grid.palette || !grid.data || !grid.size) {
            throw new Error('[VoxelBuilder] pasteSchem：装载器返回的不是 VoxelGrid');
        }
        const { x: W, y: H, z: L } = grid.size;
        const offX = anchor === 'origin' ? 0 : -Math.floor((W - 1) / 2);
        const offZ = anchor === 'origin' ? 0 : -Math.floor((L - 1) / 2);
        const offY = anchor === 'center' ? -Math.floor((H - 1) / 2) : 0;
        const beMap = new Map();
        for (const be of grid.blockEntities ?? []) beMap.set(`${be.x},${be.y},${be.z}`, be);
        const unhandled = new Set();
        const audit = this._pasteAudit ?? (this._pasteAudit = {
            assets: 0, attempts: 0, placed: 0, blocked: 0, blockedSamples: [],
        });
        audit.assets++;
        let attempts = 0;
        let placed = 0;
        const blockedCells = [];
        for (let ly = 0; ly < H; ly++) {
            for (let lz = 0; lz < L; lz++) {
                for (let lx = 0; lx < W; lx++) {
                    const state = irGet(grid, lx, ly, lz);
                    if (state === IR_AIR) continue;
                    // 旋转坐标并平移回正象限（最小角固定），再叠加锚点偏移
                    let rx = lx;
                    let rz = lz;
                    if (rotateY === 90) { rx = L - 1 - lz; rz = lx; }
                    else if (rotateY === 180) { rx = W - 1 - lx; rz = L - 1 - lz; }
                    else if (rotateY === 270) { rx = lz; rz = W - 1 - lx; }
                    let typeStr = stateToTypeStr(state);
                    const qi = typeStr.indexOf('?');
                    if (qi >= 0 && rotateY !== 0) {
                        const r = rotateProperties(typeStr.slice(qi + 1), rotateY, unhandled);
                        typeStr = r.properties ? `${typeStr.slice(0, qi)}?${r.properties}` : typeStr.slice(0, qi);
                    }
                    const wx = x + offX + rx;
                    const wy = y + offY + ly;
                    const wz = z + offZ + rz;
                    attempts++;
                    const before = this.voxels.length;
                    this.set(wx, wy, wz, typeStr);
                    if (this.voxels.length > before) {
                        placed++;
                        const be = beMap.get(`${lx},${ly},${lz}`);
                        if (be) {
                            (this.blockEntities ?? (this.blockEntities = [])).push({
                                x: wx, y: wy, z: wz, id: be.id, nbt: be.nbt,
                                front_text: be.front_text, back_text: be.back_text, waxed: be.waxed,
                            });
                        }
                    } else {
                        blockedCells.push([wx, wy, wz]);
                        if (audit.blockedSamples.length < 20) audit.blockedSamples.push({ asset: path, x: wx, y: wy, z: wz });
                    }
                }
            }
        }
        audit.attempts += attempts;
        audit.placed += placed;
        audit.blocked += blockedCells.length;
        if (unhandled.size > 0) {
            this._warn(
                `[pasteSchem] ${path} rotateY=${rotateY}: 含本项目不处理的旋转敏感属性 ` +
                    `${[...unhandled].join(', ')}（只转 facing/axis）——这里的朝向可能不对`,
            );
        }
        if (blockedCells.length > 0) {
            const sample = blockedCells.slice(0, 3).map((c) => `(${c.join(',')})`).join(' ');
            if (strict) {
                throw new Error(
                    `pasteSchem: 资产 ${path} 有 ${blockedCells.length}/${attempts} 格没贴进去（被更高优先级占用），` +
                    `例如 ${sample}。大场景里静默丢格是灾难——调高放置组优先级（beginGroup priority），` +
                    `或显式传 { strict: false } 接受丢格（会计入审计）`,
                );
            }
            this._warn(`pasteSchem: ${path} 有 ${blockedCells.length} 格被更高优先级挡掉（strict:false 放行），例如 ${sample}`);
        }
        return placed;
    }

    /**
     * [mc-build D21] 文字 → 方块。`options`: { height=5, font?, bold?, plane='xy' }。
     * height 是**精确**的墨迹方块高度（4× 超采样 + 覆盖率降采样，见 src/imaging.mjs）；
     * 1 方块 = 1 像素是 MC 的物理清晰度上限，要更清晰就加高。支持 \n 多行（行距 1 格）。
     * 返回放下的方块数。颜色由调用方指定（block 一个名字）。
     */
    drawText(text, x, y, z, block, options = {}) {
        if (typeof this._textRaster !== 'function') {
            throw new Error('[VoxelBuilder] drawText 需要宿主注入 _textRaster（runJsScript 会自动注入）。');
        }
        if (!block || typeof block !== 'string') {
            throw new Error("drawText: 缺少 block（文字颜色），例如 drawText('MC', 0, 0, 0, 'red_concrete')");
        }
        const { width: w, height: h, data: mask, fontFallback } = this._textRaster(text, options);
        if (fontFallback) {
            this._warn(
                `drawText: 字体 "${options.font}" 在本机不可用，已静默回退到系统默认——用预览图确认字形，或换一个本机存在的字体（window fonts / fc-list）`,
            );
        }
        const plane = options.plane ?? 'xy';
        let n = 0;
        for (let j = 0; j < h; j++) {
            for (let i = 0; i < w; i++) {
                if (!mask[j * w + i]) continue;
                const [dx, dy, dz] = planeOffset(plane, h, i, j);
                this.set(x + dx, y + dy, z + dz, block);
                n++;
            }
        }
        if (n === 0) {
            throw new Error(
                'drawText: 没有产生方块——内容全空白，或字体缺字形（比如中文配到了无中文字形的回退字体）。' +
                '先看上面的字体警告，或换系统里存在的字体。',
            );
        }
        return n;
    }

    /**
     * [mc-build D22] PNG → 方块。**1 像素 = 1 方块**（MC 内的物理分辨率上限，不插值），
     * alpha<128 的像素跳过；颜色按 RGB 最近邻自动配方块（options.palette 传方块名数组
     * 可限制子集）。`options`: { scale=1, plane='xy', palette? }。只吃 PNG（同步解码，
     * 沙箱无 async）。目标超过 1M 格硬报错。返回放下的方块数。
     */
    drawImage(path, x, y, z, options = {}) {
        if (typeof this._imageLoader !== 'function') {
            throw new Error('[VoxelBuilder] drawImage 需要宿主注入 _imageLoader（runJsScript 会自动注入）。' +
                '直接用 VoxelBuilder 的测试请自行赋值 builder._imageLoader = (path) => ({ width, height, rgba })。');
        }
        if (typeof path !== 'string' || !path.trim()) {
            throw new Error("drawImage: 第一个参数是 PNG 路径（相对主脚本所在目录），例如 drawImage('./logo.png', 0, 0, 0)");
        }
        const img = this._imageLoader(path);
        if (!img || !img.width || !img.height || !img.rgba) {
            throw new Error('[VoxelBuilder] drawImage：装载器返回的不是 { width, height, rgba }');
        }
        // 目标尺寸三选一：width/height（直接指定块尺寸，内部换算——脚本里查不到原图
        // 尺寸，让模型算 scale 是挖坑）或 scale（比例）。都缩放用覆盖率盒式平均，
        // 缩小不会随机丢像素，放大是逐格复制。
        let outW;
        let outH;
        if (options.width !== undefined || options.height !== undefined) {
            if (options.scale !== undefined) {
                throw new Error('drawImage: width/height 与 scale 二选一，不要同时给');
            }
            const width = options.width !== undefined ? Number(options.width) : undefined;
            const height = options.height !== undefined ? Number(options.height) : undefined;
            for (const [k, v] of [['width', width], ['height', height]]) {
                if (v !== undefined && (!Number.isFinite(v) || v < 1 || v > 4096)) {
                    throw new Error(`drawImage: ${k} 必须是 1~4096 的数（收到 ${options[k]}）`);
                }
            }
            outW = width !== undefined
                ? Math.max(1, Math.round(width))
                : Math.max(1, Math.round(Number(height) * img.width / img.height));
            outH = height !== undefined
                ? Math.max(1, Math.round(height))
                : Math.max(1, Math.round(Number(width) * img.height / img.width));
        } else {
            const scale = options.scale === undefined ? 1 : Number(options.scale);
            if (!Number.isFinite(scale) || scale <= 0 || scale > 64) {
                throw new Error(`drawImage: scale 必须在 (0, 64] 内（收到 ${options.scale}）`);
            }
            outW = Math.max(1, Math.round(img.width * scale));
            outH = Math.max(1, Math.round(img.height * scale));
        }
        if (outW * outH > 1_000_000) {
            throw new Error(`drawImage: 目标 ${outW}x${outH} = ${(outW * outH / 1e6).toFixed(1)}M 格，超过 1M 上限（脚本还有 ${'~'}5s 时限）。把图缩小些或调低 scale。`);
        }
        const plane = options.plane ?? 'xy';
        let rgba = img.rgba, w = img.width, h = img.height;
        if (outW !== w || outH !== h) {
            rgba = resampleRgba(img.rgba, w, h, outW, outH);
            w = outW; h = outH;
        }
        const restrict = Array.isArray(options.palette) && options.palette.length ? options.palette : null;
        const colorCache = new Map(); // 同色像素共享映射结果（大图的主要性能优化）
        let n = 0;
        for (let j = 0; j < h; j++) {
            for (let i = 0; i < w; i++) {
                const o = (j * w + i) * 4;
                if (rgba[o + 3] < 128) continue;
                const key = (rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2];
                let name = colorCache.get(key);
                if (name === undefined) {
                    name = nearestBlock(rgba[o], rgba[o + 1], rgba[o + 2], restrict);
                    colorCache.set(key, name);
                }
                const [dx, dy, dz] = planeOffset(plane, h, i, j);
                this.set(x + dx, y + dy, z + dz, name);
                n++;
            }
        }
        if (n === 0) {
            throw new Error(`drawImage: ${path} 没有产生方块（整张图是透明的？）`);
        }
        return n;
    }

    /**
     * [mc-build D24] 地形生成——**传统高度图**与 **3D 密度场（网格体地形：悬垂/洞穴/拱门）**
     * 是同一个函数的两个档位：
     *   - `overhang: 0`（默认）→ 高度图快速路径：每列一次 fbm 噪声定地表高 h(x,z)。
     *   - `overhang > 0` → 3D 密度场：每个体素一次噪声，solid ⇔ (h−y) + overhang·(2n−1) > 0。
     *     overhang 就是"地形能鼓出地表多少格"——3 以上开始出悬垂，6 以上能出短拱。
     *
     * 区域半开 [x1,x2)×[z1,z2)（同 fill）；`topY` 是基准地表高度，
     * h(x,z) = topY + (fbm−0.5)·2·amplitude。每列从 `y0 = topY − ⌈amplitude⌉ − depth`
     * 实心填到地表，按离地表距离分层：`layers.top`（topDepth 格）→ `layers.mid`
     * （midDepth 格）→ `layers.deep` 到底。陡坡（与 4 邻域最大高差 ≥ steepThreshold）
     * 的顶层换成 `steepBlock`——假山/山地的默认观感。`water.level` 以下、地表以上的
     * 空气灌 `water.block`。
     *
     * 噪声是坐标哈希（seed + 坐标），同脚本重跑逐格一致。返回放置的格数。
     * 与建筑配合：先 terrain（建议 priority 10），建筑用 `heightAt(x,z)` 找地基，
     * 后写的建筑按优先级覆盖地形。
     */
    terrain(x1, z1, x2, z2, topY, options = {}) {
        const minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
        const minZ = Math.min(z1, z2), maxZ = Math.max(z1, z2);
        const W = maxX - minX, L = maxZ - minZ;
        if (!Number.isFinite(W) || !Number.isFinite(L) || W < 1 || L < 1) {
            throw new Error(`terrain: 区域至少 1×1（收到 ${W}×${L}）`);
        }
        if (W * L > 262144) {
            throw new Error(
                `terrain: 区域 ${W}×${L} = ${W * L} 列，超过 262144（512×512）上限——拆成几块，` +
                '或单独产 .schem 资产再 pasteSchem（大场景请走资产管线，避免顶到脚本时限）',
            );
        }
        const baseTop = Math.round(Number(topY));
        if (!Number.isFinite(baseTop)) throw new Error(`terrain: topY 必须是数字（收到 ${topY}）`);
        const amplitude = options.amplitude === undefined ? 0 : Number(options.amplitude);
        if (!Number.isFinite(amplitude) || amplitude < 0 || amplitude > 64) {
            throw new Error(`terrain: amplitude 必须在 0~64（收到 ${options.amplitude}）`);
        }
        const scale = options.scale === undefined ? 32 : Number(options.scale);
        if (!Number.isFinite(scale) || scale <= 0) throw new Error(`terrain: scale 必须 > 0（收到 ${options.scale}）`);
        const octaves = Math.round(Number(options.octaves ?? 2));
        if (!Number.isInteger(octaves) || octaves < 1 || octaves > 5) {
            throw new Error(`terrain: octaves 必须是 1~5 的整数（收到 ${options.octaves}）`);
        }
        const seed = Math.round(Number(options.seed ?? 0));
        const depth = Math.round(Number(options.depth ?? 8));
        if (!Number.isInteger(depth) || depth < 1 || depth > 256) {
            throw new Error(`terrain: depth 必须是 1~256 的整数（收到 ${options.depth}）`);
        }
        const layers = options.layers ?? {};
        const topBlock = layers.top ?? 'grass_block';
        const midBlock = layers.mid ?? 'dirt';
        const deepBlock = layers.deep ?? 'stone';
        const topDepth = Math.max(1, Math.round(Number(layers.topDepth ?? 1)));
        const midDepth = Math.max(0, Math.round(Number(layers.midDepth ?? 3)));
        const steepThreshold = options.steepThreshold === undefined ? 3 : Number(options.steepThreshold);
        if (!Number.isFinite(steepThreshold)) throw new Error(`terrain: steepThreshold 必须是数字（收到 ${options.steepThreshold}）`);
        const steepBlock = options.steepBlock ?? 'stone';
        const overhang = Number(options.overhang ?? 0);
        if (!Number.isFinite(overhang) || overhang < 0 || overhang > 32) {
            throw new Error(`terrain: overhang 必须在 0~32（收到 ${options.overhang}）`);
        }
        const caves = Number(options.caves ?? 0);
        if (!Number.isFinite(caves) || caves < 0 || caves > 1) {
            throw new Error(`terrain: caves 必须在 0~1（收到 ${options.caves}）`);
        }
        let water = null;
        if (options.water !== undefined && options.water !== null) {
            const level = Math.round(Number(options.water.level));
            if (!Number.isFinite(level)) throw new Error(`terrain: water.level 必须是数字（收到 ${options.water.level}）`);
            water = { level, block: options.water.block ?? 'water' };
        }

        // [D26/M3] 生物群系 / 装饰器 / 洞穴风格 / 合法悬垂
        const BIOME_LAYERS = {
            plains: { top: 'grass_block', mid: 'dirt', deep: 'stone', delta: 0 },
            desert: { top: 'sand', mid: 'sandstone', deep: 'stone', delta: 0 },
            snow: { top: 'snow_block', mid: 'dirt', deep: 'stone', delta: 0 },
            swamp: { top: 'grass_block', mid: 'mud', deep: 'stone', delta: -1 },
        };
        let biomes = null;
        if (options.biomes !== undefined && options.biomes !== null) {
            const arr = Array.isArray(options.biomes) ? options.biomes : [options.biomes];
            if (!arr.length || arr.some((bt) => !BIOME_LAYERS[bt])) {
                throw new Error(`terrain: biomes 只支持 ${Object.keys(BIOME_LAYERS).join(' / ')}（收到 ${JSON.stringify(options.biomes)}）`);
            }
            biomes = arr;
        }
        const biomeScale = Number(options.biomeScale ?? 64);
        if (!Number.isFinite(biomeScale) || biomeScale <= 0) throw new Error(`terrain: biomeScale 必须 > 0（收到 ${options.biomeScale}）`);
        const caveStyle = options.caveStyle ?? 'cheese';
        if (caveStyle !== 'cheese' && caveStyle !== 'spaghetti') {
            throw new Error(`terrain: caveStyle 只支持 'cheese' / 'spaghetti'（收到 ${options.caveStyle}）`);
        }
        const legalOverhang = !!options.legalOverhang;
        // 装饰器：{ kind:'trees'|'grass'|'flowers'|'ores'|'reserve', ... }
        const decorators = Array.isArray(options.decorate) ? options.decorate : [];
        const reserves = [];
        const ores = {};
        const plants = [];
        for (const d of decorators) {
            if (!d || typeof d !== 'object') throw new Error('terrain: decorate 的每一项必须是对象');
            if (d.kind === 'reserve') {
                for (const a of d.areas ?? []) {
                    if (!Array.isArray(a) || a.length !== 4) throw new Error(`terrain: reserve.areas 需要 [[x,z,w,d], ...]（收到 ${JSON.stringify(a)}）`);
                    reserves.push(a.map(Number));
                }
            } else if (d.kind === 'ores') {
                for (const k of ['coal', 'iron', 'gold']) {
                    if (d[k] !== undefined) ores[k] = Number(d[k]);
                }
            } else if (d.kind === 'trees' || d.kind === 'grass' || d.kind === 'flowers') {
                plants.push(d);
            } else {
                throw new Error(`terrain: 不认识的 decorator ${JSON.stringify(d.kind)}（支持 trees / grass / flowers / ores / reserve）`);
            }
        }
        const inReserve = (x, z) => reserves.some(([rx, rz, rw, rd]) => x >= rx && x < rx + rw && z >= rz && z < rz + rd);
        const ORE_BANDS = { coal: [4, 12], iron: [8, 18], gold: [14, 26] };
        const oreNames = { coal: 'coal_ore', iron: 'iron_ore', gold: 'gold_ore' };

        const y0 = baseTop - Math.ceil(amplitude) - depth;
        // 高列表：先整体算出，供分层 / 陡坡判定 / 灌水共用；biomes 时同时定每列群系
        const H = new Int32Array(W * L);
        const BI = biomes ? new Int8Array(W * L) : null;
        for (let z = 0; z < L; z++) {
            for (let x = 0; x < W; x++) {
                const n = fbm2((minX + x) / scale, (minZ + z) / scale, seed, octaves);
                let h = Math.round(baseTop + (n - 0.5) * 2 * amplitude);
                let bi = 0;
                if (biomes) {
                    const bn = fbm2((minX + x) / biomeScale, (minZ + z) / biomeScale, seed + 991, 1);
                    bi = Math.min(biomes.length - 1, Math.floor(bn * biomes.length));
                    h += BIOME_LAYERS[biomes[bi]].delta;
                }
                H[z * W + x] = h;
                if (BI) BI[z * W + x] = bi;
            }
        }
        const hAt = (x, z) => H[Math.max(0, Math.min(L - 1, z)) * W + Math.max(0, Math.min(W - 1, x))];
        let placed = 0;
        for (let z = 0; z < L; z++) {
            for (let x = 0; x < W; x++) {
                const wx = minX + x, wz = minZ + z;
                const h = H[z * W + x];
                const biome = BI ? biomes[BI[z * W + x]] : null;
                const layerSet = biome ? BIOME_LAYERS[biome] : null;
                const colTop = layerSet ? layerSet.top : topBlock;
                const colMid = layerSet ? layerSet.mid : midBlock;
                const colDeep = layerSet ? layerSet.deep : deepBlock;
                const slope = Math.max(
                    Math.abs(h - hAt(x - 1, z)), Math.abs(h - hAt(x + 1, z)),
                    Math.abs(h - hAt(x, z - 1)), Math.abs(h - hAt(x, z + 1)),
                );
                const top = slope >= steepThreshold ? steepBlock : colTop;
                const yTop = overhang > 0 ? h + Math.ceil(overhang) : h;
                for (let y = y0; y <= yTop; y++) {
                    let solid;
                    if (overhang > 0) {
                        const n3 = valueNoise3(wx / scale, (y / scale) * 2, wz / scale, seed + 777);
                        solid = (h - y) + (n3 - 0.5) * 2 * overhang > 0;
                    } else {
                        solid = y <= h;
                    }
                    if (!solid) continue;
                    if (caves > 0 && y < h - 1) {
                        let carved;
                        if (caveStyle === 'spaghetti') {
                            // 脊状隧道：两条正交的"薄片"噪声相交 → 细长连通隧道
                            const n1 = valueNoise3(wx / 11, y / 7, wz / 11, seed + 4242);
                            const n2 = valueNoise3(wx / 13, y / 6, wz / 13, seed + 8484);
                            carved = Math.abs(n1 - 0.5) < 0.035 * caves * 2 && Math.abs(n2 - 0.5) < 0.05 * caves * 2;
                        } else {
                            const cn = valueNoise3(wx / 9.5, y / 6.5, wz / 9.5, seed + 4242);
                            carved = cn > 1 - caves * 0.45;
                        }
                        if (carved) continue;
                    }
                    const dft = h - y;
                    let block = dft < topDepth ? top : dft < topDepth + midDepth ? colMid : colDeep;
                    if (dft >= topDepth + midDepth && Object.keys(ores).length) {
                        const r = hash3i(wx, y, wz, seed + 555);
                        let acc = 0;
                        for (const k of ['coal', 'iron', 'gold']) {
                            if (!ores[k]) continue;
                            const [lo, hi] = ORE_BANDS[k];
                            if (dft < lo || dft > hi) continue;
                            acc += ores[k];
                            if (r < acc) { block = oreNames[k]; break; }
                        }
                    }
                    this.set(wx, y, wz, block);
                    placed++;
                    if (legalOverhang && y > h) {
                        (this._legalOverhangs ?? (this._legalOverhangs = new Set())).add(`${wx},${y},${wz}`);
                    }
                }
                if (water && h < water.level) {
                    for (let y = h + 1; y <= water.level; y++) {
                        if (this.get(wx, y, wz) !== null) continue;
                        this.set(wx, y, wz, water.block);
                        placed++;
                    }
                }
            }
        }
        // ---- 装饰器（树/草/花）：只在地表、水面上、且不在 reserve 区 ----
        for (const d of plants) {
            const density = Number(d.density ?? (d.kind === 'trees' ? 0.02 : 0.15));
            if (!Number.isFinite(density) || density < 0 || density > 1) {
                throw new Error(`terrain: decorator ${d.kind} 的 density 必须在 0~1（收到 ${d.density}）`);
            }
            for (let z = 0; z < L; z++) {
                for (let x = 0; x < W; x++) {
                    const wx = minX + x, wz = minZ + z;
                    if (inReserve(wx, wz)) continue;
                    const h = H[z * W + x];
                    if (water && h < water.level) continue;             // 水下不长
                    if (this.get(wx, h, wz) === null) continue;         // 地表必须有方块
                    if (this.get(wx, h + 1, wz) !== null) continue;     // 上面要空
                    const r = this.randomAt(wx, 1, wz, seed + 31 + d.kind.length);
                    if (r >= density) continue;
                    if (d.kind === 'grass') {
                        this.set(wx, h + 1, wz, d.block ?? 'short_grass');
                        placed++;
                    } else if (d.kind === 'flowers') {
                        const arr = d.blocks ?? ['poppy', 'dandelion'];
                        this.set(wx, h + 1, wz, arr[Math.floor(r * 997) % arr.length]);
                        placed++;
                    } else {
                        // 树：树干 height 格 + 顶部两层叶球
                        const trunk = d.trunk ?? 'oak_log';
                        const leaves = d.leaves ?? 'oak_leaves';
                        const th = Math.max(2, Math.round(Number(d.height ?? 4)));
                        for (let i = 1; i <= th; i++) {
                            this.set(wx, h + i, wz, trunk);
                            placed++;
                        }
                        for (let dy = -1; dy <= 1; dy++) {
                            const rad = dy === 1 ? 1 : 2;
                            for (let dz = -rad; dz <= rad; dz++) {
                                for (let dx = -rad; dx <= rad; dx++) {
                                    if (dx === 0 && dz === 0 && dy <= 0) continue;
                                    if (Math.abs(dx) + Math.abs(dz) === rad + rad && dy === 1) continue;
                                    if (this.get(wx + dx, h + th + dy, wz + dz) === null) {
                                        this.set(wx + dx, h + th + dy, wz + dz, leaves);
                                        placed++;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        return placed;
    }

    /**
     * [mc-build D26/M3] 整平一片区域：低洼处填 `block`、高处削平，目标高度缺省取区域内最高点。
     * 这是"地形上盖房"的刚需——别再让用户自己取 max。
     * 参数同 fill 的半开约定：区域 [x, x+w) × [z, z+d)。
     * @returns {{ targetY:number, filled:number, cleared:number }}
     */
    flattenArea(x, z, w, d, targetY, block) {
        const x0 = Math.round(Number(x));
        const z0 = Math.round(Number(z));
        const W2 = Math.round(Number(w));
        const D2 = Math.round(Number(d));
        if (![x0, z0, W2, D2].every(Number.isFinite) || W2 < 1 || D2 < 1) {
            throw new Error(`flattenArea: 需要 (x, z, w, d) 四个数字且 w/d ≥ 1（收到 ${x}, ${z}, ${w}, ${d}）`);
        }
        const fillBlock = block ?? 'stone_bricks';
        let target;
        if (targetY === undefined || targetY === null) {
            let max = -Infinity;
            for (let zz = z0; zz < z0 + D2; zz++) {
                for (let xx = x0; xx < x0 + W2; xx++) max = Math.max(max, this.heightAt(xx, zz));
            }
            target = max;
        } else {
            target = Math.round(Number(targetY));
            if (!Number.isFinite(target)) throw new Error(`flattenArea: targetY 必须是数字（收到 ${targetY}）`);
        }
        let filled = 0;
        let cleared = 0;
        for (let zz = z0; zz < z0 + D2; zz++) {
            for (let xx = x0; xx < x0 + W2; xx++) {
                const h = this.heightAt(xx, zz);
                for (let y = h + 1; y <= target; y++) { this.set(xx, y, zz, fillBlock); filled++; }
                for (let y = target + 1; y <= h; y++) { this.set(xx, y, zz, 'air'); cleared++; }
            }
        }
        return { targetY: target, filled, cleared };
    }

    /** [mc-build D26/M4] 标记一格"合法悬垂"（地形 overhang / 挑檐）——自检不会把它当异常。 */
    markLegalOverhang(x, y, z) {
        const key = `${Math.round(Number(x))},${Math.round(Number(y))},${Math.round(Number(z))}`;
        (this._legalOverhangs ?? (this._legalOverhangs = new Set())).add(key);
        return this._legalOverhangs.size;
    }

    /**
     * [mc-build D28] 放置一块**带文字的告示牌**（方块实体随 .schem 往返，D28）。
     * `lines`：1~4 行字符串（不足 4 行补空）；`options`：{ block='oak_sign', waxed=false }。
     * 站着放是 oak_sign；墙上的牌子传 block:'oak_wall_sign?facing=north' 并自己在墙上开洞。
     * 返回 1；被更高优先级挡住会**硬报错**（落空必须出声）。
     */
    setSign(x, y, z, lines, options = {}) {
        const arr = Array.isArray(lines) ? lines : [lines];
        if (!arr.length || arr.length > 4) {
            throw new Error(`setSign: lines 需要 1~4 行（收到 ${arr.length}）`);
        }
        for (const l of arr) if (typeof l !== 'string') throw new Error('setSign: 每一行必须是字符串');
        const x0 = Math.round(Number(x)), y0 = Math.round(Number(y)), z0 = Math.round(Number(z));
        if (![x0, y0, z0].every(Number.isFinite)) throw new Error('setSign: 坐标必须是数字');
        const block = options.block ?? 'oak_sign';
        const before = this.voxels.length;
        this.set(x0, y0, z0, block);
        if (this.voxels.length === before) {
            throw new Error(`setSign: (${x0},${y0},${z0}) 被更高优先级方块占着，牌子没放进去`);
        }
        const front = arr.slice(0, 4);
        while (front.length < 4) front.push('');
        (this.blockEntities ?? (this.blockEntities = [])).push({
            x: x0, y: y0, z: z0, id: 'minecraft:sign', front_text: front, waxed: !!options.waxed,
        });
        return 1;
    }

    /**
     * [mc-build D28] 给 (x, y, z) 的方块挂**任意方块实体 NBT**（完整保留，写进 .schem 的
     * BlockEntities 并原样读回）。`nbt` 用普通 JS 值：string/int/double/boolean/数组/对象，
     * 要精确控制 NBT 类型用转义：{__byte:1} / {__short:2} / {__long:3} / {__float:1.5} /
     * {__double:2.5} / {__byteArray:[..]} / {__intArray:[..]}。
     *
     *   builder.set(4, 1, 4, 'chest');
     *   builder.setNbt(4, 1, 4, { CustomName: '{"text":"仓库"}', Lock: 'mc-build' });
     *
     * 该格必须已有非空气方块（否则硬报错）。
     */
    setNbt(x, y, z, nbt) {
        const x0 = Math.round(Number(x)), y0 = Math.round(Number(y)), z0 = Math.round(Number(z));
        if (![x0, y0, z0].every(Number.isFinite)) throw new Error('setNbt: 坐标必须是数字');
        if (!nbt || typeof nbt !== 'object' || Array.isArray(nbt)) {
            throw new Error('setNbt: nbt 必须是一个对象（例如 { Lock: "secret" }）');
        }
        const at = this.get(x0, y0, z0);
        if (at === null || /^air$/i.test(at)) {
            throw new Error(`setNbt: (${x0},${y0},${z0}) 还没有方块——先 set 再挂 NBT`);
        }
        const base = String(at).split('?')[0];
        const id = base.includes(':') ? base : `minecraft:${base}`;
        (this.blockEntities ?? (this.blockEntities = [])).push({ x: x0, y: y0, z: z0, id, nbt, plain: true });
        return this.blockEntities.length;
    }

    /**
     * [mc-build D27/M5] **实验性**：导入简单 OBJ（仅 v + f）并体素化。
     *
     *   importMesh(path, x, y, z, { scale=1, mode='surface', block='stone' })
     *
     * - `surface`：三角面采样成方块表面（假山/雕塑；薄壁，内部空）。
     * - `solid`：射线奇偶判定 inside/outside，填充实体（导入 Blender 做的构件）。
     *   体素体积上限 200 万格，超出硬报错（射线法成本 ∝ 体积×面数）。
     * - 三角面上限 10 万，超出硬报错。**不保证拓扑正确**：自交/开放网格的
     *   inside 判定会出错——实验性入口，不要用于生产资产。
     */
    importMesh(path, x, y, z, options = {}) {
        if (typeof this._meshLoader !== 'function') {
            throw new Error('[VoxelBuilder] importMesh 需要宿主注入 _meshLoader（runJsScript 会自动注入）。');
        }
        if (typeof path !== 'string' || !path.trim()) {
            throw new Error("importMesh: 第一个参数是 .obj 路径（相对项目根），例如 importMesh('./model.obj', 0, 0, 0)");
        }
        const mode = options.mode ?? 'surface';
        if (mode !== 'surface' && mode !== 'solid') {
            throw new Error(`importMesh: mode 只支持 'surface' / 'solid'（收到 ${options.mode}）`);
        }
        const scale = Number(options.scale ?? 1);
        if (!Number.isFinite(scale) || scale <= 0 || scale > 32) {
            throw new Error(`importMesh: scale 必须在 (0, 32]（收到 ${options.scale}）`);
        }
        const block = options.block ?? 'stone';
        const mesh = this._meshLoader(path);
        if (!mesh || !Array.isArray(mesh.vertices) || !Array.isArray(mesh.triangles)) {
            throw new Error('[VoxelBuilder] importMesh：装载器返回的不是 { vertices, triangles }');
        }
        if (mesh.triangles.length > 100000) {
            throw new Error(`importMesh: ${mesh.triangles.length} 个三角面超过 10 万上限（实验性入口不做大网格）`);
        }
        const [ox, oy, oz] = [Number(x), Number(y), Number(z)];
        const tv = mesh.vertices.map(([vx, vy, vz]) => [vx * scale + ox, vy * scale + oy, vz * scale + oz]);
        let placed = 0;
        const put = (px, py, pz, b = block) => {
            this.set(Math.floor(px), Math.floor(py), Math.floor(pz), b);
            placed++;
        };
        // ---- surface：三角形重心网格采样（步长 ≤ 0.5 格，保证不漏面）----
        for (const [ai, bi, ci] of mesh.triangles) {
            const A = tv[ai], B = tv[bi], C = tv[ci];
            const e = (P, Q) => Math.hypot(P[0] - Q[0], P[1] - Q[1], P[2] - Q[2]);
            const n = Math.max(1, Math.ceil(Math.max(e(A, B), e(B, C), e(C, A)) * 2));
            for (let i = 0; i <= n; i++) {
                for (let j = 0; j <= n - i; j++) {
                    const u = i / n, v = j / n;
                    put(A[0] + u * (B[0] - A[0]) + v * (C[0] - A[0]),
                        A[1] + u * (B[1] - A[1]) + v * (C[1] - A[1]),
                        A[2] + u * (B[2] - A[2]) + v * (C[2] - A[2]));
                }
            }
        }
        if (mode !== 'solid') return placed;
        // ---- solid：对每列 (y,z) 沿 +x 射线求交，奇偶填充 ----
        let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (const [vx, vy, vz] of tv) {
            if (vx < minX) minX = vx; if (vx > maxX) maxX = vx;
            if (vy < minY) minY = vy; if (vy > maxY) maxY = vy;
            if (vz < minZ) minZ = vz; if (vz > maxZ) maxZ = vz;
        }
        const volume = (Math.floor(maxX) - Math.floor(minX) + 1) * (Math.floor(maxY) - Math.floor(minY) + 1) * (Math.floor(maxZ) - Math.floor(minZ) + 1);
        if (volume > 2000000) {
            throw new Error(`importMesh: solid 模式的体素体积 ${volume} 超过 200 万上限（射线法成本 ∝ 体积×面数）——缩小 scale 或改用 surface`);
        }
        const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
        const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
        const rayTri = (oy2, oz2) => {
            const O = [Math.floor(minX) - 1, oy2 + 0.5, oz2 + 0.5];
            const D = [1, 0, 0];
            const hits = [];
            for (const [ai, bi, ci] of mesh.triangles) {
                const A = tv[ai], B = tv[bi], C = tv[ci];
                const e1 = [B[0] - A[0], B[1] - A[1], B[2] - A[2]];
                const e2 = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
                const h = cross(D, e2);
                const a = dot(e1, h);
                if (Math.abs(a) < 1e-9) continue;
                const f = 1 / a;
                const s = [O[0] - A[0], O[1] - A[1], O[2] - A[2]];
                const u = f * dot(s, h);
                if (u < 0 || u > 1) continue;
                const q = cross(s, e1);
                const v = f * dot(D, q);
                if (v < 0 || u + v > 1) continue;
                const t = f * dot(e2, q);
                if (t > 1e-6) hits.push(t);
            }
            hits.sort((a, b) => a - b);
            for (let i = 0; i + 1 < hits.length; i += 2) {
                const x0 = Math.ceil(O[0] + hits[i] - 0.5);
                const x1 = Math.floor(O[0] + hits[i + 1] - 0.5);
                for (let xx = x0; xx <= x1; xx++) put(xx, oy2, oz2);
            }
        };
        for (let yy = Math.floor(minY); yy <= Math.floor(maxY); yy++) {
            for (let zz = Math.floor(minZ); zz <= Math.floor(maxZ); zz++) rayTri(yy, zz);
        }
        return placed;
    }

    /**
     * Set priority for subsequent blocks (until changed)
     * @param {number} priority - Higher number = higher priority (won't be overwritten)
     * Common values: 0 = default, 50 = decorations, 100 = structure/frame
     */
    setPriority(priority) {
        this.currentPriority = priority;
    }

    /**
     * Start a new group - all subsequent blocks will have this groupId
     * @param {string} name - Group name
     * @param {Object} options - { priority: number } - set priority for entire group
     */
    beginGroup(name = null, options = {}) {
        this.groupCounter++;
        this.currentGroupId = name || `group_${this.groupCounter}`;

        // Allow setting priority for entire group
        if (options.priority !== undefined) {
            this.currentPriority = options.priority;
        }

        return this.currentGroupId;
    }

    /**
     * End the current group
     */
    endGroup() {
        const gid = this.currentGroupId;
        this.currentGroupId = null;
        this.currentPriority = 0; // Reset priority to default
        return gid;
    }

    /**
     * Place a block at position
     * @param {number} x, y, z - Position
     * @param {string} typeStr - Block type
     * @param {Object} options - { priority: number } - override current priority for this block
     */
    set(x, y, z, typeStr, options = {}) {
        // Validation: Check for floating point coordinates
        if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z)) {
            this._warn(`[VoxelBuilder] Warning: Floating point coordinates detected at (${x}, ${y}, ${z}). Auto-flooring.`);
        }

        const fx = Math.floor(x);
        const fy = Math.floor(y);
        const fz = Math.floor(z);

        // [mc-build D5] type 不合法时把坐标一起报出来（同类实现在这里静默兜底 stone）
        let parsed;
        try {
            parsed = this.parseType(typeStr);
        } catch (err) {
            throw new Error(`[VoxelBuilder] set(${fx}, ${fy}, ${fz}) 的 type 不合法：${err.message}`);
        }
        const { type, mode, properties } = parsed;
        const key = `${fx},${fy},${fz}`;

        // Determine priority: explicit > group > default
        const priority = options.priority !== undefined ? options.priority : this.currentPriority;

        // Check if position already has a block with higher priority
        const existing = this.positionMap.get(key);
        if (existing && existing.priority > priority) {
            // Exception: AIR blocks should always be replaceable by non-AIR blocks
            // This allows interior furniture (low priority) to be placed in hollowed-out spaces
            const existingIsAir = existing.type.toLowerCase() === 'air';
            const newIsAir = type.toLowerCase() === 'air';
            
            if (!existingIsAir || newIsAir) {
                // Existing block has higher priority and is not AIR (or new block is also AIR), don't overwrite
                return;
            }
            // If existing is AIR and new is not AIR, allow the replacement
        }

        // Update position map with priority info
        // [mc-build D6] 连 mode/properties 一起存，get() 才能读回完整状态
        // [mc-build D25] 另存 groupId：分组报告 / --highlight-group 靠它回溯
        this.positionMap.set(key, { type, mode, properties, priority, groupId: this.currentGroupId });

        this.voxels.push({
            position: [fx, fy, fz],
            type,
            mode,
            properties,
            priority,
            groupId: this.currentGroupId // Attach group if active
        });
    }

    /**
     * Place a door at position with automatic clearance.
     * Doors have priority 100 (highest) and automatically clear any blocks
     * in front of and behind them to ensure they're never blocked.
     * @param {number} x, y, z - Position of the LOWER door block
     * @param {string} doorType - Door block type with facing, e.g. 'oak_door?facing=south'
     */
    setDoor(x, y, z, doorType) {
        const DOOR_PRIORITY = 100;

        // Parse facing direction from door type
        let facing = 'south'; // default
        const facingMatch = doorType.match(/facing=(\w+)/);
        if (facingMatch) {
            facing = facingMatch[1];
        }

        // Calculate direction vectors based on facing
        // 'facing' is the direction the door faces when closed (where the player stands to open it)
        let dx = 0, dz = 0;
        switch (facing) {
            case 'north': dz = -1; break;
            case 'south': dz = 1; break;
            case 'east': dx = 1; break;
            case 'west': dx = -1; break;
        }

        // Clear blocks in front of the door (where player enters from)
        // The "front" is the direction the door faces
        this.set(x + dx, y, z + dz, 'air', { priority: DOOR_PRIORITY });
        this.set(x + dx, y + 1, z + dz, 'air', { priority: DOOR_PRIORITY });

        // Clear blocks behind the door (inside)
        this.set(x - dx, y, z - dz, 'air', { priority: DOOR_PRIORITY });
        this.set(x - dx, y + 1, z - dz, 'air', { priority: DOOR_PRIORITY });

        // Place the door (lower and upper halves)
        // Note: Minecraft handles the upper half automatically, but we explicitly set both for clarity
        // [mc-build D11] 同类实现写 `doorType + ',half=lower'`：doorType 里没有 '?' 时
        // （例如 `builder.setDoor(0,0,0,'oak_door')`）会拼成 `oak_door,half=lower`，
        // parseType 把整串当方块名 → 非法方块名静默流进产物。这里按 '?' 正确拼接。
        const withHalf = (half) => (doorType.includes('?') ? `${doorType},half=${half}` : `${doorType}?half=${half}`);
        this.set(x, y, z, withHalf('lower'), { priority: DOOR_PRIORITY });
        this.set(x, y + 1, z, withHalf('upper'), { priority: DOOR_PRIORITY });
    }

    /**
     * 实心长方体。**半开区间**：每轴尺寸 = max(终点-起点, 1)，即 [x1,x2) × [y1,y2) × [z1,z2)，
     * 终点**不包含**——`fill(0,0,0,5,3,5)` = 5×3×5 = 75 格，和 JS 的 slice/Range 惯例一致。
     * **退化规则**：某轴起点===终点时该轴视为**单层**（`fill(0,0,0,6,0,6)` = 6×1×6 的地板），
     * 不会变成空集——画平面时终点写 y+1 或直接 y 都行。
     * （[mc-build D18] 原为闭区间（含两端），2026-10-24 用户拍板改为半开：
     *  闭区间是"以为 fill 是尺寸"这一最高频误用的根源。）
     */
    fill(x1, y1, z1, x2, y2, z2, type) {
        const [loX, hiX] = halfOpenRange(x1, x2);
        const [loY, hiY] = halfOpenRange(y1, y2);
        const [loZ, hiZ] = halfOpenRange(z1, z2);

        for (let x = loX; x < hiX; x++) {
            for (let y = loY; y < hiY; y++) {
                for (let z = loZ; z < hiZ; z++) {
                    this.set(x, y, z, type);
                }
            }
        }
    }

    /**
     * Create only 4 vertical walls (no floor or ceiling)
     * This is the preferred function for building room walls that don't block interior space.
     * **半开区间**（同 fill，D18）：walls(0,0,0,4,3,4) 是 4×3×4 房间的四面壳（y 轴 y2 不含）。
     */
    walls(x1, y1, z1, x2, y2, z2, type) {
        const [loX, hiX] = halfOpenRange(x1, x2);
        const [loY, hiY] = halfOpenRange(y1, y2);
        const [loZ, hiZ] = halfOpenRange(z1, z2);
        const lastX = hiX - 1;
        const lastZ = hiZ - 1;

        // 4 Walls only (no top/bottom)。每面墙 = 该长方体的一个侧面，
        // 用 fill 的半开区间表达（面所在轴写成单层区间）。
        this.fill(loX, loY, loZ, hiX, hiY, loZ + 1, type); // Front (z = loZ)
        this.fill(loX, loY, lastZ, hiX, hiY, hiZ, type);   // Back  (z = lastZ)
        this.fill(loX, loY, loZ, loX + 1, hiY, hiZ, type); // Left  (x = loX)
        this.fill(lastX, loY, loZ, hiX, hiY, hiZ, type);   // Right (x = lastX)
    }

    /**
     * 两点连线（3D，任意斜率）。
     *
     * [mc-build] 内部就是整数 DDA：步数 n = max(|dx|,|dy|,|dz|)，每步逐轴 round。
     * 旧实现（同类实现遗产）直接插值 `x1 + (x2-x1)*i/n`，斜率非整数时会产出小数坐标，
     * 被 set() auto-floor 后落点还不可控。现在任何斜率都落整数格、重跑逐格一致，
     * 也不再刷 Floating point coordinates 警告——文档里"自己写 DDA"的教学已删除。
     */
    line(x1, y1, z1, x2, y2, z2, type) {
        const n = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1), Math.abs(z2 - z1));
        if (n === 0) {
            this.set(x1, y1, z1, type);
            return;
        }
        for (let i = 0; i <= n; i++) {
            this.set(
                Math.round(x1 + ((x2 - x1) * i) / n),
                Math.round(y1 + ((y2 - y1) * i) / n),
                Math.round(z1 + ((z2 - z1) * i) / n),
                type,
            );
        }
    }

    /**
     * Draw a Polygon/Circular Roof (Cone, Dome, Pagoda)
     * Smart stair/solid block placement: edges use stairs, interior uses solid blocks
     * @param {number} x, y, z - Center bottom position
     * @param {number} radius - Base radius
     * @param {number} height - Roof height
     * @param {number} sides - Number of sides (e.g., 4=Pyramid, 8=Octagon, 20=Cone)
     * @param {string} style - 'cone' (straight), 'dome' (spherical), 'curve' (bell/asian), 'steep' (gothic)
     * @param {string} type - Material (can be stairs like 'oak_stairs' or solid like 'stone_bricks')
     */
    drawPolyRoof(x, y, z, radius, height, sides, style = 'cone', type) {
        // ========== SMART MATERIAL DETECTION ==========
        // [mc-build D13/D14] 同类实现在这里内联了一张表 + 三处"拼名字"的兜底，
        // 会拼出 `dark_fence` / `mangroves` 这种不存在的方块。改用共用解析器。
        const resolved = resolveStairMaterials(type);
        if (!resolved.stairType) {
            throw new Error(
                `[VoxelBuilder] drawPolyRoof 的 block 需要是 *_stairs（或能反查出楼梯的实心材料）：` +
                    `收到 '${bareBlockName(type)}'。实心方块加 ?facing= 会产出非法方块状态。`,
            );
        }
        const stairType = resolved.stairType;
        const solidType = resolved.solidType;

        // ========== RADIUS CALCULATION HELPER ==========
        const getRadiusFactor = (t) => {
            switch (style) {
                case 'cone': return 1 - t;
                case 'dome': return Math.sqrt(Math.max(0, 1 - t * t));
                case 'curve':
                case 'asian': return Math.pow(1 - t, 1.5);
                case 'steep': return 1 - Math.pow(t, 0.7);
                default: return 1 - t;
            }
        };

        // ========== BUILD ROOF LAYER BY LAYER ==========
        // We need to track all positions first, then decide stair vs solid
        const roofBlocks = new Map(); // "x,y,z" -> { isEdge, angle }

        // Sample more points for accuracy
        const layerCount = Math.max(height, 2);

        for (let layer = 0; layer <= layerCount; layer++) {
            const t = layer / layerCount;
            const currentY = Math.floor(y + t * height);
            const rFactor = getRadiusFactor(t);
            const currentR = radius * rFactor;

            if (currentR < 0.3) continue;

            // For this layer, mark all blocks in the polygon ring
            const range = Math.ceil(currentR) + 1;

            for (let dx = -range; dx <= range; dx++) {
                for (let dz = -range; dz <= range; dz++) {
                    const dist = Math.sqrt(dx * dx + dz * dz);

                    // Check if point is on the polygon edge (within the ring)
                    // For hollow polygon: outerR - thickness < dist <= outerR
                    const thickness = Math.max(1, Math.ceil(currentR * 0.25));
                    const innerR = Math.max(0, currentR - thickness);

                    if (dist <= currentR + 0.5 && dist > innerR - 0.5) {
                        const px = x + dx;
                        const pz = z + dz;
                        const key = `${px},${currentY},${pz}`;

                        // Calculate angle from center for stair facing
                        const angle = Math.atan2(dz, dx);

                        // Determine if this is an outer edge (for stair) or inner (for solid)
                        const isOuterEdge = dist > currentR - 1;

                        roofBlocks.set(key, {
                            x: px, y: currentY, z: pz,
                            isEdge: isOuterEdge,
                            angle: angle,
                            radius: currentR
                        });
                    }
                }
            }
        }

        // ========== FIRST PASS: Collect all block positions ==========
        const placedBlocks = new Map(); // "x,y,z" -> { type, isStair, stairFacing }

        roofBlocks.forEach((info, key) => {
            const { x: px, y: py, z: pz, isEdge, angle } = info;

            if (isEdge && stairType !== solidType) {
                // Edge block: calculate stair facing
                let facing;
                if (angle >= -Math.PI / 4 && angle < Math.PI / 4) {
                    facing = 'west';
                } else if (angle >= Math.PI / 4 && angle < 3 * Math.PI / 4) {
                    facing = 'north';
                } else if (angle >= 3 * Math.PI / 4 || angle < -3 * Math.PI / 4) {
                    facing = 'east';
                } else {
                    facing = 'south';
                }
                placedBlocks.set(key, { x: px, y: py, z: pz, type: 'stair', facing, stairType, solidType });
            } else {
                placedBlocks.set(key, { x: px, y: py, z: pz, type: 'solid', solidType });
            }
        });

        // ========== SECOND PASS: Convert surrounded stairs to solid ==========
        // Rule: If a stair has 3+ neighbors on the same Y level (N/S/E/W), convert to solid
        placedBlocks.forEach((block, key) => {
            if (block.type !== 'stair') return;

            const { x: px, y: py, z: pz } = block;

            // Check 4 horizontal neighbors
            const neighbors = [
                `${px + 1},${py},${pz}`, // East
                `${px - 1},${py},${pz}`, // West
                `${px},${py},${pz + 1}`, // South
                `${px},${py},${pz - 1}`, // North
            ];

            let solidNeighborCount = 0;
            neighbors.forEach(nKey => {
                if (placedBlocks.has(nKey)) {
                    solidNeighborCount++;
                }
            });

            // If 3 or 4 sides are surrounded, convert this stair to solid
            if (solidNeighborCount >= 3) {
                block.type = 'solid';
            }
        });

        // ========== THIRD PASS: Only topmost block at each X,Z can be stair ==========
        // Find the highest Y for each X,Z position, convert lower ones to solid
        const xzMaxY = new Map(); // "x,z" -> maxY

        // First, find max Y for each X,Z
        placedBlocks.forEach((block, key) => {
            const xzKey = `${block.x},${block.z}`;
            const existing = xzMaxY.get(xzKey);
            if (!existing || block.y > existing) {
                xzMaxY.set(xzKey, block.y);
            }
        });

        // Then, convert non-topmost stairs to solid
        placedBlocks.forEach((block, key) => {
            if (block.type !== 'stair') return;

            const xzKey = `${block.x},${block.z}`;
            const maxY = xzMaxY.get(xzKey);

            // If this block is not at the top Y for this X,Z, convert to solid
            if (block.y < maxY) {
                block.type = 'solid';
            }
        });

        // ========== FOURTH PASS: Actually place the blocks ==========
        placedBlocks.forEach((block, key) => {
            const { x: px, y: py, z: pz } = block;

            if (block.type === 'stair') {
                this.set(px, py, pz, `${block.stairType}?facing=${block.facing}`);
            } else {
                this.set(px, py, pz, block.solidType || solidType);
            }
        });

        // ========== FINIAL FOR CURVE/STEEP STYLES ==========
        if (style === 'curve' || style === 'steep' || style === 'asian') {
            const peakY = y + height;
            // [mc-build D13] 同类实现：`solidType.split('_')[0] + '_fence'`
            //   → dark_oak_planks 得到 `dark_fence`、stone_bricks 得到 `stone_fence`（都不存在）。
            // 修法：从楼梯基名取（dark_oak_stairs → dark_oak_fence），该材料没有栏杆就退回实心块。
            const finialType = finialMaterialFor(stairType, solidType);
            this._note(`[VoxelBuilder] 尖顶材料 ${stairType} -> ${finialType}`);
            this.set(x, peakY, z, finialType);
        }
    }

    /**
     * Draw a Roof using coordinates (bounding box).
     * This is the ONLY public method for drawing roofs to prevent errors.
     */
    drawRoofBounds(x1, y, z1, x2, z2, height, style, type, options = {}) {
        // [mc-build D12] 先把 style 校验掉：同类实现 6 个 style 只参与"参数写反"检测，
        // 几何完全相同；除 straight 外一律明确报未实现，不再假装生效。
        assertRoofStyle(style, type);

        const minX = Math.min(x1, x2);
        const minZ = Math.min(z1, z2);
        const maxX = Math.max(x1, x2);
        const maxZ = Math.max(z1, z2);

        // [mc-build D18] 半开区间：bounds [minX,maxX) × [minZ,maxZ)，width/depth 不再 +1
        const width = maxX - minX;
        const depth = maxZ - minZ;

        // Resolve ROOF_ semantic types to actual stair blocks
        let resolvedType = type;
        if (type && type.startsWith('ROOF_')) {
            const roofMappings = {
                'ROOF_WOOD': 'spruce_stairs',
                'ROOF_DARK': 'dark_oak_stairs',
                'ROOF_DARK_OAK': 'dark_oak_stairs',
                'ROOF_BAMBOO': 'bamboo_stairs',
                'ROOF_STONE': 'stone_brick_stairs',
                'ROOF_DEEPSLATE': 'deepslate_tile_stairs',
                'ROOF_BLACKSTONE': 'polished_blackstone_brick_stairs',
                'ROOF_RED': 'red_nether_brick_stairs',
                'ROOF_BLUE': 'dark_prismarine_stairs',
                'ROOF_GREEN': 'mossy_stone_brick_stairs',
                'ROOF_PURPLE': 'purpur_stairs',
                'ROOF_GOLD': 'sandstone_stairs',
                'ROOF_COPPER': 'cut_copper_stairs',
            };
            resolvedType = roofMappings[type] || 'dark_oak_stairs'; // Default fallback
            this._note(`[VoxelBuilder] Resolved roof type ${type} -> ${resolvedType}`);
        }

        this._drawRoofImpl(minX, y, minZ, width, depth, height, style, resolvedType, options);
    }

    /**
     * Internal implementation for drawing roofs.
     * Creates proper 45-degree A-frame roofs with stairs on all visible surfaces.
     * @private
     */
    _drawRoofImpl(x, y, z, width, depth, height, style, type, options = {}) {
        // Validation: Parameter Order Check + [mc-build D12] style 未实现检测
        assertRoofStyle(style, type);

        // ========== SMART MATERIAL DETECTION ==========
        // [mc-build D14] 同类实现这里另有一张表 + `.replace('_stairs','s').replace('ss','s')`
        // （mossy_stone_brick_stairs → `mosy_stone_bricks`）。改用共用解析器。
        const resolved = resolveStairMaterials(type);
        if (!resolved.stairType) {
            throw new Error(
                `[VoxelBuilder] drawRoofBounds 的 block 需要是 *_stairs（或能反查出楼梯的实心材料）：` +
                    `收到 '${bareBlockName(type)}'。实心方块加 ?facing= 会产出非法方块状态。`,
            );
        }
        const stairType = resolved.stairType;
        const solidType = resolved.solidType;

        // [mc-build D15] 记下本次屋顶开始前 voxels 的长度：屋脊要从"这次真正画出来的
        // 方块"里找最高点，而不是靠公式猜（同类实现公式会算高 1~2 格 → 悬空屋脊）。
        const roofStart = this.voxels.length;

        // ========== CALCULATE ROOF DIMENSIONS ==========
        const halfWidth = Math.floor(width / 2);
        const isOddWidth = width % 2 === 1;

        // Calculate slope ratio: how many Y levels to rise per horizontal step
        // Default 45 degrees (1:1) if height matches halfWidth, otherwise use custom slope
        const slopeRatio = height / halfWidth; // e.g., 1.0 = 45°, 2.0 = steeper, 0.5 = shallower

        // Save current priority for roof (use high priority to ensure roof is on top)
        const roofPriority = this.currentPriority || 60;

        // ========== BUILD ROOF LAYER BY LAYER ==========
        // 填充逻辑：
        // - 楼梯：放在计算出的 Y 位置（屋顶表面）
        // - 实心方块：原本的位置下移一格
        
        if (slopeRatio >= 1) {
            // STEEP or 45-degree roof: iterate by X layer
            // 修复：当宽度为偶数时，最后一层（layer == halfWidth）不需要向上移动
            const maxLayer = isOddWidth ? halfWidth : halfWidth - 1;
            
            for (let layer = 0; layer <= maxLayer; layer++) {
                const currentY = y + Math.floor(layer * slopeRatio);
                const prevY = layer > 0 ? y + Math.floor((layer - 1) * slopeRatio) : y - 1;

                const xLeft = x + layer;
                const xRight = x + width - 1 - layer;

                if (xLeft > xRight) continue;

                for (let zPos = z; zPos < z + depth; zPos++) {
                    // 楼梯放在当前 Y 位置（屋顶表面）
                    this.set(xLeft, currentY, zPos, `${stairType}?facing=east`, { priority: roofPriority });

                    // 实心方块：原本在 prevY+1 到 currentY-1，现在下移一格
                    for (let fillY = prevY + 1; fillY < currentY; fillY++) {
                        this.set(xLeft, fillY - 1, zPos, solidType, { priority: roofPriority });
                    }

                    if (xRight > xLeft) {
                        this.set(xRight, currentY, zPos, `${stairType}?facing=west`, { priority: roofPriority });
                        
                        for (let fillY = prevY + 1; fillY < currentY; fillY++) {
                            this.set(xRight, fillY - 1, zPos, solidType, { priority: roofPriority });
                        }
                    } else if (xRight === xLeft && isOddWidth) {
                        // 奇数宽度的屋脊：只放一个方块，不需要额外处理
                        // 已经在上面放了 facing=east 的楼梯
                    }
                }
            }
            
            // 偶数宽度时，在最顶层放置两个相对的楼梯
            if (!isOddWidth) {
                const topY = y + Math.floor(halfWidth * slopeRatio);
                const centerLeft = x + halfWidth - 1;
                const centerRight = x + halfWidth;
                
                for (let zPos = z; zPos < z + depth; zPos++) {
                    // 两个楼梯面对面，形成屋脊
                    this.set(centerLeft, topY, zPos, `${stairType}?facing=east`, { priority: roofPriority });
                    this.set(centerRight, topY, zPos, `${stairType}?facing=west`, { priority: roofPriority });
                }
            }
        } else {
            // SHALLOW roof (slopeRatio < 1): iterate by Y level to avoid gaps
            // 对于平缓屋顶，同一 Y 层可能有多个 X 位置
            for (let relY = 0; relY <= height; relY++) {
                const currentY = y + relY;
                
                // Calculate which X layers correspond to this Y level
                const layerStart = Math.floor(relY / slopeRatio);
                const layerEnd = relY < height ? Math.floor((relY + 1) / slopeRatio) - 1 : halfWidth;
                
                for (let layer = layerStart; layer <= Math.min(layerEnd, halfWidth); layer++) {
                    const xLeft = x + layer;
                    const xRight = x + width - 1 - layer;

                    if (xLeft > xRight) continue;

                    // 判断是否是该 X 位置的最高点（放楼梯）还是内侧（放实心方块）
                    const isTopSurface = (layer >= layerEnd) || (relY === height);

                    for (let zPos = z; zPos < z + depth; zPos++) {
                        if (isTopSurface) {
                            // 楼梯放在当前 Y 位置
                            this.set(xLeft, currentY, zPos, `${stairType}?facing=east`, { priority: roofPriority });
                        } else {
                            // 实心方块：原本在 currentY，现在下移一格到 currentY-1
                            this.set(xLeft, currentY - 1, zPos, solidType, { priority: roofPriority });
                        }

                        if (xRight > xLeft) {
                            if (isTopSurface) {
                                this.set(xRight, currentY, zPos, `${stairType}?facing=west`, { priority: roofPriority });
                            } else {
                                this.set(xRight, currentY - 1, zPos, solidType, { priority: roofPriority });
                            }
                        }
                    }
                }
            }
        }

        // ========== AUTO-GABLE FILLING ==========
        // Gable fills with LOWER priority than roof to ensure roof stairs are never overwritten
        if (options && options.gable) {
            const gableMat = options.gable;
            const offset = options.gableOffset ?? 1;

            // Gable priority MUST be lower than roof priority
            const gablePriority = roofPriority - 10;

            // Gable positions (front and back walls)
            const zStart = z + offset;
            const zEnd = z + depth - 1 - offset;

            // Fill the triangular gable area using the same slope ratio as the roof
            const totalRoofHeight = Math.ceil(halfWidth * slopeRatio);

            // For each Y level from base to peak, calculate which X range should be filled
            for (let relY = 0; relY < totalRoofHeight; relY++) {
                const fillY = y + relY;

                // At this Y level, how many horizontal steps has the roof progressed?
                const layer = Math.floor(relY / slopeRatio);

                // X range for the gable at this Y level (inside the roof by 1 block)
                const fillXLeft = x + layer + 1;
                const fillXRight = x + width - 1 - layer - 1;

                if (fillXLeft <= fillXRight) {
                    // Front and back gable - use lower priority so roof wins
                    for (let gx = fillXLeft; gx <= fillXRight; gx++) {
                        this.set(gx, fillY, zStart, gableMat, { priority: gablePriority });
                        this.set(gx, fillY, zEnd, gableMat, { priority: gablePriority });
                    }
                } else {
                    // Peak case: single center block(s)
                    const centerX = Math.floor(x + width / 2);
                    if (isOddWidth) {
                        this.set(centerX, fillY, zStart, gableMat, { priority: gablePriority });
                        this.set(centerX, fillY, zEnd, gableMat, { priority: gablePriority });
                    }
                }
            }
        }

        // ========== AUTO-RIDGE DECORATION ==========
        // Ridge is a line along the roof peak
        //
        // [mc-build D15] 同类实现用 `peakY = y + Math.floor(halfWidth * slopeRatio)`
        // （= y + floor(height)），偶数宽再 `peakY + 1`，但真实屋脊面在 peakY 下方 1~2 格，
        // 于是屋脊整条悬空（实测 16~20 格，自检报 detached）。
        // 修法：从**本次屋顶真正放下的方块**里取屋脊列的最高点，屋脊放在它正上方 1 格，
        // 保证有支撑、与地面连通；找不到就出声，绝不硬放。
        if (options && options.ridge) {
            const ridgeMat = options.ridge;
            const ridgePriority = roofPriority + 5; // Slightly higher than roof

            // Center X position
            const centerX = Math.floor(x + width / 2);

            // 只看本次屋顶新增的方块，且限定在屋脊所在的两列 + 屋顶的 z 范围
            let topY = null;
            for (let i = roofStart; i < this.voxels.length; i++) {
                const v = this.voxels[i];
                const [vx, vy, vz] = v.position;
                if (vz < z || vz >= z + depth) continue;
                if (vx !== centerX && vx !== centerX - 1) continue;
                if (topY === null || vy > topY) topY = vy;
            }

            if (topY === null) {
                this._warn(
                    `[VoxelBuilder] options.ridge：在屋脊列（x=${centerX - 1},${centerX}）没找到屋顶方块，` +
                        `不放置屋脊（避免产出悬空方块）`,
                );
            } else {
                const ridgeY = topY + 1; // 正压在最高一排方块上
                // Ridge runs along Z axis (the length of the building)
                for (let zPos = z; zPos < z + depth; zPos++) {
                    if (isOddWidth) {
                        // Single center line for odd width
                        this.set(centerX, ridgeY, zPos, ridgeMat, { priority: ridgePriority });
                    } else {
                        // For even width, ridge goes on top of the two center stairs
                        this.set(centerX - 1, ridgeY, zPos, ridgeMat, { priority: ridgePriority });
                        this.set(centerX, ridgeY, zPos, ridgeMat, { priority: ridgePriority });
                    }
                }
            }
        }
    }

    /**
     * Draw a Cylinder (or Tube)
     * @param {number} x, y, z - Center bottom
     * @param {number} radius - Radius
     * @param {number} height - Height
     * @param {string} type - Material
     * @param {Object} options - { hollow: boolean, thickness: number, axis: 'y'|'x'|'z', noise: { amount: 0-1, scale: 0.1-1 }, rotateX: degrees, rotateY: degrees, rotateZ: degrees }
     */
    drawCylinder(x, y, z, radius, height, type, options = {}) {
        const { hollow = false, thickness = 1, axis = 'y', noise = null, rotateX = 0, rotateY = 0, rotateZ = 0 } = options;

        // Check if using arbitrary rotation (rotateX/Y/Z) vs simple axis
        const hasRotation = rotateX !== 0 || rotateY !== 0 || rotateZ !== 0;

        if (hasRotation) {
            // Use rotation matrix approach for arbitrary angles
            const radX = (rotateX * Math.PI) / 180;
            const radY = (rotateY * Math.PI) / 180;
            const radZ = (rotateZ * Math.PI) / 180;

            const cosX = Math.cos(radX), sinX = Math.sin(radX);
            const cosY = Math.cos(radY), sinY = Math.sin(radY);
            const cosZ = Math.cos(radZ), sinZ = Math.sin(radZ);

            // Inverse rotation to check if point is inside rotated cylinder
            const inverseRotate = (dx, dy, dz) => {
                let x1 = dx * cosZ + dy * sinZ;
                let y1 = -dx * sinZ + dy * cosZ;
                let z1 = dz;
                let x2 = x1 * cosY - z1 * sinY;
                let y2 = y1;
                let z2 = x1 * sinY + z1 * cosY;
                let x3 = x2;
                let y3 = y2 * cosX + z2 * sinX;
                let z3 = -y2 * sinX + z2 * cosX;
                return [x3, y3, z3];
            };

            const noiseExpand = noise ? (noise.amount || 0.3) * 2 : 0;
            const maxR = Math.max(radius, height / 2) + noiseExpand;
            const bound = Math.ceil(maxR + height / 2);

            for (let dx = -bound; dx <= bound; dx++) {
                for (let dy = -bound; dy <= bound; dy++) {
                    for (let dz = -bound; dz <= bound; dz++) {
                        // Transform to local coordinates (cylinder centered at origin, extending along Y)
                        const [lx, ly, lz] = inverseRotate(dx, dy - height / 2, dz);

                        // Check if inside cylinder (Y is the height axis in local space)
                        const localY = ly + height / 2; // Shift back to 0-height range
                        if (localY < 0 || localY >= height) continue;

                        let dist = Math.sqrt(lx * lx + lz * lz);

                        if (noise) {
                            const noiseVal = this._noise3D(lx, localY, lz, noise.scale || 0.3);
                            dist -= noiseVal * (noise.amount || 0.3) * radius;
                        }

                        let shouldPlace = false;
                        if (hollow) {
                            shouldPlace = dist <= radius && dist >= (radius - thickness);
                        } else {
                            shouldPlace = dist <= radius;
                        }

                        if (shouldPlace) {
                            this.set(x + dx, y + dy, z + dz, type);
                        }
                    }
                }
            }
        } else {
            // Original simple axis-based approach (faster for axis-aligned cylinders)
            const range = Math.ceil(radius + (noise?.amount || 0) * 2);

            for (let dx = -range; dx <= range; dx++) {
                for (let dz = -range; dz <= range; dz++) {
                    for (let dy = 0; dy < height; dy++) {
                        const dist2 = dx * dx + dz * dz;
                        let dist = Math.sqrt(dist2);

                        if (noise) {
                            const noiseVal = this._noise3D(dx, dy, dz, noise.scale || 0.3);
                            dist -= noiseVal * (noise.amount || 0.3) * radius;
                        }

                        let shouldPlace = false;
                        if (hollow) {
                            shouldPlace = dist <= radius && dist >= (radius - thickness);
                        } else {
                            shouldPlace = dist <= radius;
                        }

                        if (shouldPlace) {
                            if (axis === 'y') this.set(x + dx, y + dy, z + dz, type);
                            else if (axis === 'x') this.set(x + dy, y + dx, z + dz, type);
                            else this.set(x + dx, y + dz, z + dy, type);
                        }
                    }
                }
            }
        }
    }

    /**
     * Draw a Regular Polygon (Triangle, Square, Hexagon, Octagon, etc.)
     * @param {number} x, y, z - Center bottom
     * @param {number} radius - Radius
     * @param {number} sides - Number of sides (3+)
     * @param {number} height - Height
     * @param {string} type - Material
     * @param {Object} options - { hollow: boolean, thickness: number, rotation: degrees (Y-axis), rotateX: degrees, rotateY: degrees, rotateZ: degrees, noise: { amount: 0-1, scale: 0.1-1 } }
     */
    drawPolygon(x, y, z, radius, sides, height, type, options = {}) {
        const { hollow = false, thickness = 1, rotation = 0, rotateX = 0, rotateY = 0, rotateZ = 0, noise = null } = options;
        if (sides < 3) return;

        // Check if using 3D rotation
        const has3DRotation = rotateX !== 0 || rotateY !== 0 || rotateZ !== 0;

        if (has3DRotation) {
            // Use rotation matrix for arbitrary 3D rotation
            const radX = (rotateX * Math.PI) / 180;
            const radY = (rotateY * Math.PI) / 180;
            const radZ = (rotateZ * Math.PI) / 180;

            const cosX = Math.cos(radX), sinX = Math.sin(radX);
            const cosY = Math.cos(radY), sinY = Math.sin(radY);
            const cosZ = Math.cos(radZ), sinZ = Math.sin(radZ);

            const inverseRotate = (dx, dy, dz) => {
                let x1 = dx * cosZ + dy * sinZ;
                let y1 = -dx * sinZ + dy * cosZ;
                let z1 = dz;
                let x2 = x1 * cosY - z1 * sinY;
                let y2 = y1;
                let z2 = x1 * sinY + z1 * cosY;
                let x3 = x2;
                let y3 = y2 * cosX + z2 * sinX;
                let z3 = -y2 * sinX + z2 * cosX;
                return [x3, y3, z3];
            };

            const rotRad = (rotation * Math.PI) / 180; // Additional Y rotation for polygon shape
            const sectorAngle = (2 * Math.PI) / sides;
            const noiseExpand = noise ? (noise.amount || 0.3) * 2 : 0;
            const maxR = Math.max(radius, height / 2) + noiseExpand;
            const bound = Math.ceil(maxR + height / 2);

            for (let dx = -bound; dx <= bound; dx++) {
                for (let dy = -bound; dy <= bound; dy++) {
                    for (let dz = -bound; dz <= bound; dz++) {
                        const [lx, ly, lz] = inverseRotate(dx, dy - height / 2, dz);
                        const localY = ly + height / 2;

                        if (localY < 0 || localY >= height) continue;

                        // Check polygon boundary in local XZ plane
                        let angle = Math.atan2(lz, lx) - rotRad;
                        while (angle < 0) angle += 2 * Math.PI;
                        while (angle >= 2 * Math.PI) angle -= 2 * Math.PI;

                        const dist = Math.sqrt(lx * lx + lz * lz);
                        const sectorIdx = Math.floor(angle / sectorAngle);
                        const sectorCenter = sectorIdx * sectorAngle + sectorAngle / 2;
                        const alpha = angle - sectorCenter;
                        let maxDist = radius * Math.cos(sectorAngle / 2) / Math.cos(alpha);

                        if (noise) {
                            const noiseVal = this._noise3D(lx, localY, lz, noise.scale || 0.3);
                            maxDist += noiseVal * (noise.amount || 0.3) * radius * 0.3;
                        }

                        let shouldPlace = false;
                        if (hollow) {
                            const innerRadius = radius - thickness;
                            let innerMaxDist = innerRadius * Math.cos(sectorAngle / 2) / Math.cos(alpha);
                            if (noise) {
                                const noiseVal = this._noise3D(lx, localY, lz, noise.scale || 0.3);
                                innerMaxDist += noiseVal * (noise.amount || 0.3) * radius * 0.3;
                            }
                            shouldPlace = dist <= maxDist && dist > innerMaxDist;
                        } else {
                            shouldPlace = dist <= maxDist;
                        }

                        if (shouldPlace) {
                            this.set(x + dx, y + dy, z + dz, type);
                        }
                    }
                }
            }
        } else {
            // Original Y-axis rotation only (faster)
            const rotRad = (rotation * Math.PI) / 180;
            const sectorAngle = (2 * Math.PI) / sides;
            const noiseExpand = noise ? (noise.amount || 0.3) * 2 : 0;
            const range = Math.ceil(radius + noiseExpand);

            for (let dx = -range; dx <= range; dx++) {
                for (let dz = -range; dz <= range; dz++) {
                    let angle = Math.atan2(dz, dx) - rotRad;
                    while (angle < 0) angle += 2 * Math.PI;
                    while (angle >= 2 * Math.PI) angle -= 2 * Math.PI;

                    const dist = Math.sqrt(dx * dx + dz * dz);
                    const sectorIdx = Math.floor(angle / sectorAngle);
                    const sectorCenter = sectorIdx * sectorAngle + sectorAngle / 2;
                    const alpha = angle - sectorCenter;
                    let maxDist = radius * Math.cos(sectorAngle / 2) / Math.cos(alpha);

                    if (noise) {
                        for (let dy = 0; dy < height; dy++) {
                            const noiseVal = this._noise3D(dx, dy, dz, noise.scale || 0.3);
                            const noisyMaxDist = maxDist + noiseVal * (noise.amount || 0.3) * radius * 0.3;

                            let shouldPlace = false;
                            if (hollow) {
                                const innerRadius = radius - thickness;
                                const innerMaxDist = innerRadius * Math.cos(sectorAngle / 2) / Math.cos(alpha);
                                const noisyInnerDist = innerMaxDist + noiseVal * (noise.amount || 0.3) * radius * 0.3;
                                shouldPlace = dist <= noisyMaxDist && dist > noisyInnerDist;
                            } else {
                                shouldPlace = dist <= noisyMaxDist;
                            }

                            if (shouldPlace) {
                                this.set(x + dx, y + dy, z + dz, type);
                            }
                        }
                    } else {
                        let shouldPlace = false;
                        if (hollow) {
                            const innerRadius = radius - thickness;
                            const innerMaxDist = innerRadius * Math.cos(sectorAngle / 2) / Math.cos(alpha);
                            shouldPlace = dist <= maxDist && dist > innerMaxDist;
                        } else {
                            shouldPlace = dist <= maxDist;
                        }

                        if (shouldPlace) {
                            for (let dy = 0; dy < height; dy++) {
                                this.set(x + dx, y + dy, z + dz, type);
                            }
                        }
                    }
                }
            }
        }
    }

    /**
     * Draw an Ellipsoid (Sphere is special case where rx=ry=rz)
     * Axiom-style primitive.
     * @param {number} x, y, z - Center
     * @param {number} rx, ry, rz - Radii
     * @param {string} type - Material
     * @param {Object} options - { hollow: boolean, noise: { amount: 0-1, scale: 0.1-1 }, rotateX: degrees, rotateY: degrees, rotateZ: degrees }
     */
    drawEllipsoid(x, y, z, rx, ry, rz, type, options = {}) {
        const { hollow = false, noise = null, rotateX = 0, rotateY = 0, rotateZ = 0 } = options;
        const noiseExpand = noise ? (noise.amount || 0.3) * 2 : 0;

        // Convert rotation angles to radians
        const radX = (rotateX * Math.PI) / 180;
        const radY = (rotateY * Math.PI) / 180;
        const radZ = (rotateZ * Math.PI) / 180;

        // Precompute sin/cos for rotation matrices
        const cosX = Math.cos(radX), sinX = Math.sin(radX);
        const cosY = Math.cos(radY), sinY = Math.sin(radY);
        const cosZ = Math.cos(radZ), sinZ = Math.sin(radZ);

        // Helper: Apply inverse rotation to check if point is inside rotated ellipsoid
        const inverseRotate = (dx, dy, dz) => {
            // Apply rotations in reverse order (Z, Y, X) to get local coordinates
            // Rotate around Z
            let x1 = dx * cosZ + dy * sinZ;
            let y1 = -dx * sinZ + dy * cosZ;
            let z1 = dz;
            // Rotate around Y
            let x2 = x1 * cosY - z1 * sinY;
            let y2 = y1;
            let z2 = x1 * sinY + z1 * cosY;
            // Rotate around X
            let x3 = x2;
            let y3 = y2 * cosX + z2 * sinX;
            let z3 = -y2 * sinX + z2 * cosX;
            return [x3, y3, z3];
        };

        // Bounding box needs to be larger to account for rotation
        const maxR = Math.max(rx, ry, rz) + noiseExpand;
        const minB = Math.floor(-maxR), maxB = Math.ceil(maxR);

        for (let dx = minB; dx <= maxB; dx++) {
            for (let dy = minB; dy <= maxB; dy++) {
                for (let dz = minB; dz <= maxB; dz++) {
                    // Transform to local (unrotated) coordinates
                    const [lx, ly, lz] = inverseRotate(dx, dy, dz);

                    // Ellipsoid equation: (x/a)^2 + (y/b)^2 + (z/c)^2 <= 1
                    let dist = (lx * lx) / (rx * rx) + (ly * ly) / (ry * ry) + (lz * lz) / (rz * rz);

                    // Apply noise to make organic shape
                    if (noise) {
                        const noiseVal = this._noise3D(lx, ly, lz, noise.scale || 0.3);
                        dist -= noiseVal * (noise.amount || 0.3);
                    }

                    if (dist <= 1.0) {
                        if (hollow) {
                            const irx = rx - 1, iry = ry - 1, irz = rz - 1;
                            if (irx > 0 && iry > 0 && irz > 0) {
                                let innerDist = (lx * lx) / (irx * irx) + (ly * ly) / (iry * iry) + (lz * lz) / (irz * irz);
                                if (noise) {
                                    const noiseVal = this._noise3D(lx, ly, lz, noise.scale || 0.3);
                                    innerDist -= noiseVal * (noise.amount || 0.3);
                                }
                                if (innerDist <= 1.0) continue;
                            }
                        }
                        this.set(x + dx, y + dy, z + dz, type);
                    }
                }
            }
        }
    }

    // Alias for Sphere with noise support
    drawSphere(x, y, z, radius, type, options = {}) {
        this.drawEllipsoid(x, y, z, radius, radius, radius, type, options);
    }

    /**
     * Draw a Torus (Donut)
     * @param {number} x, y, z - Center
     * @param {number} R - Major radius (distance from center to tube center)
     * @param {number} r - Minor radius (tube thickness radius)
     * @param {string} type - Material
     * @param {Object} options - { axis: 'y'|'x'|'z', noise: { amount: 0-1, scale: 0.1-1 }, rotateX: degrees, rotateY: degrees, rotateZ: degrees }
     */
    drawTorus(x, y, z, R, r, type, options = {}) {
        const { axis = 'y', noise = null, rotateX = 0, rotateY = 0, rotateZ = 0 } = options;
        const noiseExpand = noise ? (noise.amount || 0.3) * 2 : 0;
        const totalR = R + r + 1 + noiseExpand;

        // Check if using arbitrary rotation
        const hasRotation = rotateX !== 0 || rotateY !== 0 || rotateZ !== 0;

        if (hasRotation) {
            const radX = (rotateX * Math.PI) / 180;
            const radY = (rotateY * Math.PI) / 180;
            const radZ = (rotateZ * Math.PI) / 180;

            const cosX = Math.cos(radX), sinX = Math.sin(radX);
            const cosY = Math.cos(radY), sinY = Math.sin(radY);
            const cosZ = Math.cos(radZ), sinZ = Math.sin(radZ);

            const inverseRotate = (dx, dy, dz) => {
                let x1 = dx * cosZ + dy * sinZ;
                let y1 = -dx * sinZ + dy * cosZ;
                let z1 = dz;
                let x2 = x1 * cosY - z1 * sinY;
                let y2 = y1;
                let z2 = x1 * sinY + z1 * cosY;
                let x3 = x2;
                let y3 = y2 * cosX + z2 * sinX;
                let z3 = -y2 * sinX + z2 * cosX;
                return [x3, y3, z3];
            };

            const bound = Math.ceil(totalR);

            for (let dx = -bound; dx <= bound; dx++) {
                for (let dy = -bound; dy <= bound; dy++) {
                    for (let dz = -bound; dz <= bound; dz++) {
                        const [lx, ly, lz] = inverseRotate(dx, dy, dz);

                        // Torus equation in local space (ring in XZ plane, Y is up)
                        const distToRingCenter = Math.sqrt(lx * lx + lz * lz) - R;
                        let tubeDist = distToRingCenter * distToRingCenter + ly * ly;

                        if (noise) {
                            const noiseVal = this._noise3D(lx, ly, lz, noise.scale || 0.3);
                            tubeDist -= noiseVal * (noise.amount || 0.3) * r * r;
                        }

                        if (tubeDist <= r * r) {
                            this.set(x + dx, y + dy, z + dz, type);
                        }
                    }
                }
            }
        } else {
            // Original axis-based approach
            for (let dx = -Math.ceil(totalR); dx <= Math.ceil(totalR); dx++) {
                for (let dy = -Math.ceil(r + noiseExpand); dy <= Math.ceil(r + noiseExpand); dy++) {
                    for (let dz = -Math.ceil(totalR); dz <= Math.ceil(totalR); dz++) {
                        let shouldPlace = false;

                        if (axis === 'y') {
                            const distToRingCenter = Math.sqrt(dx * dx + dz * dz) - R;
                            let tubeDist = distToRingCenter * distToRingCenter + dy * dy;
                            if (noise) {
                                const noiseVal = this._noise3D(dx, dy, dz, noise.scale || 0.3);
                                tubeDist -= noiseVal * (noise.amount || 0.3) * r * r;
                            }
                            shouldPlace = tubeDist <= r * r;
                        }
                        else if (axis === 'x') {
                            const distToRingCenter = Math.sqrt(dy * dy + dz * dz) - R;
                            let tubeDist = distToRingCenter * distToRingCenter + dx * dx;
                            if (noise) {
                                const noiseVal = this._noise3D(dx, dy, dz, noise.scale || 0.3);
                                tubeDist -= noiseVal * (noise.amount || 0.3) * r * r;
                            }
                            shouldPlace = tubeDist <= r * r;
                        }
                        else if (axis === 'z') {
                            const distToRingCenter = Math.sqrt(dx * dx + dy * dy) - R;
                            let tubeDist = distToRingCenter * distToRingCenter + dz * dz;
                            if (noise) {
                                const noiseVal = this._noise3D(dx, dy, dz, noise.scale || 0.3);
                                tubeDist -= noiseVal * (noise.amount || 0.3) * r * r;
                            }
                            shouldPlace = tubeDist <= r * r;
                        }

                        if (shouldPlace) {
                            this.set(x + dx, y + dy, z + dz, type);
                        }
                    }
                }
            }
        }
    }

    /**
     * Draw a Pyramid
     * @param {number} x, y, z - Bottom Center
     * @param {number} baseSize - Side length
     * @param {number} height 
     * @param {string} type 
     * @param {Object} options - { filled: true, noise: { amount: 0-1, scale: 0.1-1 }, rotateX: degrees, rotateY: degrees, rotateZ: degrees }
     */
    drawPyramid(x, y, z, baseSize, height, type, options = {}) {
        const { filled = true, noise = null, rotateX = 0, rotateY = 0, rotateZ = 0 } = options;
        const half = baseSize / 2;

        // Check if using arbitrary rotation
        const hasRotation = rotateX !== 0 || rotateY !== 0 || rotateZ !== 0;

        if (hasRotation) {
            const radX = (rotateX * Math.PI) / 180;
            const radY = (rotateY * Math.PI) / 180;
            const radZ = (rotateZ * Math.PI) / 180;

            const cosX = Math.cos(radX), sinX = Math.sin(radX);
            const cosY = Math.cos(radY), sinY = Math.sin(radY);
            const cosZ = Math.cos(radZ), sinZ = Math.sin(radZ);

            const inverseRotate = (dx, dy, dz) => {
                let x1 = dx * cosZ + dy * sinZ;
                let y1 = -dx * sinZ + dy * cosZ;
                let z1 = dz;
                let x2 = x1 * cosY - z1 * sinY;
                let y2 = y1;
                let z2 = x1 * sinY + z1 * cosY;
                let x3 = x2;
                let y3 = y2 * cosX + z2 * sinX;
                let z3 = -y2 * sinX + z2 * cosX;
                return [x3, y3, z3];
            };

            const noiseExpand = noise ? (noise.amount || 0.3) * 2 : 0;
            const maxR = Math.max(half, height) + noiseExpand;
            const bound = Math.ceil(maxR);

            for (let dx = -bound; dx <= bound; dx++) {
                for (let dy = -bound; dy <= bound; dy++) {
                    for (let dz = -bound; dz <= bound; dz++) {
                        const [lx, ly, lz] = inverseRotate(dx, dy, dz);

                        // Check if inside pyramid in local space
                        if (ly < 0 || ly >= height) continue;

                        const t = ly / height;
                        const currentSize = baseSize * (1 - t);
                        let baseR = currentSize / 2;

                        if (noise) {
                            const noiseVal = this._noise3D(lx, ly, lz, noise.scale || 0.3);
                            baseR += noiseVal * (noise.amount || 0.3) * baseR * 0.5;
                        }

                        const dist = Math.max(Math.abs(lx), Math.abs(lz));

                        let shouldPlace = false;
                        if (dist <= baseR) {
                            if (filled || dist >= baseR - 1) {
                                shouldPlace = true;
                            }
                        }

                        if (shouldPlace) {
                            this.set(x + dx, y + dy, z + dz, type);
                        }
                    }
                }
            }
        } else {
            // Original non-rotated approach
            for (let yi = 0; yi < height; yi++) {
                const t = yi / height;
                const currentSize = baseSize * (1 - t);
                const baseR = Math.floor(currentSize / 2);

                if (noise) {
                    for (let dx = -baseR - 1; dx <= baseR + 1; dx++) {
                        for (let dz = -baseR - 1; dz <= baseR + 1; dz++) {
                            const dist = Math.max(Math.abs(dx), Math.abs(dz));
                            const noiseVal = this._noise3D(dx, yi, dz, noise.scale || 0.3);
                            const noisyR = baseR + noiseVal * (noise.amount || 0.3) * baseR * 0.5;

                            if (dist <= noisyR) {
                                if (filled || dist >= noisyR - 1) {
                                    this.set(x + dx, y + yi, z + dz, type);
                                }
                            }
                        }
                    }
                } else {
                    if (filled) {
                        this.fill(x - baseR, y + yi, z - baseR, x + baseR, y + yi, z + baseR, type);
                    } else {
                        this.walls(x - baseR, y + yi, z - baseR, x + baseR, y + yi, z + baseR, type);
                    }
                }
            }
        }
    }

    /**
     * Draw a Bezier Curve (3 or 4 points)
     * Great for cables, hanging bridges, vines, dragon bodies!
     * @param {Array} points - Array of {x,y,z} objects. 3 points = Quadratic, 4 points = Cubic
     * @param {string} type - Material
     * @param {number} width - Thickness of line
     */
    drawBezier(points, type, width = 1) {
        if (points.length < 3) {
            // Fallback to straight line
            if (points.length === 2) this.line(points[0].x, points[0].y, points[0].z, points[1].x, points[1].y, points[1].z, type);
            return;
        }

        // Estimate length to determine segment count
        // Rough distance sum
        let totalDist = 0;
        for (let i = 0; i < points.length - 1; i++) {
            const dx = points[i + 1].x - points[i].x;
            const dy = points[i + 1].y - points[i].y;
            const dz = points[i + 1].z - points[i].z;
            totalDist += Math.sqrt(dx * dx + dy * dy + dz * dz);
        }

        const segments = Math.ceil(totalDist * 2); // 2 samples per block for smoothness

        let prev = points[0];

        for (let i = 1; i <= segments; i++) {
            const t = i / segments;
            let curr = { x: 0, y: 0, z: 0 };

            if (points.length === 3) {
                // Quadratic Bezier: (1-t)^2 * P0 + 2(1-t)t * P1 + t^2 * P2
                const p0 = points[0], p1 = points[1], p2 = points[2];
                const mt = 1 - t;
                curr.x = mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x;
                curr.y = mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y;
                curr.z = mt * mt * p0.z + 2 * mt * t * p1.z + t * t * p2.z;
            } else if (points.length === 4) {
                // Cubic Bezier: (1-t)^3 P0 + 3(1-t)^2 t P1 + 3(1-t)t^2 P2 + t^3 P3
                const p0 = points[0], p1 = points[1], p2 = points[2], p3 = points[3];
                const mt = 1 - t;
                const mt2 = mt * mt, t2 = t * t;
                curr.x = mt * mt2 * p0.x + 3 * mt2 * t * p1.x + 3 * mt * t2 * p2.x + t * t * t * p3.x;
                curr.y = mt * mt2 * p0.y + 3 * mt2 * t * p1.y + 3 * mt * t2 * p2.y + t * t * t * p3.y;
                curr.z = mt * mt2 * p0.z + 3 * mt2 * t * p1.z + 3 * mt * t2 * p2.z + t * t * t * p3.z;
            }

            // Draw segment from prev to curr
            // If width > 1, make it a tube? For now, stick to lines
            // Simple Bresenham line between sample points ensures continuity
            this.line(Math.round(prev.x), Math.round(prev.y), Math.round(prev.z),
                Math.round(curr.x), Math.round(curr.y), Math.round(curr.z), type);

            prev = curr;
        }
    }

    /**
     * Scatter blocks randomly within an area
     * Great for grass, flowers, or texturing walls
     * @param {number} x1, y1, z1, x2, z2 - Bounding box (y1 is the surface level)
     * @param {number} density - 0.0 to 1.0, chance of placing a block at each position
     * @param {string|Array} types - Single type or array of types to randomly choose from
     * @param {Object} options - { requireSupport: boolean } - only place if block below exists
     */
    /**
     * Scatter blocks randomly on a 2D surface at a specific Y level.
     * @param {number} x1, y, z1, x2, z2 - Bounding box (y is the surface level)
     * @param {number} density - 0.0 to 1.0
     * @param {string|Array} types - Block types
     * @param {Object} options - { requireSupport: boolean }
     */
    scatter(x1, y, z1, x2, z2, density, types, options = {}) {
        // Forward to 3D implementation with flat volume (y1=y, y2=y)
        this.scatter3D(x1, y, z1, x2, y, z2, density, types, options);
    }

    /**
     * Scatter blocks randomly within a 3D volume.
     * **半开区间**（同 fill，D18）：终点不包含。
     * @param {number} x1, y1, z1, x2, y2, z2 - Bounding box
     * @param {number} density - 0.0 to 1.0
     * @param {string|Array} types - Block types
     * @param {Object} options - { requireSupport: boolean }
     */
    scatter3D(x1, y1, z1, x2, y2, z2, density, types, options = {}) {
        const [loX, hiX] = halfOpenRange(x1, x2);
        const [loY, hiY] = halfOpenRange(y1, y2);
        const [loZ, hiZ] = halfOpenRange(z1, z2);
        const requireSupport = options.requireSupport !== false; // Default true

        if (!types) {
            this._warn('VoxelBuilder.scatter3D: types is undefined');
            return;
        }
        const typeArray = Array.isArray(types) ? types : [types];

        for (let x = loX; x < hiX; x++) {
            for (let y = loY; y < hiY; y++) {
                for (let z = loZ; z < hiZ; z++) {
                    if (this.randomAt(x, y, z, 1) < density) { // [mc-build] 原 Math.random
                        // Check if there's a supporting block below
                        if (requireSupport) {
                            const below = this.get(x, y - 1, z);
                            if (!below) continue; // No support, skip this position
                        }

                        // Check if position is empty (don't overwrite existing blocks)
                        const current = this.get(x, y, z);
                        if (current) continue; // Already occupied

                        const type = this.pickAt(x, y, z, typeArray, 2); // [mc-build] 原 Math.random
                        this.set(x, y, z, type);
                    }
                }
            }
        }
    }

    /**
     * Draw Hanging/Draping elements (Weeping Willow, Vines, Chains, etc.)
     * Creates natural-looking hanging strands from a starting point
     * @param {number} x, y, z - Starting point (top of the hang)
     * @param {Object} options - Configuration options
     *   - length: number - Average length of strands (default 5)
     *   - lengthVariation: number - Random variation in length (default 3)
     *   - count: number - Number of strands (default 1)
     *   - spread: number - How far strands can spread horizontally (default 0)
     *   - type: string|Array - Block type(s) to use (default 'vine')
     *   - tipType: string - Optional different block for the tip
     *   - sway: number - Horizontal sway/curve amount (default 0)
     *   - swayDirection: 'random'|'north'|'south'|'east'|'west' - Direction of sway
     */
    drawHanging(x, y, z, options = {}) {
        const length = options.length || 5;
        const lengthVariation = options.lengthVariation || 3;
        const count = options.count || 1;
        const spread = options.spread || 0;
        const sway = options.sway || 0;
        const swayDirection = options.swayDirection || 'random';
        const tipType = options.tipType || null;

        // Normalize types to array
        const types = options.type || 'vine';
        const typeArray = Array.isArray(types) ? types : [types];

        for (let i = 0; i < count; i++) {
            // [mc-build] 位置确定性随机：种子 = 起点 + 序号 i（替代同类实现的 Math.random，
            // 同类实现写法每次重跑结果都不同）。同一个 (x,y,z,i) 永远得到同一串值。
            const rnd = (k) => this.randomAt(x + i * 131, y, z + i * 977, k);
            const rndInt = (n, k) => Math.min(n - 1, Math.floor(rnd(k) * n));

            // Calculate starting offset for this strand
            let sx = x, sz = z;
            if (spread > 0) {
                sx += rndInt(spread * 2 + 1, 11) - spread;
                sz += rndInt(spread * 2 + 1, 12) - spread;
            }

            // Calculate strand length
            const strandLength = Math.max(1, length + rndInt(lengthVariation * 2 + 1, 13) - lengthVariation);

            // Determine sway direction
            let swayDx = 0, swayDz = 0;
            if (sway > 0) {
                if (swayDirection === 'random') {
                    const dir = rndInt(4, 14);
                    if (dir === 0) swayDx = 1;
                    else if (dir === 1) swayDx = -1;
                    else if (dir === 2) swayDz = 1;
                    else swayDz = -1;
                } else if (swayDirection === 'east') swayDx = 1;
                else if (swayDirection === 'west') swayDx = -1;
                else if (swayDirection === 'south') swayDz = 1;
                else if (swayDirection === 'north') swayDz = -1;
            }

            // Draw the strand
            let currentX = sx, currentZ = sz;
            for (let j = 0; j < strandLength; j++) {
                const currentY = y - j;

                // Apply sway (more towards the end)
                if (sway > 0 && j > 0) {
                    const swayProgress = j / strandLength;
                    const swayAmount = Math.floor(swayProgress * sway);
                    currentX = sx + swayDx * swayAmount;
                    currentZ = sz + swayDz * swayAmount;
                }

                // Select block type
                const isLast = j === strandLength - 1;
                let blockType;
                if (isLast && tipType) {
                    blockType = tipType;
                } else {
                    blockType = this.pickAt(currentX, currentY, currentZ, typeArray, 15); // [mc-build] 原 Math.random
                }

                this.set(currentX, currentY, currentZ, blockType);
            }
        }
    }

    /**
     * Draw Hanging Ring - Creates hanging strands around a circle/polygon
     * Perfect for weeping willow tree canopy, chandelier chains, etc.
     * @param {number} x, y, z - Center position
     * @param {number} radius - Radius of the ring
     * @param {Object} options - Same as drawHanging, plus:
     *   - density: number - Chance of strand at each position (0.0-1.0, default 0.5)
     *   - innerRadius: number - Minimum radius (default 0, fills entire circle)
     */
    drawHangingRing(x, y, z, radius, options = {}) {
        const density = options.density || 0.5;
        const innerRadius = options.innerRadius || 0;

        for (let dx = -radius; dx <= radius; dx++) {
            for (let dz = -radius; dz <= radius; dz++) {
                const dist = Math.sqrt(dx * dx + dz * dz);

                // Check if within ring bounds
                if (dist <= radius && dist >= innerRadius) {
                    if (this.randomAt(x + dx, y, z + dz, 3) < density) { // [mc-build] 原 Math.random
                        // Create a hanging strand at this edge position
                        this.drawHanging(x + dx, y, z + dz, {
                            ...options,
                            count: 1,
                            spread: 0 // No additional spread for ring
                        });
                    }
                }
            }
        }
    }

    /**
     * Draw Spiral Stairs
     * @param {number} x, y, z - Center bottom position
     * @param {number} radius - Radius of the spiral
     * @param {number} height - Total height
     * @param {string} type - Stair block type
     * @param {Object} options - { clockwise: boolean, turns: number, width: number }
     */
    drawSpiralStairs(x, y, z, radius, height, type, options = {}) {
        const clockwise = options.clockwise !== false; // Default true
        const turns = options.turns || 1; // How many full rotations
        const width = options.width || 2; // Width of each step

        const stepsPerRevolution = Math.ceil(2 * Math.PI * radius / 1.5); // Approx steps per full turn
        const totalSteps = Math.ceil(stepsPerRevolution * turns);
        const heightPerStep = height / totalSteps;
        const anglePerStep = (2 * Math.PI * turns) / totalSteps;

        for (let step = 0; step <= totalSteps; step++) {
            const angle = step * anglePerStep * (clockwise ? 1 : -1);
            const currentY = Math.floor(y + step * heightPerStep);

            // Draw step platform (wedge-shaped)
            for (let r = radius - width + 1; r <= radius; r++) {
                const sx = Math.round(x + Math.cos(angle) * r);
                const sz = Math.round(z + Math.sin(angle) * r);

                // Determine stair facing based on angle
                let facing;
                if (clockwise) {
                    if (angle >= -Math.PI / 4 && angle < Math.PI / 4) facing = 'south';
                    else if (angle >= Math.PI / 4 && angle < 3 * Math.PI / 4) facing = 'west';
                    else if (angle >= 3 * Math.PI / 4 || angle < -3 * Math.PI / 4) facing = 'north';
                    else facing = 'east';
                } else {
                    if (angle >= -Math.PI / 4 && angle < Math.PI / 4) facing = 'north';
                    else if (angle >= Math.PI / 4 && angle < 3 * Math.PI / 4) facing = 'east';
                    else if (angle >= 3 * Math.PI / 4 || angle < -3 * Math.PI / 4) facing = 'south';
                    else facing = 'west';
                }

                // Use stair at the outer edge, solid block at inner
                if (r === radius) {
                    this.set(sx, currentY, sz, `${type}?facing=${facing}`);
                } else {
                    // Inner part - use solid block derived from stair type
                    // [mc-build D14] 同类实现：`_stairs → _planks`（stone_brick_stairs →
                    // `stone_brick_planks`，不存在），反查不到时还静默换成 stone。
                    // 现在用共用解析器：已知楼梯取映射，其余原样用（一定合法）。
                    this.set(sx, currentY, sz, solidMaterialFor(type));
                }
            }
        }

        // Optional: Add central pillar
        if (options.pillar) {
            const pillarType = options.pillarType || 'oak_log';
            for (let py = y; py <= y + height; py++) {
                this.set(x, py, z, pillarType);
            }
        }
    }

    /**
     * Define a reusable component template
     * @param {string} name - Component name (e.g., "gothic_pillar", "wall_segment")
     * @param {Function} buildFn - Function that takes (builder, params) and builds relative to origin
     */
    /**
     * [mc-build D25] 定义构件模板。`meta` 可选：`{ size, anchor, facing, surfaces }`。
     * size 不传时**自动干跑一次**（默认参数在临时 builder 上构建）量出包围盒与格数——
     * 强参数构件如果默认参数跑不通，size/count 保持 null，不阻塞定义。
     */
    defineComponent(name, buildFn, meta = {}) {
        const entry = { buildFn, meta: { ...meta } };
        if (!entry.meta.size || entry.meta.count === undefined) {
            try {
                const probe = this._makeChildBuilder();
                buildFn(probe, {});
                const bb = probe.bounds();
                if (bb) {
                    entry.meta.size = entry.meta.size ?? { x: bb.maxX - bb.minX + 1, y: bb.maxY - bb.minY + 1, z: bb.maxZ - bb.minZ + 1 };
                    entry.meta.anchor = entry.meta.anchor ?? [bb.minX, bb.minY, bb.minZ];
                    entry.meta.count = probe.voxels.length;
                }
            } catch {
                /* 默认参数跑不通：元数据留空，不阻塞定义 */
            }
        }
        this.components.set(name, entry);
    }

    /**
     * [mc-build fix] 派生子 builder（defineComponent 的元数据探测 / placeComponent
     * 的实例构建共用）。宿主注入的装载器与栅格化器必须一起带过去——
     * 否则构件内的 drawText / setSign / pasteSchem / drawImage / importMesh
     * 全部报"需要宿主注入"（2026-10-25 实测：placeComponent 一个带匾额的
     * 门构件直接炸，而 D29 承诺"构件里的方块实体随实例一起搬"）。
     */
    _makeChildBuilder() {
        const child = new VoxelBuilder();
        child.components = new Map(this.components);
        for (const k of ['_textRaster', '_imageLoader', '_schemLoader', '_meshLoader']) {
            if (this[k]) child[k] = this[k];
        }
        return child;
    }

    /** [mc-build D25] 构件清单（按定义顺序）：名称、尺寸、锚点、格数、朝向、可放置面。 */
    listComponents() {
        return [...this.components.entries()].map(([name, e]) => ({
            name,
            size: e.meta.size ?? null,
            anchor: e.meta.anchor ?? [0, 0, 0],
            count: e.meta.count ?? null,
            facing: e.meta.facing ?? null,
            surfaces: e.meta.surfaces ?? null,
        }));
    }

    /** [mc-build D25] 按名称查询单个构件；没有返回 null。 */
    getComponent(name) {
        const e = this.components.get(name);
        if (!e) return null;
        return {
            name,
            size: e.meta.size ?? null,
            anchor: e.meta.anchor ?? [0, 0, 0],
            count: e.meta.count ?? null,
            facing: e.meta.facing ?? null,
            surfaces: e.meta.surfaces ?? null,
            params: e.meta.params ?? null,
        };
    }

    /**
     * Place an instance of a component at a specific location
     * @param {string} name - Component name
     * @param {number} x, y, z - World position
     * @param {object} params - Parameters to pass to the component's buildFn (e.g., { width: 2, hasPlanter: true })
     * @param {object} options - { rotateY: 0|90|180|270, groupName: string }
     */
    placeComponent(name, x, y, z, params = {}, options = {}) {
        const component = this.components.get(name);
        if (!component) {
            this._warn(`Component "${name}" not defined`);
            return;
        }

        const { rotateY = 0, groupName = name } = options;

        // Create a temporary builder to capture the component's blocks with the given params
        // [mc-build fix] 子 builder 必须继承宿主注入的装载器/栅格化器（见 _makeChildBuilder）
        const tempBuilder = this._makeChildBuilder();

        // Build the component with the provided params
        component.buildFn(tempBuilder, params);

        // Start a group for this instance
        // [D25] keepGroup:true —— 不另起分组，继承调用方当前的分组（大场景里一个院落
        // 由多个构件拼成，分组报告要按"院落"而不是"构件实例"统计）。
        if (!options.keepGroup) this.beginGroup(`${groupName}_${x}_${z}`);

        // [mc-build D8] 同类实现在这里对每个格子 console.log 一行「Rotated facing: ...」，
        // 一个几百格的构件就能刷几百行（契约 §1.10 回执必须有上限）。
        // 改成每次 placeComponent 汇总一条。
        let rotatedFacingCount = 0;
        let rotatedAxisCount = 0;
        const facingPairs = new Set();
        const axisPairs = new Set();
        const unhandledRotationProps = new Set();

        // [D29] 构件里的方块实体（setSign / setNbt）必须跟着实例一起搬：坐标按同一份
        // rotateY 变换，NBT 原样。之前 placeComponent 只搬 voxels，构件里的告示牌文字
        // 会被静默丢掉——正是"落空必须出声"要防的那类损失。
        let movedEntities = 0;
        if (tempBuilder.blockEntities?.length) {
            for (const be of tempBuilder.blockEntities) {
                let dx = be.x, dz = be.z;
                if (rotateY === 90) { [dx, dz] = [-dz, dx]; }
                else if (rotateY === 180) { [dx, dz] = [-dx, -dz]; }
                else if (rotateY === 270) { [dx, dz] = [dz, -dx]; }
                (this.blockEntities ?? (this.blockEntities = [])).push({
                    ...be,
                    x: x + dx,
                    y: y + be.y,
                    z: z + dz,
                });
                movedEntities++;
            }
        }

        tempBuilder.voxels.forEach(block => {
            let dx = block.position[0];
            let dy = block.position[1];
            let dz = block.position[2];

            // Apply Y rotation to coordinates
            if (rotateY === 90) {
                [dx, dz] = [-dz, dx];
            } else if (rotateY === 180) {
                [dx, dz] = [-dx, -dz];
            } else if (rotateY === 270) {
                [dx, dz] = [dz, -dx];
            }

            // [mc-build D7] 旋转"朝向类"属性。同类实现只转 facing，axis 一律不动
            // （含 `oak_log?axis=x` 的构件转 90° 后语义就错了）。
            //
            //   facing= : 四向表旋转；表里没有的值（如 up/down）绕竖直轴旋转本就不变
            //   axis=   : 90/270 时 x↔z（沿 +X 的轴转 90° 后指向 +Z）；180 不变；y 不变
            //   half=   : **不转**。它是上下半，绕竖直轴（Y）旋转不改变上下
            //   shape=  : **不转**。它描述"角在朝向的哪一侧"，旋转保手性，左右关系不变
            //   rotation= : 告示牌/旗帜那种 0-15 档，本项目不处理 → 只给诊断，绝不静默转错
            let properties = block.properties;
            if (properties && rotateY !== 0) {
                const r = rotateProperties(properties, rotateY, unhandledRotationProps);
                properties = r.properties;
                if (r.facingPair) { rotatedFacingCount++; facingPairs.add(r.facingPair); }
                if (r.axisPair) { rotatedAxisCount++; axisPairs.add(r.axisPair); }
            }

            // [mc-build D9] 保留 mode：同类实现写成 `${block.type}?${properties}`，
            // 会把 `stone:noise` 的 mode 丢掉（信息静默丢失）。这里按 parseType 的解析顺序
            // 还原成 `type:mode?properties`。
            const modeStr = block.mode ? `:${block.mode}` : '';
            const typeStr = properties ? `${block.type}${modeStr}?${properties}` : `${block.type}${modeStr}`;
            this.set(x + dx, y + dy, z + dz, typeStr);
        });

        if (rotatedFacingCount > 0 || rotatedAxisCount > 0) {
            const parts = [];
            if (rotatedFacingCount > 0) parts.push(`facing ${rotatedFacingCount} 处（${[...facingPairs].join(', ')}）`);
            if (rotatedAxisCount > 0) parts.push(`axis ${rotatedAxisCount} 处（${[...axisPairs].join(', ')}）`);
            this._note(`[placeComponent] ${name} rotateY=${rotateY}: 旋转了 ${parts.join('，')}`);
        }
        if (unhandledRotationProps.size > 0) {
            this._warn(
                `[placeComponent] ${name} rotateY=${rotateY}: 含本项目不处理的旋转敏感属性 ` +
                    `${[...unhandledRotationProps].join(', ')}（只转 facing/axis）——这里的朝向可能不对`,
            );
        }

        this.endGroup();
    }
}

/*
 * [mc-build] 同类实现的 `executeVoxelScript`（用 `new Function('builder', code)` 执行、
 * 出错就静默返回 []）已删除。执行层改为 `src/jsrun.mjs` 的 `runJsScript`：
 *   - `node:vm` 新上下文 + 5s 超时，不给 require/process/fetch
 *   - markdown 围栏剥离（保留行号）
 *   - `voxels` → `VoxelGrid`（src/ir.mjs）
 *   - 出错抛异常并带行号（不再静默返回 []）
 */


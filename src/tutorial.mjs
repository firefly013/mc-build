/**
 * mc-build 内置教程的唯一真源。
 *
 * CLI 的 tutorial / help 都从这里渲染；README 只保留入口和摘要。
 * 章节按“概念 → 脚本 API → 命令 → 自检 → 复用 → 排错”组织。
 */

export const TUTORIAL_CHAPTERS = [
  {
    id: 'overview',
    title: '1. 概览与命令总览',
    body: `mc-build 把 JavaScript 体素脚本编译成标准 Minecraft 建筑文件（.schem，默认 Sponge v3），并在编译时生成多视角 PNG、ASCII 和 SELFCHECK 报告。

它只负责“脚本 → 蓝图 → 施工计划”，不连接服务器、不放置方块、不修改存档。施工由 WorldEdit、Litematica、Schematics、Baritone 或调用方自己的执行器完成。

核心数据流：
  脚本 → VoxelBuilder → VoxelGrid → 方块状态补全 → palette 校验 → .schem
                                                    ↘ 渲染 / ASCII / SELFCHECK
  .schem → emit → /fill + /setblock 命令序列或逐块放置清单

命令：
  mc-build build <script.js> -o <out.schem> [选项]
  mc-build preview <in.schem> [-o <out.png>] [选项]
  mc-build check <in.schem> [--json]
  mc-build assets <dir> [--json]
  mc-build emit <in.schem> [--origin x,y,z] [选项]
  mc-build tutorial [章节 id] [--list]
  mc-build help [命令]

查询本教程：
  mc-build tutorial --list
  mc-build tutorial build
  mc-build tutorial preview
  mc-build tutorial builder-api
  mc-build build --help
  mc-build help emit

退出码：
  0  成功（包括 tutorial / help；emit 只要生成计划即为 0，即使 ok=false、tooLong 非空）
  1  编译、校验、读写失败或自检包出错（含 emit 读 .schem 失败、assets 目标不存在/
     不是目录/不可读、--import-root 不存在/不是目录/不可读、-o/--out 与 --manifest 写失败）
  2  用法错误、未知命令、未知章节、参数冲突（含 --ground-seed 不是 6 个数字、
     --import-root 缺值/空值/后接 - 开头参数或用于 build 以外的命令）

设计原则：
  - 使用 JavaScript，不另造 DSL。
  - 不静默兜底：未知方块、非法状态、空产出、超时都明确失败；超长命令不截断，由施工计划的 ok / tooLong 标出。
  - 同脚本重跑必须逐格一致：禁用时间与随机源。
  - 图形与客观检查缺一不可：SELFCHECK 通过不等于建筑看起来正确。`,
  },
  {
    id: 'quickstart',
    title: '2. 快速开始与完整工作流',
    body: `环境要求：Node.js >= 22.13。

安装：
  git clone https://github.com/firefly013/mc-build.git
  cd mc-build
  npm install

写一个最小脚本 house.js：
  builder.fill(0, 0, 0, 5, 1, 5, 'stone_bricks');
  builder.walls(0, 1, 0, 5, 4, 5, 'oak_planks');
  builder.setDoor(2, 1, 4, 'oak_door?facing=south');
  builder.drawRoofBounds(-1, 4, -1, 5, 5, 3, 'straight', 'oak_stairs', { gable: 'oak_planks' });

编译：
  node src/cli.mjs build house.js -o out/house.schem --mc 1.21.4

默认会得到：
  out/house.schem
  out/house.main.png
  out/house.south.png / east.png / north.png / west.png
  out/house.top.png
  out/house.ascii.txt
  out/house.ascii-plan.txt
  终端 SELFCHECK 报告

审查：
  node src/cli.mjs check out/house.schem --json
  node src/cli.mjs preview out/house.schem -o out/front.png --view south
  node src/cli.mjs preview out/house.schem -o out/detail.png --crop 0,0,0,6,6,6 --persp --ruler --ascii

生成施工计划：
  node src/cli.mjs emit out/house.schem --origin 100,64,200 --json

把 .schem 导入 WorldEdit / Litematica，或把 emit 的计划交给执行器。mc-build 本身不施工。

推荐迭代：
  1. 写脚本。
  2. build，先看 SELFCHECK 的错误和坐标簇。
  3. preview 裁剪问题区域；有图能力就看 PNG，没有就看 ASCII。
  4. 修改脚本后重新 build。
  5. check palette，再 emit。
  6. 大场景先拆资产，再用 pasteSchem 组合，避免单个脚本超时。`,
  },
  {
    id: 'coordinates',
    title: '3. 坐标、区间与方块状态',
    body: `坐标：
  - 脚本使用局部整数坐标。
  - VoxelGrid 会自动平移负坐标，origin 记录原脚本包围盒最小角。
  - SELFCHECK 输出的是世界坐标：局部坐标 + origin。
  - preview --crop 使用 .schem 记录的世界坐标，包含两个端点。
  - emit --origin 指定局部 (0,0,0) 放到世界哪里。

半开区间：
  fill / walls / clear / terrain / scatter 的区间是 [起点, 终点)，终点不包含。
  fill(0,0,0,5,3,5) = 5×3×5 = 75 格。
  某轴起点等于终点时，该轴按单层处理：
  fill(0,0,0,6,0,6) = 6×1×6 地板。
  line 是例外：它连接两个点，两个端点都包含。

方块状态输入语法：
  方块名
  minecraft:oak_planks
  oak_stairs?facing=east
  oak_door?facing=south,half=lower,hinge=left,open=false

规则：
  - 命名空间可省略，内部会补 minecraft:。
  - 命名空间只接受原版：非 minecraft: 命名空间先于方块名查找被校验层拒绝，
    即使方块名与原版同名（如 custom:stone、custom:oak_stairs）也判非法。
  - ? 后面是逗号分隔的 key=value。
  - 属性列表内及括号周围不允许空白（如 facing = east、facing=east, half=top），
    build 校验失败，不写出 .schem。
  - 不支持的“名字:mode”后缀会报错，例如 stone:noise。
  - 未知方块或非法状态不会替换成 stone，而是进入 palette 后由校验层硬报错。
  - L2 会根据邻域补全楼梯、连接件等状态；显式写法优先。
  - get 返回完整状态串，包含属性。

优先级：
  set(..., { priority: 100 }) 高于当前组优先级。
  beginGroup(name, { priority: 50 }) 设置整组优先级。
  高优先级非空气方块不会被低优先级覆盖；空气可被非空气覆盖。
  endGroup 会把优先级重置为 0。

查询：
  builder.get(x,y,z)        返回状态串或 null
  builder.heightAt(x,z)     返回该列最高非空气方块的 y；空列返回 -1
  builder.bounds()          返回非空气包围盒；空场景返回 null`,
  },
  {
    id: 'builder-api',
    title: '4. Builder API 完整参考',
    body: `脚本全局只有 builder 和 use。没有 require、process、fetch、Buffer，也不能使用异步。

基础与测量：
  builder.set(x, y, z, typeStr, options?)
  builder.fill(x1, y1, z1, x2, y2, z2, type)
  builder.walls(x1, y1, z1, x2, y2, z2, type)
  builder.line(x1, y1, z1, x2, y2, z2, type)
  builder.clear() / clear(x1,y1,z1,x2,y2,z2)
  builder.get(x, y, z)
  builder.heightAt(x, z)
  builder.bounds()
  builder.parseType(typeStr)    底层解析：返回 type / properties / mode；通常不必直接调用
  builder.markLegalOverhang(x,y,z)  标记合法悬垂，SELFCHECK 不再把它当异常

建筑构件：
  builder.setDoor(x, y, z, doorType)
  builder.drawRoofBounds(x1,y,z1,x2,z2,height,style,type,options?)
  builder.drawPyramid(x,y,z,baseSize,height,type,options?)
  builder.drawPolyRoof(x,y,z,radius,height,sides,style,type)
  builder.drawSpiralStairs(x,y,z,radius,height,type,options?)
  builder.drawHanging(x,y,z,options?)
  builder.drawHangingRing(x,y,z,radius,options?)

曲面与曲线：
  builder.drawSphere(x,y,z,radius,type,options?)
  builder.drawEllipsoid(x,y,z,rx,ry,rz,type,options?)
  builder.drawCylinder(x,y,z,radius,height,type,options?)
  builder.drawTorus(x,y,z,R,r,type,options?)
  builder.drawPolygon(x,y,z,radius,sides,height,type,options?)
  builder.drawBezier(points,type,width?)

地形：
  builder.terrain(x1,z1,x2,z2,topY,options?)
  builder.flattenArea(x,z,w,d,targetY,block)

terrain 常用选项：
  amplitude=0          高度振幅，0~64
  scale=32             噪声尺度，越小越平滑
  octaves=2            FBM 层数，1~5
  seed=0               确定性种子
  depth=8               地表以下实体厚度，1~256
  layers.top/mid/deep  三层材料，默认 grass_block / dirt / stone
  layers.topDepth=1    顶层厚度
  layers.midDepth=3    中层厚度
  steepThreshold=3     陡坡高差阈值
  steepBlock=stone     陡坡顶层材料
  overhang=0           3D 密度场悬垂强度，0~32；0 为高度图
  caves=0              洞穴强度，0~1
  caveStyle=cheese     cheese 或 spaghetti
  water={level,block}  水位与液体
  biomes               plains / desert / snow / swamp
  biomeScale=64
  legalOverhang=false  标记地形悬垂为合法
  decorate             trees / grass / flowers / ores / reserve 装饰器数组

素材与实体：
  builder.drawText(text,x,y,z,block,options?)
  builder.drawImage(path,x,y,z,options?)
  builder.importMesh(path,x,y,z,options?)
  builder.setSign(x,y,z,lines,options?)
  builder.setNbt(x,y,z,nbt)

drawText：
  options.height=5，精确墨迹高度；支持 font、bold、plane=xy/xz/zy 与多行文本。

drawImage：
  只吃 PNG；alpha < 128 跳过。
  options.scale（默认 1，0~64）、width/height（1~4096，与 scale 二选一）、plane、palette。
  目标超过 100 万格明确失败。

importMesh：
  实验性 OBJ；mode=surface 或 solid，scale 1~32。
  最多 10 万三角面、200 万体素。

分组与优先级：
  builder.setPriority(priority)
  builder.beginGroup(name?, options?)
  builder.endGroup()

散布与确定性随机：
  builder.scatter(x1,y,z1,x2,z2,density,types,options?)
  builder.scatter3D(x1,y1,z1,x2,y2,z2,density,types,options?)
  builder.randomAt(x,y,z,seed?)
  builder.pickAt(x,y,z,items,seed?)

常用细节：
  - setDoor 使用优先级 100，自动清出门前后两格，并显式写上下半门；facing 默认 south。
  - drawRoofBounds 当前只实现 style=straight；其它样式会明确报错。多边形屋顶用 drawPolyRoof。
  - drawPolyRoof 支持 cone / dome / curve / steep。
  - 几何方法可用 noise: { amount, scale, seed } 做确定性有机扰动。
  - drawHanging 常用 count / length / spread / sway。
  - setSign 接受 1~4 行；options.block 默认 oak_sign，options.waxed 控制涂蜡。
  - setNbt 支持普通 JS 值，也支持 __byte / __short / __long / __float / __double / __byteArray / __intArray 类型包装。
  - clear(区域) 用高优先级空气覆盖；clear() 清空全部内部状态。

禁用：
  Math.random、Date.now、new Date、performance.now、crypto 随机源。
  同位置同种子必须得到同结果；需要变化时用 randomAt / pickAt。`,
  },
  {
    id: 'build',
    title: '5. build：编译、校验与自检',
    body: `语法：
  mc-build build <script.js> -o <out.schem> [选项]

必填：
  <script.js>             JavaScript 或可擦除类型的 TypeScript 脚本
  -o, --out <file>       输出 .schem 路径；父目录自动创建

目标版本：
  --mc VERSION           Minecraft 版本，默认 1.21.11
  --data-version N       直接给 DataVersion；优先于 --mc

格式：
  --format schem|schem2   schem / v3 为 Sponge v3；schem2 / v2 为 Sponge v2
                         v2 供只认旧格式的工具使用

脚本执行：
  --timeout MS           脚本超时，默认 5000；超时是硬错误
  --infer-states         启用 L2 状态推断；JS 显式状态默认保留
  --import-root DIR      跨文件导入根目录（牢笼根），仅 build 支持；默认 CLI 运行目录，
                         相对路径按 CLI 当前目录解析；目标为符号链接时按真实路径作为
                         导入根；根内符号链接按真实路径判定，指向根外的引用被拒绝。
                         use() / pasteSchem / drawImage / importMesh 的路径仍相对
                         主脚本目录解析，只要求不越出此目录；主脚本目录必须位于此目录之内。

自检与图像：
  --no-selfcheck         关闭 SELFCHECK 与默认出图
  --views a,b,c          覆盖默认六视角；逗号分隔
  --ruler [STEP]         俯视图叠加坐标标尺
  --shots DIR            自检图片与 ASCII 输出目录
  --group-report         输出每组格数、palette、悬空、不连通和贴图审计
  --ground-seed x0,y0,z0,x1,y1,z1
                         声明“算地面”的矩形，可重复；用于浮空岛、飞廊；
                         不是 6 个数字时按用法错误退出 2，不运行脚本与自检
  --no-hanging-support   关闭 chain 只能从上方悬挂的语义检查

输出：
  --json                 输出结构化 JSON；脚本 console 收入 payload，不混进 stdout
  --manifest FILE        把与 --json 相同的结构化 JSON 写到文件（父目录自动创建），
                         含 selfcheck.images / selfcheck.asciiPath /
                         selfcheck.planPath / selfcheck.materials 等字段；
                         stdout 仍按是否加 --json 输出，两者可同时使用；
                         写入失败（如目标已是目录）以退出码 1 报错，已写出的产物不回滚
  不加 --json             输出人类可读 SELFCHECK、图片清单、分组报告
                         （不打印自动生成的图片/ASCII 路径；首行仍回显传入的 -o）

行为：
  - 空产出直接失败。
  - palette 非法直接失败，错误全部输出。非 minecraft: 命名空间先于方块名查找被拒绝，
    即使方块名与原版同名（custom:stone、custom:oak_stairs）也判非法；属性列表内及
    括号周围空白（如 oak_stairs?facing = east、facing=east, shape=straight）同样校验
    失败，退出 1 且不写出 .schem。
  - .schem 在校验通过后才写出。
  - 默认六视角：main / south / east / north / west / top。
  - 所有场景完整出图，不因体素数量自动删视角或跳过 ASCII。
  - 人类可读回执只列出视角、大小、哈希与覆盖率，不打印自动生成的图片/ASCII 路径；
    图片与 ASCII 的完整路径、材料清单（selfcheck.images / selfcheck.asciiPath /
    selfcheck.planPath / selfcheck.materials）在 --json 或 --manifest 的结构化结果里
    （编译或校验失败时不写 manifest；--no-selfcheck 时 selfcheck 为 null）。
  - 自检包抛错时不静默放行：stderr 输出 mc-build: 自检包出错（.schem 已写出）：...，
    退出码 1，不写 manifest、不输出成功回执或 JSON（.schem 已写出）。
  - --manifest 写入失败（如目标已是目录）时输出
    mc-build: 无法写 --manifest <路径>：<原因>，退出码 1，不打印堆栈；已写出的产物不回滚。
  - -o/--out 写入失败（目标为目录、父路径是普通文件等）与 --manifest 同风格：
    输出 mc-build: 无法写 <传入路径>：<原因>，退出码 1，不打印堆栈；已写出的产物不回滚。
  - .schem 写出与自检产物不变（写出仍只展开原版命名空间的裸名，不做部分状态补全）；
    emit 只在 blocks[].fullState 提供完整规范状态，blocks[].state 与 commands[].state
    保持蓝图原始状态串（属性列表空白去空白规范化除外），见 emit 章节。
  - --import-root 只支持 build；其它命令传入按用法错误退出 2（不执行命令）。
  - build 的 --import-root 缺值、空值或后接 - 开头参数按用法错误退出 2；目标不存在、
    不是目录或不可读（无法列出目录项）时单行 stderr 报错退出 1（如
    mc-build: --import-root 目录不存在：<dir> /
    mc-build: --import-root 需要目录：<dir>（不是目录） /
    mc-build: --import-root 无法读取目录 <dir>：<原因>；回显传入路径，不泄漏绝对路径、
    不打印堆栈）；目标为符号链接时按真实路径作为导入根（主脚本目录同样按真实路径比较）；
    根内符号链接按真实路径判定，指向根外的引用被拒绝；
    主脚本目录不在 --import-root 之内时编译失败退出 1。
  - 编译失败、use() / 素材读取失败、-o/--out 与 --manifest 写失败、--ground-seed 非法等
    错误文本回显调用方传入的相对路径或参数，不泄漏宿主绝对路径；目标/写入类错误单行
    输出到 stderr（--json 下同样不输出半成品 JSON），不打印堆栈。

示例：
  mc-build build house.js -o out/house.schem --mc 1.21.4 --views main,south,top --json
  mc-build build city.js -o out/city.schem --timeout 30000 --group-report --shots out/city-views
  mc-build build house.js -o out/house.schem --manifest out/house.json
  cd build/blueprints/house && mc-build build script.js -o plan.schem --import-root ../../..`,
  },
  {
    id: 'preview',
    title: '6. preview：相机、裁剪与 ASCII',
    body: `语法：
  mc-build preview <in.schem> [-o <out.png>] [选项]

输入输出：
  <in.schem>              必填
  -o, --out <file>        PNG 路径；只用 --ascii 时可省略

视角：
  --view NAME             预设视角：main / north / south / east / west / top / iso-nw 等
  --azimuth D             自定义方位角：0=北(-z)，90=东(+x)，180=南(+z)，270=西(-x)
  --elevation D           仰角：0=平视，90=俯视
  --eye x,y,z             自由相机眼睛世界坐标
  --target x,y,z          自由相机目标世界坐标

互斥：
  --view 不能与 --azimuth / --elevation / --orbit / --eye / --target 同用。
  --azimuth 与 --elevation 必须成对；--orbit 例外：只接受 --elevation 调俯仰（默认 30°）。
  --eye 与 --target 必须成对，且不能与视角角度类参数同用。
  --persp 只适用于等轴或自定义角度；立面与俯视预设会报错。
  --shift-x / --shift-y 同样只适用于等轴或自定义角度。

取景：
  --crop x0,y0,z0,x1,y1,z1
                         只渲染世界坐标盒，包含端点；自动处理起止顺序
  --zoom N                每格像素倍率；省略时自动适配 maxWidth / maxHeight
  --persp                 透视投影；默认正交
  --fov D                 视场角，20~100，默认 40；只影响透视
  --shift-x D             水平移镜，范围 -2~2
  --shift-y D             垂直移镜，范围 -2~2
  --ruler [STEP]          俯视图标尺；步长省略时按尺寸选 50/100

审查：
  --highlight-group NAME  橙色高亮指定分组
  --highlight-unconnected 红色高亮与地面不连通的格
  --highlight             高亮 .schem 中 lowConfidence 状态推断格
  --ascii                 输出完整 ASCII 侧影；不按固定行列数降采样
  --orbit N               环绕渲染 N 帧，2~72；输出 <base>.orbit00.png 等（可另给 --elevation）
  --json                  输出 JSON；包含 ascii 标志、完整 asciiText 与 shots 清单
  --manifest FILE         把与 --json 相同的结构化 JSON 写到文件（父目录自动创建），
                          含 out / asciiText / shots 等字段；shots 保留每张图的完整 path；
                          stdout 仍按是否加 --json 输出；写入失败（如目标已是目录）
                          以退出码 1 报错，已写出的产物不回滚

输出规则：
  - 必须给 -o 或 --ascii，否则用法错误。
  - 人类可读输出不打印自动生成的图片路径（单图只报字节数，转盘逐帧只报帧号、方位与仰角）；
    每张图的完整路径在 --json 或 --manifest 里。
  - --manifest 写入失败时输出 mc-build: 无法写 --manifest <路径>：<原因>，退出码 1，
    不打印堆栈；已写出的产物不回滚。
  - -o/--out 写入失败（目标为目录、父路径是普通文件等）与 --manifest 同风格：
    输出 mc-build: 无法写 <传入路径>：<原因>，退出码 1，不打印堆栈；已写出的产物不回滚。
  - 路径相关错误回显调用方传入的相对路径或参数，不泄漏宿主绝对路径。
  - PNG 保留完整几何；自动取景是等比缩放，不裁掉模型。
  - ASCII 侧影、立面、平面图都保留全部材料符号与图例。

示例：
  mc-build preview house.schem -o front.png --view south
  mc-build preview house.schem -o detail.png --crop 0,0,0,6,6,6 --persp --zoom 4 --ruler
  mc-build preview house.schem --view top --ascii
  mc-build preview house.schem -o orbit.png --orbit 12 --elevation 30
  mc-build preview house.schem -o front.png --view south --manifest out/preview.json`,
  },
  {
    id: 'check',
    title: '7. check：文件与 palette 校验',
    body: `语法：
  mc-build check <in.schem> [--json]

作用：
  - 读取 .schem。
  - 校验 VoxelGrid 结构不变量。
  - 用目标 DataVersion 对应的 minecraft-data 校验每个 palette 状态；只接受原版命名空间，
    非 minecraft: 命名空间先于方块名查找被拒绝，即使与原版方块同名（custom:stone、
    custom:oak_stairs）也判非法；属性列表内及括号周围空白同样判非法。
  - 输出尺寸、origin、palette 大小、非空气格数、不同状态数、非法状态总数与全部非法明细。

选项：
  --json                  结构化输出；invalidCount 与 invalid 都是全量

退出码：
  0  全部合法
  1  文件读取失败或存在非法状态

注意：
  check 不替代 SELFCHECK。它主要回答“方块状态是否合法”，不判断建筑是否悬空、是否连通、是否好看。

示例：
  mc-build check out/house.schem
  mc-build check out/house.schem --json`,
  },
  {
    id: 'assets',
    title: '8. assets：扫描构件库与成品',
    body: `语法：
  mc-build assets <dir> [--json]

作用：
  扫描目录中的 JavaScript / TypeScript 构件库与 .schem 成品，输出：
  - defineComponent 构件名称、尺寸、格数、锚点与依赖。
  - .schem 成品尺寸、origin、palette 与材料统计。

选项：
  --json                  结构化资产清单

输出：
  人类可读首行回显调用方传入的目录参数（不展开成绝对路径）；
  .schem 读取失败与库导入失败的错误也回显调用方相对路径，不泄漏宿主绝对路径；
  --json 结构化清单的结构与语义不变。

目标错误与退出码：
  目标不存在/不是目录/不可读时单行输出到 stderr，退出码 1，不打印堆栈、不泄漏绝对路径；
  --json 下致命错误同样走单行 stderr，不输出半成品 JSON：
    不存在：mc-build: 目录不存在：<dir>
    不是目录：mc-build: assets 需要目录：<dir>（不是目录）
    不可读：mc-build: assets 无法读取目录 <dir>：<原因>
  缺少 <dir> 参数属于用法错误，退出码 2；目录内个别文件解析失败不算命令失败（退出 0，
  失败项记在清单里）。

用法：
  先用 assets 找可复用资产，再在脚本里 use('./lib.js') 或 pasteSchem('./asset.schem', x,y,z)。

示例：
  mc-build assets ./assets --json
  mc-build assets ./bots/alice/build/blueprints`,
  },
  {
    id: 'emit',
    title: '9. emit：生成施工计划',
    body: `语法：
  mc-build emit <in.schem> [选项]

作用：
  把 .schem 翻译成两种消费者共用的计划：
  - 命令执行器：/fill + /setblock。
  - 手工执行器：逐块放置所需的方块清单与统计。

选项：
  --origin x,y,z          局部 (0,0,0) 的世界坐标；默认使用 .schem origin
  --clear-air             空气也写入，用于清场；所有空气变体（air / cave_air / void_air
                          及其 minecraft: 前缀写法）统一为 minecraft:air；默认只写非空气
  --max-fill N            单条 /fill 的方块上限，默认 32768
  -o, --out FILE          同时把完整计划写为 JSON 文件；写入失败输出
                          mc-build: 无法写 <传入路径>：<原因>，退出码 1，不打印堆栈，
                          已写出的产物不回滚
  --json                  stdout 输出完整计划

输出：
  ok                       全部命令不超过 256 字符时为 true；存在超长命令时为 false
  commands                 命令数组，每项 { text, state, region }
                           text：命令文本，状态串保持蓝图原始写法（可能只写了部分属性，
                                 不把默认属性写进命令；属性列表空白按去空白规范化）；
                                 长度与 256 限制按 text 计
                           state：原始状态串（与 text 中的状态部分相同，不做补全；
                                  属性列表空白去空白规范化）
                           region：作用区域（含端点）
  blocks                   方块清单，每项 { x, y, z, state, fullState, entity? }
                           state：蓝图原始状态串（可能只声明部分属性；属性列表空白
                                  去空白规范化）
                           fullState：补全全部属性与默认值后的完整规范状态
  stats                    格数、原始状态去重数 states、fill/setblock 数、
                           最长命令 maxCommandLength、maxCommandChars（原版上限 256）、
                           tooLong 计数等
  forceload                命令执行器需要的区块范围
  tooLong                  超过 256 字符的命令文本列表

状态字段语义：
  commands[].text、commands[].state 与 blocks[].state 都保持蓝图原始状态串（可能只声明
  部分属性）；除 --clear-air 对空气的统一外，唯一规范化例外是属性列表空白：外部未校验
  .schem 的状态在括号两侧或属性列表内带空白（如 oak_stairs[facing = east]）时，emit 先
  去空白（oak_stairs[facing=east]）再进入命令文本、state、fullState、分组与 stats.states，
  仅空白不同的写法合并为同一分组，保证属性列表空白不进入命令（不产出由此导致的含空格
  无效命令）；build 校验层直接拒绝这类状态，退出 1 且不写出 .schem。
  命令按原始状态文本分组：原始写法不同的状态不合并；stats.states 统计原始状态去重数。
  --clear-air：所有空气变体（minecraft:air / minecraft:cave_air / minecraft:void_air
  及 air / cave_air / void_air 裸名写法）在 commands[].text、commands[].state、
  blocks[].state / fullState、分组与 stats.states 统计中统一为 minecraft:air 并合并为
  同一组；stats.air / nonAir / cells 口径不变。非 --clear-air 仍跳过空气（stats.air 照常
  计数，但不进入命令、方块清单与 stats.states）。
  blocks[].fullState 补全全部属性与默认值：属性顺序按目标版本方块数据（minecraft-data）
  的属性顺序，已写出的合法属性值保留，其余补默认值。
  下游做声明属性的子集比较时用原始 state，不把游戏自动计算的属性（楼梯 shape、
  waterlogged、栅栏/红石连接、树叶 distance 等）当硬目标；
  需要完整状态的消费者（如下游施工前快照）用 fullState。
  fullState 补全只认原版命名空间（minecraft: 或无命名空间）：目标 DataVersion 缺失
  或不认识、未知方块、未知或非法属性、非 minecraft: 命名空间时 fullState === state，
  不崩溃、不猜测。
  这一补全只作用于 emit 计划的 fullState；.schem 写出与自检产物不变
  （写出只对原版命名空间的裸名做默认展开，不做部分状态补全）。

退出码：
  0  成功生成施工计划（即使 ok=false、tooLong 非空）
  1  读取 .schem 失败，或 -o/--out 写入失败（单行 mc-build: 无法写 <传入路径>：<原因>，
     不打印堆栈；已写出的产物不回滚）
  2  用法错误（如 --origin / --max-fill 非法或缺少参数）

协议限制：
  原版聊天命令最长 256 字符。超长命令不会截断：仍生成计划并以退出码 0 结束，
  由计划内的 ok: false、tooLong 列表、stats.maxCommandChars / stats.maxCommandLength
  表达不可执行性（人类可读输出首行显示 FAIL emit 并提示超过 256）。
  单条 /fill 默认最多 32768 方块；调大 --max-fill 不能绕过原版硬限制。

示例：
  mc-build emit house.schem --origin 100,64,200 --json
  mc-build emit house.schem --origin 100,64,200 --clear-air --max-fill 16384 -o plan.json`,
  },
  {
    id: 'selfcheck',
    title: '10. SELFCHECK：客观检查与视觉审查',
    body: `SELFCHECK 每次 build 默认运行，同时给出客观结论、坐标簇、PNG、ASCII 和平面图。

错误：
  - palette 非法。
  - 产出 0 格。
  - 与地面完全不连通（detached）。
  - 渲染覆盖率异常。
  - 两次渲染哈希不一致。
  - 未知视角。
  - 自检包自身抛错（如 --shots 目标不可写）：build 退出码 1，.schem 已写出，
    不写 manifest、不输出成功回执或 JSON。

提示：
  - 下方直接无支撑：挑檐、悬挑常见，不一定是错误。
  - 楼梯下方无支撑：区分外沿与内部；JS 显式状态不受朝向推断影响。
  - chain 被柱子从下面顶住：物理语义可疑。
  - 对角搭桥、单面悬挂：观感提示。

坐标：
  所有异常簇使用世界坐标（局部 + origin），可直接交给 preview --crop。

图像：
  默认 main / south / east / north / west / top。
  PNG 顶部事实栏包含网格、非空气格数、材料数、悬空、楼梯、不连通。
  ASCII 侧影与平面图用于无图调用方。
  人类可读回执只给视角、体积、哈希与覆盖率，不打印自动生成的图片/ASCII 路径；
  图片与 ASCII 的完整路径、材料清单（selfcheck.images / selfcheck.asciiPath /
  selfcheck.planPath / selfcheck.materials）见 --json 或 --manifest 的结构化结果。

地面声明：
  浮空岛、飞廊等作品可用 --ground-seed 声明哪些矩形算地面。
  多次 --ground-seed 可取并集。
  --ground-seed 不是 6 个数字 x0,y0,z0,x1,y1,z1 时按用法错误退出 2（不运行脚本与自检）。

通过标准：
  finish 类调用应同时满足“客观错误为 0”和“视觉审查通过”。SELFCHECK OK 不代表门窗、比例、动线一定合理。`,
  },
  {
    id: 'reuse',
    title: '11. 构件、资产与大型场景复用',
    body: `目标：
  把可复用部分拆成小资产，避免每次重写，也避免单个脚本过大超时。

代码导入：
  const lib = use('./lib.js');
  use / pasteSchem / drawImage / importMesh 共用同一路径规则：相对主脚本目录解析，
  不许越出导入根（默认 CLI 运行目录；仅 build 支持 --import-root DIR 指定导入根，
  可设为工作区根，目标为符号链接时按真实路径解析，例如在 build/blueprints/house 下
  use('../../library/helper.js') 与 builder.pasteSchem('../../library/part.schem', ...)），
  且主脚本目录必须位于导入根之内；根内符号链接按真实路径判定，指向根外的引用被拒绝。
  同文件只执行一次；支持 .js 与可擦除类型的 .ts。

定义构件：
  builder.defineComponent('window', (b) => {
    b.fill(0, 0, 0, 2, 2, 1, 'glass_pane');
  }, { size: { x: 2, y: 2, z: 1 }, anchor: 'bottom' });
  构件回调必须使用参数 b（局部坐标 builder），不要使用全局 builder；全局 builder 会绕过构件的坐标与嵌套保护。

摆放：
  builder.placeComponent('window', 4, 1, 2, {}, { rotateY: 90 });

查询：
  builder.listComponents()
  builder.getComponent(name)

粘贴 .schem：
  builder.pasteSchem('./gate.schem', 10, 0, 0);
  builder.pasteSchem('./tower.schem', [[0,0,0],[20,0,0],[40,0,0]], { rotateY: 90 });

pasteSchem 选项：
  rotateY=0|90|180|270
  anchor=origin|center|bottom
  strict=true（默认）；被高优先级挡住时硬报错并给坐标
  strict=false 时允许丢格，但会记录完整审计与告警

优先级组合：
  地形建议 priority 10；建筑结构 50~100；装饰可更高或更低，按覆盖意图明确设置。

推荐资产管线：
  1. 小组件单独编译成 .schem。
  2. 用 assets 扫描确认尺寸、palette、锚点。
  3. 大场景脚本只负责 pasteSchem / placeComponent / 分组。
  4. 最终 build 一次，检查 SELFCHECK 与性能。`,
  },
  {
    id: 'errors',
    title: '12. 错误、退出码与排错',
    body: `用法错误（退出码 2）：
  - 未知命令或未知教程章节。
  - 必填参数缺失（含 assets 缺少 <dir>）。
  - 互斥参数同时出现。
  - 未知 flag。
  - preview 既没有 -o 也没有 --ascii。
  - emit 的 --origin / --max-fill 等参数非法。
  - build 的 --ground-seed 不是 6 个数字 x0,y0,z0,x1,y1,z1（在运行脚本与自检前判非法，
    不写出 .schem、不写 manifest）。
  - build 的 --import-root 缺值、空值或后接 - 开头参数（按用法错误退出 2）。
  - 非 build 命令使用 --import-root（仅 build 支持，如 preview / check / assets / emit /
    tutorial / help；按用法错误退出 2，不执行命令）。

编译/校验/读写失败或自检包出错（退出码 1）：
  - 脚本抛异常或超过 --timeout。
  - 产出 0 格。
  - 方块名或状态非法（含非 minecraft: 命名空间：custom:stone、custom:oak_stairs 等即使
    与原版方块同名也在方块名查找前被拒绝；属性列表内及括号周围空白：facing = east、
    facing=east, shape=straight 等）。
  - .schem 打不开或读取失败（含 preview / check / emit）。
  - assets 目标不存在/不是目录/不可读：单行 stderr 报错（如
    mc-build: assets 需要目录：<dir>（不是目录）；不存在为 mc-build: 目录不存在：<dir>；
    不可读为 mc-build: assets 无法读取目录 <dir>：<原因>），退出码 1，不打印堆栈、
    不泄漏绝对路径；--json 下致命错误同样走单行 stderr，不输出半成品 JSON。
  - build 的 --import-root 不存在/不是目录/不可读：单行 stderr 报错（如
    mc-build: --import-root 目录不存在：<dir>；不是目录为
    mc-build: --import-root 需要目录：<dir>（不是目录）；不可读（无法列出目录项）为
    mc-build: --import-root 无法读取目录 <dir>：<原因>），退出码 1，不打印堆栈、
    不泄漏绝对路径；符号链接按真实路径作为导入根；根内符号链接按真实路径判定，
    指向根外的引用被拒绝；主脚本目录不在 --import-root 之内也以编译失败退出 1。
  - 自检包抛错：stderr 输出 mc-build: 自检包出错（.schem 已写出）：...，退出码 1，
    不写 manifest、不输出成功回执或 JSON（.schem 已写出）。
  - --manifest 写入失败（如目标已是目录或无权限）：stderr 输出
    mc-build: 无法写 --manifest <路径>：<原因>，退出码 1，不打印堆栈；已写出的产物不回滚。
  - -o/--out 写入失败（build / preview / emit；目标为目录、父路径是普通文件等）：
    与 --manifest 同风格，stderr 输出 mc-build: 无法写 <传入路径>：<原因>，退出码 1，
    不打印堆栈、不泄漏绝对路径；已写出的产物不回滚。

不是失败：
  - emit 命令超过 256 字符：计划照常生成且退出码为 0，ok=false，超长命令列在 tooLong，
    由 stats.maxCommandChars / stats.maxCommandLength 表达不可执行性。
  - assets 目录内个别 .schem 或构件库解析失败：命令仍退出 0，失败项记在清单里。

路径回显：
  路径相关错误回显调用方传入的相对路径或参数，不泄漏宿主绝对路径；
  回显本身不改变错误语义与退出码：
  - 编译失败：回显脚本路径。
  - use() 找不到文件或越界、pasteSchem / drawImage / importMesh 读取失败：
    回显传入的相对路径及相对主脚本目录解析出的路径。
  - 自检包错误与 --manifest 写入失败（含父目录创建失败）：回显传入的
    --shots / --manifest 路径。
  - assets：人类可读首行、.schem 读取失败与库导入失败的错误回显传入的目录参数
    与相对路径（--json 结构与语义不变）；目标不存在/不是目录/不可读同样回显目录参数。
  - -o/--out 写入失败（build / preview / emit）：回显传入的路径（preview --orbit 回显
    派生的帧路径）。
  - --ground-seed 非法：回显收到的参数值。
  - --import-root 目标错误及主脚本目录越界：回显传入的目录参数 / 脚本路径。

常见问题：
  1. 未知方块：检查拼写、命名空间与目标 MC 版本；命名空间只认原版，非 minecraft: 一律非法（即使与原版同名），属性列表内及括号周围不能有空白；不要期待自动替换。
  2. 空产出：检查循环边界；fill 使用半开区间。
  3. 悬空：看 SELFCHECK 世界坐标，preview --crop 放大；确认是设计意图再加 ground-seed / markLegalOverhang。
  4. 不连通：检查墙体是否把空间封死，或建筑是否真的脱离地面。
  5. 楼梯朝向不对：显式写 facing；需要推断时加 --infer-states，再用 --highlight 审查 lowConfidence。
  6. 图像太小/太大：用 --crop 与 --zoom；不要只靠默认自动取景。
  7. --json 解析失败：确认没有把脚本 console 混进 stdout；build --json 会把它放进 payload。
  8. 脚本超时：拆资产、减少逐格噪声、调大 --timeout；不要掩盖性能问题。
  9. 随机结果变化：替换 Math.random / Date / performance 为 randomAt / pickAt。
  10. 命令超长：emit 仍退出 0，以计划内 ok=false 与 tooLong 判定；拆小 fill、调整原点或建筑尺寸，不能截断命令。
  11. 写产物失败：检查 -o / --manifest 目标是否为目录或父路径是普通文件；退出码 1，不回滚已写出的其它产物。
  12. 跨目录导入被拒（越出牢笼根目录）：导入根默认是 CLI 运行目录；要引用兄弟目录的构件库或成品，用 build --import-root 指定包含主脚本目录与目标目录的根（如工作区根）；主脚本目录必须在导入根之内。

查询更多：
  mc-build tutorial --list
  mc-build tutorial errors
  mc-build build --help
  mc-build help preview`,
  },
];

export const TUTORIAL_HELP = `mc-build tutorial —— 命令行内置完整教程

用法：
  mc-build tutorial             输出完整教程
  mc-build tutorial --list      列出全部章节 id 与标题
  mc-build tutorial <章节 id>   输出指定章节
  mc-build tutorial --help      显示本帮助

章节：
  overview / quickstart / coordinates / builder-api
  build / preview / check / assets / emit
  selfcheck / reuse / errors

示例：
  mc-build tutorial builder-api
  mc-build tutorial preview
  mc-build help build`;

const CHAPTER_BY_ID = new Map(TUTORIAL_CHAPTERS.map((chapter) => [chapter.id, chapter]));
const COMMAND_CHAPTER = {
  build: 'build',
  preview: 'preview',
  check: 'check',
  assets: 'assets',
  emit: 'emit',
};

export function listTutorialChapters() {
  return TUTORIAL_CHAPTERS.map((chapter) => `${chapter.id.padEnd(14)} ${chapter.title}`).join('\n');
}

export function renderTutorial(chapterId) {
  if (chapterId == null || chapterId === '') {
    return TUTORIAL_CHAPTERS.map((chapter) => `# ${chapter.title}\n\n${chapter.body}`).join('\n\n');
  }
  const chapter = CHAPTER_BY_ID.get(chapterId);
  if (chapter == null) throw new Error(`未知教程章节：${chapterId}`);
  return `# ${chapter.title}\n\n${chapter.body}`;
}

export function renderCommandHelp(command) {
  if (command === 'tutorial') return TUTORIAL_HELP;
  const chapterId = COMMAND_CHAPTER[command];
  if (chapterId == null) throw new Error(`未知命令：${command}`);
  return renderTutorial(chapterId);
}

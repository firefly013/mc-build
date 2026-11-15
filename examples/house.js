/* 江南小筑 —— 一座带院墙与门廊的两层小楼 */
builder.fill(-2, 0, -2, 17, 0, 17, 'stone_bricks');

// 院墙
builder.walls(-2, 1, -2, 17, 3, 17, 'bricks');
builder.fill(-2, 1, -2, 17, 3, -2, 'bricks');
builder.setDoor(7, 1, 16, 'dark_oak_door?facing=south');

// 主体：两层
builder.fill(2, 1, 2, 13, 1, 13, 'spruce_planks');
builder.walls(2, 2, 2, 13, 8, 13, 'white_terracotta');
builder.setDoor(7, 2, 13, 'spruce_door?facing=south');
builder.fill(3, 4, 13, 12, 4, 13, 'spruce_planks');
builder.fill(4, 5, 13, 6, 6, 13, 'glass_pane');
builder.fill(9, 5, 13, 11, 6, 13, 'glass_pane');

// 隔层地板 + 二层窗
builder.fill(2, 5, 2, 13, 5, 13, 'dark_oak_planks');
builder.fill(4, 7, 2, 6, 8, 2, 'glass_pane');
builder.fill(9, 7, 2, 11, 8, 2, 'glass_pane');
builder.fill(2, 7, 5, 2, 8, 6, 'glass_pane');
builder.fill(2, 7, 9, 2, 8, 10, 'glass_pane');

// 庑殿式屋顶（举架：檐口缓、近脊陡）
builder.drawRoofBounds(1, 8, 1, 14, 14, 4, 'straight', 'dark_oak_stairs', {
  gable: 'dark_oak_planks',
});

// 正脊与鸱吻
builder.fill(6, 12, 7, 9, 12, 8, 'dark_oak_slab');

// 门前石阶与灯
builder.fill(6, 1, 14, 9, 1, 15, 'stone_brick_slab');
builder.set(3, 1, 13, 'lantern');
builder.set(12, 1, 13, 'lantern');

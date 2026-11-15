/**
 * OBJ 三角网格加载（实验性，M5）——只支持 `v` 顶点与 `f` 面（四边形按扇形三角化；
 * 忽略 vn/vt/材质/usemtl）。路径牢笼与其它素材导入共用（宿主侧解析，沙箱无 fs）。
 */
import { readFileSync } from 'node:fs';

export function loadObjTriangles(path) {
  const text = readFileSync(path, 'utf8');
  const verts = [];
  const tris = [];
  const resolveIdx = (tok, n) => {
    const i = parseInt(tok.split('/')[0], 10);
    if (!Number.isFinite(i) || i === 0) throw new Error(`OBJ 面索引非法: ${tok}`);
    const idx = i > 0 ? i - 1 : n + i;
    if (idx < 0 || idx >= n) throw new Error(`OBJ 面索引越界: ${tok}（顶点数 ${n}）`);
    return idx;
  };
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const parts = s.split(/\s+/);
    if (parts[0] === 'v') {
      const x = Number(parts[1]), y = Number(parts[2]), z = Number(parts[3]);
      if (![x, y, z].every(Number.isFinite)) throw new Error(`OBJ 顶点非法: ${s}`);
      verts.push([x, y, z]);
    } else if (parts[0] === 'f') {
      const idx = parts.slice(1).map((t) => resolveIdx(t, verts.length));
      if (idx.length < 3) throw new Error(`OBJ 面至少 3 个顶点: ${s}`);
      for (let i = 1; i + 1 < idx.length; i++) tris.push([idx[0], idx[i], idx[i + 1]]);
    }
  }
  if (!verts.length) throw new Error('OBJ 里没有顶点（只支持 v + f 的简单 OBJ）');
  if (!tris.length) throw new Error('OBJ 里没有面（只支持 v + f 的简单 OBJ）');
  return { vertices: verts, triangles: tris };
}

export default { loadObjTriangles };

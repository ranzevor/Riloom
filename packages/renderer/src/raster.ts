import type { EvaluatedMesh, Triangle, Vec2 } from "@riloom/contracts";
import {
  exactBarycentric,
  geometryLimit,
  orient,
  unit,
  units,
} from "@riloom/core";
import type { ViewTransform } from "./index.js";

function edge(a: Vec2, b: Vec2) {
  const dx = b[0] - a[0],
    dy = b[1] - a[1];
  // Positive winding in the downward-facing project plane. Only one neighbor
  // owns a shared edge, including after the whole surface is mirrored.
  const included = dy < 0 || (dy === 0 && dx > 0);
  return (x: number, y: number) => {
    const l = dx * (y - a[1]),
      r = dy * (x - a[0]);
    const value = l - r;
    if (
      Number.isFinite(value) &&
      Math.abs(value) >
        Math.max(1e-291, 8 * Number.EPSILON * (Math.abs(l) + Math.abs(r)))
    )
      return value;
    if ((dx === 0 && x === a[0]) || (dy === 0 && y === a[1]))
      return included ? 0 : -1;
    const sign = orient(a, b, [x, y]);
    if (sign === 0) return included ? 0 : -1;
    return sign < 0 ? -1 : NaN;
  };
}
function texel(position: number, size: number) {
  return Math.max(0, Math.min(size - 1, Math.floor(position)));
}
function triangleSampler(
  m: EvaluatedMesh,
  [i, j, k]: Triangle,
  width: number,
  height: number,
) {
  const sign = orient(m.vertices[i]!, m.vertices[j]!, m.vertices[k]!);
  if (!sign) return;
  if (sign < 0) [j, k] = [k, j];
  const a = m.vertices[i]!,
    b = m.vertices[j]!,
    c = m.vertices[k]!;
  const s = m.uv[i]!,
    t = m.uv[j]!,
    u = m.uv[k]!;
  // Constant UV components often sit on an integer boundary for the
  // entire triangle. Resolve them once, including the clamped endpoint.
  function constantAddress(axis: 0 | 1, size: number) {
    if (s[axis] !== t[axis] || s[axis] !== u[axis]) return;
    return texel(Number((units(s[axis]) * BigInt(size)) / unit), size);
  }
  const fixedX = constantAddress(0, width),
    fixedY = constantAddress(1, height);
  const bc = edge(b, c),
    ca = edge(c, a),
    ab = edge(a, b);
  return {
    left: Math.min(a[0], b[0], c[0]),
    right: Math.max(a[0], b[0], c[0]),
    top: Math.min(a[1], b[1], c[1]),
    bottom: Math.max(a[1], b[1], c[1]),
    sample(x: number, y: number) {
      const wa = bc(x, y);
      if (wa < 0) return -1;
      const wb = ca(x, y);
      if (wb < 0) return -1;
      const wc = ab(x, y);
      if (wc < 0) return -1;
      const total = wa + wb + wc;
      const v = wb / total,
        w = wc / total;
      let exact: ReturnType<typeof exactBarycentric>;
      function address(axis: 0 | 1, size: number) {
        const position =
          (s[axis] + v * (t[axis] - s[axis]) + w * (u[axis] - s[axis])) * size;
        if (
          Number.isFinite(total) &&
          Math.abs(Math.round(position) - position) > 8 * Number.EPSILON * size
        )
          return texel(position, size);
        // An integer boundary and its immediate predecessor can use different
        // texels. Resolve the side without rounding normalized UV first.
        exact ??= exactBarycentric([a, b, c], [x, y])!;
        const { weights, denominator } = exact;
        const value =
          weights[0]! * units(s[axis]) +
          weights[1]! * units(t[axis]) +
          weights[2]! * units(u[axis]);
        return texel(
          Number((value * BigInt(size)) / (denominator * unit)),
          size,
        );
      }
      const tx = fixedX ?? address(0, width);
      const ty = fixedY ?? address(1, height);
      return ty * width + tx;
    },
  };
}

export function meshTexels(
  m: EvaluatedMesh,
  width: number,
  height: number,
  x: number,
  y: number,
  view?: ViewTransform,
) {
  if (view) {
    x = (Math.floor(x) + 0.5 - view.x) / view.scale;
    y = (Math.floor(y) + 0.5 - view.y) / view.scale;
  }
  const hits: number[] = [];
  for (const tri of m.triangles) {
    const f = triangleSampler(m, tri, width, height);
    if (!f || x < f.left || x > f.right || y < f.top || y > f.bottom) continue;
    const at = f.sample(x, y);
    if (at >= 0) hits.push(at);
  }
  return hits;
}

// Rasterize only the visible rectangle. The GPU receives lossless integer
// source addresses, not rounded copies of the model's coordinates. Extra
// pages preserve triangle order at folded or overlapping surfaces.
export function rasterize(
  mesh: EvaluatedMesh,
  width: number,
  height: number,
  view: ViewTransform,
) {
  const { x, y, scale } = view;
  let left = view.width,
    right = 0,
    top = view.height,
    bottom = 0;
  for (const [px, py] of mesh.vertices) {
    left = Math.min(left, Math.floor(x + scale * px));
    right = Math.max(right, Math.ceil(x + scale * px));
    top = Math.min(top, Math.floor(y + scale * py));
    bottom = Math.max(bottom, Math.ceil(y + scale * py));
  }
  left = Math.max(0, left);
  top = Math.max(0, top);
  right = Math.min(view.width, right);
  bottom = Math.min(view.height, bottom);
  const w = right - left,
    h = bottom - top;
  if (w <= 0 || h <= 0) return;
  const pages: Uint32Array[] = [];
  let work = 0;
  const size = w * h;
  for (const tri of mesh.triangles) {
    const f = triangleSampler(mesh, tri, width, height);
    if (!f) continue;
    const x0 = Math.max(left, Math.floor(x + scale * f.left)),
      x1 = Math.min(right, Math.ceil(x + scale * f.right));
    const y0 = Math.max(top, Math.floor(y + scale * f.top)),
      y1 = Math.min(bottom, Math.ceil(y + scale * f.bottom));
    if (x0 >= x1 || y0 >= y1) continue;
    work += (x1 - x0) * (y1 - y0);
    if (work > 64_000_000)
      geometryLimit(mesh.id, "网格覆盖超出预算，请缩小视口或简化重叠面片");
    for (let row = y0; row < y1; row++) {
      const py = (row + 0.5 - y) / scale;
      for (let col = x0; col < x1; col++) {
        const at = f.sample((col + 0.5 - x) / scale, py);
        if (at < 0) continue;
        const index = (row - top) * w + col - left;
        let n = 0;
        while (n < pages.length && pages[n]![index] !== 0) n++;
        if (n === pages.length) {
          if ((n + 1) * size > 24_000_000 || n >= 128)
            geometryLimit(mesh.id, "变形后面片重叠超出视口预算");
          pages.push(new Uint32Array(size));
        }
        pages[n]![index] = at + 1;
      }
    }
  }
  return { left, top, width: w, height: h, pages };
}

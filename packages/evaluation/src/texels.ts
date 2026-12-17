import type { EvaluatedMesh, Triangle, Vec2 } from "@riloom/contracts";
import { exactBarycentric, orient, unit, units } from "@riloom/core";
import type { ViewTransform } from "./composite.js";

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
export function triangleSampler(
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

// Inspecting an entire canvas repeatedly samples the same scanline. Prepare
// triangle samplers once and retain face order when narrowing to that row.
export function meshRows(
  mesh: EvaluatedMesh,
  width: number,
  height: number,
  view?: ViewTransform,
) {
  const faces = mesh.triangles.flatMap((t) => {
    const sample = triangleSampler(mesh, t, width, height);
    return sample ? [sample] : [];
  });
  let previousY = NaN,
    row: typeof faces = [];
  return (x: number, y: number) => {
    if (view) {
      x = (Math.floor(x) + 0.5 - view.x) / view.scale;
      y = (Math.floor(y) + 0.5 - view.y) / view.scale;
    }
    if (previousY !== y) {
      row = faces.filter((f) => y >= f.top && y <= f.bottom);
      previousY = y;
    }
    const hits: number[] = [];
    for (const f of row) {
      if (x < f.left || x > f.right) continue;
      const hit = f.sample(x, y);
      if (hit >= 0) hits.push(hit);
    }
    return hits;
  };
}

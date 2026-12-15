import type {
  Mesh,
  RemeshInput,
  Triangle,
  Vec2,
  VertexSource,
} from "@riloom/contracts";
import {
  type GeometryBudget,
  absInt,
  gcdInt,
  geometryError,
  geometryLimit,
  ratio,
  unit,
  units,
} from "@riloom/core";

// Homogeneous rational points. All topology and coverage predicates run in
// the undeformed source surface, including intersections on shared edges.
export type HPoint = [bigint, bigint, bigint];
export type Face = [HPoint, HPoint, HPoint];
type Fraction = [bigint, bigint];
function normal(x: bigint, y: bigint, w: bigint): HPoint {
  if (w < 0n) {
    x = -x;
    y = -y;
    w = -w;
  }
  const d = gcdInt(gcdInt(x, y), w);
  return [x / d, y / d, w / d];
}
const lift = ([x, y]: Vec2) => normal(units(x), units(y), unit);
export const coordinates = ([x, y, w]: HPoint): Vec2 => [
  ratio(x, w),
  ratio(y, w),
];
function det(a: HPoint, b: HPoint, c: HPoint): bigint {
  return (
    a[0] * (b[1] * c[2] - b[2] * c[1]) -
    a[1] * (b[0] * c[2] - b[2] * c[0]) +
    a[2] * (b[0] * c[1] - b[1] * c[0])
  );
}
function sign(t: Face) {
  return det(...t);
}
function add(a: Fraction, b: Fraction): Fraction {
  const v = a[0] * b[1] + b[0] * a[1],
    w = a[1] * b[1],
    d = gcdInt(v, w);
  return [v / d, w / d];
}
function area(points: HPoint[]): Fraction {
  let sum: Fraction = [0n, 1n];
  for (let i = 1; i + 1 < points.length; i++) {
    const a = points[0]!,
      b = points[i]!,
      c = points[i + 1]!;
    sum = add(sum, [absInt(det(a, b, c)), a[2] * b[2] * c[2]]);
  }
  return sum;
}
export function same(a: HPoint, b: HPoint) {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}
function edgeIntersection(a: HPoint, b: HPoint, da: bigint, db: bigint) {
  return normal(
    a[0] * db - b[0] * da,
    a[1] * db - b[1] * da,
    a[2] * db - b[2] * da,
  );
}
function clip(subject: HPoint[], face: Face): HPoint[] {
  const side = sign(face) > 0n ? 1n : -1n;
  let path = subject;
  for (let i = 0; i < 3; i++) {
    if (path.length < 3) return [];
    const a = face[i]!,
      b = face[(i + 1) % 3]!;
    let previous = path.at(-1)!,
      d = det(a, b, previous) * side;
    const next: HPoint[] = [];
    for (const p of path) {
      const v = det(a, b, p) * side;
      if ((d < 0n && v > 0n) || (d > 0n && v < 0n))
        next.push(edgeIntersection(previous, p, d, v));
      if (v >= 0n) next.push(p);
      previous = p;
      d = v;
    }
    path = next;
  }
  return path.length >= 3 && area(path)[0] > 0n ? path : [];
}
export function barycentric(face: Face, p: HPoint): Triangle {
  const [a, b, c] = face,
    D = sign(face) * p[2];
  return [
    ratio(det(p, b, c) * a[2], D),
    ratio(det(a, p, c) * b[2], D),
    ratio(det(a, b, p) * c[2], D),
  ];
}
function faceOf(vertices: HPoint[], indices: Triangle, id: string): Face {
  if (
    indices.some((i) => !Number.isInteger(i) || !vertices[i]) ||
    new Set(indices).size !== 3
  )
    geometryError(id, "重布网三角索引无效", { indices });
  return [vertices[indices[0]]!, vertices[indices[1]]!, vertices[indices[2]]!];
}
function origin(
  m: Mesh,
  source: VertexSource,
): { indices: number[]; weights: number[] } {
  if ("vertex" in source) {
    if (!m.vertices[source.vertex])
      geometryError(m.id, "来源顶点不存在", { vertex: source.vertex });
    return { indices: [source.vertex], weights: [1] };
  }
  const triangle = m.triangles[source.triangle];
  if (!triangle)
    geometryError(m.id, "来源三角形不存在", { triangle: source.triangle });
  if (
    source.weights.length !== 3 ||
    source.weights.some((w) => !Number.isFinite(w) || w < 0 || w > 1) ||
    Math.abs(source.weights.reduce((a, b) => a + b, 0) - 1) > 8 * Number.EPSILON
  )
    geometryError(m.id, "来源权重必须非负且总和为 1");
  return { indices: triangle, weights: source.weights };
}
function newPoint(m: Mesh, s: VertexSource, old: Face[]): HPoint {
  const { indices, weights } = origin(m, s);
  if ("triangle" in s && !sign(old[s.triangle]!))
    geometryError(m.id, "不能在退化面片上定位新顶点", { triangle: s.triangle });
  if ("vertex" in s) return lift(m.vertices[s.vertex]!);
  let x = 0n,
    y = 0n,
    total = 0n;
  weights.forEach((w, i) => {
    const weight = units(w),
      p = m.vertices[indices[i]!]!;
    x += weight * units(p[0]);
    y += weight * units(p[1]);
    total += weight;
  });
  return normal(x, y, total * unit);
}

export function transfer(
  m: Mesh,
  s: VertexSource,
  data: readonly Vec2[],
): Vec2 {
  const { indices, weights } = origin(m, s);
  if ("vertex" in s) return [...data[s.vertex]!] as Vec2;
  let x = 0n,
    y = 0n,
    total = 0n;
  for (let i = 0; i < indices.length; i++) {
    const w = units(weights[i]!),
      p = data[indices[i]!]!;
    x += w * units(p[0]);
    y += w * units(p[1]);
    total += w;
  }
  return [ratio(x, total * unit), ratio(y, total * unit)];
}
export function transferOffsets(
  m: Mesh,
  sources: VertexSource[],
  data: number[],
) {
  const pairs = m.vertices.map((_, i): Vec2 => [
    data[2 * i]!,
    data[2 * i + 1]!,
  ]);
  return sources.flatMap((s) => transfer(m, s, pairs));
}
type Patch = { oldIndex: number; newIndex: number; polygon: HPoint[] };
function sharesSegment(a: HPoint[], b: HPoint[]) {
  for (const [i, p] of a.entries()) {
    const q = a[(i + 1) % a.length]!;
    if (same(p, q)) continue;
    const axis = p[0] * q[2] === q[0] * p[2] ? 1 : 0;
    const less = (x: HPoint, y: HPoint) => x[axis] * y[2] < y[axis] * x[2];
    const [lo, hi] = less(p, q) ? [p, q] : [q, p];
    for (const [k, x] of b.entries()) {
      const y = b[(k + 1) % b.length]!;
      if (same(x, y) || det(p, q, x) || det(p, q, y)) continue;
      const [s, t] = less(x, y) ? [x, y] : [y, x];
      if (less(lo, t) && less(s, hi)) return true;
    }
  }
  return false;
}
function covers(
  face: Face,
  patches: Patch[],
  opposite: Face[],
  old: boolean,
  objectId: string,
  triangle: number,
  budget: GeometryBudget,
) {
  const expected = area(face);
  let actual: Fraction = [0n, 1n];
  for (const [i, p] of patches.entries()) {
    actual = add(actual, area(p.polygon));
    if (actual[1].toString(2).length > 65536)
      geometryLimit(objectId, "交叠分割的精确算术超出预算");
    for (let j = 0; j < i; j++) {
      budget.spend(p.polygon.length, objectId, "coverage-overlap");
      const other = patches[j]!;
      if (
        clip(p.polygon, opposite[old ? other.newIndex : other.oldIndex]!).length
      )
        geometryError(
          objectId,
          old ? "新面片在来源表面重叠" : "来源表面重叠，请指定唯一附着",
          { triangle },
        );
    }
  }
  if (expected[0] * actual[1] !== actual[0] * expected[1])
    geometryError(
      objectId,
      old ? "重布网未完整覆盖原表面" : "重布网超出来源表面",
      { triangle },
    );
}

function components(faces: Triangle[], old: Face[]) {
  const ids = faces.map((_, i) => i),
    edges = new Map<string, number>();
  const find = (i: number) => {
    while (i !== ids[i]) {
      ids[i] = ids[ids[i]!]!;
      i = ids[i]!;
    }
    return i;
  };
  const incident = new Map<number, number[]>();
  for (const [i, t] of faces.entries()) {
    if (!sign(old[i]!)) continue;
    for (let j = 0; j < 3; j++) {
      const a = t[j]!,
        b = t[(j + 1) % 3]!,
        key = a < b ? a + ":" + b : b + ":" + a;
      if (!incident.has(a)) incident.set(a, []);
      incident.get(a)!.push(i);
      const other = edges.get(key);
      if (other !== undefined) ids[find(i)] = find(other);
      else edges.set(key, i);
    }
  }
  const parts = new Map<number, number[]>();
  for (let i = 0; i < ids.length; i++) {
    if (!sign(old[i]!)) continue;
    const c = find(i);
    if (!parts.has(c)) parts.set(c, []);
    parts.get(c)!.push(i);
  }
  return { find, incident, parts };
}
function bounds(t: Face) {
  const x = t.map((p) => ratio(p[0], p[2])),
    y = t.map((p) => ratio(p[1], p[2]));
  return {
    left: Math.min(...x),
    top: Math.min(...y),
    right: Math.max(...x),
    bottom: Math.max(...y),
  };
}
export function overlay(m: Mesh, input: RemeshInput, budget: GeometryBudget) {
  const id = m.id;
  const oldPoints = m.vertices.map(lift),
    old = m.triangles.map((t) => faceOf(oldPoints, t, id));
  const oldBounds = old.map(bounds);
  const points = input.sources.map((s) => newPoint(m, s, old));
  const next = input.triangles.map((t) => faceOf(points, t, id));
  const bySource: Patch[][] = old.map(() => []);
  const { find, incident, parts } = components(m.triangles, old);
  const candidates = input.sources.map((s) => {
    const { indices, weights } = origin(m, s);
    const support = indices.filter((_, i) => weights[i]! > 0);
    const adjacent = incident.get(support[0]!) ?? [];
    budget.spend(adjacent.length, id, "surface-attachment");
    return adjacent.filter((i) =>
      support.every((v) => m.triangles[i]!.includes(v)),
    );
  });
  const coveredDegenerates = new Set<number>();
  const originalDegenerates = new Map<string, number>();
  for (const [i, t] of old.entries())
    if (!sign(t)) originalDegenerates.set(m.triangles[i]!.join(), i);
  for (const [j, t] of next.entries()) {
    const indices = input.triangles[j]!;
    if (!sign(t)) {
      const original = indices.map((i) => {
        const s = input.sources[i]!;
        return "vertex" in s ? s.vertex : -1;
      });
      const originalIndex = originalDegenerates.get(original.join());
      if (originalIndex === undefined || coveredDegenerates.has(originalIndex))
        geometryError(id, "退化面片只允许保留原连接", { triangle: j });
      coveredDegenerates.add(originalIndex);
      bySource[originalIndex]!.push({
        oldIndex: originalIndex,
        newIndex: j,
        polygon: [],
      });
      continue;
    }
    const group = indices.map((v) => candidates[v]!);
    const direct = group[0]!.filter((i) => group.every((c) => c.includes(i)));
    let pool: number[];
    if (direct.length === 1) pool = direct;
    else {
      const sheet = new Set(
        group[0]!
          .map(find)
          .filter((i) => group.every((c) => c.some((f) => find(f) === i))),
      );
      if (sheet.size !== 1)
        geometryError(id, "不能跨 UV 接缝或合并来源不明的表面", {
          triangle: j,
        });
      pool = parts.get([...sheet][0]!)!;
    }
    const pieces: Patch[] = [],
      box = bounds(t);
    budget.spend(pool.length, id, "surface-candidates");
    for (const i of pool) {
      const a = oldBounds[i]!;
      if (
        a.right < box.left ||
        a.left > box.right ||
        a.bottom < box.top ||
        a.top > box.bottom
      )
        continue;
      budget.spend(9, id, "surface-intersection");
      const polygon = clip(t, old[i]!);
      if (!polygon.length) continue;
      // A UV cut can terminate within one connected component. Every
      // retained corner and every crossed edge must belong to this sheet.
      for (const [k, p] of t.entries()) {
        if (!group[k]!.includes(i) && polygon.some((q) => same(p, q)))
          geometryError(id, "重布网顶点跨越 UV 接缝", {
            triangle: j,
            source: i,
            vertex: indices[k]!,
          });
      }
      for (const prev of pieces) {
        budget.spend(polygon.length * prev.polygon.length, id, "seam");
        if (
          m.triangles[i]!.filter((v) => m.triangles[prev.oldIndex]!.includes(v))
            .length < 2 &&
          sharesSegment(prev.polygon, polygon)
        )
          geometryError(id, "新面片跨越 UV 接缝或未连接的来源边", {
            triangle: j,
            source: i,
          });
      }
      const patch = { oldIndex: i, newIndex: j, polygon };
      pieces.push(patch);
      bySource[i]!.push(patch);
    }
    covers(t, pieces, old, false, id, j, budget);
  }
  for (const [i, t] of old.entries()) {
    if (sign(t)) covers(t, bySource[i]!, next, true, id, i, budget);
    else if (!coveredDegenerates.has(i))
      geometryError(id, "重布网必须保留退化面片原连接", { triangle: i });
  }
  return { old, next, points, bySource };
}

export function splitAtSourceEdges(
  m: Mesh,
  input: RemeshInput,
  layout: ReturnType<typeof overlay>,
) {
  const sources = structuredClone(input.sources),
    triangles: Triangle[] = [];
  const stored: HPoint[] = [];
  const lookup = new Map<string, number>();
  function key(p: HPoint, s: VertexSource) {
    const { indices, weights } = origin(m, s);
    return (
      p.join(":") +
      "/" +
      indices
        .filter((_, i) => weights[i]! > 0)
        .sort((a, b) => a - b)
        .join()
    );
  }
  layout.points.forEach((p, i) => lookup.set(key(p, sources[i]!), i));
  for (const patches of layout.bySource) {
    for (const { polygon, oldIndex, newIndex } of patches) {
      const original = input.triangles[newIndex]!;
      if (!polygon.length) {
        triangles.push([...original]);
        continue;
      }
      const face = layout.old[oldIndex]!;
      const ids = polygon.map((p) => {
        const retained = original.find((i) => same(layout.points[i]!, p));
        if (retained !== undefined) return retained;
        const weights = barycentric(face, p),
          s = { triangle: oldIndex, weights };
        const token = key(p, s);
        const known = lookup.get(token);
        if (known !== undefined) return known;
        const id = sources.length;
        sources.push(s);
        lookup.set(token, id);
        return id;
      });
      // The overlay is rational. Check the actual binary64 vertices before
      // accepting its subdivision as a proof for the stored surface.
      const rounded = ids.map((id, j) => {
        const p = (stored[id] ??= lift(transfer(m, sources[id]!, m.vertices)));
        const ideal = polygon[j]!;
        if (!same(ideal, p)) {
          const source = barycentric(face, ideal),
            actual = barycentric(face, p);
          if (
            source.some(
              (w, k) =>
                (w > 0 && actual[k]! <= 0) ||
                (w === 0 && actual[k] !== 0 && id < input.sources.length) ||
                Math.abs(w - actual[k]!) > 1e-12,
            )
          )
            geometryError(m.id, "存储精度不足以保持来源面片位置", {
              triangle: oldIndex,
              vertex: id,
            });
        }
        return p;
      });
      for (let i = 1; i + 1 < ids.length; i++) {
        const direction = det(polygon[0]!, polygon[i]!, polygon[i + 1]!);
        if (!direction) continue;
        if (direction * det(rounded[0]!, rounded[i]!, rounded[i + 1]!) <= 0n)
          geometryError(m.id, "存储精度不足，分割后的面片压平或翻转", {
            triangle: oldIndex,
            proposed: newIndex,
          });
        triangles.push(
          direction * sign(face) > 0n
            ? [ids[0]!, ids[i]!, ids[i + 1]!]
            : [ids[0]!, ids[i + 1]!, ids[i]!],
        );
      }
      if (sources.length > 131072 || triangles.length > 262144)
        geometryLimit(m.id, "沿来源边分割后超出网格预算");
    }
  }
  return { sources, triangles };
}

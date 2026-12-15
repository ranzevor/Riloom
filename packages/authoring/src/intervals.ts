import type {
  Affine,
  Controller,
  DrawItem,
  KeyTarget,
  Mesh,
  Rotate,
  VertexSource,
  Warp,
} from "@riloom/contracts";
import {
  type GeometryBudget,
  geometryError,
  units,
  finiteGeometry,
} from "@riloom/core";
import { rotation } from "@riloom/evaluation";

// In addition to the support interval, carry an absolute bound on the
// difference between evaluating a transferred point and interpolating the
// evaluated vertices. Both paths round, so each operation costs up to one
// Number.EPSILON times its largest magnitude, even across cancellation.
type Span = [low: number, high: number, error?: number];
const magnitude = ([lo, hi]: Span) => Math.max(Math.abs(lo), Math.abs(hi));
function rounded(lo: number, hi: number, propagated: number): Span {
  const bounds: Span = [next(lo, false), next(hi, true)];
  bounds[2] = next(propagated + magnitude(bounds) * Number.EPSILON, true);
  return bounds;
}
type Box = [Span, Span];
const memory = new DataView(new ArrayBuffer(8));
function next(x: number, up: boolean) {
  if (!Number.isFinite(x)) geometryError("interval", "几何范围运算溢出");
  if (!x) return up ? Number.MIN_VALUE : -Number.MIN_VALUE;
  memory.setFloat64(0, x);
  memory.setBigUint64(0, memory.getBigUint64(0) + (x > 0 === up ? 1n : -1n));
  return finiteGeometry(memory.getFloat64(0), "interval");
}
const constant = (n: number): Span => [n, n];
function add(a: Span, b: Span): Span {
  if (!a[0] && !a[1] && !a[2]) return b;
  if (!b[0] && !b[1] && !b[2]) return a;
  return rounded(a[0] + b[0], a[1] + b[1], (a[2] ?? 0) + (b[2] ?? 0));
}
function negative(a: Span): Span {
  return [-a[1], -a[0], a[2] ?? 0];
}
function product(a: Span, b: Span): Span {
  if (a[0] === a[1] && !a[2]) {
    if (a[0] === 0) return [0, 0];
    if (a[0] === 1) return b;
    if (a[0] === -1) return negative(b);
  }
  if (!b[2] && b[0] === b[1] && (b[0] === 1 || b[0] === -1 || b[0] === 0))
    return product(b, a);
  const ps = [a[0] * b[0], a[0] * b[1], a[1] * b[0], a[1] * b[1]];
  return rounded(
    Math.min(...ps),
    Math.max(...ps),
    magnitude(a) * (b[2] ?? 0) + magnitude(b) * (a[2] ?? 0),
  );
}
function transform([x, y]: Box, m: Affine): Box {
  const axis = (i: 0 | 1) =>
    add(
      add(product(constant(m[i]), x), product(constant(m[i + 2]!), y)),
      constant(m[4 + i]!),
    );
  return [axis(0), axis(1)];
}
function bound(
  o: Controller | Mesh,
  target: KeyTarget,
  index: number,
  fallback: number,
): Span {
  const key = o.keyforms.find((k) => k.target === target);
  if (!key) return constant(fallback);
  let min = Infinity,
    max = -Infinity;
  const rows = key.mode === "grid-linear" ? key.values : key.points;
  for (const row of rows) {
    const n = (Array.isArray(row) ? row : row.value)[index]!;
    min = Math.min(min, n);
    max = Math.max(max, n);
  }
  return [min, max];
}

function trig(range: Span, component: 0 | 1): Span {
  const [a, b] = range;
  if (a === b) return constant(rotation(a)[component]);
  if (b - a >= 360 || Math.abs(a) > 2 ** 48 || Math.abs(b) > 2 ** 48)
    return [-1, 1];
  const values = [rotation(a)[component], rotation(b)[component]];
  for (let i = Math.ceil(a / 90); i <= Math.floor(b / 90); i++)
    values.push(rotation(90 * i)[component]);
  // Include the fixed kernel's endpoint rounding and all enclosed quarter turns.
  return [
    Math.max(-1, next(Math.min(...values) - 8 * Number.EPSILON, false)),
    Math.min(1, next(Math.max(...values) + 8 * Number.EPSILON, true)),
  ];
}
function rotationBounds(c: Rotate) {
  const center = (i: 0 | 1) => bound(c, "pivot", i, c.pivot[i]);
  const offset = (i: 0 | 1) => bound(c, "translation", i, c.translation[i]);
  const p = center(0),
    q = center(1),
    tx = offset(0),
    ty = offset(1);
  const angle = bound(c, "angle", 0, c.angle),
    cos = trig(angle, 0),
    sin = trig(angle, 1);
  return (box: Box): Box => {
    const x = add(box[0], negative(p)),
      y = add(box[1], negative(q));
    return [
      add(add(p, tx), add(product(cos, x), negative(product(sin, y)))),
      add(add(q, ty), add(product(sin, x), product(cos, y))),
    ];
  };
}

function support(c: Warp) {
  return c.nodes.map(([x, y], i): Box => [
    add(constant(x), bound(c, "nodes", 2 * i, 0)),
    add(constant(y), bound(c, "nodes", 2 * i + 1, 0)),
  ]);
}
function rangeOfCell(points: Box[], axis: 0 | 1, c: Warp) {
  const extent = units(c.size[axis]),
    o = units(c.origin[axis]),
    n = (axis === 0 ? c.columns : c.rows) - 1;
  const vals = points.map((b) =>
    [b[axis][0], b[axis][1]].map((v) => (units(v) - o) * BigInt(n)),
  );
  const end = extent * BigInt(n);
  const min = vals.reduce((m, p) => (p[0]! < m ? p[0]! : m), vals[0]![0]!);
  const max = vals.reduce((m, p) => (p[1]! > m ? p[1]! : m), vals[0]![1]!);
  if (max <= 0n) return { index: 0, extent, values: vals.map(() => [0n, 0n]) };
  if (min >= end)
    return { index: n - 1, extent, values: vals.map(() => [extent, extent]) };
  if (min < 0n || max > end) return null;
  const index = Number(min / extent);
  if (max > BigInt(index + 1) * extent) return null;
  return {
    index,
    extent,
    values: vals.map((b) => b.map((v) => v - BigInt(index) * extent)),
  };
}
function warpBoxes(
  c: Warp,
  points: Box[],
  ranges: Box[],
  mesh: string,
  triangle: number,
): Box[] {
  const x = rangeOfCell(points, 0, c),
    y = rangeOfCell(points, 1, c);
  const conflict = (reason: string): never =>
    geometryError(
      mesh,
      "无法证明整个支持域内的精确保留，请检查祖先控制分片或明确选择采样",
      { triangle, controller: c.id, partition: reason },
    );
  if (!x || !y) return conflict("grid");
  const upper = points.every(
    (_, i) => x.values[i]![0]! * y.extent >= y.values[i]![1]! * x.extent,
  );
  const lower = points.every(
    (_, i) => x.values[i]![1]! * y.extent <= y.values[i]![0]! * x.extent,
  );
  if (!upper && !lower) return conflict("diagonal");
  const i = y.index * c.columns + x.index;
  const nodes = [
    ranges[i]!,
    ranges[i + (upper ? 1 : c.columns)]!,
    ranges[i + c.columns + 1]!,
  ];
  const span = (j: 0 | 1): Span => [
    Math.min(...nodes.map((n) => n[j][0])),
    Math.max(...nodes.map((n) => n[j][1])),
  ];
  return points.map((p) => {
    // Clamp is non-expansive. Each displacement slope is bounded by
    // twice the largest node displacement in the selected piece.
    const fractionError = (axis: 0 | 1, count: number) =>
      (count - 1) * ((p[axis][2] ?? 0) / c.size[axis] + 4 * Number.EPSILON);
    const fractions = fractionError(0, c.columns) + fractionError(1, c.rows);
    function displaced(axis: 0 | 1) {
      const delta = span(axis);
      delta[2] = magnitude(delta) * (2 * fractions + 6 * Number.EPSILON);
      return add(p[axis], delta);
    }
    return [displaced(0), displaced(1)];
  });
}

export function proveAffine(
  m: Mesh,
  item: DrawItem,
  ancestors: Controller[],
  sources: VertexSource[],
  budget: GeometryBudget,
) {
  budget.spend(ancestors.length * m.triangles.length * 3, m.id, "affine-proof");
  const rotations = new Map<string, ReturnType<typeof rotationBounds>>();
  for (const c of ancestors)
    if (c.mode === "rotate") rotations.set(c.id, rotationBounds(c));
  const interpolated = new Set<number>();
  for (const s of sources)
    if ("triangle" in s && s.weights.filter((w) => w > 0).length > 1)
      interpolated.add(s.triangle);
  const key = m.keyforms.find((k) => k.target === "vertices");
  const terms = key
    ? key.mode === "grid-linear"
      ? 2 ** key.axes.length
      : key.axes.length + 1
    : 0;
  function local(value: number, origin: number, index: number) {
    const rest = constant(finiteGeometry(origin + value, m.id));
    rest[2] = (Math.abs(value) + magnitude(rest)) * Number.EPSILON;
    const delta = bound(m, "vertices", index, 0);
    // One transfer, a weighted product, then at most one accumulation per term.
    delta[2] = magnitude(delta) * (terms + 2) * Number.EPSILON;
    return add(rest, delta);
  }
  const boxes = m.vertices.map(([x, y], i): Box =>
    transform(
      [local(x, item.x, i * 2), local(y, item.y, i * 2 + 1)],
      m.binding,
    ),
  );
  const warps = new Map<string, Box[]>();
  for (const c of ancestors)
    if (c.mode === "warp") {
      const values = support(c);
      if (
        values.some((box) => box.some((span) => span[0] !== 0 || span[1] !== 0))
      )
        warps.set(c.id, values);
    }

  for (const [i, triangle] of m.triangles.entries()) {
    let pts = triangle.map((v) => boxes[v]!);
    for (const c of ancestors) {
      if (c.mode === "rotate") pts = pts.map(rotations.get(c.id)!);
      else {
        const ranges = warps.get(c.id);
        if (ranges) pts = warpBoxes(c, pts, ranges, m.id, i);
      }
      pts = pts.map((p) => transform(p, c.binding));
    }
    if (
      interpolated.has(i) &&
      pts.some((p) => p.some((v) => (v[2] ?? 0) > 1e-9))
    )
      geometryError(m.id, "存储精度不足以证明整个支持域内的精确保留", {
        triangle: i,
        controllers: ancestors.map((c) => c.id),
      });
  }
}

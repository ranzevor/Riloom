import {
  deformation,
  geometryMath,
  type GeometryEdit,
  type Mesh,
  type ProjectModel,
  type Triangle,
  type Vec2,
} from "@riloom/contracts";
import {
  GeometryBudget,
  geometryError,
  geometryLimit,
  identity,
  orient,
} from "@riloom/core";

const side = (a: number, b: number) => (a < b ? a + ":" + b : b + ":" + a);
const between = (p: Vec2, a: Vec2, b: Vec2) =>
  p[0] >= Math.min(a[0], b[0]) &&
  p[0] <= Math.max(a[0], b[0]) &&
  p[1] >= Math.min(a[1], b[1]) &&
  p[1] <= Math.max(a[1], b[1]);
function intersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2) {
  const u = orient(a, b, c),
    v = orient(a, b, d),
    s = orient(c, d, a),
    t = orient(c, d, b);
  return (
    (u * v < 0 && s * t < 0) ||
    (!u && between(c, a, b)) ||
    (!v && between(d, a, b)) ||
    (!s && between(a, c, d)) ||
    (!t && between(b, c, d))
  );
}
function triangulate(id: string, points: Vec2[], budget: GeometryBudget) {
  const n = points.length;
  if (n < 3 || new Set(points.map((p) => p.join())).size !== n)
    geometryError(id, "轮廓至少需要三个不同的点，请勿重复首点");
  budget.spend((n * (n - 3)) / 2, id, "contour-intersections");
  let tip = 0;
  for (const [i, p] of points.entries()) {
    if (
      p[0] < points[tip]![0] ||
      (p[0] === points[tip]![0] && p[1] < points[tip]![1])
    )
      tip = i;
    const prev = points[(i + n - 1) % n]!,
      next = points[(i + 1) % n]!;
    if (!orient(prev, p, next) && !between(p, prev, next))
      geometryError(id, "轮廓边不能折返重叠", { vertex: i });
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (intersect(p, next, points[j]!, points[(j + 1) % n]!))
        geometryError(id, "轮廓存在相交或接触的边", { edges: [i, j] });
    }
  }
  const order = points.map((_, i) => i);
  if (
    orient(points[(tip + n - 1) % n]!, points[tip]!, points[(tip + 1) % n]!) < 0
  )
    order.reverse();
  const triangles: Triangle[] = [];
  while (order.length >= 3) {
    let ear = -1;
    for (let j = 0; j < order.length; j++) {
      const a = order[(j + order.length - 1) % order.length]!,
        b = order[j]!,
        c = order[(j + 1) % order.length]!;
      const p = points[a]!,
        q = points[b]!,
        r = points[c]!;
      if (orient(p, q, r) <= 0) continue;
      budget.spend(order.length, id, "contour-triangulation");
      if (
        order.some(
          (i) =>
            i !== a &&
            i !== b &&
            i !== c &&
            orient(p, q, points[i]!) >= 0 &&
            orient(q, r, points[i]!) >= 0 &&
            orient(r, p, points[i]!) >= 0,
        )
      )
        continue;
      triangles.push([a, b, c]);
      ear = j;
      break;
    }
    if (ear < 0) geometryError(id, "轮廓无法形成有效的三角形");
    order.splice(ear, 1);
  }
  return triangles;
}

// Split only edges longer than the target. Adjacent triangles therefore
// agree on whether to split, and reuse the same indexed midpoint.
export function contourMesh(
  model: ProjectModel,
  {
    drawItemId,
    meshId: id,
    outline,
    spacing,
    pinBoundary,
  }: Extract<GeometryEdit, { op: "contour" }>,
): Mesh {
  const drawing = model.drawItems?.find((d) => d.id === drawItemId);
  const asset = model.assets?.find((a) => a.id === drawing?.assetId);
  if (!drawing || !asset) geometryError(id, "找不到轮廓对应的绘画");
  if (!Number.isFinite(spacing) || spacing <= 0)
    geometryError(id, "目标边长必须为正数");
  const vertices = structuredClone(outline);
  for (const [i, [x, y]] of vertices.entries()) {
    if (x < 0 || x > asset.width || y < 0 || y > asset.height)
      geometryError(id, "轮廓顶点超出素材画框", { vertex: i });
  }
  const budget = new GeometryBudget();
  const pending = triangulate(id, vertices, budget);
  const split = new Map<string, number>();
  const boundary = new Set(
    vertices.map((_, i) => side(i, (i + 1) % vertices.length)),
  );
  const fixed = vertices.map((_, i) => i),
    triangles: Triangle[] = [];
  while (pending.length) {
    const t = pending.pop()!;
    const lengths = t.map((a, i) => {
      const b = t[(i + 1) % 3]!;
      return (
        (vertices[b]![0] - vertices[a]![0]) ** 2 +
        (vertices[b]![1] - vertices[a]![1]) ** 2
      );
    });
    const longest = Math.max(...lengths);
    if (longest <= spacing * spacing) {
      triangles.push(t);
      continue;
    }
    budget.spend(1, id, "contour-refinement");
    const k = lengths.indexOf(longest),
      a = t[k]!,
      b = t[(k + 1) % 3]!,
      c = t[(k + 2) % 3]!,
      edge = side(a, b);
    let i = split.get(edge);
    if (i === undefined) {
      i = vertices.length;
      if (i >= 131072)
        geometryLimit(id, "轮廓网格超出顶点预算，请增大目标边长");
      const p = vertices[a]!,
        q = vertices[b]!;
      const midpoint: Vec2 = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
      if (
        orient(p, midpoint, vertices[c]!) <= 0 ||
        orient(midpoint, q, vertices[c]!) <= 0
      )
        geometryLimit(id, "轮廓细分超出坐标精度，请调整边长");
      vertices.push(midpoint);
      split.set(edge, i);
      if (boundary.delete(edge)) {
        boundary.add(side(a, i));
        boundary.add(side(i, b));
        fixed.push(i);
      }
    }
    pending.push([a, i, c], [i, b, c]);
    if (triangles.length + pending.length > 262144)
      geometryLimit(id, "轮廓网格超出面片预算，请增大目标边长");
  }
  return {
    id,
    drawItemId,
    algorithm: deformation,
    kernel: geometryMath,
    binding: identity(),
    vertices,
    triangles,
    uv: vertices.map(([x, y]) => [x / asset.width, y / asset.height]),
    keyforms: [],
    ...(pinBoundary ? { pinned: fixed } : {}),
  };
}

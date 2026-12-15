import {
  deformation,
  RiloomError,
  type Keyform,
  type KeyPoint,
  type Parameter,
  type Pose,
  type Simplex,
} from "@riloom/contracts";
import {
  GeometryBudget,
  exactBarycentric,
  units,
  gcdInt,
  ratio,
  reduceRow,
  solveInteger,
} from "./exact.js";

export function geometryError(
  objectId: string,
  reason: string,
  details: Record<string, string | number | number[] | string[]> = {},
): never {
  throw new RiloomError("INVALID_INPUT", reason, {
    objectId,
    ...details,
    changes: [],
  });
}
export function geometryLimit(objectId: string, reason: string): never {
  throw new RiloomError("RESOURCE_LIMIT", reason, {
    objectId,
    complete: false,
    changes: [],
  });
}
export function finiteGeometry(n: number, id: string): number {
  if (!Number.isFinite(n)) geometryError(id, "几何数值溢出或非有限");
  return n;
}
export const idOrder = (a: { id: string }, b: { id: string }) =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
type Sparse = Extract<Keyform, { mode: "simplex-linear" }>;
function axisRanges(k: Keyform, params: ReadonlyMap<string, Parameter>) {
  if (new Set(k.axes).size !== k.axes.length)
    geometryError(k.id, "关键形参数轴重复");
  return k.axes.map((axis) => {
    const p = params.get(axis);
    if (!p) geometryError(k.id, "关键形引用了不存在的参数", { axis });
    if (!(p.max > p.min))
      geometryError(k.id, "活动参数轴的范围不能为零", { axis });
    return p;
  });
}

function pointsOf(
  s: Simplex,
  lookup: Map<string, KeyPoint>,
  dimension: number,
) {
  if (s.keys.length !== dimension + 1 || new Set(s.keys).size !== s.keys.length)
    geometryError(s.id, "单纯形的顶点数量或连接重复");
  return s.keys
    .map((id) => {
      const p = lookup.get(id);
      if (!p) geometryError(s.id, "单纯形引用了不存在的关键点", { key: id });
      return p;
    })
    .sort(idOrder);
}

// Multiplying all normalized coordinates by the same positive LCD preserves
// both relative volume and nearest-key ordering. Do not square tiny doubles.
export function normalizedScale(axes: Parameter[]) {
  const spans = axes.map((p) => units(p.max) - units(p.min));
  const multiple = spans.reduce((a, b) => (a / gcdInt(a, b)) * b, 1n);
  return spans.map((s) => multiple / s);
}
function checkVolume(id: string, points: KeyPoint[], scale: bigint[]) {
  const cols = points
    .slice(1)
    .map((p) =>
      reduceRow(
        scale.map((v, j) => (units(p.at[j]!) - units(points[0]!.at[j]!)) * v),
      ),
    );
  const sol = solveInteger(cols.map((c) => [...c, 0n]));
  const size = cols.reduce(
    (total, c) => total * c.reduce((sum, x) => sum + x * x, 0n),
    1n,
  );
  if (!sol || (sol.det * sol.det) << 80n <= size)
    geometryError(id, "单纯形退化或相对体积过小");
}

function disjointBoxes(a: KeyPoint[], b: KeyPoint[], d: number) {
  for (let j = 0; j < d; j++) {
    const x = a.map((p) => p.at[j]!),
      y = b.map((p) => p.at[j]!);
    if (Math.max(...x) < Math.min(...y) || Math.max(...y) < Math.min(...x))
      return true;
  }
  return false;
}

// Intersection is the bounded polytope A*alpha=B*beta, each set of
// barycentrics summing to 1. If anything outside the shared face belongs to
// both cells, some basic feasible solution gives a nonshared key weight >0.
function checkPair(
  a: KeyPoint[],
  b: KeyPoint[],
  left: string,
  right: string,
  budget: GeometryBudget,
) {
  const d = a.length - 1,
    n = d + 2;
  if (disjointBoxes(a, b, d)) return;
  const all = [...a, ...b],
    shared = all.map((p) => a.includes(p) && b.includes(p));
  const fail = () =>
    geometryError(left, "单纯形重叠或未按完整公共面连接", { other: right });
  const sharedCount = shared.filter(Boolean).length / 2;
  if (sharedCount === d + 1) fail();
  // Two simplices sharing a facet must be on opposite sides.
  if (sharedCount === d) {
    const opposite = b.find((p) => !a.includes(p))!;
    const h = exactBarycentric(
      a.map((p) => p.at),
      opposite.at,
    )!;
    if (h.weights[a.findIndex((p) => !b.includes(p))]! >= 0n) fail();
    return;
  }
  const matrix = [
    [...all.map((_, i) => (i <= d ? 1n : 0n)), 1n],
    [...all.map((_, i) => (i <= d ? 0n : 1n)), 1n],
    ...a[0]!.at.map((_, axis) =>
      reduceRow([
        ...all.map((p, i) => (i <= d ? 1n : -1n) * units(p.at[axis]!)),
        0n,
      ]),
    ),
  ];
  const cols: number[] = [];
  function enumerate(start: number) {
    if (cols.length === n) {
      budget.spend(n ** 3, left, "simplex-intersection");
      const sol = solveInteger(
        matrix.map((row) => [...cols.map((i) => row[i]!), row[all.length]!]),
      );
      if (
        sol &&
        sol.values.every((w) => w >= 0n) &&
        sol.values.some((w, i) => w > 0n && !shared[cols[i]!])
      )
        fail();
      return;
    }
    for (let i = start; i <= all.length - (n - cols.length); i++) {
      cols.push(i);
      enumerate(i + 1);
      cols.pop();
    }
  }
  enumerate(0);
}

function checkSparse(k: Sparse, axes: Parameter[], budget: GeometryBudget) {
  const d = axes.length,
    seen = new Set<string>(),
    used = new Set<string>();
  const lookup = new Map<string, KeyPoint>();
  for (const p of k.points) {
    if (lookup.has(p.id) || seen.has(JSON.stringify(p.at)))
      geometryError(k.id, "关键点身份或坐标重复", { point: p.id });
    seen.add(JSON.stringify(p.at));
    if (
      p.at.length !== d ||
      p.at.some((v, i) => v < axes[i]!.min || v > axes[i]!.max)
    )
      geometryError(k.id, "关键点坐标不在参数范围内", { point: p.id });
    lookup.set(p.id, p);
  }
  if (!d) {
    if (k.points.length !== 1 || k.simplices.length !== 0)
      geometryError(k.id, "零轴关键形只能包含一个固定值");
    return;
  }
  const scale = normalizedScale(axes),
    cells: KeyPoint[][] = [];
  const ids = new Set<string>();
  for (const s of k.simplices) {
    if (ids.has(s.id)) geometryError(k.id, "单纯形标识重复", { simplex: s.id });
    ids.add(s.id);
    budget.spend(d ** 3 + s.keys.length, k.id, "simplex-volume");
    const vertices = pointsOf(s, lookup, d);
    checkVolume(s.id, vertices, scale);
    for (const p of vertices) used.add(p.id);
    for (const [j, cell] of cells.entries()) {
      budget.spend(d * (d + 1), k.id, "simplex-intersection");
      checkPair(cell, vertices, k.simplices[j]!.id, s.id, budget);
    }
    cells.push(vertices);
  }
  if (used.size !== lookup.size)
    geometryError(k.id, "稀疏关键点缺少单纯形连接");
}

export function validateBlock(
  k: Keyform,
  params: ReadonlyMap<string, Parameter>,
  length: number,
  budget: GeometryBudget,
) {
  if (k.algorithm !== deformation) geometryError(k.id, "关键形算法不兼容");
  const axes = axisRanges(k, params);
  if (k.mode === "grid-linear") {
    if (k.coordinates.length !== axes.length)
      geometryError(k.id, "关键坐标与参数轴不对应");
    let count = 1;
    for (const [i, keys] of k.coordinates.entries()) {
      if (
        keys.length < 2 ||
        keys.some(
          (v, j) =>
            !Number.isFinite(v) ||
            v < axes[i]!.min ||
            v > axes[i]!.max ||
            (j > 0 && v <= keys[j - 1]!),
        )
      )
        geometryError(k.id, "关键坐标必须在参数域内严格递增", {
          axis: axes[i]!.id,
        });
      count *= keys.length;
      if (count > 65536) geometryLimit(k.id, "规则关键形组合超出预算");
    }
    if (k.values.length !== count)
      geometryError(k.id, "规则关键形缺少完整角点", {
        expected: count,
        actual: k.values.length,
      });
  } else checkSparse(k, axes, budget);
  const values = keyValues(k);
  budget.spend(length * values.length, k.id, "keyform-values");
  for (const value of values) {
    if (value.length !== length || value.some((n) => !Number.isFinite(n)))
      geometryError(k.id, "关键形的数值数量与目标属性不符", {
        expected: length,
      });
    if (k.target === "opacity" && (value[0]! < 0 || value[0]! > 1))
      geometryError(k.id, "透明度关键形必须在 0 到 1 之间");
  }
}
export function keyValues(k: Keyform) {
  return k.mode === "grid-linear" ? k.values : k.points.map((p) => p.value);
}
export function resolvedPose(
  parameters: readonly Parameter[],
  requested: Pose = {},
): Pose {
  const ids = new Set(parameters.map((p) => p.id));
  for (const [id, x] of Object.entries(requested)) {
    if (!ids.has(id) || !Number.isFinite(x))
      geometryError(id, "姿态参数或参数值无效");
  }
  return Object.fromEntries(
    parameters.map((p) => [
      p.id,
      Math.min(
        p.max,
        Math.max(
          p.min,
          Object.hasOwn(requested, p.id) ? requested[p.id]! : p.value,
        ),
      ),
    ]),
  );
}

export function gridCell(
  k: Extract<Keyform, { mode: "grid-linear" }>,
  q: number[],
) {
  let stride = 1,
    first = 0;
  const strides: number[] = [],
    lower: number[] = [];
  const ratios = k.coordinates.map((keys, i) => {
    let x = q[i]!;
    if (x < keys[0]! || x > keys.at(-1)!) {
      if (k.outside === "reject")
        geometryError(k.id, "姿态超出规则关键形支持域", {
          axis: k.axes[i]!,
          coordinate: x,
        });
      x = Math.min(keys.at(-1)!, Math.max(keys[0]!, x));
    }
    let lo = 0,
      hi = keys.length - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (keys[m]! <= x) lo = m;
      else hi = m;
    }
    lower.push(lo);
    first += lo * stride;
    strides.push(stride);
    stride *= keys.length;
    return ratio(
      units(x) - units(keys[lo]!),
      units(keys[hi]!) - units(keys[lo]!),
    );
  });
  return { first, strides, lower, ratios };
}
function gridWeights(
  k: Extract<Keyform, { mode: "grid-linear" }>,
  q: number[],
) {
  const { first, strides, ratios } = gridCell(k, q);
  const weights = [];
  for (let corner = 0; corner < 2 ** q.length; corner++) {
    let index = first,
      weight = 1;
    for (const [j, t] of ratios.entries()) {
      const high = corner & (1 << j);
      weight *= high ? t : 1 - t;
      if (high) index += strides[j]!;
    }
    weights.push({ value: k.values[index]!, weight });
  }
  return weights;
}
function sparseWeights(
  k: Sparse,
  q: number[],
  axes: Parameter[],
  budget: GeometryBudget,
) {
  if (!q.length) return [{ weight: 1, value: k.points[0]!.value }];
  const lookup = new Map(k.points.map((p) => [p.id, p]));
  for (const cell of [...k.simplices].sort(idOrder)) {
    budget.spend(q.length ** 3, k.id, "simplex-query");
    const ps = pointsOf(cell, lookup, q.length);
    const h = exactBarycentric(
      ps.map((p) => p.at),
      q,
    );
    if (!h) geometryError(k.id, "单纯形退化", { simplex: cell.id });
    if (h.inside)
      return ps.map((p, i) => ({
        value: p.value,
        weight: ratio(h.weights[i]!, h.denominator),
        key: p.id,
        simplex: cell.id,
      }));
  }
  if (k.outside === "reject")
    geometryError(k.id, "姿态不在稀疏关键形支持域内", { coordinates: q });
  const scale = normalizedScale(axes);
  let best: KeyPoint | undefined, minimum: bigint | undefined;
  for (const p of [...k.points].sort(idOrder)) {
    const distance = p.at.reduce(
      (sum, x, j) => sum + ((units(x) - units(q[j]!)) * scale[j]!) ** 2n,
      0n,
    );
    if (minimum === undefined || distance < minimum) {
      best = p;
      minimum = distance;
    }
  }
  return [{ value: best!.value, weight: 1, key: best!.id }];
}
export function keyWeights(
  k: Keyform,
  params: ReadonlyMap<string, Parameter>,
  pose: Pose,
  budget = new GeometryBudget(),
) {
  const axes = axisRanges(k, params);
  const q = axes.map((p) =>
    Math.min(
      p.max,
      Math.max(p.min, Object.hasOwn(pose, p.id) ? pose[p.id]! : p.value),
    ),
  );
  return k.mode === "grid-linear"
    ? gridWeights(k, q)
    : sparseWeights(k, q, axes, budget);
}
export function interpolate(
  k: Keyform,
  params: ReadonlyMap<string, Parameter>,
  pose: Pose,
  budget = new GeometryBudget(),
) {
  const entries = keyWeights(k, params, pose, budget);
  const values = new Array<number>(entries[0]!.value.length).fill(0);
  budget.spend(entries.length * values.length, k.id, "interpolate");
  for (const { value, weight } of entries) {
    if (weight !== 0)
      for (let i = 0; i < values.length; i++)
        values[i] = finiteGeometry(values[i]! + weight * value[i]!, k.id);
  }
  if (k.target === "opacity") values[0] = Math.min(1, Math.max(0, values[0]!));
  return values;
}

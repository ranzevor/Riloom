import {
  type Parameter,
  type Keyform,
  type Pose,
  type Simplex,
} from "@riloom/contracts";
import {
  GeometryBudget,
  exactBarycentric,
  geometryError,
  geometryLimit,
  interpolate,
  resolvedPose,
} from "@riloom/core";
import { keyPose } from "./handles.js";

// Insert a key without changing the interpolation on either side of it.
// Existing keys are addressed by coordinate, independent of their UI order.
export function captureKey(
  block: Keyform,
  parameters: Parameter[],
  requested: Pose,
  keyId: string,
): { keyform: Keyform; index: number } {
  const pose = resolvedPose(parameters, requested);
  const params = new Map(parameters.map((p) => [p.id, p]));
  const at = block.axes.map((id) => pose[id]!);
  const budget = new GeometryBudget();
  if (block.mode === "grid-linear") {
    const coordinates = block.coordinates.map((axis, j) =>
      axis.includes(at[j]!) ? axis : [...axis, at[j]!].sort((a, b) => a - b),
    );
    const count = coordinates.reduce((n, a) => n * a.length, 1);
    if (count > 65536)
      geometryLimit(block.id, "新增关键形将超过组合上限，请减少坐标");
    const next: Keyform = {
      ...block,
      coordinates,
      values: new Array<number[]>(count),
    };
    const lookup = block.coordinates.map(
      (axis) => new Map(axis.map((n, i) => [n, i])),
    );
    let index = 0,
      stride = 1;
    for (const [j, axis] of coordinates.entries()) {
      index += stride * axis.indexOf(at[j]!);
      stride *= axis.length;
    }
    if (count === block.values.length) return { keyform: block, index };
    for (let i = 0; i < count; i++) {
      const q = keyPose(next, i);
      let prior = 0,
        step = 1;
      for (const [j, axis] of block.axes.entries()) {
        const offset = lookup[j]!.get(q[axis]!);
        if (offset === undefined) {
          prior = -1;
          break;
        }
        prior += offset * step;
        step *= block.coordinates[j]!.length;
      }
      next.values[i] =
        prior < 0
          ? interpolate(block, params, q, budget)
          : block.values[prior]!;
    }
    return { keyform: next, index };
  }
  const existing = block.points.findIndex((p) =>
    p.at.every((x, i) => x === at[i]),
  );
  if (existing >= 0) return { keyform: block, index: existing };
  if (block.points.some((p) => p.id === keyId))
    geometryError(keyId, "新键位标识已存在");
  const lookup = new Map(block.points.map((p) => [p.id, p.at]));
  const ids = new Set(block.simplices.map((s) => s.id));
  const simplices: Simplex[] = [];
  let generated = 0;
  for (const s of block.simplices) {
    budget.spend(block.axes.length ** 3, block.id, "capture-simplex");
    const cell = exactBarycentric(
      s.keys.map((id) => lookup.get(id)!),
      at,
    );
    if (!cell?.inside) {
      simplices.push(s);
      continue;
    }
    // At a shared face, subdivide every incident simplex. A zero weight
    // would produce a degenerate child across the opposite face.
    for (const [i, w] of cell.weights.entries())
      if (w > 0n) {
        let id: string;
        do {
          id = "cell-" + generated++;
        } while (ids.has(id));
        const keys = s.keys.slice();
        keys[i] = keyId;
        simplices.push({ id, keys });
      }
  }
  if (!generated)
    geometryError(block.id, "预览位置在稀疏连接之外，请先在键位设置中扩展连接");
  const value = interpolate(block, params, pose, budget);
  const keyform: Keyform = {
    ...block,
    points: [...block.points, { id: keyId, at, value }],
    simplices,
  };
  return { keyform, index: block.points.length };
}

import {
  deformation,
  type Keyform,
  type KeyTarget,
  type Parameter,
  type DrawItem,
} from "@riloom/contracts";
import { keyPose } from "@riloom/authoring";
import { GeometryBudget, keyValues, targetLength } from "@riloom/core";
import type { GeometryObject } from "./geometry-fields.js";

export function targets(o: GeometryObject): KeyTarget[] {
  if ("drawItemId" in o) return ["vertices", "opacity", "drawOrder"];
  return o.mode === "warp" ? ["nodes"] : ["angle", "pivot", "translation"];
}
export function newLayout(axes: Parameter[]) {
  const grid = axes.map((a) => [a.min, a.max].join(", "));
  const points =
    axes.length <= 2
      ? Array.from({ length: 2 ** axes.length }, (_, i) =>
          axes.map((a, j) => (i & (1 << j) ? a.max : a.min)),
        )
      : Array.from({ length: axes.length + 1 }, (_, i) =>
          axes.map((a, j) =>
            i === j + 1 ? (a.value === a.max ? a.min : a.max) : a.value,
          ),
        );
  const cells = !axes.length
    ? []
    : axes.length === 2
      ? [
          [0, 1, 3],
          [0, 3, 2],
        ]
      : [Array.from({ length: axes.length + 1 }, (_, i) => i)];
  return {
    grid,
    points: points.map((p) => p.join(", ")).join("\n"),
    cells: cells.map((p) => p.join(", ")).join("\n"),
  };
}
function row(line: string) {
  const text = line.trim().split(/[,，\s]+/);
  if (text.some((x) => !x || !Number.isFinite(Number(x))))
    throw new Error("请用逗号或空格分隔有限的数值。");
  return text.map(Number);
}
export function makeBlock(
  o: GeometryObject,
  drawing: DrawItem | undefined,
  target: KeyTarget,
  axes: Parameter[],
  mode: Keyform["mode"],
  layout: ReturnType<typeof newLayout>,
  fallback: boolean,
  old?: Keyform,
): Keyform {
  const common = {
    id: old?.id ?? crypto.randomUUID(),
    algorithm: deformation as typeof deformation,
    target,
    axes: axes.map((p) => p.id),
  };
  const length = targetLength(o, target);
  const initial = () => {
    if (target === "vertices" || target === "nodes")
      return new Array<number>(length).fill(0);
    if (target === "opacity" || target === "drawOrder")
      return [drawing![target]];
    if ("mode" in o && o.mode === "rotate")
      return target === "angle" ? [o.angle] : [...o[target]];
    throw new Error("关键形属性与对象不符");
  };
  const previous = new Map<string, number[]>();
  if (old && old.axes.join() === common.axes.join())
    for (const [i, value] of keyValues(old).entries()) {
      previous.set(
        JSON.stringify(old.axes.map((a) => keyPose(old, i)[a])),
        value,
      );
    }
  function reserve(count: number) {
    new GeometryBudget().spend(count * length, o.id, "keyform-values");
    if (count > 65536)
      throw new Error("关键形值超出编辑预算，请减少轴坐标或使用稀疏连接。");
  }
  if (mode === "grid-linear") {
    const coordinates = layout.grid.map(row);
    const count = coordinates.reduce((n, a) => n * a.length, 1);
    reserve(count);
    const block: Keyform = {
      ...common,
      mode,
      coordinates,
      outside: fallback ? "clamp-axis" : "reject",
      values: new Array<number[]>(count),
    };
    for (let i = 0; i < count; i++) {
      const q = keyPose(block, i);
      block.values[i] =
        previous.get(JSON.stringify(block.axes.map((a) => q[a]))) ?? initial();
    }
    return block;
  }
  const coords = axes.length
    ? layout.points.trim().split(/\r?\n/).map(row)
    : [[]];
  const cells = axes.length ? layout.cells.trim().split(/\r?\n/).map(row) : [];
  reserve(coords.length);
  const oldIds = new Map(
    old?.mode === "simplex-linear"
      ? old.points.map((p) => [JSON.stringify(p.at), p.id])
      : [],
  );
  const points = coords.map((at, i) => ({
    id:
      oldIds.get(JSON.stringify(at)) ??
      (oldIds.size ? crypto.randomUUID() : "p" + i),
    at,
    value: previous.get(JSON.stringify(at)) ?? initial(),
  }));
  const simplices = cells.map((ids, i) => ({
    id: "s" + i,
    keys: ids.map((j) => {
      if (!Number.isInteger(j) || !points[j])
        throw new Error("连接中第 " + (i + 1) + " 行的关键点序号无效。");
      return points[j]!.id;
    }),
  }));
  if (old?.mode === "simplex-linear") {
    const oldCells = new Map(
      old.simplices.map((s) => [JSON.stringify([...s.keys].sort()), s.id]),
    );
    for (const s of simplices)
      s.id =
        oldCells.get(JSON.stringify([...s.keys].sort())) ?? crypto.randomUUID();
  }
  return {
    ...common,
    mode,
    points,
    simplices,
    outside: fallback ? "nearest-key" : "reject",
  };
}
export function existingLayout(k: Keyform | undefined, axes: Parameter[]) {
  const layout = newLayout(axes);
  if (k?.mode === "grid-linear")
    layout.grid = k.coordinates.map((a) => a.join(", "));
  if (k?.mode === "simplex-linear") {
    const index = new Map(k.points.map((p, i) => [p.id, i]));
    layout.points = k.points.map((p) => p.at.join(", ")).join("\n");
    layout.cells = k.simplices
      .map((s) => s.keys.map((id) => index.get(id)).join(", "))
      .join("\n");
  }
  return layout;
}

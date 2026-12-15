import {
  deformation,
  geometryFormat,
  geometryMath,
  RiloomError,
  validateMeshShape,
  validateControllerShape,
  type Vec2,
  type Affine,
  type Controller,
  type Mesh,
  type ProjectModel,
  type GeometryChange,
  type Parameter,
  type Pose,
} from "@riloom/contracts";
import { GeometryBudget, units, orient } from "./exact.js";
import {
  finiteGeometry,
  geometryError,
  geometryLimit,
  interpolate,
  keyValues,
  resolvedPose,
  validateBlock,
} from "./keyforms.js";

export function identity(): Affine {
  return [1, 0, 0, 1, 0, 0];
}
export function affinePoint(b: Affine, p: Vec2, out: Vec2 = [0, 0]): Vec2 {
  const x = p[0],
    y = p[1];
  out[0] = b[0] * x + b[2] * y + b[4];
  out[1] = b[1] * x + b[3] * y + b[5];
  return out;
}
export function invertible([a, b, c, d]: Affine) {
  return units(a) * units(d) !== units(b) * units(c);
}
export function targetLength(o: Mesh | Controller, key: string) {
  if ("drawItemId" in o) {
    if (key === "vertices") return o.vertices.length * 2;
    if (key === "opacity" || key === "drawOrder") return 1;
  } else if (o.mode === "rotate") {
    if (key === "pivot" || key === "translation") return 2;
    if (key === "angle") return 1;
  } else if (key === "nodes") return o.nodes.length * 2;
  return geometryError(o.id, "关键形属性与对象类型不匹配", { target: key });
}
function validateMesh(m: Mesh) {
  if (m.vertices.length !== m.uv.length)
    geometryError(m.id, "顶点与 UV 必须一一对应", {
      vertices: m.vertices.length,
      uv: m.uv.length,
    });
  if (m.uv.some((v) => v.some((n) => n < 0 || n > 1)))
    geometryError(m.id, "UV 超出源纹理范围");
  const pins = m.pinned ?? [];
  if (pins.some((v, i) => !m.vertices[v] || (i > 0 && v <= pins[i - 1]!)))
    geometryError(m.id, "固定顶点序号需要有效、唯一且递增");
  const seen = new Set<string>();
  let nonempty = false;
  for (const [i, t] of m.triangles.entries()) {
    if (t.some((x) => x >= m.vertices.length) || new Set(t).size !== 3)
      geometryError(m.id, "三角形顶点索引越界或重复", { triangle: i });
    const key = [...t].sort((a, b) => a - b).join();
    if (seen.has(key)) geometryError(m.id, "重复的三角形", { triangle: i });
    seen.add(key);
    if (orient(m.vertices[t[0]]!, m.vertices[t[1]]!, m.vertices[t[2]]!))
      nonempty = true;
  }
  if (!nonempty) geometryError(m.id, "网格必须包含有效的静止面片");
  const meta = m.remesh;
  if (!meta) return;
  if (meta.sourceMeshId !== m.id || meta.sources.length !== m.vertices.length)
    geometryError(m.id, "重布网来源不完整");
  for (const source of meta.sources) {
    if (
      "weights" in source &&
      Math.abs(source.weights.reduce((a, b) => a + b, 0) - 1) >
        8 * Number.EPSILON
    )
      geometryError(m.id, "来源重心权重之和必须为 1");
  }
  if (meta.preservationMode === "exact") {
    if (meta.sampling || meta.errors.length)
      geometryError(m.id, "精确保留不能混入采样结果");
  } else {
    const r = meta.sampling;
    if (
      !r ||
      !r.steps ||
      meta.errors.length !== (r.poses.length - 1) * (r.steps ?? 1) + 1 ||
      r.positionTolerance === undefined ||
      r.uvTolerance === undefined ||
      meta.errors.some(
        (e) =>
          e.position > r.positionTolerance! ||
          e.uv > r.uvTolerance! ||
          e.positionFaces[1] >= m.triangles.length ||
          e.uvFaces[1] >= m.triangles.length,
      )
    )
      geometryError(m.id, "重布网采样范围不完整或误差超限");
  }
}
function validateControl(c: Controller) {
  if (!c.name.trim()) geometryError(c.id, "控制器名称不能为空");
  if (c.mode === "warp") {
    if (c.nodes.length !== c.columns * c.rows)
      geometryError(c.id, "变形笼节点与行列数不符");
    for (const i of [0, 1] as const) {
      const max = c.origin[i] + c.size[i];
      if (!Number.isFinite(max) || max <= c.origin[i])
        geometryError(c.id, "变形笼边界无法表示");
    }
  }
}

export function controllerChain(
  o: Controller | Mesh,
  controllers: ReadonlyMap<string, Controller>,
) {
  const ids = new Set([o.id]),
    out: Controller[] = [];
  let next = o.parent;
  while (next !== undefined) {
    const controller = controllers.get(next);
    if (!controller || ids.has(next))
      geometryError(o.id, controller ? "父控制层级存在环" : "父控制不存在", {
        chain: [...ids, next],
      });
    if (ids.size > 128) geometryLimit(o.id, "控制层级超过 128 层");
    ids.add(next);
    out.push(controller);
    next = controller.parent;
  }
  return out;
}

export function validateGeometry(model: ProjectModel) {
  if (model.formatVersion !== geometryFormat) {
    if (model.meshes !== undefined || model.controllers !== undefined)
      geometryError(model.projectId, "当前工程格式不支持几何数据");
    return;
  }
  if (!Array.isArray(model.meshes) || !Array.isArray(model.controllers))
    geometryError(model.projectId, "缺少工程几何集合");
  const drawings = new Set((model.drawItems ?? []).map((d) => d.id));
  const assigned = new Set<string>(),
    ids = new Set<string>();
  const parameters = new Map(model.parameters.map((p) => [p.id, p]));
  const pose = resolvedPose(model.parameters),
    budget = new GeometryBudget();
  const objects = [...model.controllers, ...model.meshes];
  for (const c of model.controllers) {
    validateControllerShape(c);
    validateControl(c);
    budget.spend(c.mode === "warp" ? c.nodes.length : 1, c.id, "controller");
  }
  for (const m of model.meshes) {
    validateMeshShape(m);
    if (!drawings.has(m.drawItemId) || assigned.has(m.drawItemId))
      geometryError(m.id, "网格的绘画不存在或已绑定网格", {
        drawing: m.drawItemId,
      });
    assigned.add(m.drawItemId);
    budget.spend(m.vertices.length + m.triangles.length, m.id, "mesh");
    validateMesh(m);
  }
  const registry = new Map(model.controllers.map((c) => [c.id, c]));
  for (const o of objects) {
    if (ids.has(o.id)) geometryError(o.id, "重复的几何对象标识");
    ids.add(o.id);
    if (o.algorithm !== deformation || o.kernel !== geometryMath)
      geometryError(o.id, "几何算法版本不匹配");
    if (!invertible(o.binding)) geometryError(o.id, "绑定矩阵不可逆");
    const chain = controllerChain(o, registry);
    if (o.attachment) {
      const { branches, target, index } = o.attachment;
      for (const parameter of Object.keys(o.attachment.pose))
        if (!parameters.has(parameter))
          geometryError(o.id, "附着姿态的参数不存在", { parameter });
      const warps = chain.filter((c) => c.mode === "warp");
      for (const [i, branch] of branches.entries()) {
        const warp = warps[i];
        if (
          !warp ||
          branch.controllerId !== warp.id ||
          branch.column < -1 ||
          branch.column >= warp.columns ||
          branch.row < -1 ||
          branch.row >= warp.rows
        )
          geometryError(o.id, "附着分片与父控制链不符", {
            controller: branch.controllerId,
            column: branch.column,
            row: branch.row,
          });
      }
      if (branches.length < warps.length)
        geometryError(o.id, "附着缺少父控制分片", {
          controller: warps[branches.length]!.id,
        });
      if (
        (target === undefined) !== (index === undefined) ||
        (target !== undefined &&
          index !== undefined &&
          2 * index >= targetLength(o, target))
      )
        geometryError(o.id, "附着的手柄序号无效");
    }
    const targets = new Set<string>();
    for (const k of o.keyforms) {
      if (targets.has(k.target) || ids.has(k.id))
        geometryError(k.id, "关键形标识或目标属性重复", { owner: o.id });
      ids.add(k.id);
      targets.add(k.target);
      validateBlock(k, parameters, targetLength(o, k.target), budget);
      if ("drawItemId" in o && o.pinned?.length && k.target === "vertices") {
        for (const value of keyValues(k))
          for (const vertex of o.pinned)
            if (value[2 * vertex] !== 0 || value[2 * vertex + 1] !== 0)
              geometryError(o.id, "固定区域的所有局部关键形位移必须为零", {
                vertex,
                keyform: k.id,
              });
      }
      interpolate(k, parameters, pose, budget);
    }
  }
}

// Both directions retain collection order. The caller validates the full
// graph after a whole change set, allowing a parent and child to move together.
export function replaceGeometry(
  model: ProjectModel,
  change: GeometryChange,
  canonical: (value: unknown) => string,
): GeometryChange {
  const items: (Mesh | Controller)[] | undefined =
    change.type === "replaceMesh" ? model.meshes : model.controllers;
  if (!items || model.formatVersion !== geometryFormat)
    geometryError(model.projectId, "请先升级几何格式");
  const { before, after } = change;
  if (!before && !after) geometryError(model.projectId, "几何操作缺少目标");
  const id = before?.id ?? after!.id;
  if (before && after && before.id !== after.id)
    geometryError(id, "几何对象身份不能改变");
  const i = items.findIndex((o) => o.id === id);
  if (before ? i < 0 || canonical(before) !== canonical(items[i]) : i >= 0)
    throw new RiloomError("REVISION_CONFLICT", "几何对象已改变", {
      objectId: id,
    });
  const index = before ? i : (change.index ?? items.length);
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index > items.length ||
    (before && change.index !== undefined)
  )
    geometryError(id, "几何对象位置无效");
  if (after) items.splice(index, before ? 1 : 0, structuredClone(after));
  else items.splice(index, 1);
  return {
    type: change.type,
    before: after,
    after: before,
    ...(!after ? { index } : {}),
  } as GeometryChange;
}

export function evaluateBlocks(
  object: Mesh | Controller,
  params: ReadonlyMap<string, Parameter>,
  pose: Pose,
  budget: GeometryBudget,
) {
  const values = new Map<string, number[]>();
  for (const k of object.keyforms) {
    const value = interpolate(k, params, pose, budget);
    for (const x of value) finiteGeometry(x, k.id);
    values.set(k.target, value);
  }
  return values;
}

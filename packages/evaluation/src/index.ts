import {
  deformation,
  geometryMath,
  type Controller,
  type Mesh,
  type ProjectModel,
  type EvaluatedMesh,
  type GeometryPose,
  type Pose,
  type Vec2,
  type Parameter,
} from "@riloom/contracts";
import {
  affinePoint,
  finiteGeometry,
  controllerChain,
  evaluateBlocks,
  GeometryBudget,
  geometryError,
  resolvedPose,
} from "@riloom/core";
import { point, vertexMapping } from "./transforms.js";
export * from "./transforms.js";
export * from "./texels.js";
export * from "./composite.js";

export function poseController(
  c: Controller,
  params: ReadonlyMap<string, Parameter>,
  pose: Pose,
  budget = new GeometryBudget(),
): Controller {
  const keys = evaluateBlocks(c, params, pose, budget);
  if (c.mode === "rotate")
    return {
      ...c,
      pivot: (keys.get("pivot") as Vec2 | undefined) ?? c.pivot,
      translation:
        (keys.get("translation") as Vec2 | undefined) ?? c.translation,
      angle: keys.get("angle")?.[0] ?? c.angle,
    };
  const delta = keys.get("nodes");
  if (!delta) return c;
  return {
    ...c,
    nodes: c.nodes.map(([x, y], i) =>
      point(x + delta[2 * i]!, y + delta[2 * i + 1]!, c.id),
    ),
  };
}

export function geometryContext(
  model: ProjectModel,
  requested: Pose = {},
  budget = new GeometryBudget(),
) {
  const pose = resolvedPose(model.parameters, requested);
  const params = new Map(model.parameters.map((p) => [p.id, p]));
  const controls = new Map(
    (model.controllers ?? []).map((c) => [
      c.id,
      poseController(c, params, pose, budget),
    ]),
  );
  const items = new Map((model.drawItems ?? []).map((d) => [d.id, d]));
  return { pose, params, controls, items, budget };
}
export type GeometryContext = ReturnType<typeof geometryContext>;
export function meshPlacement(ctx: GeometryContext, m: Mesh) {
  const item = ctx.items.get(m.drawItemId);
  if (!item) geometryError(m.id, "找不到网格对应的绘画");
  const chain = controllerChain(m, ctx.controls);
  const keys = evaluateBlocks(m, ctx.params, ctx.pose, ctx.budget);
  const delta = keys.get("vertices");
  function boundVertex(i: number) {
    const pos = m.vertices[i]!,
      x = pos[0],
      y = pos[1];
    const local = point(
      item!.x + x + (delta?.[2 * i] ?? 0),
      item!.y + y + (delta?.[2 * i + 1] ?? 0),
      m.id,
    );
    affinePoint(m.binding, local, local);
    finiteGeometry(local[0], m.id);
    finiteGeometry(local[1], m.id);
    return local;
  }
  return { item, chain, keys, boundVertex };
}
export function evaluateMesh(ctx: GeometryContext, m: Mesh): EvaluatedMesh {
  const { item, chain, keys, boundVertex } = meshPlacement(ctx, m);
  ctx.budget.spend(
    m.vertices.length * (1 + chain.length),
    m.id,
    "world-vertices",
  );
  // Each posed control has one angle for the whole surface.
  const world = vertexMapping(chain);
  const vertices = m.vertices.map((_, i) => world(boundVertex(i)));
  return {
    id: m.id,
    drawItemId: item.id,
    assetId: item.assetId,
    vertices,
    uv: m.uv,
    triangles: m.triangles,
    opacity: keys.get("opacity")?.[0] ?? item.opacity,
    drawOrder: keys.get("drawOrder")?.[0] ?? item.drawOrder,
  };
}
export function evaluatePose(
  model: ProjectModel,
  requested: Pose = {},
  budget = new GeometryBudget(),
): GeometryPose {
  const ctx = geometryContext(model, requested, budget);
  return {
    algorithm: deformation,
    kernel: geometryMath,
    pose: ctx.pose,
    controllers: [...ctx.controls.values()],
    meshes: (model.meshes ?? []).map((m) => evaluateMesh(ctx, m)),
  };
}
export function evaluateScene(
  model: ProjectModel,
  pose: Pose = {},
  budget = new GeometryBudget(),
) {
  const result = evaluatePose(model, pose, budget);
  const meshes = new Map(result.meshes.map((m) => [m.drawItemId, m]));
  const items = (model.drawItems ?? []).map((item) => {
    const m = meshes.get(item.id);
    return m ? { ...item, opacity: m.opacity, drawOrder: m.drawOrder } : item;
  });
  return { items, meshes, pose: result.pose };
}
export type SceneGeometry = ReturnType<typeof evaluateScene>;

export function warpNode(c: import("@riloom/contracts").Warp, i: number): Vec2 {
  return [
    c.origin[0] + ((i % c.columns) / (c.columns - 1)) * c.size[0],
    c.origin[1] + (Math.floor(i / c.columns) / (c.rows - 1)) * c.size[1],
  ];
}
export function controlHandles(ctx: GeometryContext, id: string) {
  const c = ctx.controls.get(id);
  if (!c) geometryError(id, "控制不存在");
  const chain = controllerChain(c, ctx.controls);
  const world = vertexMapping(chain);
  const mapped = (p: Vec2) => world(affinePoint(c.binding, p));
  if (c.mode === "rotate")
    return [
      mapped([c.pivot[0] + c.translation[0], c.pivot[1] + c.translation[1]]),
    ];
  return c.nodes.map(([x, y], i) => {
    const [u, v] = warpNode(c, i);
    return mapped([u + x, v + y]);
  });
}

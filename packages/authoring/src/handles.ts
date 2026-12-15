import {
  type BranchAttachment,
  type Controller,
  type GeometryEdit,
  type Keyform,
  type Mesh,
  type ProjectModel,
  type Vec2,
} from "@riloom/contracts";
import {
  affinePoint,
  controllerChain,
  evaluateBlocks,
  geometryError,
  keyValues,
} from "@riloom/core";
import {
  geometryContext,
  inverse,
  toLocal,
  warpNode,
} from "@riloom/evaluation";

export function keyPose(k: Keyform, index: number) {
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= (k.mode === "grid-linear" ? k.values : k.points).length
  )
    geometryError(k.id, "关键形索引越界");
  const at =
    k.mode === "simplex-linear"
      ? k.points[index]!.at
      : k.coordinates.map((axis) => {
          const x = axis[index % axis.length]!;
          index = Math.floor(index / axis.length);
          return x;
        });
  return Object.fromEntries(k.axes.map((axis, i) => [axis, at[i]!]));
}

export function checkAttachments(
  id: string,
  requested: BranchAttachment[],
  actual: BranchAttachment[],
) {
  if (
    new Set(requested.map((a) => a.controllerId)).size !== requested.length ||
    requested.some(
      (a) => !actual.some((b) => a.controllerId === b.controllerId),
    )
  )
    geometryError(id, "附着分片必须属于父控制链");
}
type Move = Extract<GeometryEdit, { op: "moveHandle" }>;

// Locate the visible handle at the selected key's pose. Base shape edits
// subtract the active displacement, while keyed edits subtract the rest shape.
export function moveHandle(
  model: ProjectModel,
  obj: Mesh | Controller,
  edit: Move,
) {
  const { target, index, keyIndex, world, attachments = [] } = edit;
  const after = structuredClone(obj);
  const block = after.keyforms.find((k) => k.target === target);
  if (keyIndex !== undefined && !block)
    geometryError(obj.id, "没有可编辑的关键形");
  const ctx = geometryContext(model, {
    ...edit.pose,
    ...(keyIndex !== undefined ? keyPose(block!, keyIndex) : {}),
  });
  const key = keyIndex !== undefined ? keyValues(block!)[keyIndex] : undefined;
  const chain = controllerChain(obj, ctx.controls);
  const { point, attachments: branches } = toLocal(chain, world, attachments);
  checkAttachments(obj.id, attachments, branches);
  const local = affinePoint(inverse(obj.binding, obj.id), point);
  const active = evaluateBlocks(obj, ctx.params, ctx.pose, ctx.budget).get(
    target,
  );
  if (branches.length)
    after.attachment = { target, index, pose: ctx.pose, branches };
  else delete after.attachment;
  if ("drawItemId" in after || after.mode === "warp") {
    const mesh = "drawItemId" in after;
    if (mesh && after.pinned?.includes(index))
      geometryError(after.id, "请先解除顶点固定", { vertex: index });
    const positions = mesh ? after.vertices : after.nodes;
    const pos = positions[index];
    if (!pos || target !== (mesh ? "vertices" : "nodes"))
      geometryError(obj.id, "顶点或节点索引无效");
    const drawing = mesh ? ctx.items.get(after.drawItemId)! : null;
    const origin: Vec2 = mesh
      ? [drawing!.x, drawing!.y]
      : warpNode(after, index);
    for (const j of [0, 1] as const) {
      const i = index * 2 + j;
      const value = local[j] - origin[j];
      if (key) key[i] = value - pos[j];
      else pos[j] = value - (active?.[i] ?? 0);
    }
    if (mesh && !key) delete after.remesh;
  } else {
    if (index !== 0 || (target !== "pivot" && target !== "translation"))
      geometryError(after.id, "请选择旋转中心或平移");
    if (!key && active)
      geometryError(after.id, "当前属性由关键形驱动，请先选中关键形");
    const rotate = ctx.controls.get(obj.id)!;
    if (rotate.mode !== "rotate") geometryError(obj.id, "旋转控制不存在");
    const offset = target === "pivot" ? rotate.translation : rotate.pivot;
    const dest = key ?? after[target];
    for (const i of [0, 1] as const) dest[i] = local[i] - offset[i];
  }
  return after;
}

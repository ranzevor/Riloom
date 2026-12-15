import { captureKey } from "./capture.js";
import { contourMesh } from "./contour.js";
export { contourMesh };
import { moveHandle, checkAttachments } from "./handles.js";
export { keyPose } from "./handles.js";
import {
  deformation,
  geometryFormat,
  geometryMath,
  maxDraftChanges,
  validateGeometryEdit,
  type Affine,
  type BranchAttachment,
  type Change,
  type Controller,
  type GeometryChange,
  type GeometryEdit,
  type Mesh,
  type ProjectModel,
  type Pose,
  type Vec2,
} from "@riloom/contracts";
import {
  affinePoint,
  applyChanges,
  replayChanges,
  canonicalJson,
  controllerChain,
  geometryError,
  geometryLimit,
  GeometryBudget,
  identity,
  invertible,
  orient,
} from "@riloom/core";
import {
  closePoint,
  deform,
  evaluatePose,
  geometryContext,
  meshPlacement,
  inverse,
  multiply,
  piece,
  rigid,
  through,
  toLocal,
  warpCell,
} from "@riloom/evaluation";
import { remesh } from "./remesh.js";

export function gridMesh(
  model: ProjectModel,
  drawItemId: string,
  id: string,
  columns = 2,
  rows = 2,
): Mesh {
  const drawing = model.drawItems?.find((d) => d.id === drawItemId);
  const asset = model.assets?.find((a) => a.id === drawing?.assetId);
  if (!drawing || !asset) geometryError(drawItemId, "找不到绘画素材");
  if (
    !Number.isInteger(columns) ||
    columns < 2 ||
    !Number.isInteger(rows) ||
    rows < 2
  )
    geometryError(id, "网格至少需要两行两列顶点");
  if (columns * rows > 131072) geometryLimit(id, "网格顶点数超过限制");
  const mesh: Mesh = {
    algorithm: deformation,
    kernel: geometryMath,
    id,
    drawItemId,
    binding: identity(),
    vertices: [],
    uv: [],
    triangles: [],
    keyforms: [],
  };
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < columns; x++) {
      const u = x / (columns - 1),
        v = y / (rows - 1);
      mesh.vertices.push([u * asset.width, v * asset.height]);
      mesh.uv.push([u, v]);
      const i = y * columns + x;
      if (x + 1 < columns && y + 1 < rows)
        mesh.triangles.push(
          [i, i + 1, i + columns + 1],
          [i, i + columns + 1, i + columns],
        );
    }
  return mesh;
}
type GeometryObject = Mesh | Controller;
function requireObject(model: ProjectModel, id: string) {
  const obj =
    model.meshes?.find((m) => m.id === id) ??
    model.controllers?.find((c) => c.id === id);
  if (!obj) geometryError(id, "几何对象不存在");
  return obj;
}
function replacement(
  before: GeometryObject,
  after: GeometryObject | null,
): GeometryChange {
  const type = "drawItemId" in before ? "replaceMesh" : "replaceController";
  return { type, before, after } as GeometryChange;
}
// Record invalidated descendant attachments as ordinary replacements. They
// belong to the same gesture and its inverse restores the original branches.
function bindingChanges(
  model: ProjectModel,
  op: GeometryChange,
): GeometryChange[] {
  const changes = [op];
  if (op.type !== "replaceController" || !op.before || !op.after)
    return changes;
  const { before, after } = op;
  if (
    before.parent === after.parent &&
    before.mode === after.mode &&
    !(
      before.mode === "warp" &&
      after.mode === "warp" &&
      (before.columns !== after.columns || before.rows !== after.rows)
    )
  )
    return changes;
  const controls = new Map(model.controllers?.map((c) => [c.id, c]));
  for (const obj of [...(model.controllers ?? []), ...(model.meshes ?? [])]) {
    if (
      !obj.attachment ||
      !controllerChain(obj, controls).some((c) => c.id === before.id)
    )
      continue;
    const detached = { ...obj };
    delete detached.attachment;
    changes.push(replacement(obj, detached));
  }
  return changes;
}
function bindAt(chain: Controller[], input: Vec2) {
  let matrix = identity();
  const branches: BranchAttachment[] = [];
  for (const control of chain) {
    const p = affinePoint(matrix, input);
    let affine: Affine;
    if (control.mode === "rotate") affine = rigid(control);
    else {
      const a = warpCell(control, p).attachment;
      branches.push(a);
      affine = piece(control, a);
    }
    matrix = multiply(control.binding, multiply(affine, matrix));
  }
  return { matrix, branches };
}
function rebind(
  model: ProjectModel,
  before: GeometryObject,
  after: GeometryObject,
  pose: Pose,
  attachments: BranchAttachment[],
) {
  const ctx = geometryContext(model, pose);
  const old = controllerChain(before, ctx.controls),
    next = controllerChain(after, ctx.controls);
  const initial = evaluatePose(model, pose);
  // The source attachment is already known in the chosen pose. Recovering
  // it by inversion could pick a different sheet after a fold or a pose change.
  const q =
    "drawItemId" in before
      ? meshPlacement(ctx, before).boundVertex(0)
      : affinePoint(
          before.binding,
          deform(
            ctx.controls.get(before.id)!,
            before.mode === "rotate" ? before.pivot : before.origin,
          ),
        );
  const world = through(old, q);
  const source = bindAt(old, q);
  const destination = toLocal(next, world, attachments);
  const target = bindAt(next, destination.point);
  checkAttachments(before.id, attachments, target.branches);
  after.binding = multiply(
    inverse(target.matrix, before.id),
    multiply(source.matrix, before.binding),
  );
  if (!invertible(after.binding))
    geometryError(before.id, "保持当前姿态时绑定不可逆");
  after.attachment = { pose: ctx.pose, branches: target.branches };
  const updated = applyChanges(
    model,
    bindingChanges(model, replacement(before, after)),
  ).model;
  const evaluated = evaluatePose(updated, pose);
  for (const [i, a] of initial.meshes.entries()) {
    const b = evaluated.meshes[i]!;
    if (a.vertices.some((p, j) => !closePoint(p, b.vertices[j]!)))
      geometryError(before.id, "重绑定无法保持所选姿态的全部顶点", {
        mesh: a.id,
      });
  }
}

export function planGeometry(
  model: ProjectModel,
  action: GeometryEdit,
): GeometryChange {
  validateGeometryEdit(action);
  switch (action.op) {
    case "moveHandle": {
      const before = requireObject(model, action.id);
      return replacement(before, moveHandle(model, before, action));
    }
    case "contour":
      return {
        type: "replaceMesh",
        before: null,
        after: contourMesh(model, action),
      };
    case "pin": {
      const before = model.meshes?.find((m) => m.id === action.meshId);
      if (!before) geometryError(action.meshId, "找不到需要固定的网格");
      const pins = new Set(before.pinned);
      for (const i of action.vertices) {
        if (!before.vertices[i])
          geometryError(before.id, "固定顶点序号越界", { vertex: i });
        if (action.fixed) pins.add(i);
        else pins.delete(i);
      }
      const after = { ...before };
      if (pins.size) after.pinned = [...pins].sort((a, b) => a - b);
      else delete after.pinned;
      return { type: "replaceMesh", before, after };
    }
    case "grid":
      return {
        type: "replaceMesh",
        before: null,
        after: gridMesh(
          model,
          action.drawItemId,
          action.meshId,
          action.columns,
          action.rows,
        ),
      };
    case "replaceMesh": {
      const current =
        model.meshes?.find((m) => m.id === action.mesh.id) ?? null;
      const after = structuredClone(action.mesh);
      if (
        after.remesh &&
        canonicalJson(after.remesh) !== canonicalJson(current?.remesh ?? null)
      )
        geometryError(after.id, "需通过重布网操作生成来源映射");
      if (current && current.drawItemId !== after.drawItemId)
        geometryError(current.id, "网格替换不能更改绘画身份");
      if (current) checkProtectedSurface(current, after);
      if (current && hasNewSurface(current, after)) {
        delete after.remesh;
        delete after.attachment;
      }
      return { type: "replaceMesh", before: current, after };
    }
    case "replaceController":
      return {
        type: "replaceController",
        before:
          model.controllers?.find((c) => c.id === action.controller.id) ?? null,
        after: structuredClone(action.controller),
      };
    case "remove": {
      const target = requireObject(model, action.id);
      const children = [
        ...(model.controllers ?? []),
        ...(model.meshes ?? []),
      ].filter((o) => o.parent === target.id);
      if (children.length)
        geometryError(action.id, "控制器仍有子对象，请先更改绑定", {
          children: children.map((c) => c.id),
        });
      return replacement(target, null);
    }
    case "captureKey": {
      const object = requireObject(model, action.id);
      const block = object.keyforms.find((k) => k.target === action.target);
      if (!block) geometryError(object.id, "请先为选中属性建立关键形");
      const { keyform } = captureKey(
        block,
        model.parameters,
        action.pose,
        action.keyId,
      );
      if (keyform === block) geometryError(block.id, "此姿态已有关键形");
      return planGeometry(model, {
        op: "setKeyform",
        id: object.id,
        target: action.target,
        keyform,
      });
    }
    case "setKeyform": {
      const before = requireObject(model, action.id),
        after = structuredClone(before);
      if (action.keyform && action.keyform.target !== action.target)
        geometryError(action.id, "关键形目标不匹配");
      const index = after.keyforms.findIndex((k) => k.target === action.target);
      if (action.keyform) {
        if (index < 0) after.keyforms.push(action.keyform);
        else after.keyforms[index] = action.keyform;
      } else if (index >= 0) after.keyforms.splice(index, 1);
      return replacement(before, after);
    }
    case "reparent": {
      const before = requireObject(model, action.id),
        after = structuredClone(before);
      if (action.parent === null) delete after.parent;
      else after.parent = action.parent;
      delete after.attachment;
      if (action.preserve)
        rebind(
          model,
          before,
          after,
          action.preserve.pose,
          action.preserve.attachments ?? [],
        );
      return replacement(before, after);
    }
    case "remesh": {
      const before = model.meshes?.find((m) => m.id === action.meshId);
      if (!before) geometryError(action.meshId, "重布网来源不存在");
      return {
        type: "replaceMesh",
        before,
        after: remesh(model, before.id, action),
      };
    }
  }
}

function checkProtectedSurface(before: Mesh, after: Mesh) {
  if (!before.pinned?.length || !hasNewSurface(before, after)) return;
  const pins = new Set(after.pinned);
  function connected(m: Mesh) {
    const result = new Set<number>();
    for (const [a, b, c] of m.triangles) {
      if (!m.vertices[a] || !m.vertices[b] || !m.vertices[c]) continue;
      if (orient(m.vertices[a], m.vertices[b], m.vertices[c]))
        result.add(a).add(b).add(c);
    }
    return result;
  }
  const previous = connected(before),
    current = connected(after);
  for (const i of before.pinned) {
    if (
      !pins.has(i) ||
      (previous.has(i) && !current.has(i)) ||
      !after.vertices[i] ||
      !after.uv[i] ||
      canonicalJson([before.vertices[i], before.uv[i]]) !==
        canonicalJson([after.vertices[i], after.uv[i]])
    )
      geometryError(
        before.id,
        "请先解除顶点固定，再修改静止位置、UV 或断开连接",
        {
          vertex: i,
        },
      );
  }
}
function hasNewSurface(a: Mesh, b: Mesh) {
  return (
    canonicalJson([a.vertices, a.uv, a.triangles]) !==
    canonicalJson([b.vertices, b.uv, b.triangles])
  );
}
export function prepareGeometry(source: ProjectModel, edits: GeometryEdit[]) {
  if (
    !edits.length ||
    edits.length + Number(source.formatVersion !== geometryFormat) >
      maxDraftChanges
  )
    geometryError(source.projectId, "请提供有效数量的几何编辑");
  const changes: Change[] = [];
  let current = source;
  if (current.formatVersion !== geometryFormat) {
    const update: Change = {
      type: "setFormat",
      before: current.formatVersion,
      after: geometryFormat,
    };
    current = applyChanges(current, [update]).model;
    changes.push(update);
  }
  for (const [index, edit] of edits.entries()) {
    const op = planGeometry(current, edit);
    if (index === 0) op.gestureStart = true;
    const group = bindingChanges(current, op);
    if (changes.length + group.length > maxDraftChanges)
      geometryLimit(source.projectId, "关联几何变更超过草稿上限，请先拆分操作");
    current = applyChanges(current, group).model;
    changes.push(...group);
  }
  const { model, inverse } = applyChanges(source, changes);
  const preview = evaluatePose(model);
  return { changes, model, inverse, preview };
}

// Recompute the provenance from the exact prefix of an incoming draft. A raw
// saveDraft may carry a mesh, but cannot assert successful sampling on trust.
export function verifyGeometryChanges(
  base: ProjectModel,
  changes: Change[],
  model: ProjectModel,
) {
  const budget = new GeometryBudget();
  for (const [index, op] of changes.entries()) {
    if (op.type !== "replaceMesh" || !op.after) continue;
    if (op.before && op.before.drawItemId !== op.after.drawItemId)
      geometryError(op.after.id, "网格不能改绑其他绘画");
    const proof = op.after.remesh;
    if (!proof) {
      if (op.before) checkProtectedSurface(op.before, op.after);
      continue;
    }
    if (
      op.before &&
      !hasNewSurface(op.before, op.after) &&
      canonicalJson(op.before.remesh ?? null) === canonicalJson(proof)
    )
      continue;
    if (!op.before || proof.inputVertexCount > proof.sources.length)
      geometryError(op.after.id, "缺少重布网的来源");
    const prefix = index
      ? replayChanges(base, changes.slice(0, index)).model
      : base;
    const expected = remesh(
      prefix,
      op.after.id,
      {
        sources: proof.sources.slice(0, proof.inputVertexCount),
        triangles: proof.inputTriangles,
        preservationMode: proof.preservationMode,
        ...(proof.sampling ? { sampling: proof.sampling } : {}),
      },
      budget,
    );
    if (canonicalJson(expected) !== canonicalJson(op.after))
      geometryError(op.after.id, "重布网记录与完整复验不符");
  }
  if (model.meshes?.length || model.controllers?.length)
    evaluatePose(model, {}, budget);
}
export function geometryDependencies(model: ProjectModel, drawItemId: string) {
  const mesh = model.meshes?.find((m) => m.drawItemId === drawItemId);
  if (!mesh) return undefined;
  const chain = controllerChain(
    mesh,
    new Map(model.controllers?.map((c) => [c.id, c])),
  );
  const axes = new Set(
    [mesh, ...chain].flatMap((o) => o.keyforms.flatMap((k) => k.axes)),
  );
  return {
    mesh,
    chain,
    parameters: model.parameters
      .filter((p) => axes.has(p.id))
      .map(({ id, min, max, value }) => ({ id, min, max, value })),
  };
}

import {
  RiloomError,
  openingFormat,
  type Asset,
  type Change,
  type DrawItem,
  type Mesh,
  type LayerGroup,
  type OpeningRecipe,
  type OpeningCheck,
  type ProjectModel,
} from "@riloom/contracts";
import { canonicalJson, workingPixels } from "@riloom/core";
import { clippingMembers, maskDependencies } from "./layers.js";
import { geometryDependencies } from "./geometry.js";

function source(model: ProjectModel, id: string, role: string) {
  const drawing = model.drawItems?.find((d) => d.id === id);
  const asset = model.assets?.find((a) => a.id === drawing?.assetId);
  if (!drawing || !asset)
    throw new RiloomError("INVALID_INPUT", role + "绘画不存在", {
      objectId: id,
      changes: [],
    });
  const groups: LayerGroup[] = [];
  let parent = drawing.parentId;
  while (parent) {
    const group = model.groups?.find((g) => g.id === parent);
    if (!group || groups.includes(group))
      throw new RiloomError("DATA_CORRUPT", role + "分组关系无效", {
        objectId: id,
        changes: [],
      });
    groups.push(group);
    parent = group.parentId;
  }
  const objectMasks = maskDependencies(model, id);
  return {
    drawing,
    asset,
    groups,
    ...(objectMasks ? { objectMasks } : {}),
    geometry: geometryDependencies(model, id) ?? null,
  };
}

type Targets = Pick<
  OpeningRecipe,
  "fabricId" | "bodyId" | "repair" | "sampling"
>;

function pathParameters(model: ProjectModel, recipe: Targets) {
  const poses = recipe.sampling?.poses ?? [];
  const axes = new Set(poses.flatMap((p) => Object.keys(p)));
  return model.parameters
    .filter((p) => axes.has(p.id))
    .map(({ id, min, max, value }) => ({
      id,
      min,
      max,
      ...(poses.some((p) => !Object.hasOwn(p, id)) ? { value } : {}),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
export function replayAxes(check: OpeningCheck) {
  const ids = new Set<string>();
  for (const range of check.ranges)
    for (const pose of range.poses)
      for (const id of Object.keys(pose)) ids.add(id);
  for (const sample of check.samples)
    for (const id of Object.keys(sample.pose)) ids.add(id);
  return [...ids].sort();
}
export function replayParameters(model: ProjectModel, axes: string[]) {
  const parameters = new Map(model.parameters.map((p) => [p.id, p]));
  return axes.map((id) => {
    const parameter = parameters.get(id);
    return parameter ? { id, min: parameter.min, max: parameter.max } : { id };
  });
}
export function openingSources(model: ProjectModel, recipe: Targets) {
  if (recipe.fabricId === recipe.bodyId)
    throw new RiloomError("INVALID_INPUT", "衣料和中间绘画必须是不同对象", {
      objectId: recipe.fabricId,
      changes: [],
    });
  const fabric = source(model, recipe.fabricId, "衣料"),
    body = source(model, recipe.bodyId, "中间");
  const parameters = pathParameters(model, recipe);
  if (!recipe.repair)
    return { fabric, body, rear: null, material: fabric.asset, parameters };
  const { draftId, backId } = recipe.repair;
  const rear = source(model, backId, "后沿");
  const front = fabric.asset.opening,
    back = rear.asset.opening;
  const material = model.assets?.find((a) => a.id === front?.sourceAssetId);
  if (
    !material ||
    front?.side !== "front" ||
    back?.side !== "back" ||
    [front, back].some(
      (p) =>
        p.draftId !== draftId ||
        p.fabricId !== recipe.fabricId ||
        p.bodyId !== recipe.bodyId ||
        p.backId !== backId ||
        p.sourceAssetId !== material.id ||
        canonicalJson(p.sourceFile) !== canonicalJson(material.source) ||
        canonicalJson(p.sourcePixels) !==
          canonicalJson(workingPixels(material)),
    )
  )
    throw new RiloomError(
      "REVISION_CONFLICT",
      "原衣料、前后沿或中间绘画已变化，请核对分层来源",
      { objectId: recipe.fabricId, bodyId: recipe.bodyId, backId, changes: [] },
    );
  return { fabric, body, rear, material, parameters };
}

export function openingSourceChanges(
  base: ProjectModel,
  current: ProjectModel,
  recipe: Targets,
  history: string[] = [],
) {
  const changes: string[] = [];
  if (
    history.length &&
    canonicalJson(replayParameters(base, history)) !==
      canonicalJson(replayParameters(current, history))
  )
    changes.push("原分层轨迹参数");
  const before = pathParameters(base, recipe),
    after = pathParameters(current, recipe);
  if (canonicalJson(before) !== canonicalJson(after))
    changes.push("检查轨迹参数");
  const targets: [string, string][] = [
    ["衣料", recipe.fabricId],
    ["中间", recipe.bodyId],
  ];
  if (recipe.repair) {
    targets.push(["后沿", recipe.repair.backId]);
    const id = source(base, recipe.fabricId, "衣料").asset.opening
      ?.sourceAssetId;
    const material = base.assets?.find((a) => a.id === id);
    if (
      !material ||
      !current.assets?.some(
        (a) =>
          a.id === material.id && canonicalJson(a) === canonicalJson(material),
      )
    )
      changes.push("原衣料素材");
  }
  for (const [name, id] of targets) {
    if (!current.drawItems?.some((d) => d.id === id)) {
      changes.push(name + "绘画已移除");
      continue;
    }
    const old = source(base, id, name),
      now = source(current, id, name);
    for (const [key, label] of [
      ["drawing", "绘画、位置和遮罩"],
      ["asset", "素材或颜色配置"],
      ["groups", "分组与祖先遮罩"],
      ["geometry", "网格、控制链或驱动参数"],
      ["objectMasks", "对象遮罩和来源"],
    ] as const)
      if (canonicalJson(old[key] ?? null) !== canonicalJson(now[key] ?? null))
        changes.push(name + label);
  }
  return changes;
}

// Keyed draw order is absolute. Move every key by the base order change to
// preserve the source motion, including sparse keys and fractional orders.
function shifted(mesh: Mesh, offset: number) {
  const m = structuredClone(mesh);
  for (const key of m.keyforms)
    if (key.target === "drawOrder") {
      const rows =
        key.mode === "grid-linear"
          ? key.values
          : key.points.map((p) => p.value);
      for (const values of rows) values[0] = values[0]! + offset;
    }
  return m;
}
function partName(name: string, side: string) {
  return Array.from(name).slice(0, 114).join("") + " · " + side;
}

export function openingChanges(
  base: ProjectModel,
  recipe: OpeningRecipe,
  backId: string,
  back: Asset,
  front: Asset,
): Change[] {
  const { fabric, rear: previous } = openingSources(base, recipe);
  const { drawing, geometry } = fabric;
  const changes: Change[] = [];
  if (previous) {
    // Recut the immutable full material. Retain independent edits on
    // both meshes, their current bindings, names, masks and object IDs.
    changes.push(
      { type: "addAsset", after: back },
      { type: "addAsset", after: front },
    );
    for (const [part, asset, order] of [
      [previous, back, recipe.backOrder],
      [fabric, front, recipe.frontOrder],
    ] as const) {
      const before = part.drawing;
      changes.push({
        type: "updateDrawItem",
        before,
        after: { ...before, assetId: asset.id, drawOrder: order },
      });
      const mesh = part.geometry?.mesh;
      if (
        order !== before.drawOrder &&
        mesh?.keyforms.some((k) => k.target === "drawOrder")
      )
        changes.push({
          type: "replaceMesh",
          before: mesh,
          after: shifted(mesh, order - before.drawOrder),
        });
    }
    return changes;
  }
  // A split keeps the front object's identity. Silently attaching the
  // existing clipped art to that side alone would erase it on the rear.
  const attached = clippingMembers(base, drawing.id);
  if (attached.length)
    throw new RiloomError(
      "INVALID_INPUT",
      "衣料是剪贴基底。请先在“分组与遮罩”中解除或改绑 " +
        attached.map((n) => n.name).join("、") +
        "，再分层。",
      {
        objectId: drawing.id,
        memberIds: attached.map((n) => n.id),
        changes: [],
      },
    );
  if (base.formatVersion < openingFormat)
    changes.push({
      type: "setFormat",
      before: base.formatVersion,
      after: openingFormat,
    });
  // The tie break must be the same in the local preview, a fresh worker
  // invocation and retries of the same recipe, regardless of draft UUID.
  const used = new Set(
    [...(base.groups ?? []), ...(base.drawItems ?? [])].map(
      (d) => d.orderToken,
    ),
  );
  const prefix = drawing.orderToken.slice(0, 74) + ":rear";
  let token = prefix;
  for (let n = 1; used.has(token); n++) token = prefix + n;
  const rear: DrawItem = {
    ...drawing,
    id: backId,
    name: partName(drawing.name, "后沿"),
    assetId: back.id,
    drawOrder: recipe.backOrder,
    orderToken: token,
  };
  const near: DrawItem = {
    ...drawing,
    name: partName(drawing.name, "前沿"),
    assetId: front.id,
    drawOrder: recipe.frontOrder,
  };
  changes.push(
    { type: "addAsset", after: back },
    { type: "addAsset", after: front },
    { type: "addDrawItem", after: rear },
    { type: "updateDrawItem", before: drawing, after: near },
  );
  if (geometry) {
    const { mesh } = geometry;
    const copy = shifted(mesh, recipe.backOrder - drawing.drawOrder);
    copy.id = backId + "-mesh";
    copy.drawItemId = rear.id;
    for (const [i, k] of copy.keyforms.entries()) k.id = backId + "-key-" + i;
    // Historical remesh records refer to the old mesh ID and gesture prefix.
    // Both surfaces keep the transferred vertices, UV, pins and all keys.
    delete copy.remesh;
    changes.push({ type: "replaceMesh", before: null, after: copy });
    if (
      mesh.keyforms.some((k) => k.target === "drawOrder") &&
      recipe.frontOrder !== drawing.drawOrder
    )
      changes.push({
        type: "replaceMesh",
        before: mesh,
        after: shifted(mesh, recipe.frontOrder - drawing.drawOrder),
      });
  }
  return changes;
}

// At the fabric's level the body may be represented by an entire sibling
// group. Its own child order is not the order of that group in the parent.
export function openingOrders(
  model: ProjectModel,
  fabricId: string,
  bodyId: string,
) {
  const { fabric, body } = openingSources(model, { fabricId, bodyId });
  const parent = fabric.drawing.parentId;
  const sibling =
    body.drawing.parentId === parent
      ? body.drawing
      : body.groups.find((g) => g.parentId === parent);
  const anchor =
    sibling?.clipBaseId && sibling.clipBaseId !== fabric.drawing.clipBaseId
      ? [...(model.drawItems ?? []), ...(model.groups ?? [])].find(
          (n) => n.id === sibling.clipBaseId,
        )
      : undefined;
  const middle =
    anchor?.drawOrder ?? sibling?.drawOrder ?? body.drawing.drawOrder;
  return {
    backOrder: Math.max(-2147483648, middle - 1),
    frontOrder: Math.min(2147483647, middle + 1),
  };
}

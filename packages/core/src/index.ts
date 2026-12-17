import { compositionPlan } from "./composition.js";
export * from "./composition.js";
import {
  geometryFormat,
  openingFormat,
  objectMaskFormat,
  clippingFormat,
} from "@riloom/contracts";
import { replaceGeometry, validateGeometry } from "./geometry.js";
export * from "./geometry.js";
export * from "./keyforms.js";
export * from "./exact.js";
import {
  RiloomError,
  type Change,
  type Json,
  type Parameter,
  type Asset,
  type DrawItem,
  type LayerGroup,
  type PixelMask,
  projectFormats,
  maxImagePixels,
  maxGroupDepth,
  validateGroupShape,
  type BlobRef,
  validateAssetShape,
  validateDrawItemShape,
  type ProjectModel,
} from "@riloom/contracts";

// Numeric rows in vertices, UVs and triangles have no object keys to sort.
// Only dense finite rows can go through JSON.stringify as a whole.
function numericRows(rows: unknown[]): boolean {
  if (!Array.isArray(rows[0]) || "toJSON" in rows) return false;
  for (const row of rows) {
    if (!Array.isArray(row) || "toJSON" in row) return false;
    for (let i = 0; i < row.length; i++)
      if (!Number.isFinite(row[i])) return false;
  }
  return true;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value))
    return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (numericRows(value)) return JSON.stringify(value);
    return "[" + value.map(canonicalJson).join(",") + "]";
  }
  if (typeof value === "object" && value !== null) {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map(
          (key) =>
            JSON.stringify(key) +
            ":" +
            canonicalJson((value as Record<string, unknown>)[key]),
        )
        .join(",") +
      "}"
    );
  }
  throw new RiloomError("INVALID_INPUT", "数据包含不可保存的值");
}
export function validateParameter(parameter: Parameter): void {
  if (!parameter.name.trim() || parameter.name !== parameter.name.trim())
    throw new RiloomError("INVALID_INPUT", "参数名称首尾不能包含空白");
  if (
    ![parameter.min, parameter.default, parameter.max, parameter.value].every(
      Number.isFinite,
    )
  )
    throw new RiloomError("INVALID_INPUT", "参数必须为有限数值");
  if (
    parameter.min > parameter.max ||
    parameter.default < parameter.min ||
    parameter.default > parameter.max ||
    parameter.value < parameter.min ||
    parameter.value > parameter.max
  )
    throw new RiloomError(
      "INVALID_INPUT",
      "参数“" + parameter.name + "”的默认值和当前值必须位于取值范围内",
      { objectId: parameter.id, min: parameter.min, max: parameter.max },
    );
}
function validateMask(mask: PixelMask | undefined, model: ProjectModel) {
  if (!mask) return;
  const size = mask.width * mask.height;
  if (
    model.formatVersion < "1.3.0" ||
    size > maxImagePixels ||
    (size ? mask.coverage?.bytes !== size : mask.coverage !== undefined)
  )
    throw new RiloomError("INVALID_INPUT", "遮罩格式或覆盖数据尺寸无效");
}
export function workingPixels(asset: Asset): BlobRef {
  return asset.working?.pixels ?? asset.pixels;
}

function validateColor(asset: Asset, model: ProjectModel) {
  const working = asset.working;
  const managed =
    asset.colorSource !== "assumed-srgb" && asset.colorSource !== "srgb-chunk";
  if (
    managed !== !!working ||
    (asset.psdLayer !== undefined &&
      (asset.bitDepth !== 8 ||
        (managed
          ? asset.colorSource !== "icc"
          : asset.colorSource !== "assumed-srgb")))
  )
    throw new RiloomError("INVALID_INPUT", "素材色彩来源与工作副本不符");
  if (!working) return;
  const range = working.outOfGamut;
  const same = asset.pixels.hash.digest === working.pixels.hash.digest;
  if (
    model.formatVersion < "1.4.0" ||
    working.format !== (asset.bitDepth === 8 ? "rgba8" : "rgba16le") ||
    working.pixels.bytes !== asset.pixels.bytes ||
    working.changedPixels > asset.width * asset.height ||
    same !== (working.changedPixels === 0) ||
    (working.mode === "preserve" && (!same || range)) ||
    (range &&
      (working.gamutPolicy !== "clip-srgb" ||
        range.min > range.max ||
        (range.min >= 0 && range.max <= 1) ||
        range.pixels > range.width * range.height ||
        range.x + range.width > asset.width ||
        range.y + range.height > asset.height))
  )
    throw new RiloomError(
      "INVALID_INPUT",
      "工作像素、转换配置或超色域范围不符",
    );
}
function hasClipping(model: ProjectModel) {
  return (
    model.drawItems?.some((n) => n.clipBaseId) ||
    model.groups?.some((n) => n.clipBaseId) ||
    model.assets?.some((a) => a.psdComposite)
  );
}

export function validateModel(model: ProjectModel): void {
  if (!projectFormats.includes(model.formatVersion))
    throw new RiloomError("UNSUPPORTED_VERSION", "工程格式版本不受支持");
  if (!model.name.trim())
    throw new RiloomError("INVALID_INPUT", "请输入工程名称");
  if (
    !Number.isSafeInteger(model.canvas.width) ||
    !Number.isSafeInteger(model.canvas.height) ||
    model.canvas.width < 1 ||
    model.canvas.height < 1 ||
    model.canvas.width > 32768 ||
    model.canvas.height > 32768 ||
    model.canvas.width * model.canvas.height > 67108864
  )
    throw new RiloomError("INVALID_INPUT", "画布尺寸超出支持范围");
  if (
    model.formatVersion !== "1.0.0" &&
    (!Array.isArray(model.assets) || !Array.isArray(model.drawItems))
  )
    throw new RiloomError("INVALID_INPUT", "工程缺少素材或绘画集合");
  if (
    model.formatVersion === "1.0.0" &&
    (model.assets !== undefined || model.drawItems !== undefined)
  )
    throw new RiloomError("INVALID_INPUT", "带素材的工程需要更新格式版本");
  if (
    model.formatVersion >= "1.2.0"
      ? !Array.isArray(model.groups)
      : model.groups !== undefined
  )
    throw new RiloomError("INVALID_INPUT", "分组集合与工程格式不符");
  const assetIds = new Map<string, Asset>();
  for (const asset of model.assets ?? []) {
    validateAssetShape(asset);
    validateColor(asset, model);
    if (
      asset.opening &&
      (model.formatVersion < openingFormat ||
        asset.paint ||
        asset.working ||
        asset.psdLayer !== undefined ||
        asset.colorSource !== "srgb-chunk" ||
        asset.opening.sourcePixels.bytes !== asset.pixels.bytes ||
        new Set([
          asset.opening.fabricId,
          asset.opening.bodyId,
          asset.opening.backId,
        ]).size !== 3 ||
        asset.opening.sourceAssetId === asset.id)
    )
      throw new RiloomError("INVALID_INPUT", "衣口来源、画框或工作格式无效", {
        assetId: asset.id,
      });
    if (asset.psdComposite) {
      if (
        asset.psdLayer !== undefined ||
        asset.paint ||
        asset.opening ||
        asset.bitDepth !== 8 ||
        !["icc", "assumed-srgb"].includes(asset.colorSource)
      )
        throw new RiloomError("INVALID_INPUT", "PSD 烘焙素材与来源不符");
      let area = 0;
      const parts = asset.psdComposite.originals;
      for (const [index, entry] of parts.entries()) {
        if (
          (entry.parent !== null &&
            (entry.parent >= index || parts[entry.parent]?.kind !== "group")) ||
          (entry.kind === "group" && entry.pixels)
        )
          throw new RiloomError("INVALID_INPUT", "烘焙前的图层关系无效");
        for (const [plane, channels] of [
          [entry.pixels, 4],
          [entry.mask, 1],
          [entry.realMask, 1],
        ] as const)
          if (plane) {
            area += plane.width * plane.height;
            if (
              area > maxImagePixels ||
              plane.data.bytes !== plane.width * plane.height * channels
            )
              throw new RiloomError(
                "INVALID_INPUT",
                "烘焙来源通道与原画框不符",
              );
          }
      }
    }
    if (asset.paint) {
      const {
        frame,
        sourcePixels,
        editableMaskRef,
        protectedMaskRef,
        output,
        editablePixels,
        protectedPixels,
        sourceAssetId,
      } = asset.paint;
      const size = asset.width * asset.height;
      if (
        model.formatVersion < "1.5.0" ||
        asset.psdLayer !== undefined ||
        asset.working ||
        asset.colorSource !== "srgb-chunk" ||
        frame.width !== asset.width ||
        frame.height !== asset.height ||
        sourcePixels.bytes !== asset.pixels.bytes ||
        editableMaskRef.bytes !== size ||
        protectedMaskRef.bytes !== size ||
        editablePixels === 0 ||
        editablePixels + protectedPixels > size ||
        output.format !== (asset.bitDepth === 8 ? "rgba8" : "rgba16le") ||
        sourceAssetId === asset.id
      )
        throw new RiloomError("INVALID_INPUT", "补画来源、画框或工作格式无效");
    }
    if (
      (asset.psdLayer !== undefined && model.formatVersion < "1.2.0") ||
      !asset.name.trim() ||
      asset.width * asset.height > 8_000_000 ||
      asset.pixels.bytes !==
        asset.width * asset.height * 4 * (asset.bitDepth / 8) ||
      assetIds.has(asset.id)
    )
      throw new RiloomError("INVALID_INPUT", "素材尺寸、名称或标识无效");
    assetIds.set(asset.id, asset);
  }
  for (const asset of assetIds.values()) {
    const split = asset.opening;
    if (!split) continue;
    const origin = assetIds.get(split.sourceAssetId);
    if (
      !origin ||
      origin.width !== asset.width ||
      origin.height !== asset.height ||
      origin.bitDepth !== asset.bitDepth ||
      canonicalJson(origin.source) !== canonicalJson(split.sourceFile) ||
      canonicalJson(workingPixels(origin)) !== canonicalJson(split.sourcePixels)
    )
      throw new RiloomError(
        "INVALID_INPUT",
        "请保留衣口分层引用的完整衣料和工作像素",
        { assetId: asset.id, sourceAssetId: split.sourceAssetId },
      );
  }
  const drawingIds = new Set<string>(),
    tokens = new Set<string>();
  const groups = new Map<string, LayerGroup>();
  for (const group of model.groups ?? []) {
    validateGroupShape(group);
    validateMask(group.mask, model);
    if (
      !group.name.trim() ||
      groups.has(group.id) ||
      tokens.has(group.orderToken) ||
      (group.document && group.parentId) ||
      (group.document?.profile && model.formatVersion < "1.4.0") ||
      (group.compositeMode === "pass-through" && group.opacity !== 1)
    )
      throw new RiloomError(
        "INVALID_INPUT",
        "分组“" + group.name + "”的名称、层序或合成边界无效",
        { objectId: group.id },
      );
    groups.set(group.id, group);
    tokens.add(group.orderToken);
  }
  for (const group of groups.values()) {
    const ancestors = new Set([group.id]);
    let parentId = group.parentId;
    while (parentId) {
      const parent = groups.get(parentId);
      if (
        !parent ||
        ancestors.has(parentId) ||
        ancestors.size >= maxGroupDepth
      ) {
        const chain = [...ancestors, parentId];
        const reason = !parent
          ? "缺少父级分组"
          : ancestors.has(parentId)
            ? "分组形成循环"
            : `分组嵌套超过 ${maxGroupDepth} 层`;
        throw new RiloomError(
          "INVALID_INPUT",
          reason +
            "：" +
            chain.map((id) => groups.get(id)?.name ?? id).join(" → "),
          { objectId: group.id, parentId, chain, changes: [] },
        );
      }
      ancestors.add(parentId);
      parentId = parent.parentId;
    }
  }
  for (const item of model.drawItems ?? []) {
    validateDrawItemShape(item);
    validateMask(item.mask, model);
    if (!assetIds.has(item.assetId))
      throw new RiloomError(
        "INVALID_INPUT",
        "绘画“" + item.name + "”缺少来源素材，请同时保留该素材或移除绘画。",
        { objectId: item.id, assetId: item.assetId },
      );
    if (item.parentId !== undefined && !groups.has(item.parentId))
      throw new RiloomError(
        "INVALID_INPUT",
        "绘画“" + item.name + "”缺少所属分组，请检查分组和父级选择。",
        { objectId: item.id, parentId: item.parentId },
      );
    if (
      !item.name.trim() ||
      groups.has(item.id) ||
      drawingIds.has(item.id) ||
      tokens.has(item.orderToken)
    )
      throw new RiloomError(
        "INVALID_INPUT",
        "绘画“" + item.name + "”的名称或排序标识无效",
        { objectId: item.id },
      );
    drawingIds.add(item.id);
    tokens.add(item.orderToken);
  }
  const ids = new Set<string>();
  for (const parameter of model.parameters) {
    validateParameter(parameter);
    if (ids.has(parameter.id))
      throw new RiloomError("INVALID_INPUT", "参数标识重复");
    ids.add(parameter.id);
  }
  if (
    model.formatVersion < objectMaskFormat &&
    (model.groups?.some((g) => g.objectMask) ||
      model.drawItems?.some((d) => d.objectMask))
  )
    throw new RiloomError("INVALID_INPUT", "对象遮罩需要更新工程格式");
  if (model.formatVersion < clippingFormat && hasClipping(model))
    throw new RiloomError("INVALID_INPUT", "剪贴与 PSD 烘焙需要工程 1.9.0");
  compositionPlan(model.drawItems ?? [], model.groups, true);
  validateGeometry(model);
}
// Both replay and integration use the features of each operation, even if the
// original draft started on a model already upgraded by a different client.
export function requiredFormat(change: Change): ProjectModel["formatVersion"] {
  switch (change.type) {
    case "replaceMesh":
    case "replaceController":
      return geometryFormat;
    case "addAsset":
      if (change.after.psdComposite) return clippingFormat;
      if (change.after.opening) return openingFormat;
      if (change.after.paint) return "1.5.0";
      if (change.after.working) return "1.4.0";
      return change.after.psdLayer === undefined ? "1.1.0" : "1.2.0";
    case "addGroup":
    case "updateGroup":
      if (change.after.clipBaseId) return clippingFormat;
      if (change.after.objectMask) return objectMaskFormat;
      if (change.after.document?.profile) return "1.4.0";
      return change.after.mask ? "1.3.0" : "1.2.0";
    case "addDrawItem":
    case "updateDrawItem":
      if (change.after.clipBaseId) return clippingFormat;
      if (change.after.objectMask) return objectMaskFormat;
      if (change.after.mask) return "1.3.0";
      return change.after.parentId === undefined ? "1.1.0" : "1.2.0";
    case "removeGroup":
      return "1.2.0";
    case "removeAsset":
    case "removeDrawItem":
      return "1.1.0";
    default:
      return "1.0.0";
  }
}

export function applyChanges(source: ProjectModel, changes: Change[]) {
  const result = replayChanges(source, changes);
  if (canonicalJson(source) === canonicalJson(result.model))
    throw new RiloomError("INVALID_INPUT", "草稿没有可应用的修改");
  return result;
}
// An intermediate prefix may return to its starting state. Only a submitted
// change set needs a net difference.
export function replayChanges(
  source: ProjectModel,
  changes: Change[],
  // A gesture can depend on an intermediate pose. Observe its prefix in
  // the same replay without committing or validating a partial batch.
  beforeStep?: (prefix: Readonly<ProjectModel>, step: Change) => void,
): { model: ProjectModel; inverse: Change[] } {
  const model = structuredClone(source);
  const inverse: Change[] = [];
  for (const change of changes) {
    beforeStep?.(model, change);
    if (change.type === "setFormat") {
      if (model.formatVersion !== change.before)
        throw new RiloomError("REVISION_CONFLICT", "工程格式已变化");
      if (change.after < clippingFormat && hasClipping(model))
        throw new RiloomError("INVALID_INPUT", "工程仍包含剪贴或 PSD 烘焙素材");
      if (
        change.after < objectMaskFormat &&
        (model.groups?.some((g) => g.objectMask) ||
          model.drawItems?.some((d) => d.objectMask))
      )
        throw new RiloomError("INVALID_INPUT", "工程仍包含对象遮罩");
      if (change.after < openingFormat && model.assets?.some((a) => a.opening))
        throw new RiloomError("INVALID_INPUT", "工程仍包含衣口分层素材");
      if (change.after >= geometryFormat) {
        model.meshes ??= [];
        model.controllers ??= [];
      } else {
        if (model.meshes?.length || model.controllers?.length)
          throw new RiloomError("INVALID_INPUT", "工程仍包含网格或父控制");
        delete model.meshes;
        delete model.controllers;
      }
      if (change.after < "1.5.0" && model.assets?.some((asset) => asset.paint))
        throw new RiloomError("INVALID_INPUT", "工程仍包含补画派生素材");
      if (
        change.after < "1.4.0" &&
        (model.assets?.some((asset) => asset.working) ||
          model.groups?.some((g) => g.document?.profile))
      )
        throw new RiloomError("INVALID_INPUT", "工程仍包含色彩配置或工作副本");
      if (
        change.after < "1.3.0" &&
        (model.groups?.some((g) => g.mask) ||
          model.drawItems?.some((d) => d.mask))
      )
        throw new RiloomError("INVALID_INPUT", "工程仍包含像素遮罩");
      if (change.after >= "1.2.0") model.groups ??= [];
      else {
        if (
          model.groups?.length ||
          model.assets?.some((asset) => asset.psdLayer !== undefined) ||
          model.drawItems?.some((item) => item.parentId !== undefined)
        )
          throw new RiloomError("INVALID_INPUT", "工程仍包含分层素材");
        delete model.groups;
      }
      if (change.after === "1.0.0") {
        if (model.assets?.length || model.drawItems?.length)
          throw new RiloomError("INVALID_INPUT", "此工程包含新格式素材");
        delete model.assets;
        delete model.drawItems;
      } else {
        model.assets ??= [];
        model.drawItems ??= [];
      }
      model.formatVersion = change.after;
      inverse.unshift({
        type: "setFormat",
        before: change.after,
        after: change.before,
      });
      continue;
    }
    if (change.type === "replaceMesh" || change.type === "replaceController") {
      inverse.unshift(replaceGeometry(model, change, canonicalJson));
      continue;
    }
    const kind = change.type.endsWith("Parameter")
      ? "parameter"
      : change.type.endsWith("Asset")
        ? "asset"
        : change.type.endsWith("Group")
          ? "group"
          : "drawing";
    if (
      change.type === "addGroup" ||
      change.type === "updateGroup" ||
      change.type === "addDrawItem" ||
      change.type === "updateDrawItem"
    )
      validateMask(change.after.mask, model);
    if (model.formatVersion < requiredFormat(change))
      throw new RiloomError("INVALID_INPUT", "请先更新工程格式");
    const collection: (Parameter | Asset | DrawItem | LayerGroup)[] =
      kind === "parameter"
        ? model.parameters
        : kind === "asset"
          ? model.assets!
          : kind === "group"
            ? model.groups!
            : model.drawItems!;
    if (
      change.type === "addParameter" ||
      change.type === "addAsset" ||
      change.type === "addDrawItem" ||
      change.type === "addGroup"
    ) {
      if (collection.some((item) => item.id === change.after.id))
        throw new RiloomError("REVISION_CONFLICT", "该对象已经存在");
      const index = change.index ?? collection.length;
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index > collection.length
      )
        throw new RiloomError("INVALID_INPUT", "对象插入位置无效");
      collection.splice(index, 0, structuredClone(change.after));
      if (change.type === "addParameter")
        inverse.unshift({ type: "removeParameter", before: change.after });
      else if (change.type === "addAsset")
        inverse.unshift({ type: "removeAsset", before: change.after });
      else if (change.type === "addGroup")
        inverse.unshift({ type: "removeGroup", before: change.after });
      else inverse.unshift({ type: "removeDrawItem", before: change.after });
      continue;
    }
    const index = collection.findIndex((item) => item.id === change.before.id);
    if (
      index < 0 ||
      canonicalJson(collection[index]) !== canonicalJson(change.before)
    )
      throw new RiloomError(
        "REVISION_CONFLICT",
        kind === "parameter"
          ? "参数已被修改，请读取当前值"
          : "对象已被修改，请读取当前值",
      );
    if (
      change.type === "removeParameter" ||
      change.type === "removeAsset" ||
      change.type === "removeDrawItem" ||
      change.type === "removeGroup"
    ) {
      collection.splice(index, 1);
      if (change.type === "removeParameter")
        inverse.unshift({ type: "addParameter", after: change.before, index });
      else if (change.type === "removeAsset")
        inverse.unshift({ type: "addAsset", after: change.before, index });
      else if (change.type === "removeGroup")
        inverse.unshift({ type: "addGroup", after: change.before, index });
      else
        inverse.unshift({ type: "addDrawItem", after: change.before, index });
    } else {
      if (change.after.id !== change.before.id)
        throw new RiloomError("INVALID_INPUT", "修改对象时必须保留标识");
      collection[index] = structuredClone(change.after);
      if (change.type === "updateParameter")
        inverse.unshift({
          type: "updateParameter",
          before: change.after,
          after: change.before,
        });
      else if (change.type === "updateGroup")
        inverse.unshift({
          type: "updateGroup",
          before: change.after,
          after: change.before,
        });
      else
        inverse.unshift({
          type: "updateDrawItem",
          before: change.after,
          after: change.before,
        });
    }
  }
  validateModel(model);
  return { model, inverse };
}
export function asJson(value: unknown): Json {
  return JSON.parse(canonicalJson(value)) as Json;
}

export function paintBlobs(
  prep: import("@riloom/contracts").PaintPreparation,
): BlobRef[] {
  return [
    prep.sourcePixels,
    prep.editableMaskRef,
    prep.protectedMaskRef,
    prep.editImageRef,
    prep.selectionPreviewRef,
  ];
}
function assetBlobs(asset: Asset): BlobRef[] {
  return [
    asset.source,
    asset.pixels,
    ...(asset.psdComposite?.originals.flatMap((n) =>
      [n.pixels, n.mask, n.realMask].flatMap((p) => (p ? [p.data] : [])),
    ) ?? []),
    ...(asset.working ? [asset.working.profile, asset.working.pixels] : []),
    ...(asset.opening
      ? [asset.opening.sourceFile, asset.opening.sourcePixels]
      : []),
    ...(asset.paint
      ? [
          ...paintBlobs(asset.paint),
          asset.paint.returnAssetRef,
          asset.paint.differenceRef,
        ]
      : []),
  ];
}
function layerBlobs(node: LayerGroup | DrawItem): BlobRef[] {
  const refs: BlobRef[] = [];
  if ("document" in node && node.document) {
    refs.push(node.document.source);
    if (node.document.profile) refs.push(node.document.profile);
  }
  if (node.mask) {
    refs.push(node.mask.source);
    if (node.mask.coverage) refs.push(node.mask.coverage);
  }
  return refs;
}
export function modelBlobs(model: ProjectModel): BlobRef[] {
  return [
    ...(model.assets ?? []).flatMap(assetBlobs),
    ...(model.groups ?? []).flatMap(layerBlobs),
    ...(model.drawItems ?? []).flatMap(layerBlobs),
  ];
}
export function changeBlobs(changes: Change[]): BlobRef[] {
  return changes.flatMap((change): BlobRef[] => {
    switch (change.type) {
      case "addAsset":
        return assetBlobs(change.after);
      case "removeAsset":
        return assetBlobs(change.before);
      case "addDrawItem":
      case "addGroup":
        return layerBlobs(change.after);
      case "removeDrawItem":
      case "removeGroup":
        return layerBlobs(change.before);
      case "updateDrawItem":
      case "updateGroup":
        return [...layerBlobs(change.before), ...layerBlobs(change.after)];
      default:
        return [];
    }
  });
}

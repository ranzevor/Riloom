import { createHash, randomUUID } from "node:crypto";
import {
  RiloomError,
  type Asset,
  type Change,
  type DrawItem,
  type LayerGroup,
  type ProjectModel,
  type PixelMask,
  type BlobRef,
} from "@riloom/contracts";
import { canonicalJson, changeBlobs } from "@riloom/core";
import { decodePng } from "@riloom/image";
import type { ProjectTransaction, PsdDecoder, PsdPixelMask } from "./ports.js";

export function importArtwork(
  tx: ProjectTransaction,
  model: ProjectModel,
  name: string,
  source: Buffer,
  format: "png" | "psd",
  capacity: number,
  decodePsd: PsdDecoder,
) {
  const changes: Change[] = [];
  if (!name.trim()) throw new RiloomError("INVALID_INPUT", "素材名称不能为空");
  const rootOrder = [
    ...(model.drawItems ?? []),
    ...(model.groups ?? []),
  ].reduce(
    (next, node) => (node.parentId ? next : Math.max(next, node.drawOrder + 1)),
    0,
  );
  if (rootOrder > 2147483647)
    throw new RiloomError("INVALID_INPUT", "顶层绘画排序已满，请先调整层序");
  function requireCapacity(needed: number) {
    if (needed + changes.length > capacity)
      throw new RiloomError(
        "INVALID_INPUT",
        "导入后的草稿超过 256 项修改，请先应用当前草稿或拆分素材",
      );
  }
  const doc = format === "psd" ? decodePsd(source) : undefined;
  const neededFormat = doc
    ? doc.nodes.some((n) => n.mask)
      ? "1.3.0"
      : "1.2.0"
    : "1.1.0";
  const target =
    model.formatVersion < neededFormat ? neededFormat : model.formatVersion;
  if (target !== model.formatVersion)
    changes.push({
      type: "setFormat",
      before: model.formatVersion,
      after: target,
    });
  if (!doc) {
    requireCapacity(2);
    const image = decodePng(source);
    const asset: Asset = {
      id: randomUUID(),
      name,
      width: image.width,
      height: image.height,
      bitDepth: image.bitDepth,
      source: tx.putBlob(source),
      pixels: tx.putBlob(image.pixels),
      colorSpace: "srgb",
      colorSource: image.colorSource,
    };
    const drawing: DrawItem = {
      id: randomUUID(),
      name,
      assetId: asset.id,
      x: (model.canvas.width - asset.width) / 2,
      y: (model.canvas.height - asset.height) / 2,
      visible: true,
      opacity: 1,
      drawOrder: rootOrder,
      orderToken: randomUUID(),
    };
    changes.push(
      { type: "addAsset", after: asset },
      { type: "addDrawItem", after: drawing },
    );
    return { changes, result: { asset, drawing, analysis: image.analysis } };
  }
  requireCapacity(
    doc.nodes.reduce(
      (count, node) => count + (node.kind === "group" ? 1 : 2),
      1,
    ),
  );
  const original = tx.putBlob(source);
  const root: LayerGroup = {
    id: randomUUID(),
    name,
    visible: true,
    opacity: 1,
    compositeMode: "isolated",
    drawOrder: rootOrder,
    orderToken: randomUUID(),
    document: { source: original, width: doc.width, height: doc.height },
  };
  changes.push({ type: "addGroup", after: root });
  const parents = new Map<number, string>();
  const groups = [root],
    assets: Asset[] = [],
    drawings: DrawItem[] = [];
  for (const [index, node] of doc.nodes.entries()) {
    const parentId = node.parent === null ? root.id : parents.get(node.parent)!;
    const common = {
      ...(node.mask ? { mask: storeMask(tx, node.mask, original, index) } : {}),
      id: randomUUID(),
      name: node.name,
      parentId,
      visible: node.visible,
      opacity: node.opacity,
      drawOrder: node.order,
      orderToken: randomUUID(),
    };
    if (node.kind === "group") {
      const group: LayerGroup = {
        ...common,
        compositeMode: node.compositeMode,
      };
      parents.set(index, group.id);
      groups.push(group);
      changes.push({ type: "addGroup", after: group });
    } else {
      const asset: Asset = {
        id: randomUUID(),
        name: node.name,
        width: node.width,
        height: node.height,
        bitDepth: 8,
        colorSpace: "srgb",
        colorSource: "assumed-srgb",
        source: original,
        psdLayer: index,
        pixels: tx.putBlob(node.pixels),
      };
      const drawing: DrawItem = {
        ...common,
        assetId: asset.id,
        x: node.left,
        y: node.top,
      };
      assets.push(asset);
      drawings.push(drawing);
      changes.push(
        { type: "addAsset", after: asset },
        { type: "addDrawItem", after: drawing },
      );
    }
  }
  return {
    changes,
    result: { groups, assets, drawings, drawing: drawings.at(-1) ?? null },
  };
}

type Artwork = Asset | NonNullable<LayerGroup["document"]> | PixelMask;
function sourceKey(value: Artwork): string {
  if ("psdLayer" in value && !("pixels" in value)) {
    const { source, psdLayer, width, height, defaultColor, coverage } = value;
    return canonicalJson({
      source,
      psdLayer,
      width,
      height,
      defaultColor,
      coverage: coverage ?? null,
    });
  }
  return canonicalJson(value);
}
function descriptors(change: Change): Artwork[] {
  if (change.type === "addAsset") return [change.after];
  const values: Artwork[] = [];
  if (
    (change.type === "addGroup" || change.type === "updateGroup") &&
    change.after.document
  )
    values.push(change.after.document);
  if (
    (change.type === "addGroup" ||
      change.type === "updateGroup" ||
      change.type === "addDrawItem" ||
      change.type === "updateDrawItem") &&
    change.after.mask
  )
    values.push(change.after.mask);
  return values;
}
function storeMask(
  tx: ProjectTransaction,
  mask: PsdPixelMask,
  source: BlobRef,
  psdLayer: number,
): PixelMask {
  const { coverage, ...placement } = mask;
  return {
    ...placement,
    source,
    psdLayer,
    ...(coverage ? { coverage: tx.putBlob(coverage) } : {}),
  };
}
function verifyPixels(
  asset: Asset,
  width: number,
  height: number,
  depth: number,
  color: string,
  pixels: Uint8Array,
) {
  if (
    asset.width !== width ||
    asset.height !== height ||
    asset.bitDepth !== depth ||
    asset.colorSource !== color ||
    createHash("sha256").update(pixels).digest("hex") !==
      asset.pixels.hash.digest
  )
    throw new RiloomError("INVALID_INPUT", "素材描述与原始图像不一致", {
      asset: asset.name,
    });
}
export function verifyArtwork(
  tx: ProjectTransaction,
  base: ProjectModel,
  changes: Change[],
  oldChanges: Change[],
  imported: Change[],
  decodePsd: PsdDecoder,
) {
  const known = new Set<string>();
  for (const node of [...(base.drawItems ?? []), ...(base.groups ?? [])])
    if (node.mask) known.add(sourceKey(node.mask));
  for (const change of [...oldChanges, ...imported])
    for (const value of descriptors(change)) known.add(sourceKey(value));
  const unchecked = new Map<string, Artwork>();
  const references: BlobRef[] = [];
  for (const change of changes) {
    const values = descriptors(change);
    let needsBlobs = values.length === 0;
    for (const value of values) {
      const key = sourceKey(value);
      if (known.has(key)) continue;
      unchecked.set(key, value);
      needsBlobs = true;
    }
    if (needsBlobs) references.push(...changeBlobs([change]));
  }
  tx.requireBlobs(references);
  const documents = new Map<string, { source: BlobRef; entries: Artwork[] }>();
  for (const value of unchecked.values()) {
    if ("pixels" in value && value.psdLayer === undefined) {
      const image = decodePng(tx.readBlob(value.source));
      verifyPixels(
        value,
        image.width,
        image.height,
        image.bitDepth,
        image.colorSource,
        image.pixels,
      );
    } else {
      const key = value.source.hash.digest;
      const batch = documents.get(key) ?? { source: value.source, entries: [] };
      batch.entries.push(value);
      documents.set(key, batch);
    }
  }
  for (const batch of documents.values()) {
    const doc = decodePsd(tx.readBlob(batch.source));
    for (const value of batch.entries) {
      if ("pixels" in value) {
        const node = doc.nodes[value.psdLayer!];
        if (node?.kind !== "raster")
          throw new RiloomError("INVALID_INPUT", "PSD 素材对应的原图层无效");
        verifyPixels(
          value,
          node.width,
          node.height,
          8,
          "assumed-srgb",
          node.pixels,
        );
      } else if ("psdLayer" in value) {
        const mask = doc.nodes[value.psdLayer]?.mask;
        if (
          !mask ||
          value.width !== mask.width ||
          value.height !== mask.height ||
          value.defaultColor !== mask.defaultColor ||
          value.coverage?.hash.digest !==
            (mask.coverage &&
              createHash("sha256").update(mask.coverage).digest("hex"))
        )
          throw new RiloomError(
            "INVALID_INPUT",
            "遮罩覆盖数据与原始 PSD 不一致",
            { psdLayer: value.psdLayer },
          );
      } else if (value.width !== doc.width || value.height !== doc.height)
        throw new RiloomError("INVALID_INPUT", "PSD 原始画框尺寸不符");
    }
  }
}

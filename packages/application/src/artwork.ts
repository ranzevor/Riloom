import { createHash, randomUUID } from "node:crypto";
import {
  RiloomError,
  type Asset,
  type Change,
  type DrawItem,
  type LayerGroup,
  type ProjectModel,
  type BlobRef,
} from "@riloom/contracts";
import { canonicalJson, changeBlobs } from "@riloom/core";
import { decodePng } from "@riloom/image";
import type { ProjectTransaction, PsdDecoder } from "./ports.js";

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
  const psd = format === "psd";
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
  const target = psd
    ? "1.2.0"
    : model.formatVersion === "1.0.0"
      ? "1.1.0"
      : model.formatVersion;
  if (target !== model.formatVersion)
    changes.push({
      type: "setFormat",
      before: model.formatVersion,
      after: target,
    });
  if (!psd) {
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
  const doc = decodePsd(source);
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

function descriptor(change: Change): Asset | LayerGroup["document"] {
  if (change.type === "addAsset") return change.after;
  if (change.type === "addGroup" || change.type === "updateGroup")
    return change.after.document;
  return undefined;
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
  changes: Change[],
  oldChanges: Change[],
  imported: Change[],
  decodePsd: PsdDecoder,
) {
  const known = new Set<string>();
  for (const change of [...oldChanges, ...imported]) {
    const value = descriptor(change);
    if (value) known.add(canonicalJson(value));
  }
  const verify = changes.filter((change) => {
    const value = descriptor(change);
    return !value || !known.has(canonicalJson(value));
  });
  tx.requireBlobs(changeBlobs(verify));
  type Document = NonNullable<LayerGroup["document"]>;
  const documents = new Map<
    string,
    { source: BlobRef; entries: (Asset | Document)[] }
  >();
  for (const change of verify) {
    const value = descriptor(change);
    if (!value) continue;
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
      const key = value.source.hash.digest,
        batch = documents.get(key) ?? { source: value.source, entries: [] };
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
      } else if (value.width !== doc.width || value.height !== doc.height)
        throw new RiloomError("INVALID_INPUT", "PSD 原始画框尺寸不符");
    }
  }
}

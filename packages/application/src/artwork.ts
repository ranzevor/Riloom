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
  type WorkingImage,
  type GamutPolicy,
} from "@riloom/contracts";
import { canonicalJson, changeBlobs } from "@riloom/core";
import {
  computePaint,
  type PaintWork,
  type PaintWorkResult,
  type ImageProvider,
} from "./paint-work.js";
import {
  convertColors,
  decodePng,
  matchesLegacyPngProfile,
  type SourceProfile,
  type Conversion,
} from "@riloom/image";
import type {
  LayeredPsd,
  ProjectTransaction,
  PsdDecoder,
  PsdPixelMask,
} from "./ports.js";

export interface ArtworkInput {
  source: Uint8Array;
  name: string;
  format: "png" | "psd";
  gamutPolicy: GamutPolicy;
}
function psdProfile(doc: LayeredPsd): SourceProfile | undefined {
  return doc.iccProfile
    ? { kind: "icc", bytes: doc.iccProfile, gray: false }
    : undefined;
}

interface VerificationInput extends Omit<ArtworkInput, "gamutPolicy"> {
  entries: Artwork[];
}
import {
  computeOpening,
  type OpeningWork,
  type OpeningProduct,
} from "./opening.js";
export type ArtworkJob =
  ArtworkInput | VerificationInput | PaintWork | OpeningWork;
export type PreparedArtwork = ReturnType<typeof decodeArtwork>;
export type ArtworkResult =
  PreparedArtwork | { legacyKeys: string[] } | PaintWorkResult | OpeningProduct;

export function prepareArtwork(
  input: ArtworkInput,
  decodePsd: PsdDecoder,
): PreparedArtwork;
export function prepareArtwork(
  input: ArtworkJob,
  decodePsd: PsdDecoder,
  provide?: ImageProvider,
): ArtworkResult;
export function prepareArtwork(
  input: ArtworkJob,
  decodePsd: PsdDecoder,
  provide?: ImageProvider,
): ArtworkResult {
  try {
    if (input.format === "opening") return computeOpening(input);
    if (input.format === "paint") return computePaint(input, provide);
    return "entries" in input
      ? verifySource(input, decodePsd)
      : decodeArtwork(input, decodePsd);
  } catch (error) {
    if (error instanceof RiloomError)
      throw new RiloomError(error.code, error.message, {
        asset: input.name,
        ...error.details,
      });
    throw error;
  }
}

function decodeArtwork(input: ArtworkInput, decodePsd: PsdDecoder) {
  const { source, name, format, gamutPolicy } = input;
  if (format === "png") {
    const image = decodePng(source);
    const profile = image.profile;
    return {
      image,
      doc: undefined,
      profile,
      colors: profile
        ? convertColors(profile, [{ name, ...image }], gamutPolicy)
        : undefined,
    };
  }
  const doc = decodePsd(source);
  const profile = psdProfile(doc);
  const colors = profile
    ? convertColors(
        profile,
        doc.nodes.flatMap((node, psdLayer) =>
          node.kind === "raster"
            ? [{ ...node, psdLayer, bitDepth: 8 as const }]
            : [],
        ),
        gamutPolicy,
      )
    : undefined;
  return { image: undefined, doc, profile, colors };
}
function descriptor(
  result: Conversion,
  profile: BlobRef,
  store: (pixels: Uint8Array) => BlobRef,
): WorkingImage {
  const { pixels, ...fields } = result;
  return { ...fields, profile, pixels: store(pixels) };
}

export function importArtwork(
  tx: ProjectTransaction,
  model: ProjectModel,
  name: string,
  source: Buffer,
  capacity: number,
  prepared: PreparedArtwork,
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
  const { doc, image, profile, colors } = prepared;
  const neededFormat = profile
    ? "1.4.0"
    : doc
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
      ...(profile && colors
        ? {
            working: descriptor(
              colors.get(0)!,
              tx.putBlob(profile.bytes),
              (bytes) => tx.putBlob(bytes),
            ),
          }
        : {}),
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
  const profileRef = profile && tx.putBlob(profile.bytes);
  const root: LayerGroup = {
    id: randomUUID(),
    name,
    visible: true,
    opacity: 1,
    compositeMode: "isolated",
    drawOrder: rootOrder,
    orderToken: randomUUID(),
    document: {
      source: original,
      width: doc.width,
      height: doc.height,
      ...(profileRef ? { profile: profileRef } : {}),
    },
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
        colorSource: profile ? "icc" : "assumed-srgb",
        ...(profileRef && colors
          ? {
              working: descriptor(colors.get(index)!, profileRef, (bytes) =>
                tx.putBlob(bytes),
              ),
            }
          : {}),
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
function blobFor(bytes: Uint8Array): BlobRef {
  return {
    bytes: bytes.length,
    hash: {
      algorithm: "sha256",
      digest: createHash("sha256").update(bytes).digest("hex"),
    },
  };
}
function verifyPixels(
  asset: Asset,
  width: number,
  height: number,
  depth: 8 | 16,
  color: string,
  pixels: Uint8Array,
  profile: SourceProfile | undefined,
  legacyKeys: string[],
) {
  if (
    asset.width !== width ||
    asset.height !== height ||
    asset.bitDepth !== depth ||
    asset.colorSource !== color ||
    !!profile !== !!asset.working ||
    blobFor(pixels).hash.digest !== asset.pixels.hash.digest
  )
    throw new RiloomError("INVALID_INPUT", "素材描述与原始图像不一致", {
      asset: asset.name,
    });
  if (profile && asset.working) {
    const converted = convertColors(
      profile,
      [{ name: asset.name, width, bitDepth: depth, pixels }],
      asset.working.gamutPolicy,
    ).get(0)!;
    const expected = descriptor(converted, blobFor(profile.bytes), blobFor);
    if (matchesLegacyPngProfile(profile, asset.working.profile)) {
      expected.profile = asset.working.profile;
      legacyKeys.push(sourceKey(asset));
    }
    if (canonicalJson(expected) !== canonicalJson(asset.working))
      throw new RiloomError(
        "INVALID_INPUT",
        "ICC 工作副本与来源或转换配置不符",
        { asset: asset.name },
      );
  }
}
export function artworkChecks(
  base: ProjectModel,
  changes: Change[],
  oldChanges: Change[],
  imported: Change[] = [],
) {
  const known = new Set<string>();
  for (const asset of base.assets ?? []) known.add(sourceKey(asset));
  for (const group of base.groups ?? [])
    if (group.document) known.add(sourceKey(group.document));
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
      if ("pixels" in value && value.opening)
        throw new RiloomError(
          "INVALID_INPUT",
          "衣口派生素材只能通过分层候选创建",
        );
      if ("pixels" in value && value.paint)
        throw new RiloomError(
          "INVALID_INPUT",
          "补画派生素材只能通过回导候选创建",
        );
      unchecked.set(key, value);
      needsBlobs = true;
    }
    if (needsBlobs) references.push(...changeBlobs([change]));
  }
  const documents = new Map<
    string,
    Omit<VerificationInput, "source"> & { source: BlobRef }
  >();
  for (const value of unchecked.values()) {
    const format =
      "pixels" in value && value.psdLayer === undefined ? "png" : "psd";
    const key = format + ":" + value.source.hash.digest;
    const batch = documents.get(key) ?? {
      source: value.source,
      format,
      name: "pixels" in value ? value.name : format.toUpperCase(),
      entries: [],
    };
    batch.entries.push(value);
    documents.set(key, batch);
  }
  return { batches: [...documents.values()], references };
}

// A new draft may reuse earlier PNG encodings only for the exact saved asset.
export function requireSavedLegacy(tx: ProjectTransaction, keys: string[]) {
  const missing = new Set(keys);
  if (!missing.size) return;
  for (const draft of tx.drafts()) {
    for (const change of draft.changes)
      if (change.type === "addAsset") missing.delete(sourceKey(change.after));
    if (!missing.size) return;
  }
  throw new RiloomError("INVALID_INPUT", "旧版 PNG 数据与已保存素材不符");
}

function verifySource(input: VerificationInput, decodePsd: PsdDecoder) {
  const legacyKeys: string[] = [];
  if (input.format === "png") {
    const image = decodePng(input.source);
    const keyedDigest =
      !image.profile && image.hasColorKey
        ? blobFor(image.pixels).hash.digest
        : undefined;
    let legacy: Buffer | undefined;
    for (const value of input.entries) {
      if (!("pixels" in value) || value.psdLayer !== undefined)
        throw new RiloomError("INVALID_INPUT", "PNG 素材描述无效");
      let pixels: Uint8Array = image.pixels;
      if (keyedDigest && value.pixels.hash.digest !== keyedDigest) {
        if (!legacy) {
          legacy = Buffer.from(image.pixels);
          const step = image.bitDepth / 2;
          for (let i = 0; i < legacy.length; i += step) {
            const alpha =
              image.bitDepth === 8 ? legacy[i + 3] : legacy.readUInt16LE(i + 6);
            if (!alpha) legacy.fill(0, i, i + step);
          }
        }
        pixels = legacy;
        legacyKeys.push(sourceKey(value));
      }
      verifyPixels(
        value,
        image.width,
        image.height,
        image.bitDepth,
        image.colorSource,
        pixels,
        image.profile,
        legacyKeys,
      );
    }
  } else {
    const doc = decodePsd(input.source);
    for (const value of input.entries) {
      if ("pixels" in value) {
        const node = doc.nodes[value.psdLayer!];
        if (node?.kind !== "raster")
          throw new RiloomError("INVALID_INPUT", "PSD 素材对应的原图层无效");
        verifyPixels(
          value,
          node.width,
          node.height,
          8,
          doc.iccProfile ? "icc" : "assumed-srgb",
          node.pixels,
          psdProfile(doc),
          legacyKeys,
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
      } else if (
        value.width !== doc.width ||
        value.height !== doc.height ||
        value.profile?.hash.digest !==
          (doc.iccProfile && blobFor(doc.iccProfile).hash.digest)
      )
        throw new RiloomError(
          "INVALID_INPUT",
          "PSD 原始画框尺寸或 ICC 配置不符",
        );
    }
  }
  return { legacyKeys };
}

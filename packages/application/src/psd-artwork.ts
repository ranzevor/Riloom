import { randomUUID } from "node:crypto";
import {
  RiloomError,
  clippingFormat,
  maxDraftChanges,
  type Asset,
  type BlobRef,
  type Change,
  type DrawItem,
  type GamutPolicy,
  type LayerGroup,
  type PixelMask,
  type ProjectModel,
  type PsdComposite,
  type PsdInspection,
  type PsdMode,
  type PsdThumbnail,
} from "@riloom/contracts";
import { workingPixels } from "@riloom/core";
import { inspectionSampler } from "@riloom/evaluation";
import { convertColors, type SourceProfile } from "@riloom/image";
import { blobFor, descriptor } from "./artwork-planes.js";
import type { LayeredPsd, PsdDecoder, PsdPixelMask } from "./ports.js";

function iccSource(bytes: Uint8Array): SourceProfile {
  return { kind: "icc", bytes, gray: false };
}
export function psdProfile(doc: LayeredPsd): SourceProfile | undefined {
  return doc.iccProfile ? iccSource(doc.iccProfile) : undefined;
}

// A refused mode has no pixels to convert. Validate the same ICC profile
// and transform before advertising any alternative, without clipping pixels.
export function validatePsdProfile(iccProfile: Uint8Array) {
  convertColors(iccSource(iccProfile), [], "reject");
}

type Put = (bytes: Uint8Array) => BlobRef;
function storeMask(
  put: Put,
  mask: PsdPixelMask,
  source: BlobRef,
  psdLayer: number,
): PixelMask {
  const { coverage, ...placement } = mask;
  return {
    ...placement,
    source,
    psdLayer,
    ...(coverage ? { coverage: put(coverage) } : {}),
  };
}

export function originalChannels(doc: LayeredPsd, put: Put): PsdComposite {
  function mask(m: PsdPixelMask) {
    return { width: m.width, height: m.height, data: put(m.coverage!) };
  }
  return {
    method: "psd-merged-v1",
    originals: doc.nodes.map((n) => ({
      name: n.name,
      kind: n.kind,
      parent: n.parent,
      ...(n.kind === "raster" && n.pixels.length
        ? { pixels: { width: n.width, height: n.height, data: put(n.pixels) } }
        : {}),
      ...(n.mask?.coverage ? { mask: mask(n.mask) } : {}),
      ...(n.realMask?.coverage ? { realMask: mask(n.realMask) } : {}),
    })),
  };
}

function psdLayout(doc: LayeredPsd, mode: PsdMode) {
  // The document root is present in both modes. Each raster adds an
  // asset and a drawing; the saved composite is a single raster.
  const cost =
    mode === "bake"
      ? 3
      : doc.nodes.reduce((sum, n) => sum + (n.kind === "group" ? 1 : 2), 1);
  const neededFormat =
    mode === "bake" || doc.nodes.some((n) => n.clipBase !== undefined)
      ? clippingFormat
      : doc.iccProfile
        ? "1.4.0"
        : doc.nodes.some((n) => n.mask)
          ? "1.3.0"
          : "1.2.0";
  return { cost, neededFormat } as const;
}

export function preparePsd(
  doc: LayeredPsd,
  name: string,
  mode: PsdMode,
  gamutPolicy: GamutPolicy,
) {
  if (mode === "bake" && !doc.merged)
    throw new RiloomError(
      "UNSUPPORTED_FEATURE",
      doc.bakeReason ?? "PSD 没有可用的合成图",
    );
  const nodes: LayeredPsd["nodes"] =
    mode === "bake"
      ? [
          {
            name,
            kind: "raster",
            parent: null,
            visible: true,
            opacity: 1,
            order: 0,
            left: 0,
            top: 0,
            width: doc.width,
            height: doc.height,
            pixels: doc.merged!,
          },
        ]
      : doc.nodes;
  const profile = psdProfile(doc);
  const colors = profile
    ? convertColors(
        profile,
        nodes.flatMap((node, index) =>
          node.kind === "raster"
            ? [
                {
                  ...node,
                  ...(mode === "editable" ? { psdLayer: index } : {}),
                  bitDepth: 8 as const,
                },
              ]
            : [],
        ),
        gamutPolicy,
      )
    : undefined;
  return {
    doc,
    nodes,
    image: undefined,
    mode,
    colors,
    profile,
    ...psdLayout(doc, mode),
  } as const;
}

type PreparedPsd = ReturnType<typeof preparePsd>;
export function assemblePsd(
  put: Put,
  name: string,
  original: BlobRef,
  rootOrder: number,
  prepared: PreparedPsd,
) {
  const { doc, nodes, mode, profile, colors } = prepared;
  const changes: Change[] = [];
  const profileRef = profile && put(profile.bytes);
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
  const ids = new Map<number, string>();
  const groups = [root],
    assets: Asset[] = [],
    drawings: DrawItem[] = [];
  for (const [index, node] of nodes.entries()) {
    const parentId = node.parent === null ? root.id : ids.get(node.parent)!;
    const common = {
      ...(node.mask
        ? { mask: storeMask(put, node.mask, original, index) }
        : {}),
      id: randomUUID(),
      name: node.name,
      parentId,
      ...(node.clipBase !== undefined
        ? { clipBaseId: ids.get(node.clipBase)! }
        : {}),
      visible: node.visible,
      opacity: node.opacity,
      drawOrder: node.order,
      orderToken: randomUUID(),
    };
    ids.set(index, common.id);
    if (node.kind === "group") {
      const group: LayerGroup = {
        ...common,
        compositeMode: node.compositeMode,
      };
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
                put(bytes),
              ),
            }
          : {}),
        source: original,
        ...(mode === "bake"
          ? { psdComposite: originalChannels(doc, put) }
          : { psdLayer: index }),
        pixels: put(node.pixels),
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
    result: {
      psdMode: mode,
      groups,
      assets,
      drawings,
      drawing: drawings.at(-1) ?? null,
    },
  };
}

export interface InspectionInput {
  format: "psd-inspect";
  target?: { formatVersion: ProjectModel["formatVersion"]; capacity: number };
  name: string;
  source: Uint8Array;
}

// The same local planes and compositing plan drive the preview and the
// import. Bound thumbnail work by both area and the number of layers.
function thumbnail(
  prepared: PreparedPsd,
  name: string,
  source: BlobRef,
): PsdThumbnail {
  const planes = new Map<string, Uint8Array>();
  const { doc } = prepared;
  const { drawings, assets, groups } = assemblePsd(
    (bytes) => {
      const ref = blobFor(bytes);
      planes.set(ref.hash.digest, bytes);
      return ref;
    },
    name,
    source,
    0,
    prepared,
  ).result;
  const sources = new Map(
    assets.map((asset) => [
      asset.id,
      { asset, data: planes.get(workingPixels(asset).hash.digest)! },
    ]),
  );
  const sample = inspectionSampler(
    { items: drawings, meshes: new Map(), pose: {} },
    groups,
    sources,
    planes,
  );
  const scale = Math.min(
    1,
    384 / Math.max(doc.width, doc.height),
    Math.sqrt(3000000 / (doc.width * doc.height * prepared.nodes.length)),
  );
  const width = Math.max(1, Math.round(doc.width * scale)),
    height = Math.max(1, Math.round(doc.height * scale));
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const pixel = sample(
        Math.floor(((x + 0.5) * doc.width) / width) + 0.5,
        Math.floor(((y + 0.5) * doc.height) / height) + 0.5,
      );
      for (let i = 0; i < 4; i++)
        rgba[(y * width + x) * 4 + i] = Math.round(
          Math.max(0, Math.min(1, pixel[i]!)) * 255,
        );
    }
  return { width, height, rgbaBase64: rgba.toString("base64") };
}

export function inspectPsd(
  {
    source,
    name,
    target = { formatVersion: "1.1.0", capacity: maxDraftChanges },
  }: InspectionInput,
  decode: PsdDecoder,
): PsdInspection {
  const doc = decode(source, "inspect");
  const ref = blobFor(source);
  const layers = doc.layers ?? [];
  const issues = layers.reduce((sum, n) => sum + n.issues.length, 0);
  const layout = psdLayout(doc, "editable");
  const bake = psdLayout(doc, "bake");
  const upgrade = target.formatVersion < layout.neededFormat;
  const changes = layout.cost + Number(upgrade);
  const bakedChanges =
    bake.cost + Number(target.formatVersion < bake.neededFormat);
  const editable = issues === 0 && changes <= target.capacity;
  const canBake = !!doc.merged && bakedChanges <= target.capacity;
  if (!editable && !canBake && doc.iccProfile)
    validatePsdProfile(doc.iccProfile);
  const retry =
    changes > maxDraftChanges ? "请拆分源文件" : "请先应用已有草稿或拆分源文件";
  const losses = ["图层合并为一幅绘画，无法逐层调整显隐、位置和透明度"];
  if (layers.some((n) => n.kind === "group"))
    losses.push("分组层级不再参与合成");
  if (layers.some((n) => n.clipped)) losses.push("剪贴关系固定在合成图中");
  if (layers.some((n) => n.mask)) losses.push("像素遮罩无法单独开关");
  if (issues) losses.push("源软件的混合与效果无法单独调整");
  const gamut: PsdInspection["gamut"] = [];
  function preview(mode: PsdMode) {
    const prepared = preparePsd(doc, name, mode, "clip-srgb");
    for (const [index, conversion] of prepared.colors ?? []) {
      if (conversion.outOfGamut)
        gamut.push({
          mode,
          layer: prepared.nodes[index]!.name,
          ...(mode === "editable" ? { psdLayer: index } : {}),
          ...conversion.outOfGamut,
        });
    }
    return thumbnail(prepared, name, ref);
  }
  return {
    sourceHash: ref.hash,
    name,
    width: doc.width,
    height: doc.height,
    profile: doc.iccProfile ? "icc" : "assumed-srgb",
    layers,
    issues,
    editable,
    editableChanges: changes,
    ...(changes > target.capacity
      ? {
          editableReason: `分层导入需要 ${changes} 项修改${upgrade ? "（含格式升级）" : ""}，当前草稿还可容纳 ${target.capacity} 项。${retry}${canBake ? "，或选择整图烘焙" : ""}。`,
        }
      : {}),
    bake: {
      available: canBake,
      reason:
        doc.bakeReason ??
        (canBake
          ? ""
          : doc.merged
            ? `整图烘焙需要 ${bakedChanges} 项修改，请先应用已有草稿`
            : "文件没有可用的合成图"),
      scope: "document",
      losses,
    },
    ...(editable ? { editablePreview: preview("editable") } : {}),
    ...(canBake ? { mergedPreview: preview("bake") } : {}),
    gamut,
  };
}

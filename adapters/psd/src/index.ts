import { inflateSync } from "node:zlib";
import { readPsd, type Layer, type LayerRawDataChannel } from "ag-psd";
import {
  RiloomError,
  drawItemSchema,
  maxGroupDepth,
  maxImagePixels,
  maxSourceBytes,
} from "@riloom/contracts";
import type { LayeredPsd, PsdPixelMask } from "@riloom/application";

const maxLayerNameLength = drawItemSchema.properties.name.maxLength;

function invalid(message: string): never {
  throw new RiloomError("INVALID_INPUT", message);
}
function unsupported(message: string): never {
  throw new RiloomError("UNSUPPORTED_FEATURE", message);
}

// ag-psd retries an invalid compression word one byte to either side, even
// in strict mode. Check each header at the offset declared by its PSD record.
function checkLayerChannels(info: Buffer) {
  if (info.length < 2) invalid("PSD 图层计数不完整");
  const count = Math.abs(info.readInt16BE(0));
  const tables: number[] = [];
  let pos = 2;
  for (let i = 0; i < count; i++) {
    pos += 16; // rectangle
    if (pos + 2 > info.length) invalid("PSD 图层记录不完整");
    tables.push(pos);
    pos += 2 + 6 * info.readUInt16BE(pos) + 12; // channel table and blending fields
    if (pos + 4 > info.length) invalid("PSD 图层记录不完整");
    pos += 4 + info.readUInt32BE(pos);
    if (pos > info.length) invalid("PSD 图层附加数据不完整");
  }
  for (const [index, table] of tables.entries()) {
    const channels = info.readUInt16BE(table);
    for (let i = 0; i < channels; i++) {
      const entry = table + 2 + 6 * i;
      const bytes = info.readUInt32BE(entry + 2);
      if (bytes === 0) continue;
      if (
        bytes < 2 ||
        pos + bytes > info.length ||
        info.readUInt16BE(pos) > 3
      ) {
        const kind = info.readInt16BE(entry) === -2 ? "遮罩" : "像素";
        invalid(
          `PSD 第 ${index + 1} 个图层记录的${kind}通道长度或压缩方式无效`,
        );
      }
      pos += bytes;
    }
  }
}
function checkLayerSection(section: Buffer) {
  if (!section.length) return;
  if (section.length < 4) invalid("PSD 图层数据段不完整");
  const size = section.readUInt32BE(0);
  if (size + 4 > section.length) invalid("PSD 图层数据段不完整");
  if (size) {
    checkLayerChannels(section.subarray(4, 4 + size));
    if (section.readInt16BE(4) !== 0) return;
  }
  // The layer table can instead be stored in a global tagged block.
  let pos = 4 + size + (size % 2);
  if (pos + 4 > section.length) return;
  pos += 4 + section.readUInt32BE(pos);
  while (pos + 12 <= section.length) {
    if (section[pos] === 0) {
      pos++;
      continue;
    }
    const key = section.toString("ascii", pos + 4, pos + 8);
    const bytes = section.readUInt32BE(pos + 8);
    pos += 12;
    if (key === "Layr" || key === "Lr16" || key === "Lr32") {
      if (pos + bytes > section.length) invalid("PSD 图层数据段不完整");
      checkLayerChannels(section.subarray(pos, pos + bytes));
      return;
    }
    pos += bytes;
  }
}

// Check the outer sections before the parser skips the unused merged preview.
function checkEnvelope(file: Buffer) {
  if (
    file.length < 40 ||
    file.length > maxSourceBytes ||
    file.toString("ascii", 0, 4) !== "8BPS"
  )
    invalid("请选择 16 MiB 以内的完整 PSD 文件");
  if (
    file.readUInt16BE(4) !== 1 ||
    file.readUInt16BE(22) !== 8 ||
    file.readUInt16BE(24) !== 3
  )
    unsupported("目前支持 8 位 RGB 分层 PSD");
  const channels = file.readUInt16BE(12),
    height = file.readUInt32BE(14),
    width = file.readUInt32BE(18);
  if (channels !== 3 && channels !== 4) unsupported("PSD 含额外颜色通道");
  if (!width || !height || width * height > maxImagePixels)
    invalid("PSD 画框须在 800 万像素以内");
  let pos = 26;
  for (let section = 0; section < 3; section++) {
    if (pos + 4 > file.length) invalid("PSD 数据段不完整");
    const end = pos + 4 + file.readUInt32BE(pos);
    if (end > file.length) invalid("PSD 数据段不完整");
    if (section === 2) checkLayerSection(file.subarray(pos + 4, end));
    pos = end;
  }
  // Photoshop can omit the merged image when Maximize Compatibility is off.
  if (pos === file.length) return;
  if (pos + 2 > file.length) invalid("PSD 合成预览不完整");
  const compression = file.readUInt16BE(pos);
  pos += 2;
  if (compression === 0 && file.length - pos !== width * height * channels)
    invalid("PSD 合成预览长度不符");
  if (compression === 1) scanRows(file.subarray(pos), width, height * channels);
  else if (compression === 2 || compression === 3) {
    const planeSize = width * height;
    let remaining = channels;
    // Writers use either a single stream for the preview or one stream per channel.
    while (remaining && pos < file.length) {
      const { data, consumed } = inflatePart(
        file.subarray(pos),
        planeSize * remaining,
      );
      const planes = data.length / planeSize;
      if (planes !== 1 && !(remaining === channels && planes === channels))
        invalid("PSD 合成预览通道长度不符");
      remaining -= planes;
      pos += consumed;
    }
    if (remaining || pos !== file.length) invalid("PSD 合成预览数据不完整");
  } else if (compression !== 0) invalid("PSD 合成预览压缩方式无效");
}

function inflatePart(bytes: Uint8Array, maximum: number) {
  try {
    // Node exposes the consumed input length with info:true.
    const stream = inflateSync(bytes, {
      maxOutputLength: maximum,
      info: true,
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    if (!stream.engine.bytesWritten) invalid("ZIP 数据为空");
    return { data: stream.buffer, consumed: stream.engine.bytesWritten };
  } catch {
    return invalid("PSD ZIP 通道损坏");
  }
}
function scanRows(
  bytes: Uint8Array,
  width: number,
  height: number,
  output?: Uint8Array,
) {
  let src = height * 2,
    dst = 0;
  if (src > bytes.length) invalid("RLE 行表不完整");
  for (let row = 0; row < height; row++) {
    const end = src + bytes[row * 2]! * 256 + bytes[row * 2 + 1]!,
      limit = (row + 1) * width;
    if (end > bytes.length) invalid("RLE 行不完整");
    while (src < end) {
      const code = bytes[src++]!;
      if (code === 128) continue;
      if (output && width % 2 && dst === limit && src === end && code === 0)
        break;
      const count = code < 128 ? code + 1 : 257 - code;
      if (dst + count > limit || src + (code < 128 ? count : 1) > end)
        invalid("RLE 行数据无效");
      if (code < 128) {
        if (output) output.set(bytes.subarray(src, src + count), dst);
        src += count;
      } else {
        const value = bytes[src++]!;
        output?.fill(value, dst, dst + count);
      }
      dst += count;
    }
    if (dst !== limit) invalid("RLE 像素数量不符");
  }
  if (src !== bytes.length) invalid("RLE 包含多余数据");
}
function channelBytes(
  channel: LayerRawDataChannel,
  width: number,
  height: number,
): Uint8Array {
  const bytes = channel.data,
    size = width * height;
  if (!bytes) invalid("通道为空");
  if (channel.compression === 1) {
    const plane = new Uint8Array(size);
    scanRows(bytes, width, height, plane);
    return plane;
  }
  let data: Uint8Array = bytes;
  if (channel.compression === 2 || channel.compression === 3) {
    const stream = inflatePart(bytes, Math.max(1, size));
    if (
      stream.consumed !== bytes.length &&
      !(
        stream.consumed % 2 === 1 &&
        stream.consumed + 1 === bytes.length &&
        bytes.at(-1) === 0
      )
    )
      invalid("ZIP 通道包含多余数据");
    data = stream.data;
  } else if (channel.compression === 0) {
    if (width % 2 && bytes.length === (width + 1) * height) {
      const plane = new Uint8Array(size);
      for (let y = 0; y < height; y++)
        plane.set(
          bytes.subarray(y * (width + 1), y * (width + 1) + width),
          y * width,
        );
      return plane;
    }
  } else unsupported("通道压缩方式不支持");
  if (data.length !== size) invalid("通道像素长度不符");
  if (channel.compression === 3)
    for (let row = 0; row < height; row++) {
      const start = row * width;
      for (let i = start + 1; i < start + width; i++)
        data[i] = (data[i]! + data[i - 1]!) & 255;
    }
  return data;
}
function rgba(
  layer: Layer,
  width: number,
  height: number,
  name: string,
): Uint8Array {
  const out = new Uint8Array(width * height * 4),
    seen = new Set<number>();
  try {
    for (const channel of layer.rawData?.channels ?? []) {
      const id = channel.id;
      if (id === -2) continue;
      if (id < -1 || id > 2) unsupported("PSD 图层“" + name + "”含额外通道");
      if (seen.has(id)) invalid("重复的像素通道");
      seen.add(id);
      const plane = channelBytes(channel, width, height);
      for (let i = 0, dst = id === -1 ? 3 : id; i < plane.length; i++, dst += 4)
        out[dst] = plane[i]!;
    }
    if (![0, 1, 2].every((i) => seen.has(i))) invalid("缺少 RGB 通道");
    if (!seen.has(-1)) for (let i = 3; i < out.length; i += 4) out[i] = 255;
  } catch (e) {
    if (e instanceof RiloomError && e.code === "UNSUPPORTED_FEATURE") throw e;
    invalid("PSD 图层“" + name + "”的像素数据损坏");
  }
  return out;
}

function readPixelMask(
  layer: Layer,
  name: string,
  countPixels: (width: number, height: number, name: string) => void,
): PsdPixelMask | undefined {
  const metadata = layer.mask;
  const channels = layer.rawData?.channels.filter((c) => c.id === -2) ?? [];
  if (!metadata && !channels.length) return undefined;
  const damaged = () => invalid("PSD 图层“" + name + "”的像素遮罩数据损坏");
  if (!metadata || channels.length > 1) return damaged();
  const left = metadata.left ?? 0,
    top = metadata.top ?? 0;
  const width = (metadata.right ?? 0) - left,
    height = (metadata.bottom ?? 0) - top;
  if (
    width < 0 ||
    height < 0 ||
    (metadata.defaultColor !== 0 && metadata.defaultColor !== 255)
  )
    return damaged();
  countPixels(width, height, name);
  const channel = channels[0];
  if (width && height && !channel?.data?.length) return damaged();
  let coverage: Uint8Array | undefined;
  if (channel?.data?.length) {
    try {
      const bytes = channelBytes(channel, width, height);
      if (bytes.length) coverage = bytes;
    } catch {
      return damaged();
    }
  }
  // PSD rectangles are in document coordinates. Linked drawings keep a local offset.
  const linked = !metadata.positionRelativeToLayer;
  return {
    left: left - (linked && !layer.children ? (layer.left ?? 0) : 0),
    top: top - (linked && !layer.children ? (layer.top ?? 0) : 0),
    width,
    height,
    defaultColor: metadata.defaultColor,
    linked,
    disabled: !!metadata.disabled,
    density: metadata.userMaskDensity ?? 1,
    ...(coverage ? { coverage } : {}),
  };
}

export function decodePsd(input: Uint8Array): LayeredPsd {
  const file = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  checkEnvelope(file);
  let psd: ReturnType<typeof readPsd>;
  try {
    psd = readPsd(file, {
      useRawData: true,
      skipCompositeImageData: true,
      skipThumbnail: true,
      skipLinkedFilesData: true,
      imageResourcesWhitelist: [
        "iccProfile",
        "pixelAspectRatio",
        "alphaChannelDisplayInfo",
      ],
      strict: true,
      throwForMissingFeatures: true,
      totalMemoryLimit: 64 * 1024 * 1024,
    });
  } catch {
    invalid("PSD 数据不完整或包含无法读取的记录");
  }
  if (
    psd.imageResources?.pixelAspectRatio &&
    psd.imageResources.pixelAspectRatio.aspect !== 1
  )
    unsupported("此 PSD 使用非方形像素");
  if (psd.imageResources?.iccProfile)
    unsupported(
      "此 PSD 含嵌入的 ICC 配置，请先转换为 sRGB 并导出不嵌入配置的副本",
    );
  if (
    psd.imageResources?.alphaChannelDisplayInfo?.some(
      (channel) => channel.kind === "spot",
    )
  )
    unsupported("此 PSD 包含尚未支持的专色通道");
  if (!psd.children?.length) unsupported("此 PSD 没有可导入的分层记录");
  const nodes: LayeredPsd["nodes"] = [];
  let totalPixels = 0;
  function countPixels(width: number, height: number, name: string) {
    totalPixels += width * height;
    if (width > 32768 || height > 32768 || totalPixels > maxImagePixels)
      invalid("PSD 图层“" + name + "”超过累计 800 万像素上限");
  }
  function visit(layers: Layer[], parent: number | null, parentDepth: number) {
    for (const [order, layer] of layers.entries()) {
      const name =
        layer.name ||
        (layer.children ? "分组" : "图层") + " " + (nodes.length + 1);
      if (
        !name.trim() ||
        name.length > 2 * maxLayerNameLength ||
        [...name].length > maxLayerNameLength
      )
        invalid(`PSD 图层名称为空或超过 ${maxLayerNameLength} 个字符`);
      if (nodes.length >= 255) invalid("PSD 图层与分组数量超过工程草稿上限");
      const props = {
        name,
        parent,
        order,
        visible: !layer.hidden,
        opacity: layer.opacity ?? 1,
      };
      const reject = (feature: string): never => {
        throw new RiloomError(
          "UNSUPPORTED_FEATURE",
          "PSD 图层“" + name + "”" + feature,
          { layer: name, psdLayer: nodes.length },
        );
      };
      const blend = layer.blendMode ?? "normal";
      if (
        layer.sectionDivider?.key &&
        !["norm", "pass"].includes(layer.sectionDivider.key)
      )
        reject("不支持混合模式 " + layer.sectionDivider.key);
      if (
        blend !== "normal" &&
        !(layer.children && blend === "pass through" && props.opacity === 1)
      )
        reject("不支持混合模式 " + blend);
      if (
        layer.mask?.fromVectorData ||
        layer.realMask ||
        layer.rawData?.channels.some((c) => c.id === -3) ||
        layer.vectorMask ||
        layer.filterMask ||
        layer.clipping
      )
        reject("使用尚未支持的矢量、复合遮罩或剪贴");
      if (
        (layer.mask?.userMaskFeather ?? 0) !== 0 ||
        (layer.mask?.vectorMaskFeather ?? 0) !== 0 ||
        (layer.mask?.vectorMaskDensity !== undefined &&
          layer.mask.vectorMaskDensity !== 1)
      )
        reject("使用尚未支持的遮罩羽化或矢量参数");
      if (
        layer.effects ||
        layer.text ||
        layer.adjustment ||
        layer.placedLayer ||
        layer.vectorFill ||
        layer.vectorStroke ||
        layer.artboard ||
        layer.framedGroup ||
        layer.foreignEffectId !== undefined ||
        layer.transparencyShapesLayer === false ||
        layer.knockout ||
        layer.filterEffectsMasks?.length ||
        layer.channelBlendingRestrictions?.length ||
        (layer.fillOpacity !== undefined && layer.fillOpacity !== 1)
      )
        reject("含尚未支持的图层效果");
      const ranges = layer.blendingRanges;
      if (
        ranges &&
        [
          ranges.compositeGrayBlendSource,
          ranges.compositeGraphBlendDestinationRange,
          ...ranges.ranges.flatMap((r) => [r.sourceRange, r.destRange]),
        ].some((r) => r.join(",") !== "0,0,255,255")
      )
        reject("使用自定义混合范围");
      const mask = readPixelMask(layer, name, countPixels);
      if (layer.children) {
        if (parentDepth >= maxGroupDepth) invalid("PSD 分组嵌套超过工程上限");
        const index = nodes.length;
        nodes.push({
          ...props,
          ...(mask ? { mask } : {}),
          kind: "group",
          compositeMode: blend === "pass through" ? "pass-through" : "isolated",
        });
        visit(layer.children, index, parentDepth + 1);
      } else {
        const left = layer.left ?? 0,
          top = layer.top ?? 0;
        const width = (layer.right ?? 0) - left,
          height = (layer.bottom ?? 0) - top;
        if (width <= 0 || height <= 0) reject("没有可编辑的像素画框");
        countPixels(width, height, name);
        nodes.push({
          ...props,
          ...(mask ? { mask } : {}),
          kind: "raster",
          left,
          top,
          width,
          height,
          pixels: rgba(layer, width, height, name),
        });
      }
    }
  }
  visit(psd.children, null, 1);
  return { width: psd.width, height: psd.height, nodes };
}

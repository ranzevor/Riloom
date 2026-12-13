import { PNG } from "pngjs";
import { crc32, inflateSync } from "node:zlib";
import {
  chromaticityProfile,
  cicpProfile,
  type SourceProfile,
} from "./profile.js";
export {
  convertColors,
  matchesLegacyPngProfile,
  type Conversion,
} from "./color.js";
export type { SourceProfile } from "./profile.js";
import {
  RiloomError,
  maxImagePixels,
  maxSourceBytes,
  maxPaintBytes,
} from "@riloom/contracts";
import { convertColors } from "./color.js";
export { encodeRgbaPng } from "./encode.js";
export { maxImagePixels } from "@riloom/contracts";
export const maxPngBytes = maxSourceBytes;

export interface PixelImage {
  width: number;
  height: number;
  bitDepth: 8 | 16;
  data: Uint8Array | Uint16Array;
}
export function inspectComponentRgba(image: PixelImage) {
  const { width, height, data } = image;
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width * height > maxImagePixels ||
    data.length !== width * height * 4
  )
    throw new RiloomError("INVALID_INPUT", "图像尺寸或像素长度无效");
  let left = width,
    top = height,
    right = 0,
    bottom = 0;
  let paintedPixels = 0,
    partialAlphaPixels = 0,
    hiddenRgbPixels = 0;
  const maximum = image.bitDepth === 16 ? 65535 : 255;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4,
        alpha = data[at + 3]!;
      if (!alpha) {
        if (data[at] || data[at + 1] || data[at + 2]) hiddenRgbPixels++;
        continue;
      }
      paintedPixels++;
      if (alpha < maximum) partialAlphaPixels++;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + 1);
      bottom = Math.max(bottom, y + 1);
    }
  }
  return {
    paintedPixels,
    partialAlphaPixels,
    hiddenRgbPixels,
    alphaBounds: paintedPixels
      ? { x: left, y: top, width: right - left, height: bottom - top }
      : null,
  };
}
function embeddedProfile(chunk: Buffer, gray: boolean): SourceProfile {
  const end = chunk.indexOf(0);
  const name = chunk.toString("latin1", 0, end);
  if (
    end < 1 ||
    end > 79 ||
    /[^\x20-\x7e\xa1-\xff]|^ | $| {2}/.test(name) ||
    chunk[end + 1] !== 0
  )
    throw new RiloomError("INVALID_INPUT", "PNG iCCP 名称或压缩方式无效");
  const stream = chunk.subarray(end + 2);
  try {
    const decoded = inflateSync(stream, {
      maxOutputLength: maxSourceBytes,
      info: true,
    }) as unknown as {
      engine: { bytesWritten: number };
      buffer: Buffer;
    };
    if (decoded.engine.bytesWritten !== stream.length)
      throw new Error("trailing data");
    return { kind: "icc", bytes: decoded.buffer, gray };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE")
      throw new RiloomError("RESOURCE_LIMIT", "PNG ICC 配置超过 16 MiB");
    throw new RiloomError("INVALID_INPUT", "PNG iCCP 配置解压失败");
  }
}
export function decodePng(input: Uint8Array) {
  if (!input.byteLength || input.byteLength > maxPngBytes)
    throw new RiloomError("INVALID_INPUT", "PNG 文件须在 16 MiB 以内");
  return decodeFile(input);
}

export function decodePaintPng(input: Uint8Array) {
  if (!input.length || input.length > maxPaintBytes)
    throw new RiloomError("RESOURCE_LIMIT", "补画 PNG 须在 64 MiB 以内");
  const image = decodeFile(input);
  if (input[25] !== 6 || (input[24] !== 8 && input[24] !== 16))
    throw new RiloomError(
      "INVALID_INPUT",
      "返回文件需要直通 RGBA8 或 RGBA16 PNG",
      {
        expected: "RGBA",
        actualColorType: input[25]!,
        actualBitDepth: input[24]!,
      },
    );
  // Test the selected profile using the same transform classifier as import.
  // Never convert or clip returned pixels during a fixed-sRGB round trip.
  if (image.profile) {
    const probe = convertColors(
      image.profile,
      [
        {
          name: "补画返回图",
          width: 1,
          bitDepth: image.bitDepth,
          pixels: new Uint8Array(image.bitDepth / 2),
        },
      ],
      "reject",
    ).get(0)!;
    if (probe.mode !== "preserve")
      throw new RiloomError(
        "INVALID_INPUT",
        "返回图的颜色配置与 sRGB 工作副本不符",
        { expected: "srgb", actual: image.colorSource },
      );
  }
  return image;
}

function decodeFile(input: Uint8Array) {
  const source = Buffer.from(input);
  if (
    source.length < 33 ||
    source.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a"
  )
    throw new RiloomError("INVALID_INPUT", "请选择完整的 PNG 文件");
  const width = source.readUInt32BE(16),
    height = source.readUInt32BE(20);
  if (
    !width ||
    !height ||
    width > 32768 ||
    height > 32768 ||
    width * height > maxImagePixels
  )
    throw new RiloomError("INVALID_INPUT", "PNG 尺寸须在 800 万像素以内");
  const chunks = new Map<string, Buffer>();
  const gray = source[25] === 0 || source[25] === 4;
  let offset = 8,
    ended = false,
    paletteOrData = false;
  while (offset + 12 <= source.length) {
    const length = source.readUInt32BE(offset),
      kind = source.toString("latin1", offset + 4, offset + 8);
    if (length > source.length - offset - 12)
      throw new RiloomError("INVALID_INPUT", "PNG 数据块长度无效");
    const body = source.subarray(offset + 8, offset + 8 + length);
    if (kind === "acTL")
      throw new RiloomError("UNSUPPORTED_FEATURE", "请选择静态 PNG 图像");
    if (kind === "PLTE" || kind === "IDAT") paletteOrData = true;
    if (["iCCP", "cICP", "sRGB", "gAMA", "cHRM", "tRNS"].includes(kind)) {
      if (
        chunks.has(kind) ||
        (paletteOrData && kind !== "tRNS") ||
        crc32(source.subarray(offset + 4, offset + 8 + length)) !==
          source.readUInt32BE(offset + 8 + length)
      )
        throw new RiloomError(
          "INVALID_INPUT",
          "PNG " + kind + " 数据块重复、位置或校验无效",
        );
      chunks.set(kind, body);
    }
    offset += length + 12;
    if (kind === "IEND") {
      ended = true;
      break;
    }
  }
  if (!ended || offset !== source.length)
    throw new RiloomError("INVALID_INPUT", "PNG 数据不完整或包含多余内容");
  // Resolve precedence after collecting the chunks, regardless of their order.
  const cicp = chunks.get("cICP"),
    iccp = chunks.get("iCCP"),
    srgb = chunks.get("sRGB");
  let profile: SourceProfile | undefined;
  if (cicp) profile = cicpProfile(cicp);
  else if (iccp) profile = embeddedProfile(iccp, gray);
  else if (srgb) {
    if (srgb.length !== 1 || srgb[0]! > 3)
      throw new RiloomError("INVALID_INPUT", "PNG sRGB 配置无效");
  } else profile = chromaticityProfile(chunks.get("cHRM"), chunks.get("gAMA"));
  try {
    const decoded = PNG.sync.read(source, {
      checkCRC: true,
      skipRescale: source[24] === 16,
    });
    const bitDepth = source[24] === 16 ? 16 : 8;
    const data = decoded.data as unknown as Uint8Array | Uint16Array;
    // pngjs zeros all channels at a color key. Restore that exact RGB for tRNS.
    const key = chunks.get("tRNS");
    if (key && (source[25] === 0 || source[25] === 2)) {
      const depth = source[24]!;
      if (key.length !== (gray ? 2 : 6))
        throw new RiloomError("INVALID_INPUT", "PNG 透明颜色长度无效");
      const rgb = [0, 1, 2].map((c) => {
        const n = key.readUInt16BE(gray ? 0 : c * 2);
        if (n >= 2 ** depth)
          throw new RiloomError("INVALID_INPUT", "PNG 透明颜色超出位深");
        return depth < 8 ? Math.round((n * 255) / (2 ** depth - 1)) : n;
      });
      for (let i = 0; i < data.length; i += 4)
        if (!data[i + 3]) data.set(rgb, i);
    }
    const image: PixelImage = { width, height, bitDepth, data };
    const analysis = inspectComponentRgba(image);
    const pixels = Buffer.alloc(data.length * (bitDepth / 8));
    if (bitDepth === 16) {
      for (let i = 0; i < data.length; i++)
        pixels.writeUInt16LE(data[i]!, i * 2);
    } else pixels.set(data);
    return {
      width,
      height,
      bitDepth: bitDepth as 8 | 16,
      pixels,
      hasColorKey: !!key && (source[25] === 0 || source[25] === 2),
      analysis,
      profile,
      colorSource:
        profile?.kind ??
        (srgb ? ("srgb-chunk" as const) : ("assumed-srgb" as const)),
    };
  } catch (error) {
    if (error instanceof RiloomError) throw error;
    throw new RiloomError("INVALID_INPUT", "PNG 无法解码，请检查文件内容");
  }
}

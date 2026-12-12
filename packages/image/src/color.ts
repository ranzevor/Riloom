import { createHash } from "node:crypto";
import {
  RiloomError,
  colorEngine,
  maxSourceBytes,
  type GamutPolicy,
  type BlobRef,
  type WorkingImage,
  type Json,
} from "@riloom/contracts";
import {
  d50ToSrgb,
  srgbMatrices,
  encodeProfile,
  type SourceProfile,
} from "./profile.js";
import init, {
  cmsFLAGS_NOOPTIMIZE,
  INTENT_RELATIVE_COLORIMETRIC,
} from "lcms-wasm";

const cms = await init();
export interface ColorPlane {
  name: string;
  psdLayer?: number;
  width: number;
  bitDepth: 8 | 16;
  pixels: Uint8Array;
}
export type Conversion = Omit<WorkingImage, "pixels" | "profile"> & {
  pixels: Uint8Array;
};

function invalid(reason: string): never {
  throw new RiloomError("INVALID_INPUT", "ICC 配置无效，" + reason);
}

function checkCurve(tag: Buffer | undefined, name: string) {
  if (!tag || tag.length < 12) invalid(name + " 曲线缺失或不完整");
  const type = tag.toString("latin1", 0, 4);
  if (type === "curv") {
    const n = tag.readUInt32BE(8);
    if (12 + 2 * n > tag.length) invalid(name + " 采样表不完整");
    // Zero entries specify the identity. One entry specifies an 8.8 gamma.
    if (n === 0) return;
    const first = tag.readUInt16BE(12);
    if (n === 1 ? first === 0 : first === tag.readUInt16BE(12 + 2 * (n - 1)))
      invalid(name + " 曲线不能区分黑白端点");
    return;
  }
  const fn = tag.readUInt16BE(8);
  const count = [1, 3, 4, 5, 7][fn];
  if (type !== "para" || !count || tag.length < 12 + count * 4)
    invalid(name + " 参数曲线无效");
  const [g = 0, a = 1, b = 0, c = 0, d = 0, e = 0, f = 0] = Array.from(
    { length: count },
    (_, i) => tag.readInt32BE(12 + 4 * i) / 65536,
  );
  if (g <= 0 || ((fn === 1 || fn === 2) && a === 0))
    invalid(name + " 曲线参数无效");
  const threshold = fn === 1 || fn === 2 ? -b / a : d;
  function evaluate(x: number) {
    if (fn === 0) return x ** g;
    if (fn === 1 || fn === 2)
      return (x >= threshold ? Math.max(0, a * x + b) ** g : 0) + c;
    return x >= d ? (a * x + b) ** g + e : c * x + f;
  }
  const black = evaluate(0),
    white = evaluate(1);
  if (
    !Number.isFinite(black) ||
    !Number.isFinite(white) ||
    black === white ||
    (threshold > 0 && threshold < 1 && !Number.isFinite(evaluate(threshold)))
  )
    invalid(name + " 曲线端点或分段无效");
}

// For this intent Little CMS uses D2B1 or A2B1, then falls back to A2B0.
// A perceptual D2B0 alone leaves the matrix and curves active.
function usesInputLut(tags: Map<string, Buffer>) {
  return tags.has("D2B1") || tags.has("A2B1") || tags.has("A2B0");
}

function triple(tag: Buffer, offset = 8) {
  return [
    BigInt(tag.readInt32BE(offset)),
    BigInt(tag.readInt32BE(offset + 4)),
    BigInt(tag.readInt32BE(offset + 8)),
  ] as const;
}

// Singularity is independent of transposition. Keep the original signed
// fixed-point integers for both the primary columns and the adaptation rows.
function checkMatrix(
  name: string,
  [a, b, c]: ReturnType<typeof triple>,
  [d, e, f]: ReturnType<typeof triple>,
  [g, h, i]: ReturnType<typeof triple>,
) {
  if (a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g) === 0n)
    invalid(name + "矩阵不可逆");
}

// A relative-colorimetric transform can succeed without reading these tags.
function checkWhitePoint(tags: Map<string, Buffer>) {
  const white = tags.get("wtpt");
  if (white) {
    if (
      white.length !== 20 ||
      white.toString("latin1", 0, 4) !== "XYZ " ||
      white.readUInt32BE(4) !== 0 ||
      triple(white).some((v) => v <= 0n)
    )
      invalid("wtpt 白点需要有效的 XYZ 三分量");
  }
  const adaptation = tags.get("chad");
  if (adaptation) {
    if (
      adaptation.length !== 44 ||
      adaptation.toString("latin1", 0, 4) !== "sf32" ||
      adaptation.readUInt32BE(4) !== 0
    )
      invalid("chad 色适应矩阵需要九个定点分量");
    checkMatrix(
      "chad 色适应",
      triple(adaptation),
      triple(adaptation, 20),
      triple(adaptation, 32),
    );
  }
}

function checkInputTransform(
  tags: Map<string, Buffer>,
  gray: boolean,
  pcs: string,
) {
  if (usesInputLut(tags)) return;
  if (gray) {
    checkCurve(tags.get("kTRC"), "kTRC");
    return;
  }
  if (pcs !== "XYZ ") invalid("矩阵和曲线配置需要 XYZ 连接空间");
  const column = (channel: string) => {
    checkCurve(tags.get(channel + "TRC"), channel + "TRC");
    const tag = tags.get(channel + "XYZ");
    if (!tag || tag.length < 20 || tag.toString("latin1", 0, 4) !== "XYZ ")
      invalid(channel + "XYZ 色度列不完整");
    return triple(tag);
  };
  checkMatrix("三原色色度", column("r"), column("g"), column("b"));
}
function checkProfile(profile: SourceProfile) {
  const data = Buffer.from(
    profile.bytes.buffer,
    profile.bytes.byteOffset,
    profile.bytes.byteLength,
  );
  if (data.length > maxSourceBytes)
    throw new RiloomError("RESOURCE_LIMIT", "ICC 配置超过 16 MiB");
  const sig = (at: number) => data.toString("latin1", at, at + 4);
  if (
    data.length < 132 ||
    data.readUInt32BE() !== data.length ||
    sig(36) !== "acsp"
  )
    invalid("文件头或声明长度不符");
  if (sig(16) !== (profile.gray ? "GRAY" : "RGB "))
    invalid("颜色通道与原图不匹配");
  if (
    !["XYZ ", "Lab "].includes(sig(20)) ||
    !["scnr", "mntr", "prtr", "spac"].includes(sig(12))
  )
    invalid("需要可作为输入的 RGB 或灰度配置");
  if (data[8] !== 2 && data[8] !== 4)
    throw new RiloomError("UNSUPPORTED_FEATURE", "当前支持 ICC v2 和 v4 配置");
  const n = data.readUInt32BE(128);
  const tableEnd = 132 + 12 * n;
  if (!n || tableEnd > data.length) invalid("标签表不完整");
  const tags = new Map<string, Buffer>();
  for (let i = 132; i < tableEnd; i += 12) {
    const key = sig(i),
      offset = data.readUInt32BE(i + 4),
      size = data.readUInt32BE(i + 8);
    if (
      tags.has(key) ||
      size < 8 ||
      offset < tableEnd ||
      offset % 4 ||
      offset + size > data.length
    )
      invalid("标签位置、长度或标识不符");
    tags.set(key, data.subarray(offset, offset + size));
  }
  checkWhitePoint(tags);
  checkInputTransform(tags, profile.gray, sig(20));
  return tags;
}

// Compare an existing reference to the first 1.4 encoder. Only a profile
// reconstructed from PNG parameters can have this earlier representation.
export function matchesLegacyPngProfile(
  profile: SourceProfile,
  reference: BlobRef,
) {
  if (profile.kind === "icc" || reference.bytes >= profile.bytes.length)
    return false;
  const tags = checkProfile(profile);
  const compact = encodeProfile(
    profile.bytes,
    [...tags].filter(([key]) => !["desc", "cprt", "chad"].includes(key)),
  );
  return (
    compact.length === reference.bytes &&
    createHash("sha256").update(compact).digest("hex") === reference.hash.digest
  );
}

// Recognize the sRGB matrix and transfer curves, never the free-form profile
// description. Retain all 16 bits for sRGB even with quantized ICC v2 tables.
function srgbCurve(tag: Buffer | undefined) {
  if (!tag || tag.length < 12) return false;
  const type = tag.toString("latin1", 0, 4);
  if (type === "para") {
    const fn = tag.readUInt16BE(8);
    const params = [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045];
    if (fn === 4) params.push(0, 0);
    return (
      (fn === 3 || fn === 4) &&
      tag.length >= 12 + params.length * 4 &&
      params.every(
        (v, i) => Math.abs(tag.readInt32BE(12 + i * 4) - v * 65536) <= 1,
      )
    );
  }
  const n = tag.readUInt32BE(8);
  if (type !== "curv" || n < 256 || 12 + n * 2 > tag.length) return false;
  for (let i = 0; i < n; i++) {
    const x = i / (n - 1),
      y = x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    if (Math.abs(tag.readUInt16BE(12 + i * 2) - y * 65535) > 1) return false;
  }
  return true;
}
function isSrgb(tags: Map<string, Buffer>) {
  if (usesInputLut(tags)) return false;
  const channels = ["r", "g", "b"];
  return (
    channels.every((c) => srgbCurve(tags.get(c + "TRC"))) &&
    srgbMatrices.some((matrix) =>
      channels.every((c, i) => {
        const xyz = tags.get(c + "XYZ");
        return (
          xyz &&
          xyz.length >= 20 &&
          xyz.toString("latin1", 0, 4) === "XYZ " &&
          matrix[i]!.every(
            (n, j) => Math.abs(xyz.readInt32BE(8 + j * 4) - n * 65536) <= 2,
          )
        );
      }),
    )
  );
}

function encode(v: number, max: number) {
  const c = Math.min(1, Math.max(0, v));
  return Math.round(
    max * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055),
  );
}

// One half s15Fixed16 unit per primary, propagated through the inverse
// Bradford-adapted sRGB matrix. Allow only roundoff at black and white.
const tolerance = [0, 1, 2].map(
  (i) =>
    (d50ToSrgb.reduce((sum, column) => sum + Math.abs(column[i]!), 0) * 1.5) /
      65536 +
    2e-7,
);
function convertPlane(
  plane: ColorPlane,
  gray: boolean,
  transform: number,
  preserve: boolean,
  gamutPolicy: GamutPolicy,
): Conversion {
  const { pixels, width, bitDepth } = plane;
  const working: Conversion = {
    engine: colorEngine,
    intent: "relative-colorimetric",
    blackPointCompensation: false,
    target: "srgb",
    alpha: "straight",
    format: bitDepth === 8 ? "rgba8" : "rgba16le",
    rounding: "nearest",
    gamutPolicy,
    mode: preserve ? "preserve" : "convert",
    changedPixels: 0,
    pixels,
  };
  if (preserve) return working;
  const output = Buffer.from(pixels);
  const data = new DataView(
    pixels.buffer,
    pixels.byteOffset,
    pixels.byteLength,
  );
  const read = (idx: number) =>
    bitDepth === 8 ? pixels[idx]! : data.getUint16(idx * 2, true);
  const channels = gray ? 1 : 3,
    max = bitDepth === 8 ? 255 : 65535;
  const total = pixels.byteLength / (4 * (bitDepth / 8));
  const block = Math.min(16384, total);
  const input =
    bitDepth === 8
      ? new Uint8Array(block * channels)
      : new Uint16Array(block * channels);
  let count = 0,
    left = width,
    top = total / width,
    right = 0,
    bottom = 0,
    min = Infinity,
    maxValue = -Infinity;
  const [a, b, c] = d50ToSrgb;
  for (let start = 0; start < total; start += block) {
    const size = Math.min(total - start, block);
    for (let p = 0; p < size; p++)
      for (let channel = 0; channel < channels; channel++)
        input[p * channels + channel] = read((start + p) * 4 + channel);
    // Float D50 PCS avoids the implicit clipping of an integer destination.
    const xyz = cms.cmsDoTransform(
      transform,
      input.subarray(0, size * channels),
      size,
    );
    for (let p = 0; p < size; p++) {
      const index = start + p;
      const x50 = xyz[p * 3]!,
        y50 = xyz[p * 3 + 1]!,
        z50 = xyz[p * 3 + 2]!;
      // Matrix rounding scales with the signal. A full-scale absolute
      // epsilon would discard genuine excursions in very dark colors.
      const signal = Math.max(Math.abs(x50), Math.abs(y50), Math.abs(z50));
      let changed = false,
        outside = false;
      for (let k = 0; k < 3; k++) {
        const v = a[k]! * x50 + b[k]! * y50 + c[k]! * z50;
        if (!Number.isFinite(v)) invalid("转换产生非有限颜色数值");
        const error = tolerance[k]! * signal;
        if (v < -error || v > 1 + error) outside = true;
        min = Math.min(min, v);
        maxValue = Math.max(maxValue, v);
        if (outside && gamutPolicy === "reject") continue;
        const idx = index * 4 + k,
          value = encode(v, max);
        if (value !== read(idx)) changed = true;
        if (bitDepth === 8) output[idx] = value;
        else output.writeUInt16LE(value, idx * 2);
      }
      if (changed) working.changedPixels++;
      if (outside) {
        count++;
        const x = index % width,
          y = Math.floor(index / width);
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
  }
  if (count)
    working.outOfGamut = {
      pixels: count,
      min,
      max: maxValue,
      x: left,
      y: top,
      width: right - left + 1,
      height: bottom - top + 1,
    };
  working.pixels = output;
  return working;
}

export function convertColors(
  profile: SourceProfile,
  planes: ColorPlane[],
  policy: GamutPolicy,
) {
  const tags = checkProfile(profile);
  let source = 0,
    target = 0,
    transform = 0,
    pointer = 0;
  try {
    // The binding's array wrapper copies into the small Emscripten stack.
    // Use a heap allocation for profiles with large lookup tables.
    pointer = cms._malloc(profile.bytes.length);
    if (!pointer) throw new RiloomError("RESOURCE_LIMIT", "ICC 配置内存不足");
    cms.HEAPU8.set(profile.bytes, pointer);
    source = cms._cmsOpenProfileFromMem(pointer, profile.bytes.length);
    target = cms.cmsCreateXYZProfile();
    if (!source || !target) invalid("不能打开配置");
    const depth = planes[0]?.bitDepth ?? 8;
    transform = cms.cmsCreateTransform(
      source,
      cms.cmsFormatterForColorspaceOfProfile(source, depth / 8, false),
      target,
      cms.cmsFormatterForColorspaceOfProfile(target, 4, true),
      INTENT_RELATIVE_COLORIMETRIC,
      cmsFLAGS_NOOPTIMIZE,
    );
    if (!transform) invalid("无法建立相对色度转换");
    const preserve = isSrgb(tags);
    const results = new Map<number, Conversion>();
    const ranges: Json[] = [];
    for (const layer of planes) {
      if (layer.bitDepth !== depth) invalid("同一文档的图层位深不符");
      const converted = convertPlane(
        layer,
        profile.gray,
        transform,
        preserve,
        policy,
      );
      results.set(layer.psdLayer ?? 0, converted);
      if (converted.outOfGamut)
        ranges.push({
          layer: layer.name,
          ...(layer.psdLayer !== undefined ? { psdLayer: layer.psdLayer } : {}),
          ...converted.outOfGamut,
        });
    }
    if (ranges.length && policy === "reject")
      throw new RiloomError(
        "UNSUPPORTED_FEATURE",
        "颜色超出 sRGB 色域，可选择裁切到 sRGB 后重新准备导入",
        { feature: "out-of-gamut", ranges },
      );
    return results;
  } catch (error) {
    if (error instanceof RiloomError) throw error;
    invalid("无法读取颜色变换数据");
  } finally {
    if (transform) cms.cmsDeleteTransform(transform);
    if (target) cms.cmsCloseProfile(target);
    if (source) cms.cmsCloseProfile(source);
    if (pointer) cms._free(pointer);
  }
}

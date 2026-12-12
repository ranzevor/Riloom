import { RiloomError } from "@riloom/contracts";

// Columns of an RGB → XYZ matrix. ICC PCS uses the D50 illuminant.
type Vector = [number, number, number];
type Matrix = [Vector, Vector, Vector];
const d50: Vector = [0.9642, 1, 0.8249];
const bradford: Matrix = [
  [0.8951, -0.7502, 0.0389],
  [0.2664, 1.7135, -0.0685],
  [-0.1614, 0.0367, 1.0296],
];
function vector(fn: (index: 0 | 1 | 2) => number): Vector {
  return [fn(0), fn(1), fn(2)];
}
function multiply([a, b, c]: Matrix, [x, y, z]: Vector): Vector {
  return vector((i) => a[i] * x + b[i] * y + c[i] * z);
}
function inverse([[a, d, g], [b, e, h], [c, f, i]]: Matrix): Matrix {
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12)
    throw new RiloomError("INVALID_INPUT", "PNG 色度坐标不能形成有效色域");
  return [
    [(e * i - f * h) / det, (f * g - d * i) / det, (d * h - e * g) / det],
    [(c * h - b * i) / det, (a * i - c * g) / det, (b * g - a * h) / det],
    [(b * f - c * e) / det, (c * d - a * f) / det, (a * e - b * d) / det],
  ];
}
export const srgbChromaticities = [
  31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000,
];
const primaries = new Map<number, number[]>([
  [1, srgbChromaticities],
  [12, [31270, 32900, 68000, 32000, 26500, 69000, 15000, 6000]],
  [9, [31270, 32900, 70800, 29200, 17000, 79700, 13100, 4600]],
]);
function rgbMatrix(xy: number[], target: Vector = d50): Matrix {
  function xyz(idx: number): Vector {
    const x = xy[idx]!,
      y = xy[idx + 1]!;
    if (!y || x + y > 100000)
      throw new RiloomError("INVALID_INPUT", "PNG 色度坐标超出范围");
    return [x / y, 1, (100000 - x - y) / y];
  }
  const white = xyz(0),
    rgb: Matrix = [xyz(2), xyz(4), xyz(6)];
  const coefficients = multiply(inverse(rgb), white);
  if (coefficients.some((v) => v <= 0))
    throw new RiloomError("INVALID_INPUT", "PNG 白点位于色域外");
  const src = multiply(bradford, white),
    dst = multiply(bradford, target);
  const back = inverse(bradford);
  const adapt = (j: 0 | 1 | 2) => {
    const v = multiply(bradford, rgb[j]);
    return multiply(
      back,
      vector((i) => (v[i] * coefficients[j] * dst[i]) / src[i]),
    );
  };
  return [adapt(0), adapt(1), adapt(2)];
}
const srgbToD50 = rgbMatrix(srgbChromaticities);
export const d50ToSrgb = inverse(srgbToD50);
// Legacy display profiles use the D50 xy chromaticity. The third
// matrix is the ICC's published IEC 61966-2-1 matrix/TRC reference.
export const srgbMatrices: Matrix[] = [
  srgbToD50,
  rgbMatrix(srgbChromaticities, [0.3457 / 0.3585, 1, 0.2958 / 0.3585]),
  [
    [0.436030343, 0.222438466, 0.01389744],
    [0.38510186, 0.716942746, 0.097076381],
    [0.143067807, 0.060618777, 0.713926258],
  ],
];

// Deterministic ICC v4 matrix/shaper input for fully specified PNG color data.
// The actual embedded profile, when selected, is always used byte for byte.
function makeProfile(xy: number[], curve: number[]): Buffer {
  function putFixed(data: Buffer, offset: number, n: number) {
    if (!Number.isFinite(n) || n < -32768 || n >= 32768)
      throw new RiloomError(
        "UNSUPPORTED_FEATURE",
        "PNG 颜色参数超出 ICC 定点数范围",
      );
    data.writeInt32BE(Math.round(n * 65536), offset);
  }
  function xyz(value: Vector) {
    const tag = Buffer.alloc(20);
    tag.write("XYZ ");
    value.forEach((n, i) => putFixed(tag, 8 + i * 4, n));
    return tag;
  }
  const trc = Buffer.alloc(12 + 4 * curve.length);
  trc.write("para");
  trc.writeUInt16BE(curve.length === 1 ? 0 : 3, 8);
  curve.forEach((n, i) => putFixed(trc, 12 + i * 4, n));
  const [r, g, b] = rgbMatrix(xy);
  const entries: [string, Buffer][] = [
    ["wtpt", xyz(d50)],
    ["rXYZ", xyz(r)],
    ["gXYZ", xyz(g)],
    ["bXYZ", xyz(b)],
    ["rTRC", trc],
    ["gTRC", trc],
    ["bTRC", trc],
  ];
  const header = Buffer.alloc(132 + entries.length * 12);
  header.writeUInt32BE(0x04300000, 8);
  header.write("mntrRGB XYZ ", 12);
  header.writeUInt16BE(2000, 24);
  header.writeUInt16BE(1, 26);
  header.writeUInt16BE(1, 28);
  header.write("acsp", 36);
  header.writeUInt32BE(1, 64);
  d50.forEach((v, i) => putFixed(header, 68 + 4 * i, v));
  header.writeUInt32BE(entries.length, 128);
  let offset = header.length;
  entries.forEach(([sig, tag], i) => {
    header.write(sig, 132 + i * 12);
    header.writeUInt32BE(offset, 136 + i * 12);
    header.writeUInt32BE(tag.length, 140 + i * 12);
    offset += tag.length;
  });
  header.writeUInt32BE(offset);
  return Buffer.concat([header, ...entries.map(([, tag]) => tag)]);
}

export type SourceProfile = {
  kind: "icc" | "png-cicp" | "png-chrm-gama";
  bytes: Uint8Array;
  gray: boolean;
};

export function cicpProfile(data: Buffer): SourceProfile {
  if (data.length !== 4 || data[2] !== 0 || data[3]! > 1)
    throw new RiloomError("INVALID_INPUT", "PNG cICP 配置无效");
  const xy = primaries.get(data[0]!);
  const transfer = data[1]!;
  const curve =
    transfer === 13
      ? [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045]
      : transfer === 8
        ? [1]
        : [1, 6, 14].includes(transfer)
          ? [1 / 0.45, 1 / 1.099, 0.099 / 1.099, 1 / 4.5, 0.081]
          : transfer === 15
            ? [1 / 0.45, 1 / 1.0993, 0.0993 / 1.0993, 1 / 4.5, 0.08145]
            : null;
  if (!xy || !curve || data[3] !== 1)
    throw new RiloomError(
      "UNSUPPORTED_FEATURE",
      "PNG cICP 的原色、传递函数或量程尚不支持",
      { cicp: [...data] },
    );
  return { kind: "png-cicp", bytes: makeProfile(xy, curve), gray: false };
}
export function chromaticityProfile(
  chrm?: Buffer,
  gama?: Buffer,
): SourceProfile | undefined {
  if (
    (chrm && chrm.length !== 32) ||
    (gama && (gama.length !== 4 || !gama.readUInt32BE()))
  )
    throw new RiloomError("INVALID_INPUT", "PNG 色度或伽马配置无效");
  const xy =
    chrm && Array.from({ length: 8 }, (_, i) => chrm.readUInt32BE(i * 4));
  const gamma = gama?.readUInt32BE();
  if (
    (!xy || xy.every((v, i) => v === srgbChromaticities[i])) &&
    (gamma === undefined || gamma === 45455)
  )
    return;
  if (!xy || !gamma)
    throw new RiloomError(
      "UNSUPPORTED_FEATURE",
      "非 sRGB PNG 需要同时指定色度和伽马，或嵌入 ICC 配置",
    );
  return {
    kind: "png-chrm-gama",
    bytes: makeProfile(xy, [100000 / gamma]),
    gray: false,
  };
}

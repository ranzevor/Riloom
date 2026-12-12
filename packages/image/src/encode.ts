import { crc32, deflateSync } from "node:zlib";
import {
  RiloomError,
  maxImagePixels,
  maxPaintBytes,
  type PaintFrame,
} from "@riloom/contracts";

function chunk(type: string, data: Uint8Array) {
  const out = Buffer.allocUnsafe(data.byteLength + 12);
  out.writeUInt32BE(data.byteLength);
  out.write(type, 4, 4, "ascii");
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

// The model holds straight sRGB with little-endian 16-bit channels. A canvas
// round trip would premultiply alpha and lose invisible color and precision.
export function encodeRgbaPng(
  { width, height }: Pick<PaintFrame, "width" | "height">,
  bitDepth: 8 | 16,
  pixels: Uint8Array,
) {
  const stride = width * (bitDepth === 8 ? 4 : 8);
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 32768 ||
    height > 32768 ||
    width * height > maxImagePixels ||
    pixels.length !== stride * height
  )
    throw new RiloomError("INVALID_INPUT", "PNG 画框与通道长度不符");
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = bitDepth;
  header[9] = 6;
  const rows = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const offset = y * (stride + 1);
    rows[offset] = 0;
    rows.set(pixels.subarray(y * stride, (y + 1) * stride), offset + 1);
    if (bitDepth === 16)
      rows.subarray(offset + 1, offset + 1 + stride).swap16();
  }
  const bytes = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("sRGB", Uint8Array.of(1)),
    chunk("IDAT", deflateSync(rows, { level: 3 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  if (bytes.length > maxPaintBytes)
    throw new RiloomError("RESOURCE_LIMIT", "补画 PNG 超过 64 MiB");
  return bytes;
}

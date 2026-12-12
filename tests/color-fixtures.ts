import { crc32, deflateSync } from "node:zlib";
import { writePsdBuffer } from "ag-psd";

// Fixed ICC PCS colorants from independently Bradford-adapted D65 primaries.
export function profile(kind: "p3" | "srgb" | "gray" | "srgb-v2" = "p3") {
  const colorants =
    kind === "p3"
      ? [
          [33759, 15807, -69],
          [19135, 45367, 2745],
          [10296, 4363, 51385],
        ]
      : kind === "srgb-v2"
        ? [
            [28578, 14581, 912],
            [25241, 46981, 6362],
            [9376, 3972, 46799],
          ]
        : [
            [28576, 14581, 912],
            [25239, 46983, 6361],
            [9375, 3972, 46787],
          ];
  const words = (values: number[]) => {
    const out = Buffer.alloc(values.length * 4);
    values.forEach((v, i) => out.writeInt32BE(v, 4 * i));
    return out;
  };
  let trc = Buffer.concat([
    Buffer.from("para"),
    words([0, 3 << 16, 157286, 62119, 3417, 5072, 2651]),
  ]);
  if (kind === "srgb-v2") {
    const samples = Buffer.alloc(2048);
    for (let i = 0; i < 1024; i++) {
      const v = i / 1023;
      samples.writeUInt16BE(
        Math.round(
          (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * 65535,
        ),
        i * 2,
      );
    }
    trc = Buffer.concat([Buffer.from("curv"), words([0, 1024]), samples]);
  }
  const xyz = (values: number[]) =>
    Buffer.concat([Buffer.from("XYZ "), words([0, ...values])]);
  const entries: [string, Buffer][] = [["wtpt", xyz([63190, 65536, 54061])]];
  if (kind === "gray") entries.push(["kTRC", trc]);
  else
    for (const [i, key] of ["r", "g", "b"].entries())
      entries.push([key + "TRC", trc], [key + "XYZ", xyz(colorants[i]!)]);
  const header = Buffer.alloc(128);
  header.writeUInt32BE(kind === "srgb-v2" ? 0x02100000 : 0x04300000, 8);
  header.write(kind === "gray" ? "mntrGRAYXYZ " : "mntrRGB XYZ ", 12);
  header.set([7, 234, 0, 1, 0, 1], 24);
  header.write("acsp", 36);
  header.set(words([63190, 65536, 54061]), 68);
  let cursor = 132 + entries.length * 12;
  const tags = entries.map(([name, data]) => {
    const tag = Buffer.concat([
      Buffer.from(name),
      words([cursor, data.length]),
    ]);
    cursor += data.length;
    return tag;
  });
  header.writeUInt32BE(cursor);
  return Buffer.concat([
    header,
    words([entries.length]),
    ...tags,
    ...entries.map(([, v]) => v),
  ]);
}

export function iccTags(bytes: Buffer) {
  const tags = new Map<string, { entry: number; data: Buffer }>();
  for (let i = 0; i < bytes.readUInt32BE(128); i++) {
    const entry = 132 + i * 12;
    const start = bytes.readUInt32BE(entry + 4);
    tags.set(bytes.toString("latin1", entry, entry + 4), {
      entry,
      data: bytes.subarray(start, start + bytes.readUInt32BE(entry + 8)),
    });
  }
  return tags;
}

// A three-channel input LUT mapping the red component to a neutral ramp in D50 XYZ.
// The profile has no matrix/TRC fallback.
export function lutProfile() {
  const table = Buffer.alloc(48);
  table.write("mft1");
  table.set([3, 3, 2], 8);
  for (const i of [12, 28, 44]) table.writeInt32BE(65536, i);
  const identity = Buffer.from(
    Array.from({ length: 3 * 256 }, (_, i) => i % 256),
  );
  const grid = Buffer.alloc(24);
  for (let i = 12; i < 24; i += 3) grid.set([123, 128, 106], i);
  const lut = Buffer.concat([table, identity, grid, identity]);
  const ref = profile("srgb");
  const white = iccTags(ref).get("wtpt")!.data;
  const header = Buffer.alloc(156);
  ref.copy(header, 0, 0, 128);
  header.write("scnr", 12);
  header.writeUInt32BE(header.length + white.length + lut.length);
  header.writeUInt32BE(2, 128);
  header.write("wtpt", 132);
  header.writeUInt32BE(header.length, 136);
  header.writeUInt32BE(white.length, 140);
  header.write("A2B0", 144);
  header.writeUInt32BE(header.length + white.length, 148);
  header.writeUInt32BE(lut.length, 152);
  return Buffer.concat([header, white, lut]);
}

export function chunk(name: string, data: Uint8Array) {
  const typeAndData = Buffer.concat([Buffer.from(name), data]);
  const size = Buffer.alloc(4),
    crc = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([size, typeAndData, crc]);
}
export function iccp(icc: Buffer = profile()) {
  return chunk(
    "iCCP",
    Buffer.concat([Buffer.from("RGB\0\0"), deflateSync(icc)]),
  );
}
export function withChunks(png: Buffer, ...chunks: Buffer[]) {
  return Buffer.concat([png.subarray(0, 33), ...chunks, png.subarray(33)]);
}
// Single unfiltered row, samples in PNG network byte order.
export function colorPng(
  samples: number[],
  chunks: Buffer[] = [iccp()],
  depth: 8 | 16 = 8,
  type: 0 | 2 | 3 | 4 | 6 = 6,
) {
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(samples.length / bpp);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = depth;
  ihdr[9] = type;
  const row = Buffer.alloc(1 + (samples.length * depth) / 8);
  samples.forEach((v, i) =>
    depth === 16 ? row.writeUInt16BE(v, 1 + 2 * i) : row.writeUInt8(v, 1 + i),
  );
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", ihdr),
    ...chunks,
    chunk("IDAT", deflateSync(row)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
export function colorPsd(icc: Buffer = profile(), outside = false) {
  const image = (data: number[]) => ({
    width: 2,
    height: 1,
    data: Uint8ClampedArray.from(data),
  });
  const mask = (v: number) => ({
    imageData: image([v, v, v, 255, 0, 0, 0, 255]),
  });
  return writePsdBuffer(
    {
      width: 2,
      height: 1,
      imageResources: { iccProfile: icc },
      children: [
        { name: "空组", children: [] },
        {
          name: "外组",
          blendMode: "normal",
          mask: mask(128),
          children: [
            {
              name: "内组",
              blendMode: "normal",
              mask: mask(192),
              children: [
                {
                  name: "底色",
                  mask: mask(240),
                  imageData: image([
                    141,
                    90,
                    66,
                    255,
                    ...(outside ? [255, 0, 0, 0] : [60, 80, 120, 0]),
                  ]),
                },
                {
                  name: "上色",
                  imageData: image([
                    ...(outside ? [0, 255, 0, 1] : [105, 173, 83, 1]),
                    39,
                    72,
                    143,
                    255,
                  ]),
                },
              ],
            },
          ],
        },
      ],
    },
    { noBackground: true },
  );
}

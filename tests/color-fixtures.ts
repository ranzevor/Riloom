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

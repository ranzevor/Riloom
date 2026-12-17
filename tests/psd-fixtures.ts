import { writePsdBuffer, type Layer } from "ag-psd";

// A half-opaque red base with its right half cut out, plus a full-width
// blue clipped layer. The stored compatibility surface is independent.
export function clippedPsd({
  multiply = false,
  merged = true,
  extra = [],
  iccProfile,
}: {
  multiply?: boolean;
  merged?: boolean;
  extra?: Layer[];
  iccProfile?: Uint8Array;
} = {}) {
  const width = 64,
    height = 48;
  const image = (pixel: (left: boolean) => number[]) => {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++)
      data.set(pixel(i % width < 32), i * 4);
    return { width, height, data };
  };
  return writePsdBuffer({
    width,
    height,
    imageResources: {
      versionInfo: {
        hasRealMergedData: merged,
        writerName: "Riloom",
        readerName: "Riloom",
        fileVersion: 1,
      },
      ...(iccProfile ? { iccProfile } : {}),
    },
    imageData: image((left) =>
      left ? [0, 0, multiply ? 0 : 255, 128] : [0, 0, 0, 0],
    ),
    children: [
      {
        name: "纹样",
        children: [
          {
            name: "轮廓",
            opacity: 128 / 255,
            imageData: image(() => [255, 0, 0, 255]),
            mask: {
              imageData: image((left) =>
                left ? [255, 255, 255, 255] : [0, 0, 0, 255],
              ),
            },
          },
          {
            name: "蓝釉",
            clipping: true,
            blendMode: multiply ? "multiply" : "normal",
            imageData: image(() => [0, 0, 255, 255]),
          },
          ...extra,
        ],
      },
    ],
  });
}

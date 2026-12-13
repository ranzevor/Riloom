import {
  RiloomError,
  type PaintFrame,
  type PaintSelection,
  type PaintRunArgs,
  type PaintDifference,
} from "@riloom/contracts";
import {
  assemblePaint,
  rasterizeSelection,
  selectionPreview,
  type PaintMasks,
} from "@riloom/authoring";
import { encodeRgbaPng, decodePaintPng } from "@riloom/image";

interface WorkBase {
  format: "paint";
  source: Uint8Array;
  name: string;
  frame: PaintFrame;
  bitDepth: 8 | 16;
}
export type PaintWork = WorkBase &
  (
    | { action: "prepare"; selection: PaintSelection }
    | { action: "receive"; masks: PaintMasks; returned: Uint8Array }
    | {
        action: "provide";
        masks: PaintMasks;
        editImage: Uint8Array;
        provider: PaintRunArgs["provider"];
        budget: PaintRunArgs["budget"];
      }
  );
export type ImageProvider = (
  editImage: Uint8Array,
  params: Pick<PaintRunArgs, "provider" | "budget">,
) => Uint8Array;
export interface PaintExport {
  kind: "paint-export";
  editImage: Uint8Array;
  selectionPreview: Uint8Array;
  masks: PaintMasks;
  editablePixels: number;
  protectedPixels: number;
}
export interface PaintAssembly {
  kind: "paint-assembly";
  pixels: Uint8Array;
  finalImage: Uint8Array;
  difference: Uint8Array;
  stats: PaintDifference;
  generated?: Uint8Array;
}
export type PaintWorkResult = PaintExport | PaintAssembly;
export function computePaint(
  input: PaintWork,
  provide?: ImageProvider,
): PaintWorkResult {
  const { frame, bitDepth, source } = input;
  if (input.action === "prepare") {
    const masks = rasterizeSelection(frame, input.selection);
    const { preview, editablePixels, protectedPixels } =
      selectionPreview(masks);
    if (!editablePixels)
      throw new RiloomError(
        "INVALID_INPUT",
        "请在保护区外保留至少一个可编辑纹素",
      );
    return {
      kind: "paint-export",
      masks,
      editablePixels,
      protectedPixels,
      editImage: encodeRgbaPng(frame, bitDepth, source),
      selectionPreview: encodeRgbaPng(frame, 8, preview),
    };
  }
  let returned: Uint8Array;
  if (input.action === "provide") {
    if (!provide)
      throw new RiloomError("UNSUPPORTED_FEATURE", "未装配图像提供方");
    returned = provide(input.editImage, {
      provider: input.provider,
      budget: input.budget,
    });
  } else returned = input.returned;
  const image = decodePaintPng(returned);
  if (
    image.width !== frame.width ||
    image.height !== frame.height ||
    image.bitDepth !== bitDepth
  ) {
    const format = (w: number, h: number, b: number) =>
      w + " × " + h + " RGBA" + b;
    throw new RiloomError(
      "INVALID_INPUT",
      "需要 " +
        format(frame.width, frame.height, bitDepth) +
        "，返回图为 " +
        format(image.width, image.height, image.bitDepth),
      {
        expected: { width: frame.width, height: frame.height, bitDepth },
        actual: {
          width: image.width,
          height: image.height,
          bitDepth: image.bitDepth,
        },
      },
    );
  }
  const { pixels, difference, stats } = assemblePaint(
    source,
    image.pixels,
    input.masks,
    bitDepth,
  );
  return {
    kind: "paint-assembly",
    pixels,
    stats,
    finalImage: encodeRgbaPng(frame, bitDepth, pixels),
    difference: encodeRgbaPng(frame, 8, difference),
    ...(input.action === "provide" ? { generated: returned } : {}),
  };
}

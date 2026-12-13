import { RiloomError, type PaintRunArgs } from "@riloom/contracts";
import { decodePaintPng, encodeRgbaPng } from "@riloom/image";

// A local, deterministic full-frame provider. Only the approved PNG and
// explicit parameters cross this port. The host owns masks and publication.
export function localSolid(
  editImage: Uint8Array,
  { provider, budget }: Pick<PaintRunArgs, "provider" | "budget">,
) {
  if (
    provider.id !== "local-solid" ||
    provider.version !== "1.0.0" ||
    budget.maxCost !== 0
  )
    throw new RiloomError("PERMISSION_DENIED", "未授权此提供方或费用");
  const image = decodePaintPng(editImage);
  if (image.width * image.height > budget.maxPixels)
    throw new RiloomError("RESOURCE_LIMIT", "提供方像素预算不足");
  const { r, g, b, a } = provider.color;
  const pixel = Buffer.from(
    image.bitDepth === 8 ? [r, g, b, a] : [r, r, g, g, b, b, a, a],
  );
  return encodeRgbaPng(image, image.bitDepth, image.pixels.fill(pixel));
}

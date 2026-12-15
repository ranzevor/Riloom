import type {
  Asset,
  DrawItem,
  LayerGroup,
  PixelMask,
  EvaluatedMesh,
} from "@riloom/contracts";
import { layerTree, type LayerNode } from "@riloom/core";
import type { SceneGeometry } from "./index.js";
import { meshTexels } from "./texels.js";

export interface ViewTransform {
  scene?: SceneGeometry;
  scale: number;
  x: number;
  y: number;
  width: number;
  height: number;
}
// Round the inverse transform once per column and row. WebGL and hit testing
// consume the same float values even at a texel boundary.
export function pixelCenter(index: number, offset: number, scale: number) {
  return Math.fround((index + 0.5 - offset) / scale);
}

type LocatePixel = (left: number, top: number) => [number, number];

function locatePixel(x: number, y: number, view?: ViewTransform): LocatePixel {
  if (!view) return (left, top) => [Math.floor(x - left), Math.floor(y - top)];
  const px = pixelCenter(Math.floor(x), view.x, view.scale);
  const py = pixelCenter(Math.floor(y), view.y, view.scale);
  return (left, top) => [
    Math.floor(Math.fround(px - Math.fround(left))),
    Math.floor(Math.fround(py - Math.fround(top))),
  ];
}

export interface PixelSource {
  asset: Asset;
  data: Uint8Array;
}
export type ScenePixels = ReadonlyMap<string, PixelSource>;
export type MaskPixels = ReadonlyMap<string, Uint8Array>;

export function activeMask(node: DrawItem | LayerGroup): PixelMask | undefined {
  return node.mask && !node.mask.disabled && node.mask.density > 0
    ? node.mask
    : undefined;
}
export function maskOrigin(
  node: DrawItem | LayerGroup,
  mask: PixelMask,
): [number, number] {
  if (mask.linked && "assetId" in node)
    return [node.x + mask.left, node.y + mask.top];
  return [mask.left, mask.top];
}
function maskFactor(
  node: DrawItem | LayerGroup,
  masks: MaskPixels | undefined,
  locate: LocatePixel,
  texel?: [number, number],
): number {
  const mask = activeMask(node);
  if (!mask) return 1;
  let value: number = mask.defaultColor;
  if (mask.coverage) {
    const data = masks?.get(mask.coverage.hash.digest);
    if (!data || data.length !== mask.width * mask.height) return 0;
    const [left, top] = maskOrigin(node, mask);
    const [px, py] =
      texel && mask.linked
        ? [texel[0] - mask.left, texel[1] - mask.top]
        : locate(left, top);
    if (px >= 0 && px < mask.width && py >= 0 && py < mask.height)
      value = data[py * mask.width + px]!;
  }
  return 1 - mask.density * (1 - value / 255);
}

export function channelAt(source: PixelSource, index: number): number {
  if (source.asset.bitDepth === 8) return source.data[index]! / 255;
  return (
    new DataView(
      source.data.buffer,
      source.data.byteOffset,
      source.data.byteLength,
    ).getUint16(index * 2, true) / 65535
  );
}
function linear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}
function srgb(value: number): number {
  return value <= 0.0031308
    ? value * 12.92
    : 1.055 * value ** (1 / 2.4) - 0.055;
}
function pixelIndex(item: DrawItem, source: PixelSource, locate: LocatePixel) {
  const [px, py] = locate(item.x, item.y);
  return px < 0 ||
    py < 0 ||
    px >= source.asset.width ||
    py >= source.asset.height
    ? -1
    : (py * source.asset.width + px) * 4;
}
// Folded triangles can overlap. The source order is also the blend order.
function samples(
  item: DrawItem,
  source: PixelSource,
  locate: LocatePixel,
  x: number,
  y: number,
  mesh?: EvaluatedMesh,
  masks?: MaskPixels,
  view?: ViewTransform,
) {
  const { width, height } = source.asset;
  const hits = mesh
    ? meshTexels(mesh, width, height, x, y, view)
    : [pixelIndex(item, source, locate) / 4];
  return hits
    .filter((hit) => hit >= 0)
    .map((hit) => {
      const at = 4 * hit;
      const coverage = maskFactor(
        item,
        masks,
        locate,
        mesh ? [hit % width, Math.floor(hit / width)] : undefined,
      );
      const alpha = channelAt(source, at + 3) * item.opacity * coverage;
      return { at, alpha };
    });
}
// Without a view, inputs are project coordinates. With a view, they are framebuffer coordinates.
export function hitTest(
  items: readonly DrawItem[],
  sources: ScenePixels,
  x: number,
  y: number,
  groups: readonly LayerGroup[] = [],
  masks?: MaskPixels,
  view?: ViewTransform,
  scene: SceneGeometry | undefined = view?.scene,
): string | null {
  const locate = locatePixel(x, y, view);
  function visit(nodes: LayerNode[]): string | null {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]!;
      if (!node.visible || !node.opacity) continue;
      if ("children" in node) {
        if (!maskFactor(node, masks, locate)) continue;
        const hit = visit(node.children);
        if (hit) return hit;
      } else {
        const source = sources.get(node.assetId);
        if (!source) continue;
        if (
          samples(
            node,
            source,
            locate,
            x,
            y,
            scene?.meshes.get(node.id),
            masks,
            view,
          ).some((s) => s.alpha > 0)
        )
          return node.id;
      }
    }
    return null;
  }
  return visit(layerTree(scene?.items ?? items, groups));
}
type Rgba = [number, number, number, number];
export function sampleComposite(
  items: readonly DrawItem[],
  sources: ScenePixels,
  x: number,
  y: number,
  groups: readonly LayerGroup[] = [],
  masks?: MaskPixels,
  view?: ViewTransform,
  scene: SceneGeometry | undefined = view?.scene,
): Rgba {
  const locate = locatePixel(x, y, view);
  function sample(nodes: LayerNode[]): Rgba {
    const result: Rgba = [0, 0, 0, 0];
    for (const node of nodes) {
      if (!node.visible || !node.opacity) continue;
      if ("children" in node) {
        const opacity = node.opacity * maskFactor(node, masks, locate);
        if (!opacity) continue;
        const pixel = sample(node.children);
        const uncovered = 1 - pixel[3] * opacity;
        for (const i of [0, 1, 2, 3] as const)
          result[i] = pixel[i] * opacity + result[i] * uncovered;
      } else {
        const source = sources.get(node.assetId);
        if (!source) continue;
        for (const { at, alpha } of samples(
          node,
          source,
          locate,
          x,
          y,
          scene?.meshes.get(node.id),
          masks,
          view,
        )) {
          if (!alpha) continue;
          for (const i of [0, 1, 2] as const)
            result[i] =
              linear(channelAt(source, at + i)) * alpha +
              result[i] * (1 - alpha);
          result[3] = alpha + result[3] * (1 - alpha);
        }
      }
    }
    return result;
  }
  const [r, g, b, a] = sample(layerTree(scene?.items ?? items, groups));
  return a ? [srgb(r / a), srgb(g / a), srgb(b / a), a] : [0, 0, 0, 0];
}

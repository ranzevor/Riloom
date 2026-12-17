import { RiloomError } from "@riloom/contracts";
import type {
  Asset,
  DrawItem,
  LayerGroup,
  PixelMask,
  EvaluatedMesh,
} from "@riloom/contracts";
import {
  compositionPlan,
  enabledInputs,
  type CompositePlan,
  layerTree,
  type LayerNode,
} from "@riloom/core";
import type { SceneGeometry } from "./index.js";
import { meshRows, meshTexels } from "./texels.js";

export interface ViewTransform {
  scene?: SceneGeometry;
  renderedHits?: boolean;
  maskPreview?: boolean;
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
  row?: ReturnType<typeof meshRows>,
) {
  const { width, height } = source.asset;
  const hits = row
    ? row(x, y)
    : mesh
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
type Rgba = [number, number, number, number];
interface Surface {
  color: Rgba;
  hit: string | null;
  incomplete?: boolean;
}
const transparent: Surface = { color: [0, 0, 0, 0], hit: null };
function over(top: Surface, below: Surface): Surface {
  const [r, g, b, a] = top.color;
  if (!a) return below;
  const k = 1 - a,
    bg = below.color;
  return {
    color: [r + k * bg[0], g + k * bg[1], b + k * bg[2], a + k * bg[3]],
    hit: top.hit,
  };
}

// The same straight-line program is consumed by the GPU. Fold all faces
// before applying an object's mask to its isolated premultiplied color.
function samplePlan(
  plan: CompositePlan,
  sources: ScenePixels,
  x: number,
  y: number,
  locate: LocatePixel,
  masks?: MaskPixels,
  view?: ViewTransform,
  scene?: SceneGeometry,
  rows?: Map<string, ReturnType<typeof meshRows>>,
): Surface {
  const slots: Surface[] = [];
  for (const step of plan.steps) {
    const { node, op } = step,
      first = slots[step.a] ?? transparent,
      second = slots[step.b] ?? transparent;
    let output = transparent;
    // Unavailable coverage cannot be inverted. Still composite loaded
    // siblings when a group is displayed directly.
    const plane =
      op === "paint" || (op === "gate" && !("assetId" in node))
        ? activeMask(node)?.coverage
        : undefined;
    let incomplete =
      first.incomplete ||
      second.incomplete ||
      (!!plane && masks?.get(plane.hash.digest)?.length !== plane.bytes);
    if (op === "paint" && "assetId" in node && node.visible && node.opacity) {
      const source = sources.get(node.assetId);
      if (!source) incomplete = true;
      if (source)
        for (const { at, alpha } of samples(
          node,
          source,
          locate,
          x,
          y,
          scene?.meshes.get(node.id),
          masks,
          view,
          rows?.get(node.id),
        )) {
          if (!alpha) continue;
          output = over(
            {
              color: [
                linear(channelAt(source, at)) * alpha,
                linear(channelAt(source, at + 1)) * alpha,
                linear(channelAt(source, at + 2)) * alpha,
                alpha,
              ],
              hit: node.id,
            },
            output,
          );
        }
    } else if (op === "over") output = over(first, second);
    else if (op === "atop") {
      const base = second.color,
        top = first.color;
      if (base[3] && !second.incomplete) {
        const k = 1 - top[3];
        output = {
          color: [
            top[0] * base[3] + k * base[0],
            top[1] * base[3] + k * base[1],
            top[2] * base[3] + k * base[2],
            base[3],
          ],
          hit: top[3] ? first.hit : second.hit,
        };
      }
    } else if (
      op === "clip" &&
      !incomplete &&
      first.color[3] &&
      second.color[3]
    ) {
      output = {
        color: first.color.map((c) => c * second.color[3]) as Rgba,
        hit: first.hit,
      };
    } else if (op === "gate" && first.color[3]) {
      const factor =
        ("assetId" in node
          ? 1
          : node.visible
            ? node.opacity * maskFactor(node, masks, locate)
            : 0) * (step.b < 0 ? 1 : second.color[3]);
      if (factor > 0)
        output = {
          color: first.color.map((c) => c * factor) as Rgba,
          hit: first.hit,
        };
    } else if (op === "mask" && !incomplete) {
      const src = step.invert ? 1 - first.color[3] : first.color[3];
      const prev = second.color[3];
      const alpha =
        step.b < 0 ? src : step.union ? src + (1 - src) * prev : src * prev;
      output = { color: [0, 0, 0, alpha], hit: null };
    }
    if (incomplete) output = { ...output, incomplete: true };
    if (step.out < 0) return output;
    slots[step.out] = output;
  }
  return transparent;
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
  const plan = compositionPlan(scene?.items ?? items, groups);
  if (plan)
    return samplePlan(plan, sources, x, y, locate, masks, view, scene).hit;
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
export function sampleComposite(
  items: readonly DrawItem[],
  sources: ScenePixels,
  x: number,
  y: number,
  groups: readonly LayerGroup[] = [],
  masks?: MaskPixels,
  view?: ViewTransform,
  scene: SceneGeometry | undefined = view?.scene,
  only?: ReadonlySet<string>,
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
  const plan = compositionPlan(
    scene?.items ?? items,
    groups,
    false,
    undefined,
    only,
  );
  const [r, g, b, a] = plan
    ? samplePlan(plan, sources, x, y, locate, masks, view, scene).color
    : sample(layerTree(scene?.items ?? items, groups));
  return a ? [srgb(r / a), srgb(g / a), srgb(b / a), a] : [0, 0, 0, 0];
}

// For a point query expose the combination applied to the target separately
// from the final visible pixel. The target's own texture may be transparent.
export function sampleObjectMask(
  scene: SceneGeometry,
  groups: readonly LayerGroup[],
  sources: ScenePixels,
  masks: MaskPixels,
  x: number,
  y: number,
  targetId: string,
  scope: "object" | "clip" = "object",
) {
  const node =
    scene.items.find((d) => d.id === targetId) ??
    groups.find((g) => g.id === targetId);
  if (!node)
    throw new RiloomError("NOT_FOUND", "找不到要检查遮罩的目标", {
      objectId: targetId,
    });
  if (
    scope === "clip" ? !node.clipBaseId : !enabledInputs(node.objectMask).length
  )
    return 1;
  const plan = compositionPlan(
    scene.items,
    groups,
    false,
    scope === "clip" ? { clipId: targetId } : targetId,
  )!;
  return samplePlan(
    plan,
    sources,
    x,
    y,
    locatePixel(x, y),
    masks,
    undefined,
    scene,
  ).color[3];
}

// Keep the color and picked ID together, both for a project-space inspection
// image and for viewport graphs that require binary64 intermediates.
export function surfaceSampler(
  plan: CompositePlan,
  scene: SceneGeometry,
  sources: ScenePixels,
  masks?: MaskPixels,
  view?: ViewTransform,
) {
  const rows = new Map<string, ReturnType<typeof meshRows>>();
  for (const mesh of scene.meshes.values()) {
    const asset = sources.get(mesh.assetId)?.asset;
    if (asset)
      rows.set(
        mesh.drawItemId,
        meshRows(mesh, asset.width, asset.height, view),
      );
  }
  return (x: number, y: number) =>
    samplePlan(
      plan,
      sources,
      x,
      y,
      locatePixel(x, y, view),
      masks,
      view,
      scene,
      rows,
    );
}

// Compile once per inspection image. Coordinates remain in the project
// frame, regardless of the current device, zoom or framebuffer resolution.
export function inspectionSampler(
  scene: SceneGeometry,
  groups: readonly LayerGroup[],
  sources: ScenePixels,
  masks: MaskPixels,
  previewTarget?: import("@riloom/core").CoverageTarget,
  only?: ReadonlySet<string>,
) {
  const scope = only ?? new Set(scene.items.map((d) => d.id));
  const plan = compositionPlan(
    scene.items,
    groups,
    false,
    previewTarget,
    scope,
  )!;
  const gray = plan.steps.at(-1)?.op === "mask";
  const sample = surfaceSampler(plan, scene, sources, masks);
  return (x: number, y: number): Rgba => {
    const {
      color: [r, g, b, a],
    } = sample(x, y);
    if (gray) {
      const c = srgb(a);
      return [c, c, c, 1];
    }
    return a ? [srgb(r / a), srgb(g / a), srgb(b / a), a] : [0, 0, 0, 0];
  };
}

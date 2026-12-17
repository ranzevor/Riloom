import { geometryDependencies } from "./geometry.js";
export * from "./geometry.js";
export * from "./recipe.js";
export * from "./layers.js";
import { maskDependencies } from "./layers.js";
export * from "./comparison.js";
export { objectChanges } from "./object-changes.js";
export {
  isGeometry,
  drawingFormat,
  attachmentChanges,
  type GeometryStep,
} from "./geometry-rebase.js";
import {
  RiloomError,
  maxImagePixels,
  type PaintSelection,
  type OpeningRecipe,
  type PaintPoint,
  type PaintDifference,
  type PaintFrame,
  type DrawItem,
  type ProjectModel,
  type Asset,
  type LayerGroup,
} from "@riloom/contracts";
import { canonicalJson, workingPixels } from "@riloom/core";

export interface PaintMasks {
  editable: Uint8Array;
  protected: Uint8Array;
}
export const paintColors = {
  editable: [16, 174, 153, 255],
  protected: [246, 161, 44, 255],
  outside: [214, 79, 129, 255],
} as const;

type Edge = { low: number; high: number; crossing: (cy: number) => number };

function crossingAt(low: PaintPoint, high: PaintPoint) {
  if (low.x === high.x) return () => low.x;
  const values = [low.x, low.y, high.x, high.y];
  // On the half-texel grid the products fit exactly and any crossing
  // on a center has an exactly representable half-integer quotient.
  if (values.every((v) => Number.isInteger(2 * v)))
    return (cy: number) =>
      low.x + ((high.x - low.x) * (cy - low.y)) / (high.y - low.y);

  // Use the decimal coordinates of the serialized selection. For each
  // crossing all that matters is whether x + 1/2 is integral (a center)
  // or falls strictly between two consecutive integers.
  const parts = values.map((v) => {
    const [decimal, exponent = "0"] = String(v).split("e");
    const [whole, fraction = ""] = decimal!.split(".");
    return {
      digits: BigInt(whole! + fraction),
      places: fraction.length - Number(exponent),
    };
  });
  const places = Math.max(0, ...parts.map((p) => p.places));
  const unit = 10n ** BigInt(places);
  const scaled = (i: number) => {
    const p = parts[i]!;
    return p.digits * 10n ** BigInt(places - p.places);
  };
  const x0 = scaled(0),
    y0 = scaled(1);
  const dx = scaled(2) - x0,
    dy = scaled(3) - y0;
  const denominator = 2n * unit * dy;
  const intercept = (2n * x0 + unit) * dy - 2n * y0 * dx;
  const slope = unit * dx;
  return (cy: number) => {
    const numerator = intercept + BigInt(2 * cy) * slope;
    const column = numerator / denominator;
    return Number(column) - (column * denominator === numerator ? 0.5 : 0);
  };
}
function span(mask: Uint8Array, row: number, left: number, right: number) {
  const start = Math.ceil(left - 0.5),
    end = Math.floor(right - 0.5);
  if (start <= end) mask.fill(1, row + start, row + end + 1);
}

// Half-open edges contribute crossings once. Inclusive spans, horizontal
// edges and upper vertices also admit centers exactly on a contour.
function rasterizePaths(
  width: number,
  height: number,
  paths: PaintPoint[][],
  extra = 0,
) {
  const mask = new Uint8Array(width * height);
  const edges: Edge[] = [];
  let vertices = 0,
    visits = 0;
  for (const path of paths) {
    vertices += path.length;
    if (vertices > 4096 + extra)
      throw new RiloomError("RESOURCE_LIMIT", "每组选区最多使用 4096 个顶点");
    if (
      path.length < 3 ||
      path.some(
        ({ x, y }) =>
          !Number.isFinite(x) ||
          !Number.isFinite(y) ||
          x < 0 ||
          y < 0 ||
          x > width ||
          y > height,
      )
    )
      throw new RiloomError("INVALID_INPUT", "选区顶点必须位于源画框内", {
        width,
        height,
      });
    let a = path.at(-1)!;
    for (const b of path) {
      const low = a.y <= b.y ? a : b,
        high = low === a ? b : a;
      if (low.y === high.y) {
        if (Number.isInteger(low.y - 0.5))
          span(
            mask,
            (low.y - 0.5) * width,
            Math.min(a.x, b.x),
            Math.max(a.x, b.x),
          );
      } else {
        if (Number.isInteger(high.y - 0.5) && Number.isInteger(high.x - 0.5))
          mask[(high.y - 0.5) * width + high.x - 0.5] = 1;
        edges.push({
          low: low.y,
          high: high.y,
          crossing: crossingAt(low, high),
        });
        visits += Math.ceil(high.y - low.y);
        if (visits > maxImagePixels)
          throw new RiloomError(
            "RESOURCE_LIMIT",
            "选区边界过于复杂，请减少跨行的边",
          );
      }
      a = b;
    }
  }
  edges.sort((a, b) => a.low - b.low);
  const active: Edge[] = [],
    crossings: number[] = [];
  let next = 0;
  for (let y = 0; y < height; y++) {
    const cy = y + 0.5;
    while (next < edges.length && edges[next]!.low <= cy)
      active.push(edges[next++]!);
    crossings.length = 0;
    let size = 0;
    for (const edge of active) {
      if (edge.high <= cy) continue;
      active[size++] = edge;
      crossings.push(edge.crossing(cy));
    }
    active.length = size;
    crossings.sort((a, b) => a - b);
    for (let i = 0; i + 1 < crossings.length; i += 2)
      span(mask, y * width, crossings[i]!, crossings[i + 1]!);
  }
  return mask;
}

export function rasterizeSelection(
  { width, height }: Pick<PaintFrame, "width" | "height">,
  selection: PaintSelection,
): PaintMasks {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width * height > maxImagePixels
  )
    throw new RiloomError("INVALID_INPUT", "补画尺寸须在 800 万像素以内");
  return {
    editable: rasterizePaths(width, height, selection.editable),
    protected: rasterizePaths(width, height, selection.protected),
  };
}

export function selectionPreview(masks: PaintMasks) {
  const preview = new Uint8Array(masks.editable.length * 4);
  let editablePixels = 0,
    protectedPixels = 0;
  for (let i = 0; i < masks.editable.length; i++) {
    if (masks.protected[i]) {
      preview.set(paintColors.protected, i * 4);
      protectedPixels++;
    } else if (masks.editable[i]) {
      preview.set(paintColors.editable, i * 4);
      editablePixels++;
    }
  }
  return { preview, editablePixels, protectedPixels };
}

export function assemblePaint(
  source: Uint8Array,
  returned: Uint8Array,
  masks: PaintMasks,
  bitDepth: 8 | 16,
) {
  const stride = bitDepth === 16 ? 8 : 4,
    count = masks.editable.length;
  if (
    masks.protected.length !== count ||
    source.length !== count * stride ||
    returned.length !== source.length
  )
    throw new RiloomError("INVALID_INPUT", "返回像素或选区与工作画框不符");
  // Copy all straight channels, including invisible RGB and the low byte
  // of each 16-bit sample. A Buffer slice could alias the original.
  const pixels = new Uint8Array(source),
    difference = new Uint8Array(count * 4);
  const stats: PaintDifference = {
    changedPixels: 0,
    protectedChanges: 0,
    outsideChanges: 0,
  };
  for (let i = 0, at = 0; i < count; i++, at += stride) {
    if (masks.editable[i]! > 1 || masks.protected[i]! > 1)
      throw new RiloomError("DATA_CORRUPT", "补画选区必须是二值掩码");
    let changed = false;
    for (let j = at; j < at + stride; j++)
      if (source[j] !== returned[j]) {
        changed = true;
        break;
      }
    if (!changed) continue;
    if (masks.protected[i]) {
      stats.protectedChanges++;
      difference.set(paintColors.protected, i * 4);
    } else if (masks.editable[i]) {
      stats.changedPixels++;
      difference.set(paintColors.editable, i * 4);
      for (let j = at; j < at + stride; j++) pixels[j] = returned[j]!;
    } else {
      stats.outsideChanges++;
      difference.set(paintColors.outside, i * 4);
    }
  }
  return { pixels, difference, stats };
}

export interface PaintSource {
  drawing: DrawItem;
  asset: Asset;
  frame: PaintFrame;
  ancestors: LayerGroup[];
  geometry?: NonNullable<ReturnType<typeof geometryDependencies>>;
  objectMasks?: NonNullable<ReturnType<typeof maskDependencies>>;
}
export function paintSource(
  model: ProjectModel,
  drawItemId: string,
): PaintSource {
  const drawing = model.drawItems?.find((item) => item.id === drawItemId);
  const asset = model.assets?.find((item) => item.id === drawing?.assetId);
  if (!drawing || !asset)
    throw new RiloomError("NOT_FOUND", "请从已应用的工程中选择绘画", {
      drawItemId,
    });
  const ancestors: LayerGroup[] = [];
  let parent = drawing.parentId;
  while (parent) {
    const group = model.groups?.find((item) => item.id === parent);
    if (!group || ancestors.includes(group))
      throw new RiloomError("DATA_CORRUPT", "所选绘画的分组关系无效");
    ancestors.push(group);
    parent = group.parentId;
  }
  const frame = {
    x: drawing.x,
    y: drawing.y,
    width: asset.width,
    height: asset.height,
  };
  const geometry = geometryDependencies(model, drawItemId);
  const objectMasks = maskDependencies(model, drawItemId);
  return {
    drawing,
    asset,
    frame,
    ancestors,
    ...(geometry ? { geometry } : {}),
    ...(objectMasks ? { objectMasks } : {}),
  };
}

export function paintDependencies(source: PaintSource) {
  const { drawing, asset, frame, ancestors } = source;
  return {
    ...(source.geometry ? { 网格和控制: source.geometry } : {}),
    源素材: [asset.id, asset.source, asset.psdLayer ?? null, asset.pixels],
    画框和原点: frame,
    工作像素和颜色配置: [
      workingPixels(asset),
      asset.bitDepth,
      asset.colorSpace,
      asset.colorSource,
      asset.working ?? null,
    ],
    绘画遮罩: drawing.mask ?? null,
    ...(source.objectMasks ? { 对象遮罩和来源: source.objectMasks } : {}),
    分组和上层遮罩: ancestors.map(
      ({ id, parentId, mask, document, compositeMode }) => [
        id,
        parentId ?? null,
        mask ?? null,
        document ?? null,
        compositeMode,
      ],
    ),
  };
}
export function paintSourceChanges(
  base: ProjectModel,
  current: ProjectModel,
  drawItemId: string,
): string[] {
  const prev = paintDependencies(paintSource(base, drawItemId));
  if (!current.drawItems?.some((item) => item.id === drawItemId))
    return ["绘画已移除"];
  const next = paintDependencies(paintSource(current, drawItemId));
  return (Object.keys({ ...prev, ...next }) as (keyof typeof prev)[]).filter(
    (key) =>
      canonicalJson(prev[key] ?? null) !== canonicalJson(next[key] ?? null),
  );
}

export * from "./remesh.js";
export * from "./opening.js";
export * from "./occlusion.js";
export { inspectOpeningSurface } from "./opening-surface.js";

// Construct just one side of the cut. Complementing it, rather than
// rasterizing the opposite polygon separately, gives each center one owner.
export function openingMasks(
  frame: Pick<PaintFrame, "width" | "height">,
  recipe: OpeningRecipe,
) {
  const { width, height } = frame;
  const { points, axis, front } = recipe.cut;
  const end = axis === "x" ? width : height;
  const limit = axis === "x" ? height : width;
  const error = (
    message: string,
    details: Record<string, number> = {},
  ): never => {
    throw new RiloomError("INVALID_INPUT", message, {
      objectId: recipe.fabricId,
      ...details,
      changes: [],
    });
  };
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width * height > maxImagePixels
  )
    error("衣料尺寸须在 800 万像素以内");
  if (points.length < 2) error("请在衣料画框上标出至少两个切线点");
  const path = points.slice();
  if (path[0]![axis] > path.at(-1)![axis]) path.reverse();
  for (const [index, p] of path.entries()) {
    if (
      !Number.isFinite(p.x) ||
      !Number.isFinite(p.y) ||
      p.x < 0 ||
      p.y < 0 ||
      p.x > width ||
      p.y > height ||
      (index > 0 && p[axis] <= path[index - 1]![axis])
    )
      error("切线点须位于源画框内，并沿选定方向依次排列", { index });
  }
  const first = path[0]!,
    last = path.at(-1)!;
  if (first[axis] > 0) path.unshift({ ...first, [axis]: 0 });
  if (last[axis] < end) path.push({ ...last, [axis]: end });
  const corner = (n: number) =>
    axis === "x" ? { x: n, y: limit } : { x: limit, y: n };
  path.push(corner(end), corner(0));
  function raster(paths: PaintPoint[][], extra = 0) {
    try {
      return rasterizePaths(width, height, paths, extra);
    } catch (e) {
      if (e instanceof RiloomError)
        throw new RiloomError(e.code, e.message, {
          ...e.details,
          objectId: recipe.fabricId,
          changes: [],
        });
      throw e;
    }
  }
  const frontMask = raster([path], path.length - points.length);
  const keepFront = raster(recipe.frontProtection ?? []);
  const keepBack = raster(recipe.backProtection ?? []);
  let protectedFront = 0,
    protectedBack = 0;
  for (let i = 0; i < frontMask.length; i++) {
    if (keepFront[i] && keepBack[i])
      error("前沿和后沿保护区重叠，请调整保护范围", {
        x: i % width,
        y: Math.floor(i / width),
      });
    if (keepFront[i]) {
      frontMask[i] = 1;
      protectedFront++;
    } else if (keepBack[i]) {
      frontMask[i] = 0;
      protectedBack++;
    } else if (front === "negative") frontMask[i] = 1 - frontMask[i]!;
  }
  return { frontMask, keepFront, keepBack, protectedFront, protectedBack };
}

export function splitOpening(
  source: Uint8Array,
  frame: Pick<PaintFrame, "width" | "height">,
  bitDepth: 8 | 16,
  recipe: OpeningRecipe,
) {
  const { frontMask, protectedFront, protectedBack } = openingMasks(
    frame,
    recipe,
  );
  const stride = bitDepth === 8 ? 4 : 8;
  if (source.byteLength !== frontMask.length * stride)
    throw new RiloomError("DATA_CORRUPT", "衣料工作像素与源画框不一致", {
      objectId: recipe.fabricId,
      changes: [],
    });
  // Store straight channels in their original precision. Even transparent
  // RGB is copied on the owning side. The other side remains transparent.
  const front = new Uint8Array(source.length),
    back = new Uint8Array(source.length);
  let frontPixels = 0,
    backPixels = 0;
  for (let i = 0; i < frontMask.length; i++) {
    const offset = i * stride,
      target = frontMask[i] ? front : back;
    for (let k = 0; k < stride; k++) target[offset + k] = source[offset + k]!;
    if (source[offset + stride - 1] || (stride === 8 && source[offset + 6])) {
      if (frontMask[i]) frontPixels++;
      else backPixels++;
    }
  }
  if (!frontPixels || !backPixels)
    throw new RiloomError(
      "INVALID_INPUT",
      "切线两侧都需要可见衣料，请调整切线或保护区",
      { objectId: recipe.fabricId, frontPixels, backPixels, changes: [] },
    );
  return {
    front,
    back,
    stats: { frontPixels, backPixels, protectedFront, protectedBack },
  };
}

export { captureKey } from "./capture.js";

import {
  RiloomError,
  type Asset,
  type OpeningRecipe,
  type Vec2,
  type EvaluatedMesh,
} from "@riloom/contracts";
import { GeometryBudget, orient, geometryLimit } from "@riloom/core";
import {
  triangleSampler,
  activeMask,
  maskOrigin,
  sampleComposite,
  type SceneGeometry,
  type ScenePixels,
  type MaskPixels,
} from "@riloom/evaluation";
import type { ProjectModel } from "@riloom/contracts";

type Face = NonNullable<ReturnType<typeof triangleSampler>> & {
  index: number;
  points: Vec2[];
  uv: Vec2[];
};

function faces(m: EvaluatedMesh, { width, height }: Asset) {
  return m.triangles
    .flatMap((tri, index) => {
      const sampler = triangleSampler(m, tri, width, height);
      if (!sampler) return [];
      const points = tri.map((i) => m.vertices[i]!);
      const uv = tri.map((i) => m.uv[i]!);
      if (orient(points[0]!, points[1]!, points[2]!) < 0) {
        points.reverse();
        uv.reverse();
      }
      return [{ ...sampler, index, points, uv }];
    })
    .sort((a, b) => a.left - b.left);
}

// Reject touching triangles early. The renderer assigns a shared edge to
// one face, and a global mirror is a perfectly valid surface.
function separated(a: Face, b: Face) {
  return a.points.some((p, i) =>
    b.points.every((q) => orient(p, a.points[(i + 1) % 3]!, q) <= 0),
  );
}

type Grid = { field: (p: Vec2) => number; first: number; last: number };
function edgeField(a: Vec2, b: Vec2) {
  return (p: Vec2) =>
    (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
}

// Split a convex cell at an affine boundary. The two halves share the
// line itself, whose ownership is decided by the renderer's exact sampler.
function divide(
  poly: Vec2[],
  field: Grid["field"],
  cut: number,
  id: string,
): [Vec2[], Vec2[]] {
  const lower: Vec2[] = [],
    upper: Vec2[] = [];
  let p = poly.at(-1)!,
    s = field(p) - cut;
  for (const q of poly) {
    const t = field(q) - cut;
    if (!Number.isFinite(t)) geometryLimit(id, "折叠纹素投影无法完整求值");
    if ((s < 0 && t > 0) || (s > 0 && t < 0)) {
      const k = s / (s - t);
      const intersection: Vec2 = [
        p[0] + (q[0] - p[0]) * k,
        p[1] + (q[1] - p[1]) * k,
      ];
      lower.push(intersection);
      upper.push(intersection);
    }
    if (t <= 0) lower.push(q);
    if (t >= 0) upper.push(q);
    p = q;
    s = t;
  }
  return [lower, upper];
}

function texelGrid(face: Face, material: Asset, objectId: string): Grid[] {
  const [a, b, c] = face.points as [Vec2, Vec2, Vec2];
  const [u, v, w] = face.uv as [Vec2, Vec2, Vec2];
  const area = edgeField(a, b)(c);
  if (!(area > 0 && Number.isFinite(area)))
    geometryLimit(objectId, "无法确定折叠纹素的投影范围");
  const ca = edgeField(c, a),
    ab = edgeField(a, b);
  return ([0, 1] as const).map((axis) => {
    const size = axis === 0 ? material.width : material.height;
    return {
      first: 1,
      last: size - 1,
      field: (p: Vec2) =>
        size *
        (u[axis] +
          (ca(p) / area) * (v[axis] - u[axis]) +
          (ab(p) / area) * (w[axis] - u[axis])),
    };
  });
}

function worldMasks(model: ProjectModel, frontId: string, backId: string) {
  const grids: Grid[] = [];
  const nodes = [
    ...(model.groups ?? []),
    ...(model.drawItems ?? []).filter(
      (d) => d.id === frontId || d.id === backId,
    ),
  ];
  for (const node of nodes) {
    const mask = activeMask(node);
    if (!mask?.coverage || ("assetId" in node && mask.linked)) continue;
    const [left, top] = maskOrigin(node, mask);
    grids.push(
      { first: 0, last: mask.width, field: ([x]) => x - left },
      { first: 0, last: mask.height, field: ([, y]) => y - top },
    );
  }
  return grids;
}

function overlapProbes(
  a: Face,
  b: Face,
  all: Face[],
  material: Asset,
  maskGrids: Grid[],
  visit: (x: number, y: number) => void,
  budget: GeometryBudget,
  objectId: string,
) {
  const left = Math.max(a.left, b.left),
    right = Math.min(a.right, b.right);
  const top = Math.max(a.top, b.top),
    bottom = Math.min(a.bottom, b.bottom);
  if (left >= right || top >= bottom || separated(a, b) || separated(b, a))
    return;
  let overlap = a.points;
  for (const [i, p] of b.points.entries()) {
    overlap = divide(
      overlap,
      edgeField(p, b.points[(i + 1) % 3]!),
      0,
      objectId,
    )[1];
    if (overlap.length < 3) geometryLimit(objectId, "无法完整定位重叠面片");
  }

  // At any zoom a visible fragment can be smaller than a project pixel.
  // Subdivide by both faces' projected texel boundaries and by masks.
  // Other faces can hide a color change on only part of the intersection.
  const grids = [
    ...texelGrid(a, material, objectId),
    ...texelGrid(b, material, objectId),
    ...maskGrids,
  ];
  budget.spend(all.length, objectId, "opening-coverage");
  for (const face of all) {
    if (
      face === a ||
      face === b ||
      face.left >= right ||
      face.right <= left ||
      face.bottom <= top ||
      face.top >= bottom
    )
      continue;
    if (
      separated(face, a) ||
      separated(a, face) ||
      separated(face, b) ||
      separated(b, face)
    )
      continue;
    for (const [i, p] of face.points.entries())
      grids.push({
        field: edgeField(p, face.points[(i + 1) % 3]!),
        first: 0,
        last: 0,
      });
    grids.push(...texelGrid(face, material, objectId));
  }
  // Walk depth first, splitting the integer lines in half. Never allocate
  // an image at the magnified resolution or a list of all UV cells.
  type Cell = { poly: Vec2[]; axis: number; from?: number; to?: number };
  const stack: Cell[] = [{ poly: overlap, axis: 0 }];
  while (stack.length) {
    const { poly, axis, from, to } = stack.pop()!;
    if (poly.length < 3) continue;
    budget.spend(poly.length, objectId, "opening-fold");
    const grid = grids[axis];
    if (!grid) {
      const center: Vec2 = [0, 0];
      for (const point of poly) {
        center[0] += point[0] / poly.length;
        center[1] += point[1] / poly.length;
      }
      visit(...center);
      for (const [i, p] of poly.entries()) {
        const q = poly[(i + 1) % poly.length]!;
        visit(...p);
        visit(p[0] / 2 + q[0] / 2, p[1] / 2 + q[1] / 2);
      }
      continue;
    }
    let lo = Infinity,
      hi = -Infinity;
    for (const p of poly) {
      const v = grid.field(p);
      if (!Number.isFinite(v)) geometryLimit(objectId, "折叠纹素边界不可表示");
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    const start = Math.max(from ?? grid.first, Math.floor(lo) + 1),
      end = Math.min(to ?? grid.last, Math.ceil(hi) - 1);
    if (start > end) {
      stack.push({ poly, axis: axis + 1 });
      continue;
    }
    const cut = Math.floor((start + end) / 2);
    const [low, high] = divide(poly, grid.field, cut, objectId);
    stack.push(
      { poly: high, axis, from: cut + 1, to: end },
      { poly: low, axis, from: start, to: cut - 1 },
    );
  }
}

// In a fold, partitioning the source can reorder contributions at the
// same point. Only a front texel followed by a back texel can invert.
// Compare the actual straight colors after the shared mask/opacity math.
export function inspectOpeningSurface(
  model: ProjectModel,
  recipe: OpeningRecipe,
  backId: string,
  material: Asset,
  source: Uint8Array,
  split: { front: Uint8Array; back: Uint8Array },
  masks: MaskPixels,
) {
  const { fabricId } = recipe;
  const front = model.drawItems!.find((d) => d.id === fabricId)!;
  const back = model.drawItems!.find((d) => d.id === backId)!;
  const original: ScenePixels = new Map([
    [front.assetId, { asset: material, data: source }],
  ]);
  const parts: ScenePixels = new Map([
    [front.assetId, { asset: material, data: split.front }],
    [back.assetId, { asset: material, data: split.back }],
  ]);
  const budget = new GeometryBudget(64_000_000);
  const stride = material.bitDepth === 16 ? 8 : 4;
  const nonempty = (pixels: Uint8Array, i: number) =>
    i >= 0 &&
    !!(
      pixels[(i + 1) * stride - 1] ||
      (stride === 8 && pixels[(i + 1) * stride - 2])
    );
  return (scene: SceneGeometry) => {
    const mesh = scene.meshes.get(fabricId);
    if (!mesh || mesh.triangles.length < 2) return;
    const items = scene.items.filter(
      (d) => d.id === fabricId || d.id === backId,
    );
    const near = items.find((d) => d.id === fabricId)!;
    if (!near.visible || near.opacity === 0) return;
    const together = { ...scene, items };
    const whole = { ...scene, items: [near] };
    const active: Face[] = [];
    const all = faces(mesh, material);
    const masksHere = worldMasks(model, fabricId, backId);
    for (const face of all) {
      let keep = 0;
      budget.spend(active.length, fabricId, "opening-overlap");
      for (const other of active) {
        if (other.right <= face.left) continue;
        active[keep++] = other;
        const [earlier, later] =
          other.index < face.index ? [other, face] : [face, other];
        overlapProbes(
          earlier,
          later,
          all,
          material,
          masksHere,
          (x, y) => {
            const frontHit = earlier.sample(x, y);
            if (!nonempty(split.front, frontHit)) return;
            const hit = later.sample(x, y);
            if (!nonempty(split.back, hit)) return;
            budget.spend(mesh.triangles.length * 3, fabricId, "opening-color");
            const before = sampleComposite(
              whole.items,
              original,
              x,
              y,
              model.groups,
              masks,
              undefined,
              whole,
            );
            const after = sampleComposite(
              items,
              parts,
              x,
              y,
              model.groups,
              masks,
              undefined,
              together,
            );
            if (
              before.some(
                (v, i) => Math.abs(v - after[i]!) > 16 * Number.EPSILON,
              )
            )
              throw new RiloomError(
                "INVALID_INPUT",
                "折叠网格分层后可见颜色改变，请调整切线、保护区或面片",
                {
                  objectId: fabricId,
                  backId,
                  x,
                  y,
                  texelX: hit % material.width,
                  texelY: Math.floor(hit / material.width),
                  faces: [earlier.index, later.index],
                  frontTexel: frontHit,
                  backTexel: hit,
                  before,
                  after,
                  changes: [],
                  complete: false,
                },
              );
          },
          budget,
          fabricId,
        );
      }
      active.length = keep;
      active.push(face);
    }
  };
}

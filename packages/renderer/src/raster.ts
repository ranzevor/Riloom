import type { EvaluatedMesh } from "@riloom/contracts";
import { geometryLimit } from "@riloom/core";
import { triangleSampler, type ViewTransform } from "@riloom/evaluation";

// Rasterize only the visible rectangle. The GPU receives lossless integer
// source addresses, not rounded copies of the model's coordinates. Extra
// pages preserve triangle order at folded or overlapping surfaces.
export function rasterize(
  mesh: EvaluatedMesh,
  width: number,
  height: number,
  view: ViewTransform,
) {
  const { x, y, scale } = view;
  let left = view.width,
    right = 0,
    top = view.height,
    bottom = 0;
  for (const [px, py] of mesh.vertices) {
    left = Math.min(left, Math.floor(x + scale * px));
    right = Math.max(right, Math.ceil(x + scale * px));
    top = Math.min(top, Math.floor(y + scale * py));
    bottom = Math.max(bottom, Math.ceil(y + scale * py));
  }
  left = Math.max(0, left);
  top = Math.max(0, top);
  right = Math.min(view.width, right);
  bottom = Math.min(view.height, bottom);
  const w = right - left,
    h = bottom - top;
  if (w <= 0 || h <= 0) return;
  const pages: Uint32Array[] = [];
  let work = 0;
  const size = w * h;
  for (const tri of mesh.triangles) {
    const f = triangleSampler(mesh, tri, width, height);
    if (!f) continue;
    const x0 = Math.max(left, Math.floor(x + scale * f.left)),
      x1 = Math.min(right, Math.ceil(x + scale * f.right));
    const y0 = Math.max(top, Math.floor(y + scale * f.top)),
      y1 = Math.min(bottom, Math.ceil(y + scale * f.bottom));
    if (x0 >= x1 || y0 >= y1) continue;
    work += (x1 - x0) * (y1 - y0);
    if (work > 64_000_000)
      geometryLimit(mesh.id, "网格覆盖超出预算，请缩小视口或简化重叠面片");
    for (let row = y0; row < y1; row++) {
      const py = (row + 0.5 - y) / scale;
      for (let col = x0; col < x1; col++) {
        const at = f.sample((col + 0.5 - x) / scale, py);
        if (at < 0) continue;
        const index = (row - top) * w + col - left;
        let n = 0;
        while (n < pages.length && pages[n]![index] !== 0) n++;
        if (n === pages.length) {
          if ((n + 1) * size > 24_000_000 || n >= 128)
            geometryLimit(mesh.id, "变形后面片重叠超出视口预算");
          pages.push(new Uint32Array(size));
        }
        pages[n]![index] = at + 1;
      }
    }
  }
  return { left, top, width: w, height: h, pages };
}

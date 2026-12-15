import { expect, it } from "vitest";
import {
  deformation,
  type Asset,
  type DrawItem,
  type EvaluatedMesh,
  type ProjectModel,
  type PixelMask,
  type Vec2,
} from "../packages/contracts/dist/index.js";
import { validateModel } from "../packages/core/dist/index.js";
import { evaluateScene } from "../packages/evaluation/dist/index.js";
import { gridMesh } from "../packages/authoring/dist/index.js";
import {
  meshTexels,
  hitTest,
  sampleComposite,
} from "../packages/renderer/dist/index.js";
import { rasterize } from "../packages/renderer/dist/raster.js";
import { TriangleStream } from "../packages/renderer/dist/triangles.js";

const ref = {
  hash: { algorithm: "sha256" as const, digest: "d".repeat(64) },
  bytes: 16,
};
const asset: Asset = {
  id: "patch",
  name: "纹理",
  width: 2,
  height: 2,
  bitDepth: 8,
  source: ref,
  pixels: ref,
  colorSpace: "srgb",
  colorSource: "assumed-srgb",
};
const data = new Uint8Array([
  255, 0, 0, 255, 0, 255, 0, 0, 0, 0, 255, 1, 255, 255, 0, 128,
]);
const sources = new Map([[asset.id, { asset, data }]]);
const drawing: DrawItem = {
  id: "fin",
  name: "翼膜",
  assetId: asset.id,
  x: 0,
  y: 0,
  visible: true,
  opacity: 1,
  drawOrder: 0,
  orderToken: "a",
};
function rig() {
  const model: ProjectModel = {
    formatVersion: "1.6.0",
    projectId: "color",
    name: "鳍",
    canvas: { width: 2, height: 2 },
    assets: [asset],
    drawItems: [structuredClone(drawing)],
    parameters: [
      {
        id: "wave",
        name: "摆动",
        min: 0,
        max: 1,
        default: 0,
        value: 0,
        unit: "",
      },
    ],
    groups: [],
    controllers: [],
    meshes: [],
  };
  const mesh = gridMesh(model, drawing.id, "membrane");
  model.meshes!.push(mesh);
  return { model, mesh };
}

it("assigns the shared diagonal exactly once, keeps UV mirrors and treats collapsed world faces as empty", () => {
  const { model } = rig();
  const m = evaluateScene(model).meshes.get("fin")!;
  const sample = (p: EvaluatedMesh, x: number, y: number) =>
    meshTexels(p, 2, 2, x, y);
  for (const triangles of [
    m.triangles,
    m.triangles.map(([x, y, z]) => [z, y, x] as [number, number, number]),
  ]) {
    const f = { ...m, triangles };
    expect(sample(f, 0, 0)).toEqual([0]);
    expect(sample(f, 0.5, 0.5)).toEqual([0]);
    expect(sample(f, 1, 1)).toEqual([3]);
    expect(sample(f, 1 - Number.EPSILON, 1)).toEqual([2]);
    expect(sample(f, 2, 1)).toEqual([]);
    expect(sample(f, 1, 2)).toEqual([]);
    expect(
      sample({ ...f, uv: f.uv.map(([u, v]) => [1 - u, v]) }, 0.5, 0.5),
    ).toEqual([1]);
  }
  expect(
    sample({ ...m, vertices: m.vertices.map(([x]) => [x, x]) }, 0.5, 0.5),
  ).toEqual([]);
  const doubled = { ...m, triangles: [...m.triangles, ...m.triangles] };
  const pages = rasterize(doubled, 2, 2, {
    width: 2,
    height: 2,
    x: 0,
    y: 0,
    scale: 1,
  })!.pages;
  expect(pages.map((p) => [...p])).toEqual([
    [1, 2, 3, 4],
    [1, 2, 3, 4],
  ]);
});

it("keeps distinct interior texels when the same Float32 vertices would hide the difference", () => {
  const { model } = rig();
  const mesh = evaluateScene(model).meshes.get("fin")!;
  const view = { width: 2, height: 2, x: 0, y: 0, scale: 1 };
  const stream = new TriangleStream();
  for (const delta of [0, 2 ** -30]) {
    const changed: EvaluatedMesh = {
      ...mesh,
      uv: mesh.uv.map(([u, v]) => [u ? 0.625 - delta : 0.125, v]),
    };
    expect(meshTexels(changed, 2, 2, 1.5, 0.5)).toEqual([delta ? 0 : 1]);
    expect(stream.prepare(changed, view, asset)).toBe(!delta);
  }
});
it("samples the same mirrored texture address at every rendered center for fractional transforms and opposing windings", () => {
  const { model } = rig(),
    m = evaluateScene(model).meshes.get("fin")!;
  let pixels = 0;
  for (const [x, y] of [
    [0, 0],
    [0.125, -0.375],
    [-0.2, 0.35],
  ] as Vec2[])
    for (const scale of [0.75, 2, 5.5, 8.625])
      for (const sign of [-1, 1]) {
        const view = { width: 23, height: 21, x, y, scale };
        const left = 0.25,
          top = 0.5;
        const rotated: EvaluatedMesh = {
          ...m,
          vertices: m.vertices.map(([a, b]) => [
            left + 1 + sign * (b - 1),
            top + 2 - a,
          ]),
          uv: m.uv.map(([u, v]) => [1 - u, v]),
        };
        const map = rasterize(rotated, 2, 2, view)!;
        for (let row = 0; row < view.height; row++)
          for (let col = 0; col < view.width; col++) {
            const u = (row + 0.5 - y) / scale - top,
              v = 1 + sign * ((col + 0.5 - x) / scale - left - 1);
            const inside =
              (col + 0.5 - x) / scale >= left &&
              (col + 0.5 - x) / scale < left + 2 &&
              u >= 0 &&
              u < 2;
            const expected = inside
              ? 1 + Math.floor(u) + 2 * Math.min(1, Math.floor(v))
              : 0;
            const i = col - map.left,
              j = row - map.top;
            const word =
              i >= 0 && j >= 0 && i < map.width && j < map.height
                ? (map.pages[0]?.[j * map.width + i] ?? 0)
                : 0;
            expect(word).toBe(expected);
            expect(
              (meshTexels(rotated, 2, 2, col + 0.25, row + 0.78, view)[0] ??
                -1) + 1,
            ).toBe(expected);
            pixels++;
          }
      }
  expect(pixels).toBe(11592);
});

it("follows source texels with linked masks, keeps world masks fixed and resolves opacity and fractional order per pose", () => {
  const { model, mesh } = rig();
  const layer = model.drawItems![0]!;
  const mask: PixelMask = {
    source: ref,
    coverage: { ...ref, bytes: 4 },
    psdLayer: 1,
    left: 0,
    top: 0,
    width: 2,
    height: 2,
    defaultColor: 0,
    linked: true,
    disabled: false,
    density: 1,
  };
  const masks = new Map([[ref.hash.digest, new Uint8Array([255, 0, 255, 0])]]);
  layer.mask = mask;
  mesh.uv = mesh.uv.map(([u, v]) => [1 - u, v]);
  mesh.keyforms = [
    {
      id: "transparency",
      algorithm: deformation,
      mode: "grid-linear",
      target: "opacity",
      axes: ["wave"],
      coordinates: [[0, 1]],
      outside: "reject",
      values: [[1], [0]],
    },
    {
      id: "order",
      algorithm: deformation,
      mode: "grid-linear",
      target: "drawOrder",
      axes: ["wave"],
      coordinates: [[0, 1]],
      outside: "reject",
      values: [[1], [-1]],
    },
  ];
  validateModel(model);
  const sample = (x: number, y: number, wave: number) => {
    const scene = evaluateScene(model, { wave });
    return {
      hit: hitTest(scene.items, sources, x, y, [], masks, undefined, scene),
      rgba: sampleComposite(
        scene.items,
        sources,
        x,
        y,
        [],
        masks,
        undefined,
        scene,
      ),
    };
  };
  expect(sample(0.5, 0.5, 0).hit).toBeNull();
  expect(sample(1.5, 0.5, 0).hit).toBe("fin");
  expect(sample(1.5, 1.5, 0.25).rgba[3]).toBeCloseTo(0.75 / 255, 12);
  expect(sample(1.5, 0.5, 1).hit).toBeNull();
  mask.linked = false;
  expect(sample(1.5, 0.5, 0).hit).toBeNull();
  mask.disabled = true;
  model.drawItems!.push({
    ...drawing,
    id: "other",
    name: "翼缘",
    orderToken: "b",
  });
  expect(sample(1.5, 1.5, 0.25).hit).toBe("fin");
  expect(sample(1.5, 1.5, 0.5).hit).toBe("other");
  expect(sample(1.5, 1.5, 0.75).hit).toBe("other");
});

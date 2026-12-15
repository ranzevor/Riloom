import { it, expect } from "vitest";
import {
  deformation,
  geometryMath,
  type ProjectModel,
  type Mesh,
  type VertexSource,
  type RemeshInput,
  type Warp,
  type Vec2,
} from "../packages/contracts/dist/index.js";
import { identity, validateModel } from "../packages/core/dist/index.js";
import { evaluatePose } from "../packages/evaluation/dist/index.js";
import {
  remesh,
  contourMesh,
  prepareGeometry,
} from "../packages/authoring/dist/index.js";

const ref = {
  hash: { algorithm: "sha256" as const, digest: "e".repeat(64) },
  bytes: 32,
};
const shared = {
  algorithm: deformation as typeof deformation,
  kernel: geometryMath as typeof geometryMath,
  binding: identity(),
  keyforms: [],
};
const shape: Mesh = {
  ...shared,
  id: "mesh",
  drawItemId: "layer",
  vertices: [
    [0, 0],
    [4, 0],
    [0, 2],
  ],
  uv: [
    [0.1, 0.2],
    [0.9, 0.2],
    [0.1, 0.8],
  ],
  triangles: [[0, 1, 2]],
  keyforms: [
    {
      id: "flex",
      algorithm: deformation,
      mode: "grid-linear",
      axes: ["bend"],
      target: "vertices",
      outside: "reject",
      coordinates: [[0, 1]],
      values: [
        [0, 0, 0, 0, 0, 0],
        [0, 0, 0, 2, 4, 0],
      ],
    },
  ],
};
function project(m: Mesh = shape, controllers: Warp[] = []): ProjectModel {
  const model: ProjectModel = {
    projectId: "rig",
    formatVersion: "1.6.0",
    name: "翼",
    canvas: { width: 4, height: 2 },
    assets: [
      {
        id: "image",
        name: "花纹",
        width: 4,
        height: 2,
        bitDepth: 8,
        source: ref,
        pixels: ref,
        colorSpace: "srgb",
        colorSource: "assumed-srgb",
      },
    ],
    drawItems: [
      {
        id: "layer",
        name: "翼侧",
        assetId: "image",
        x: 0,
        y: 0,
        opacity: 1,
        visible: true,
        drawOrder: 0,
        orderToken: "z",
      },
    ],
    parameters: [
      {
        id: "bend",
        name: "弯曲",
        min: 0,
        max: 1,
        value: 0.5,
        default: 0,
        unit: "",
      },
    ],
    groups: [],
    controllers,
    meshes: [m],
  };
  validateModel(model);
  return model;
}
const original = (n = 3): VertexSource[] =>
  Array.from({ length: n }, (_, vertex) => ({ vertex }));
const split: RemeshInput = {
  sources: [...original(), { triangle: 0, weights: [0.5, 0.25, 0.25] }],
  triangles: [
    [0, 1, 3],
    [1, 2, 3],
    [2, 0, 3],
  ],
};
it("transfers rest, both UV orientations and all local displacement coordinates", () => {
  for (const mirrored of [false, true]) {
    const model = project({
      ...shape,
      uv: shape.uv.map(([u, v]) => [mirrored ? 1 - u : u, v]),
    });
    const next = remesh(model, shape.id, split);
    expect(next.vertices[3]).toEqual([1, 0.5]);
    expect(next.uv[3]![0]).toBeCloseTo(mirrored ? 0.7 : 0.3, 12);
    expect(next.uv[3]![1]).toBeCloseTo(0.35, 12);
    expect(next.keyforms[0]).toMatchObject({
      values: [
        [0, 0, 0, 0, 0, 0, 0, 0],
        [0, 0, 0, 2, 4, 0, 1, 0.5],
      ],
    });
    expect(
      evaluatePose({ ...model, meshes: [next] }).meshes[0]!.vertices[3],
    ).toEqual([1.5, 0.75]);
    expect(next.remesh?.preservationMode).toBe("exact");
    expect(model.meshes![0]!.vertices).toHaveLength(3);
  }
});
it("rejects a subdivision whose stored vertex no longer represents its source", () => {
  const scale = 2 ** 59;
  const mesh: Mesh = {
    ...shape,
    keyforms: [],
    vertices: [
      [1, 0],
      [1 + Number.EPSILON, 0],
      [1, 100],
    ],
    binding: [scale, 0, 0, 1, -scale, 0],
    uv: [
      [0, 0],
      [1, 0],
      [0, 1],
    ],
  };
  const model = project(mesh);
  const action = { op: "remesh" as const, meshId: mesh.id, ...split };
  expect(() => prepareGeometry(model, [action])).toThrow(/存储精度/);
  expect(() =>
    remesh(model, mesh.id, {
      ...split,
      preservationMode: "sampled",
      sampling: { poses: [{}] },
    }),
  ).toThrowError(
    expect.objectContaining({
      details: expect.objectContaining({ position: 32 }),
    }),
  );
  const ordinary = project({
    ...mesh,
    binding: identity(),
    vertices: evaluatePose(model).meshes[0]!.vertices,
  });
  expect(
    prepareGeometry(ordinary, [action]).preview.meshes[0]!.vertices[3],
  ).toEqual([32, 25]);
  // The preview pose is harmless, but the other pivot key loses the
  // inserted x coordinate when subtracting the rotation center.
  ordinary.parameters[0]!.value = 0;
  ordinary.meshes![0]!.parent = "center";
  ordinary.controllers!.push({
    ...shared,
    id: "center",
    name: "中心",
    mode: "rotate",
    angle: 0,
    pivot: [0, 0],
    translation: [0, 0],
    keyforms: [
      {
        id: "travel",
        algorithm: deformation,
        target: "pivot",
        mode: "grid-linear",
        axes: ["bend"],
        coordinates: [[0, 1]],
        values: [
          [0, 0],
          [scale, 0],
        ],
        outside: "reject",
      },
    ],
  });
  expect(() => prepareGeometry(ordinary, [action])).toThrow(/支持域/);
  // Last square of a 24×24 grid. Its fractional origin does not invalidate
  // the interior subdivision.
  const low = (22 / 23) * 100;
  const regular = project({
    ...mesh,
    binding: identity(),
    vertices: [
      [low, low],
      [100, low],
      [100, 100],
    ],
  });
  expect(remesh(regular, mesh.id, split).remesh?.preservationMode).toBe(
    "exact",
  );
});
it("rejects exact preservation across a warp diagonal, requires explicit tolerances and records every pose", () => {
  const cage: Warp = {
    ...shared,
    id: "warp",
    name: "变形",
    mode: "warp",
    origin: [0, 0],
    size: [2, 2],
    columns: 2,
    rows: 2,
    nodes: [
      [0, 0],
      [0, 0],
      [0, 0],
      [1, 1],
    ],
  };
  const m: Mesh = {
    ...shape,
    vertices: [
      [0, 0],
      [2, 0],
      [0, 2],
    ],
    parent: cage.id,
    keyforms: [],
  };
  const model = project(m, [cage]);
  expect(() => remesh(model, m.id, split)).toThrow(/精确/);
  expect(() =>
    remesh(model, m.id, {
      ...split,
      preservationMode: "sampled",
      sampling: { poses: [{}] },
    }),
  ).toThrow(/容差/);
  const accepted = remesh(model, m.id, {
    ...split,
    preservationMode: "sampled",
    sampling: {
      poses: [{ bend: 0 }, { bend: 1 }],
      steps: 2,
      positionTolerance: 0.4,
    },
  });
  expect(accepted.remesh!.errors.map((x) => x.pose.bend)).toEqual([0, 0.5, 1]);
  for (const error of accepted.remesh!.errors) {
    expect(error.position).toBeCloseTo(Math.SQRT1_2 / 2, 12);
    expect(error.positionAt).toEqual([0.5, 0.5]);
    expect(error.positionFaces).toEqual([0, 0]);
    expect(error.uvFaces[0]).toBe(0);
    expect(error.uv).toBeLessThan(1e-12);
  }
  expect(
    evaluatePose({ ...model, meshes: [accepted] }).meshes[0]!.vertices[3],
  ).toEqual([0.75, 0.75]);
  expect(
    remesh(
      project(m, [{ ...cage, nodes: cage.nodes.map(() => [0, 0]) }]),
      m.id,
      split,
    ).remesh?.preservationMode,
  ).toBe("exact");
  const sameCell = project(
    {
      ...m,
      vertices: [
        [0, 0],
        [2, 0],
        [2, 2],
      ],
    },
    [cage],
  );
  expect(remesh(sameCell, m.id, split).remesh?.preservationMode).toBe("exact");
});
it("tests error on overlay vertices, not just the four remaining corners", () => {
  const four: Mesh = {
    ...shape,
    vertices: [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
      [1, 1],
    ],
    uv: [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
      [0.5, 0.5],
    ],
    triangles: [
      [0, 1, 4],
      [1, 2, 4],
      [2, 3, 4],
      [3, 0, 4],
    ],
    keyforms: [
      {
        id: "center",
        algorithm: deformation,
        axes: [],
        mode: "grid-linear",
        outside: "reject",
        target: "vertices",
        coordinates: [],
        values: [[0, 0, 0, 0, 0, 0, 0, 0, 0, 1]],
      },
    ],
  };
  const input: RemeshInput = {
    sources: original(4),
    triangles: [
      [0, 1, 2],
      [0, 2, 3],
    ],
  };
  const model = project(four);
  const pinned = project({ ...four, keyforms: [], pinned: [4] });
  const detached = { ...input, sources: original(5) };
  expect(() =>
    remesh(pinned, four.id, {
      ...detached,
      preservationMode: "sampled",
      sampling: { poses: [{}] },
    }),
  ).toThrow(/固定顶点/);
  expect(() =>
    prepareGeometry(pinned, [
      {
        op: "replaceMesh",
        mesh: { ...pinned.meshes![0]!, triangles: detached.triangles },
      },
    ]),
  ).toThrow(/固定/);
  const kept = remesh(pinned, four.id, detached);
  expect(kept.pinned).toEqual([4]);
  expect(kept.triangles.every((t) => t.includes(4))).toBe(true);
  const exact = remesh(model, four.id, input);
  expect(exact.vertices).toHaveLength(5);
  expect(exact.triangles).toHaveLength(4);
  expect(
    evaluatePose({ ...model, meshes: [exact] }).meshes[0]!.vertices[4],
  ).toEqual([1, 2]);
  expect(() =>
    remesh(model, four.id, {
      ...input,
      preservationMode: "sampled",
      sampling: { poses: [{}] },
    }),
  ).toThrowError(
    expect.objectContaining({
      details: expect.objectContaining({
        position: 1,
        positionAt: [1, 1],
        changes: [],
      }),
    }),
  );
});
it("rejects holes, overlapping coverage, invalid indices, empty ranges and incomplete UVs", () => {
  const model = project();
  for (const triangles of [
    split.triangles.slice(1),
    [...split.triangles, split.triangles[0]!],
    [[0, 1, 9]],
  ] as RemeshInput["triangles"][]) {
    expect(() => remesh(model, shape.id, { ...split, triangles })).toThrow();
  }
  expect(() =>
    remesh(model, shape.id, { ...split, preservationMode: "sampled" }),
  ).toThrow();
  expect(() => project({ ...shape, uv: shape.uv.slice(1) })).toThrow();
  expect(() => project({ ...shape, triangles: [[0, 1, 3]] })).toThrow();
  expect(() =>
    remesh(model, shape.id, {
      ...split,
      sources: [...original(), { triangle: 0, weights: [1, 1, 1] }],
    }),
  ).toThrow();
});
it("keeps seams distinct and requires explicit source attachment for coincident faces", () => {
  const vertices: Vec2[] = [
    [0, 0],
    [1, 0],
    [0, 1],
    [0, 0],
    [1, 0],
    [0, 1],
  ];
  const uv: Vec2[] = [
    [0, 0],
    [0.5, 0],
    [0, 1],
    [1, 0],
    [0.5, 0],
    [1, 1],
  ];
  const model = project({
    ...shape,
    keyforms: [],
    vertices,
    uv,
    triangles: [
      [0, 1, 2],
      [3, 4, 5],
    ],
  });
  expect(
    remesh(model, shape.id, {
      sources: original(6),
      triangles: [
        [0, 1, 2],
        [3, 4, 5],
      ],
    }).uv,
  ).toEqual(uv);
  expect(() =>
    remesh(model, shape.id, {
      sources: original(6),
      triangles: [
        [3, 1, 2],
        [0, 4, 5],
      ],
    }),
  ).toThrow(/接缝/);
});

it("preserves a cut through a connected UV island even when sampled tolerances would hide the seam", () => {
  const model = project({
    ...shape,
    vertices: [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
      [0.5, 0.5],
      [0, 0],
    ],
    uv: [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
      [0.5, 0.5],
      [1, 1],
    ],
    triangles: [
      [0, 1, 4],
      [1, 2, 4],
      [2, 3, 4],
      [3, 5, 4],
    ],
    keyforms: [],
  });
  const joined: RemeshInput = {
    sources: original(4),
    triangles: [
      [0, 1, 2],
      [0, 2, 3],
    ],
  };
  expect(() => remesh(model, shape.id, joined)).toThrow(/接缝/);
  expect(() =>
    remesh(model, shape.id, {
      ...joined,
      preservationMode: "sampled",
      sampling: { poses: [{}], uvTolerance: 1 },
    }),
  ).toThrow(/接缝/);
  const retained = remesh(model, shape.id, {
    sources: original(6),
    triangles: model.meshes![0]!.triangles,
  });
  expect(retained.uv[0]).toEqual([0, 0]);
  expect(retained.uv[5]).toEqual([1, 1]);
});

it("triangulates a concave outline in either winding, preserves collinear boundary points and limits every edge", () => {
  const model = project();
  const outline: Vec2[] = [
    [0, 0],
    [1, 0],
    [4, 0],
    [4, 1],
    [2, 1],
    [2, 2],
    [0, 2],
  ];
  const input = {
    op: "contour" as const,
    drawItemId: "layer",
    meshId: "cut",
    spacing: 0.6,
    pinBoundary: true,
    outline,
  };
  for (const points of [outline, outline.toReversed()]) {
    const mesh = contourMesh(model, { ...input, outline: points });
    expect(mesh.vertices.slice(0, points.length)).toEqual(points);
    expect(mesh.uv).toEqual(mesh.vertices.map(([x, y]) => [x / 4, y / 2]));
    expect(mesh.pinned!.slice(0, points.length)).toEqual(
      points.map((_, i) => i),
    );
    let area = 0;
    const edges = new Map<string, number>();
    for (const t of mesh.triangles) {
      const [a, b, c] = t.map((i) => mesh.vertices[i]!) as [Vec2, Vec2, Vec2];
      area +=
        ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2;
      for (const [i, j] of t.entries()) {
        const k = t[(i + 1) % 3]!;
        const p = mesh.vertices[j]!,
          q = mesh.vertices[k]!;
        expect(Math.hypot(p[0] - q[0], p[1] - q[1])).toBeLessThanOrEqual(
          input.spacing,
        );
        const edge = [Math.min(j, k), Math.max(j, k)].join();
        edges.set(edge, (edges.get(edge) ?? 0) + 1);
      }
    }
    expect(area).toBe(6);
    const outer = new Set<number>();
    for (const [edge, n] of edges) {
      expect([1, 2]).toContain(n);
      if (n === 1) for (const i of edge.split(",")) outer.add(Number(i));
    }
    expect(new Set(mesh.pinned)).toEqual(outer);
    expect(mesh.pinned!.length).toBeLessThan(mesh.vertices.length);
    validateModel({ ...model, meshes: [mesh] });
  }
  expect(() =>
    contourMesh(model, {
      ...input,
      outline: [
        [0, 0],
        [3, 1],
        [1, 1],
        [4, 0],
      ],
    }),
  ).toThrow(/相交/);
  expect(() =>
    contourMesh(model, {
      ...input,
      outline: [
        [0, 0],
        [5, 0],
        [0, 1],
      ],
    }),
  ).toThrow(/画框/);
});
it("prevents moving pinned areas through raw replacements, key edits and sampled simplification", () => {
  const model = project({ ...shape, keyforms: [] });
  const pinned = prepareGeometry(model, [
    { op: "pin", meshId: shape.id, vertices: [2, 0, 1], fixed: true },
  ]).model;
  const all = pinned.meshes![0]!;
  expect(all.pinned).toEqual([0, 1, 2]);
  expect(() =>
    prepareGeometry(pinned, [
      {
        op: "replaceMesh",
        mesh: { ...all, uv: shape.uv.map(([x, y]) => [1 - x, y]) },
      },
    ]),
  ).toThrow(/固定/);
  expect(() =>
    prepareGeometry(pinned, [
      {
        op: "setKeyform",
        id: shape.id,
        target: "vertices",
        keyform: shape.keyforms[0]!,
      },
    ]),
  ).toThrow(/固定/);
  const subdivided = remesh(pinned, shape.id, split);
  expect(subdivided.pinned).toEqual([0, 1, 2, 3]);
  expect(() =>
    remesh(project(subdivided), shape.id, {
      sources: original(),
      triangles: [[0, 1, 2]],
      preservationMode: "sampled",
      sampling: { poses: [{}] },
    }),
  ).toThrow(/固定/);
  const released = prepareGeometry(pinned, [
    { op: "pin", meshId: shape.id, vertices: [1, 2], fixed: false },
    {
      op: "setKeyform",
      id: shape.id,
      target: "vertices",
      keyform: shape.keyforms[0]!,
    },
  ]);
  expect(released.model.meshes![0]!.pinned).toEqual([0]);
});

it("checks interior angle extrema and the whole ancestor chain even when both trajectory endpoints fit", () => {
  const outer: Warp = {
    ...shared,
    id: "outer",
    name: "外笼",
    mode: "warp",
    origin: [-4, -4],
    size: [8, 8],
    columns: 2,
    rows: 2,
    nodes: [
      [0, 0],
      [0, 0],
      [0, 0],
      [1, 1],
    ],
  };
  const model = project(
    {
      ...shape,
      vertices: [
        [1.5, 0.5],
        [1.75, 0.5],
        [1.5, 0.75],
      ],
      parent: "outer",
      keyforms: [],
    },
    [outer],
  );
  model.meshes![0]!.parent = "pivot";
  model.controllers!.push({
    ...shared,
    id: "pivot",
    name: "内旋转",
    parent: "outer",
    mode: "rotate",
    pivot: [0, -1],
    translation: [0, 0],
    angle: 0,
    keyforms: [
      {
        algorithm: deformation,
        id: "sweep",
        target: "angle",
        mode: "grid-linear",
        axes: ["bend"],
        coordinates: [[0, 1]],
        values: [[0], [180]],
        outside: "reject",
      },
    ],
  });
  validateModel(model);
  expect(() => remesh(model, shape.id, split)).toThrowError(
    expect.objectContaining({
      details: expect.objectContaining({ controller: "outer", triangle: 0 }),
    }),
  );
  const checked = remesh(model, shape.id, {
    ...split,
    preservationMode: "sampled",
    sampling: { poses: [{ bend: 0 }, { bend: 1 }] },
  });
  expect(checked.remesh!.errors.map((s) => s.position)).toEqual([0, 0]);
});

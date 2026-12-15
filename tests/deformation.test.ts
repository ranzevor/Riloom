import { it, expect } from "vitest";
import {
  deformation,
  geometryMath,
  type Parameter,
  type Keyform,
  type Controller,
  type Warp,
  type Rotate,
  type Vec2,
} from "../packages/contracts/dist/index.js";
import {
  identity,
  interpolate,
  keyWeights,
  validateBlock,
  GeometryBudget,
  controllerChain,
  applyChanges,
  validateModel,
} from "../packages/core/dist/index.js";
import {
  rotation,
  warp,
  through,
  invertWarp,
  poseController,
} from "../packages/evaluation/dist/index.js";

const props = {
  algorithm: deformation as typeof deformation,
  kernel: geometryMath as typeof geometryMath,
  binding: identity(),
  keyforms: [],
};
const base: Rotate = {
  ...props,
  id: "base",
  name: "根",
  mode: "rotate",
  pivot: [0, 0],
  translation: [10, 5],
  angle: 90,
};
const child: Rotate = {
  ...props,
  id: "fin",
  name: "鳍",
  mode: "rotate",
  pivot: [1, 1],
  translation: [3, -1],
  angle: 90,
  parent: "base",
};
const cage: Warp = {
  ...props,
  id: "cage",
  name: "笼",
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
const params = new Map<string, Parameter>([
  [
    "a",
    { id: "a", name: "弯", unit: "", min: 0, max: 2, value: 0, default: 0 },
  ],
  [
    "b",
    { id: "b", name: "伸", unit: "", min: -1, max: 3, value: 0, default: 0 },
  ],
]);
const grid: Extract<Keyform, { mode: "grid-linear" }> = {
  id: "linear",
  algorithm: deformation,
  target: "translation",
  mode: "grid-linear",
  outside: "reject",
  axes: ["a", "b"],
  coordinates: [
    [0, 2],
    [-1, 3],
  ],
  values: [
    [0, 0],
    [4, 2],
    [2, 8],
    [10, 6],
  ],
};
const simplex: Extract<Keyform, { mode: "simplex-linear" }> = {
  id: "sparse",
  algorithm: deformation,
  target: "translation",
  mode: "simplex-linear",
  outside: "reject",
  axes: ["a", "b"],
  points: [
    { id: "A", at: [0, 0], value: [1, -1] },
    { id: "B", at: [2, 0], value: [5, 3] },
    { id: "C", at: [0, 4], value: [-3, 7] },
  ],
  simplices: [{ id: "first", keys: ["C", "A", "B"] }],
};
const sparseParams = new Map(params);
sparseParams.set("b", { ...params.get("b")!, min: 0, max: 4 });
function validate(
  k: Keyform,
  length = 2,
  budget: GeometryBudget = new GeometryBudget(),
) {
  validateBlock(
    k,
    k.mode === "grid-linear" ? params : sparseParams,
    length,
    budget,
  );
}
it("applies local rotation before the parent, keeping unwrapped angles and the fixed diagonal", () => {
  expect(through([child], [1, 2])).toEqual([3, 0]);
  expect(through([child, base], [1, 2])).toEqual([10, 8]);
  for (const [end, mid] of [
    [10, 180],
    [370, 360],
  ] as const) {
    const keyed: Rotate = {
      ...base,
      keyforms: [
        {
          ...grid,
          mode: "grid-linear",
          outside: "reject",
          target: "angle",
          axes: ["a"],
          coordinates: [[0, 2]],
          values: [[350], [end]],
        },
      ],
    };
    const evaluated = poseController(keyed, params, { a: 1 }) as Rotate;
    expect(evaluated.angle).toBe(mid);
    expect(rotation(evaluated.angle)[0]).toBe(mid === 180 ? -1 : 1);
  }
  const vectors: [Vec2, Vec2][] = [
    [
      [1.5, 0.5],
      [1.75, 0.75],
    ],
    [
      [0.5, 1.5],
      [0.75, 1.75],
    ],
    [
      [1, 1],
      [1.5, 1.5],
    ],
    [
      [3, 0.5],
      [3.25, 0.75],
    ],
  ];
  for (const [x, y] of vectors) {
    expect(warp(cage, x)).toEqual(y);
    expect(warp({ ...cage, nodes: cage.nodes.map(() => [0, 0]) }, x)).toEqual(
      x,
    );
    const inverse = invertWarp(cage, y);
    expect(inverse.point[0]).toBeCloseTo(x[0], 9);
    expect(inverse.point[1]).toBeCloseTo(x[1], 9);
  }
});
it("checks full regular products and interpolates low axis first", () => {
  validate(grid);
  expect(
    keyWeights(grid, params, { a: 0.5, b: 2 }).map((e) => e.weight),
  ).toEqual([3 / 16, 1 / 16, 9 / 16, 3 / 16]);
  expect(interpolate(grid, params, { a: 0.5, b: 2 })).toEqual([3.25, 5.75]);
  const extra = new Map(params);
  extra.set("a", { ...params.get("a")!, max: 3 });
  expect(() => interpolate(grid, extra, { a: 3, b: 2 })).toThrow(/支持域/);
  expect(
    interpolate(
      {
        ...grid,
        mode: "grid-linear",
        outside: "clamp-axis",
        coordinates: [
          [0, 2],
          [-1, 3],
        ],
        values: [
          [0, 0],
          [4, 2],
          [2, 8],
          [10, 6],
        ],
      },
      extra,
      { a: 3, b: 2 },
    ),
  ).toEqual([8.5, 5]);
  const regular = grid as Extract<Keyform, { mode: "grid-linear" }>;
  expect(() =>
    validate({ ...regular, values: regular.values.slice(1) }),
  ).toThrow(/角点/);
  expect(() => validate({ ...regular, axes: ["a", "a"] })).toThrow(/重复/);
  expect(() => validate({ ...regular, axes: ["a", "missing"] })).toThrow(
    /不存在/,
  );
  expect(
    interpolate(
      { ...regular, axes: [], coordinates: [], values: [[7, 2]] },
      params,
      {},
    ),
  ).toEqual([7, 2]);
});
it("resolves sparse faces and nearest points stably, even below ordinary determinant range", () => {
  validate(simplex);
  expect(
    keyWeights(simplex, sparseParams, { a: 0.5, b: 1 }).map((w) => w.weight),
  ).toEqual([0.5, 0.25, 0.25]);
  expect(interpolate(simplex, sparseParams, { a: 0.5, b: 1 })).toEqual([1, 2]);
  expect(() => interpolate(simplex, sparseParams, { a: 1.5, b: 3 })).toThrow(
    /支持域/,
  );
  expect(
    interpolate({ ...simplex, outside: "nearest-key" }, sparseParams, {
      a: 1.5,
      b: 3,
    }),
  ).toEqual([5, 3]);
  const tiny = structuredClone(simplex);
  tiny.points[1]!.at = [2 ** -300, 0];
  tiny.points[2]!.at = [0, 2 ** -300];
  validate(tiny);
  expect(
    interpolate(tiny, sparseParams, { a: 2 ** -302, b: 2 ** -302 }),
  ).toEqual([1, 2]);
  const shared = structuredClone(simplex);
  shared.points.push({ id: "D", at: [2, 4], value: [9, 0] });
  shared.simplices.push({ id: "adjacent", keys: ["D", "C", "B"] });
  validate(shared);
  const weights = keyWeights(shared, sparseParams, { a: 1, b: 2 });
  expect(weights[0]).toMatchObject({ simplex: "adjacent" });
  expect(weights.map((w) => w.weight)).toEqual([0.5, 0.5, 0]);
  shared.points[3]!.at = [0.25, 1];
  expect(() => validate(shared)).toThrow(/重叠/);
  const overlapping = structuredClone(simplex);
  overlapping.points.push(
    { id: "D", at: [0.5, 0.5], value: [1, 2] },
    { id: "E", at: [1, 0.5], value: [1, 2] },
    { id: "F", at: [0.5, 1], value: [1, 2] },
  );
  overlapping.simplices.push({ id: "inside", keys: ["D", "E", "F"] });
  expect(() => validate(overlapping)).toThrow(/重叠/);
  const flat = structuredClone(simplex);
  flat.points[2]!.at = [1, 2 ** -50];
  expect(() => validate(flat)).toThrow(/体积/);
  flat.points[2]!.at = [2, 0];
  expect(() => validate(flat)).toThrow(/重复/);
  expect(() => validate(simplex, 2, new GeometryBudget(0))).toThrow(/完整/);
});
it("preserves controller order through inverses and refuses cycles and bad references", () => {
  const model = {
    projectId: "rig",
    name: "翼",
    canvas: { width: 8, height: 8 },
    formatVersion: "1.1.0" as const,
    parameters: [...params.values()],
    drawItems: [],
    assets: [],
  };
  const result = applyChanges(model, [
    { type: "setFormat", before: "1.1.0", after: "1.6.0" },
    { type: "replaceController", before: null, after: child },
    { type: "replaceController", before: null, after: base },
  ]);
  expect(applyChanges(result.model, result.inverse).model).toEqual(model);
  const controllers = new Map<string, Controller>([
    [child.id, child],
    [base.id, base],
  ]);
  expect(controllerChain(child, controllers)).toEqual([base]);
  expect(() =>
    validateModel({ ...result.model, controllers: [child] }),
  ).toThrow(/不存在/);
  expect(() =>
    validateModel({
      ...result.model,
      controllers: [child, { ...base, parent: child.id }],
    }),
  ).toThrow(/环/);
  expect(() =>
    validateModel({
      ...result.model,
      controllers: [{ ...base, binding: [1, 1, 1, 1, 0, 0] }],
    }),
  ).toThrow(/不可逆/);
  expect(() =>
    validateModel({
      ...result.model,
      controllers: [{ ...cage, nodes: cage.nodes.slice(1) }],
    }),
  ).toThrow();
});

it("inverts a shared Warp diagonal once, including an explicit attachment", () => {
  const grid: Warp = {
    ...cage,
    size: [100, 100],
    nodes: [
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 15],
    ],
  };
  const world = warp(grid, [20, 20]);
  expect(world).toEqual([20, 23]);
  const attachment = { controllerId: grid.id, row: 0, column: 0, lower: false };
  expect(invertWarp(grid, world)).toEqual({ point: [20, 20], attachment });
  expect(invertWarp(grid, world, attachment).point).toEqual([20, 20]);
  expect(() => invertWarp(grid, world, { ...attachment, lower: true })).toThrow(
    /分片/,
  );
  for (const y of [22.999, 23.001]) {
    const result = invertWarp(grid, [20, y]);
    expect(result.attachment.lower).toBe(y > 23);
    expect(warp(grid, result.point)[1]).toBeCloseTo(y, 12);
  }
});

it("does not mistake a collapsed piece beside a regular cell for a unique inverse", () => {
  const flat: Warp = {
    ...cage,
    columns: 3,
    nodes: [
      [0, 0],
      [-1, 0],
      [-1, 0],
      [0, 0],
      [-1, 0],
      [-1, 0],
    ],
  };
  expect(warp(flat, [0.25, 1])).toEqual([0, 1]);
  expect(warp(flat, [1, 1])).toEqual([0, 1]);
  expect(() => invertWarp(flat, [0, 1])).toThrow(/不唯一/);
  expect(
    invertWarp(flat, [0, 1], {
      controllerId: flat.id,
      row: 0,
      column: 1,
      lower: true,
    }).point,
  ).toEqual([1, 1]);
  expect(invertWarp(flat, [0.25, 1]).point).toEqual([1.25, 1]);
  expect(() => invertWarp(flat, [0, 3])).toThrow(/不唯一/);
});

it("handles a three-axis sparse complex with disjoint support and a rejected hole", () => {
  const axes = ["bend", "stretch", "tilt"];
  const ranges = new Map(
    axes.map((id) => [
      id,
      { id, name: id, min: 0, max: 4, default: 0, value: 0, unit: "" },
    ]),
  );
  const cell: Keyform = {
    ...simplex,
    axes,
    points: [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
      [3, 3, 3],
      [4, 3, 3],
      [3, 4, 3],
      [3, 3, 4],
    ].map((at, i) => ({ id: "k" + i, at, value: [i, i * 4] })),
    simplices: [
      { id: "left", keys: ["k3", "k2", "k1", "k0"] },
      { id: "right", keys: ["k4", "k5", "k6", "k7"] },
    ],
  };
  validateBlock(cell, ranges, 2, new GeometryBudget());
  expect(
    interpolate(cell, ranges, { bend: 0.25, stretch: 0.25, tilt: 0.25 }),
  ).toEqual([1.5, 6]);
  expect(() =>
    interpolate(cell, ranges, { bend: 2, stretch: 2, tilt: 2 }),
  ).toThrow(/支持域/);
  expect(
    interpolate({ ...cell, outside: "nearest-key" }, ranges, {
      bend: 2,
      stretch: 2,
      tilt: 2,
    }),
  ).toEqual([4, 16]);
  const axis = ranges.get("bend")!;
  ranges.set("bend", { ...axis, max: 0 });
  expect(() => validateBlock(cell, ranges, 2, new GeometryBudget())).toThrow(
    /范围不能为零/,
  );
  const fixed: Keyform = {
    ...simplex,
    axes: [],
    points: [{ id: "solo", at: [], value: [7, 5] }],
    simplices: [],
  };
  validateBlock(fixed, ranges, 2, new GeometryBudget());
  expect(interpolate(fixed, ranges, {})).toEqual([7, 5]);
});

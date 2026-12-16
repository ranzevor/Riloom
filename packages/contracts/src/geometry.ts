import { id, hash, maxDraftChanges, type StateHash } from "./references.js";

export const deformation = "riloom.deformation/1";
export const geometryMath = "riloom.binary64/1";
export const geometryFormat = "1.6.0";
export type Vec2 = [number, number];
export type Triangle = [number, number, number];
/** Column vector. [a,b,c,d,tx,ty] maps (x,y) to (a*x+c*y+tx,b*x+d*y+ty). */
export type Affine = [number, number, number, number, number, number];
export type Pose = Record<string, number>;
export type KeyTarget =
  | "vertices"
  | "nodes"
  | "pivot"
  | "translation"
  | "angle"
  | "opacity"
  | "drawOrder";
export interface KeyPoint {
  id: string;
  at: number[];
  value: number[];
}
export interface Simplex {
  id: string;
  keys: string[];
}
interface KeyBlock {
  id: string;
  algorithm: typeof deformation;
  target: KeyTarget;
  axes: string[];
}
export type Keyform = KeyBlock &
  (
    | {
        mode: "grid-linear";
        outside: "reject" | "clamp-axis";
        coordinates: number[][];
        values: number[][];
      }
    | {
        mode: "simplex-linear";
        outside: "reject" | "nearest-key";
        points: KeyPoint[];
        simplices: Simplex[];
      }
  );
interface LocalObject {
  id: string;
  algorithm: typeof deformation;
  kernel: typeof geometryMath;
  parent?: string;
  attachment?: {
    pose: Pose;
    branches: BranchAttachment[];
    target?: HandleTarget;
    index?: number;
  };
  binding: Affine;
  keyforms: Keyform[];
}
export interface Rotate extends LocalObject {
  name: string;
  mode: "rotate";
  pivot: Vec2;
  translation: Vec2;
  angle: number;
}
export interface Warp extends LocalObject {
  name: string;
  mode: "warp";
  origin: Vec2;
  size: Vec2;
  columns: number;
  rows: number;
  nodes: Vec2[];
}
export type Controller = Rotate | Warp;
export type VertexSource =
  { vertex: number } | { triangle: number; weights: Triangle };
export interface PoseRange {
  poses: Pose[];
  /** With steps each consecutive pair forms a linear segment subdivided this many times. */
  steps?: number;
  positionTolerance?: number;
  uvTolerance?: number;
}
export interface RemeshInput {
  sources: VertexSource[];
  triangles: Triangle[];
  preservationMode?: "exact" | "sampled";
  sampling?: PoseRange;
}
export interface SampleError {
  pose: Pose;
  position: number;
  uv: number;
  positionAt: Vec2;
  uvAt: Vec2;
  /** Index in the original mesh, then in the proposed mesh. */
  positionFaces: [number, number];
  uvFaces: [number, number];
}
export interface RemeshResult {
  inputVertexCount: number;
  inputTriangles: Triangle[];
  sourceMeshId: string;
  sources: VertexSource[];
  preservationMode: "exact" | "sampled";
  sampling?: PoseRange;
  errors: SampleError[];
}
export interface Mesh extends LocalObject {
  drawItemId: string;
  vertices: Vec2[];
  pinned?: number[];
  uv: Vec2[];
  triangles: Triangle[];
  remesh?: RemeshResult;
}
export type GeometryChange = { gestureStart?: true } & (
  | {
      type: "replaceMesh";
      before: Mesh | null;
      after: Mesh | null;
      index?: number;
    }
  | {
      type: "replaceController";
      /** The generated rotation or bend used this parameter's default as its neutral key. */
      neutralAxis?: string;
      before: Controller | null;
      after: Controller | null;
      index?: number;
    }
);
export interface BranchAttachment {
  controllerId: string;
  /** Upper or lower triangle of a warp cell, clamped margins use -1 or the last node index. */
  column: number;
  row: number;
  lower: boolean;
}
export type HandleTarget = "vertices" | "nodes" | "pivot" | "translation";
export type GeometryEdit =
  | {
      op: "moveHandle";
      id: string;
      target: HandleTarget;
      world: Vec2;
      index: number;
      pose: Pose;
      keyIndex?: number;
      attachments?: BranchAttachment[];
    }
  | {
      op: "contour";
      drawItemId: string;
      meshId: string;
      outline: Vec2[];
      spacing: number;
      pinBoundary: boolean;
    }
  | { op: "pin"; meshId: string; vertices: number[]; fixed: boolean }
  | {
      op: "grid";
      drawItemId: string;
      meshId: string;
      columns: number;
      rows: number;
    }
  | { op: "replaceMesh"; mesh: Mesh }
  | { op: "replaceController"; controller: Controller }
  | { op: "remove"; id: string }
  | {
      op: "captureKey";
      id: string;
      target: KeyTarget;
      pose: Pose;
      keyId: string;
    }
  | { op: "setKeyform"; id: string; target: KeyTarget; keyform: Keyform | null }
  | {
      op: "reparent";
      id: string;
      parent: string | null;
      preserve?: { pose: Pose; attachments?: BranchAttachment[] };
    }
  | ({ op: "remesh"; meshId: string } & RemeshInput);
export interface GeometryPreparation {
  draftId: string;
  editorId: string;
  baseRevision: number;
  baseStateHash: StateHash;
  edits: GeometryEdit[];
}
export interface EvaluatedMesh {
  id: string;
  drawItemId: string;
  assetId: string;
  vertices: Vec2[];
  uv: Vec2[];
  triangles: Triangle[];
  opacity: number;
  drawOrder: number;
}
export interface GeometryPose {
  algorithm: typeof deformation;
  kernel: typeof geometryMath;
  pose: Pose;
  meshes: EvaluatedMesh[];
  controllers: Controller[];
}

const numeric = { type: "number" };
const index = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const positive = { ...numeric, exclusiveMinimum: 0 };
const count = { type: "integer", minimum: 2, maximum: 131072 };
const list = (items: unknown, minItems = 0, maxItems = 131072) => ({
  type: "array",
  items,
  minItems,
  maxItems,
});
const tuple = (n: number, items: unknown = numeric) => list(items, n, n);
const nullable = (shape: unknown) => ({ anyOf: [shape, { type: "null" }] });
const object = (
  properties: Record<string, unknown>,
  optional: string[] = [],
) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties).filter((k) => !optional.includes(k)),
  properties,
});
const vector = tuple(2);
const indices = list(tuple(3, index), 1, 262144);
const pose = {
  type: "object",
  propertyNames: id,
  maxProperties: 4096,
  additionalProperties: numeric,
};
const target = {
  enum: [
    "vertices",
    "nodes",
    "pivot",
    "translation",
    "angle",
    "opacity",
    "drawOrder",
  ],
};
const algorithm = { const: deformation };
const common = { id, algorithm, target, axes: list(id, 0, 8) };
const value = list(numeric, 1, 262144);
export const keyformSchema = {
  oneOf: [
    object({
      ...common,
      mode: { const: "grid-linear" },
      outside: { enum: ["reject", "clamp-axis"] },
      coordinates: list(list(numeric, 2, 65536), 0, 8),
      values: list(value, 1, 65536),
    }),
    object({
      ...common,
      mode: { const: "simplex-linear" },
      outside: { enum: ["reject", "nearest-key"] },
      points: list(object({ id, at: list(numeric, 0, 8), value }), 1, 65536),
      simplices: list(object({ id, keys: list(id, 1, 9) }), 0, 65536),
    }),
  ],
};
const cell = { type: "integer", minimum: -1, maximum: 131072 };
const attachment = object({
  controllerId: id,
  column: cell,
  row: cell,
  lower: { type: "boolean" },
});
const handleTarget = { enum: ["vertices", "nodes", "pivot", "translation"] };
const local = {
  id,
  algorithm,
  kernel: { const: geometryMath },
  parent: id,
  attachment: object(
    { pose, branches: list(attachment, 0, 128), target: handleTarget, index },
    ["target", "index"],
  ),
  binding: tuple(6),
  keyforms: list(keyformSchema, 0, 7),
};
const control = {
  ...local,
  name: { type: "string", minLength: 1, maxLength: 120 },
};
export const controllerSchema = {
  oneOf: [
    object(
      {
        ...control,
        mode: { const: "rotate" },
        pivot: vector,
        translation: vector,
        angle: numeric,
      },
      ["parent", "attachment"],
    ),
    object(
      {
        ...control,
        mode: { const: "warp" },
        origin: vector,
        size: tuple(2, positive),
        columns: count,
        rows: count,
        nodes: list(vector, 4),
      },
      ["parent", "attachment"],
    ),
  ],
};
const sources = list(
  {
    oneOf: [
      object({ vertex: index }),
      object({
        triangle: index,
        weights: tuple(3, { ...numeric, minimum: 0, maximum: 1 }),
      }),
    ],
  },
  3,
);
const preservationMode = { enum: ["exact", "sampled"] };
const tolerance = { ...numeric, minimum: 0 };
const sampling = object(
  {
    poses: list(pose, 1, 4096),
    steps: { type: "integer", minimum: 1, maximum: 4096 },
    positionTolerance: tolerance,
    uvTolerance: tolerance,
  },
  ["steps", "positionTolerance", "uvTolerance"],
);
const error = object({
  pose,
  position: tolerance,
  uv: tolerance,
  positionAt: vector,
  uvAt: vector,
  positionFaces: tuple(2, index),
  uvFaces: tuple(2, index),
});
export const meshSchema = object(
  {
    ...local,
    drawItemId: id,
    vertices: list(vector, 3),
    pinned: list(index, 1),
    uv: list(vector, 3),
    triangles: indices,
    remesh: object(
      {
        sourceMeshId: id,
        inputVertexCount: { ...index, minimum: 3, maximum: 131072 },
        inputTriangles: indices,
        sources,
        preservationMode,
        sampling,
        errors: list(error, 0, 4096),
      },
      ["sampling"],
    ),
  },
  ["parent", "attachment", "remesh", "pinned"],
);
const replacement = (type: string, shape: unknown) =>
  object(
    {
      type: { const: type },
      before: nullable(shape),
      after: nullable(shape),
      index,
      gestureStart: { const: true },
      ...(type === "replaceController" ? { neutralAxis: id } : {}),
    },
    ["index", "gestureStart", "neutralAxis"],
  );
export const geometryChanges = [
  replacement("replaceMesh", meshSchema),
  replacement("replaceController", controllerSchema),
];
const operation = (
  op: string,
  fields: Record<string, unknown>,
  optional?: string[],
) => object({ op: { const: op }, ...fields }, optional);
export const geometryEditSchema = {
  oneOf: [
    operation(
      "moveHandle",
      {
        id,
        target: handleTarget,
        world: vector,
        index,
        pose,
        keyIndex: index,
        attachments: list(attachment, 0, 128),
      },
      ["keyIndex", "attachments"],
    ),
    operation("contour", {
      drawItemId: id,
      meshId: id,
      outline: list(vector, 3),
      spacing: positive,
      pinBoundary: { type: "boolean" },
    }),
    operation("pin", {
      meshId: id,
      vertices: list(index, 1),
      fixed: { type: "boolean" },
    }),
    operation("grid", {
      drawItemId: id,
      meshId: id,
      columns: count,
      rows: count,
    }),
    operation("replaceMesh", { mesh: meshSchema }),
    operation("replaceController", { controller: controllerSchema }),
    operation("remove", { id }),
    operation("captureKey", { id, target, pose, keyId: id }),
    operation("setKeyform", { id, target, keyform: nullable(keyformSchema) }),
    operation(
      "reparent",
      {
        id,
        parent: nullable(id),
        preserve: object({ pose, attachments: list(attachment, 0, 128) }, [
          "attachments",
        ]),
      },
      ["preserve"],
    ),
    operation(
      "remesh",
      { meshId: id, sources, triangles: indices, preservationMode, sampling },
      ["preservationMode", "sampling"],
    ),
  ],
};
export const geometryCommands = {
  "riloom.authoring.geometry.prepare": {
    scope: "project",
    kind: "prepare",
    description:
      "按固定工程修订准备网格、UV、控制和关键形，校验重布网并生成可撤销候选",
    schema: object({
      draftId: id,
      editorId: id,
      baseRevision: index,
      baseStateHash: hash,
      edits: list(geometryEditSchema, 1, maxDraftChanges),
    }),
  },
  "riloom.evaluate.pose": {
    scope: "project",
    kind: "query",
    description:
      "按参数姿态求值当前修订或指定版本的候选，返回世界顶点、UV、控制和层序",
    schema: object(
      { pose, draftId: id, draftVersion: { ...index, minimum: 1 } },
      ["pose", "draftId", "draftVersion"],
    ),
  },
} as const;

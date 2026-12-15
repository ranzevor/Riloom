import type { FromSchema } from "json-schema-to-ts";
import type { Pose } from "./geometry.js";
import type { PaintPoint } from "./paint.js";
import { id, hash, blobSchema, type StateHash } from "./references.js";

export const openingEngine = "riloom.opening/1";
export const openingFormat = "1.7.0";
const index = {
  type: "integer",
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
} as const;
const version = { ...index, minimum: 1 } as const;
const number = { type: "number" } as const;
const order = {
  type: "integer",
  minimum: -2147483648,
  maximum: 2147483647,
} as const;
function record<const T extends Record<string, unknown>>(properties: T) {
  return {
    type: "object",
    properties,
    additionalProperties: false,
    required: Object.keys(properties) as (keyof T & string)[],
  } as const;
}
const point = record({ x: number, y: number });
const paths = {
  type: "array",
  maxItems: 512,
  items: { type: "array", minItems: 3, maxItems: 4096, items: point },
} as const;
const pose = {
  type: "object",
  propertyNames: id,
  additionalProperties: number,
  maxProperties: 1024,
} as const;
const landmark = record({
  kind: { enum: ["extremum", "step", "defect"] },
  at: { type: "number", minimum: 0 },
});
const sampling = {
  ...record({
    poses: { type: "array", minItems: 1, maxItems: 4096, items: pose },
    steps: { type: "integer", minimum: 1, maximum: 4096 },
    landmarks: { type: "array", maxItems: 4096, items: landmark },
    tolerance: { type: "number", exclusiveMinimum: 0 },
    maxSamples: { type: "integer", minimum: 1, maximum: 4096 },
  }),
  required: ["poses"],
} as const;
const cut = record({
  axis: { enum: ["x", "y"] },
  front: { enum: ["positive", "negative"] },
  points: { type: "array", minItems: 2, maxItems: 4096, items: point },
});
export const openingRecipeSchema = {
  ...record({
    fabricId: id,
    bodyId: id,
    cut,
    frontProtection: paths,
    backProtection: paths,
    frontOrder: order,
    backOrder: order,
    sampling,
    repair: record({ draftId: id, backId: id }),
  }),
  required: ["fabricId", "bodyId", "cut", "frontOrder", "backOrder"],
} as const;
export interface OpeningRecipe {
  fabricId: string;
  bodyId: string;
  repair?: { draftId: string; backId: string };
  cut: {
    axis: "x" | "y";
    front: "positive" | "negative";
    points: PaintPoint[];
  };
  frontProtection?: PaintPoint[][];
  backProtection?: PaintPoint[][];
  frontOrder: number;
  backOrder: number;
  sampling?: {
    poses: Pose[];
    steps?: number;
    landmarks?: { kind: "extremum" | "step" | "defect"; at: number }[];
    tolerance?: number;
    maxSamples?: number;
  };
}
const origin = { sourceRevision: index, sourceStateHash: hash };
export const openingProvenanceSchema = record({
  ...origin,
  engine: { const: openingEngine },
  draftId: id,
  fabricId: id,
  bodyId: id,
  backId: id,
  sourceAssetId: id,
  sourcePixels: blobSchema,
  sourceFile: blobSchema,
  dependencyHash: hash,
  recipeHash: hash,
  side: { enum: ["back", "front"] },
});
export type OpeningProvenance = FromSchema<typeof openingProvenanceSchema>;
export interface OpeningPrepareArgs {
  editorId: string;
  sourceRevision: number;
  sourceStateHash: StateHash;
  recipe?: OpeningRecipe;
  reuse?: { draftId: string; draftVersion: number };
}
export type OpeningSample = {
  at: number;
  pose: Pose;
  orders: [number, number, number];
  sequence: [number, number, number];
  visible: [boolean, boolean, boolean];
  replay?: true;
};
export type OpeningRange = Omit<
  NonNullable<OpeningRecipe["sampling"]>,
  "maxSamples"
>;
export type OpeningCheck = {
  /** Resolved paths, including all ranges carried forward by successive recuts. */
  ranges: OpeningRange[];
  complete: true;
  samples: OpeningSample[];
  maxStep: number;
  maxError: number;
  replayedPoses?: number;
  replayAxes?: string[];
};
export type OpeningVisualReview = "unreviewed" | "accepted" | "needs-revision";
export type OpeningSummary = {
  engine: typeof openingEngine;
  dependencyHash: StateHash;
  recipeHash: StateHash;
  visualReview: OpeningVisualReview;
  backId: string;
  frontId: string;
  bodyId: string;
  backPixels: number;
  frontPixels: number;
  protectedBack: number;
  protectedFront: number;
};
export type OpeningRecord = OpeningSummary & {
  recipe: OpeningRecipe;
  candidateId: string;
  check: OpeningCheck;
};
const common = { scope: "project", kind: "prepare" } as const;
export const openingCommands = {
  "riloom.authoring.opening.prepare": {
    ...common,
    description:
      "按固定修订切分衣料，检查后沿、实际中间绘画与前沿的动态遮挡，生成独立可撤销候选。可复用依赖不变的旧草稿。",
    schema: {
      ...record({
        ...origin,
        editorId: id,
        recipe: openingRecipeSchema,
        reuse: record({ draftId: id, draftVersion: version }),
      }),
      required: ["editorId", "sourceRevision", "sourceStateHash"],
      oneOf: [{ required: ["recipe"] }, { required: ["reuse"] }],
    },
  },
  "riloom.authoring.opening.review": {
    ...common,
    description: "记录所选衣口候选的视觉评审，独立于数值检查，不修改工程修订。",
    schema: record({
      draftId: id,
      candidateId: id,
      visualReview: { enum: ["accepted", "needs-revision", "unreviewed"] },
    }),
  },
} as const;

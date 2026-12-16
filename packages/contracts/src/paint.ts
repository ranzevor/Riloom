import type { FromSchema } from "json-schema-to-ts";
import {
  id,
  hash,
  blobSchema,
  type BlobRef,
  type StateHash,
} from "./references.js";
import type { Receipt } from "./schema.js";

export const maxPaintBytes = 64 * 1024 * 1024;
export const paintPartBytes = 4 * 1024 * 1024;
export const paintEngine = "riloom.paint/1";

const index = {
  type: "integer",
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
} as const;
const positive = { ...index, minimum: 1 } as const;
const dimension = { ...positive, maximum: 32768 } as const;
const coordinate = { type: "number" } as const;

function record<const T extends Record<string, unknown>>(properties: T) {
  return {
    type: "object",
    properties,
    additionalProperties: false,
    required: Object.keys(properties) as (keyof T & string)[],
  } as const;
}
const vertex = record({ x: coordinate, y: coordinate });
const polygons = {
  type: "array",
  maxItems: 512,
  items: {
    type: "array",
    minItems: 3,
    maxItems: 4096,
    items: vertex,
  },
} as const;
const selection = record({
  editable: { ...polygons, minItems: 1 },
  protected: polygons,
});
export type PaintPoint = FromSchema<typeof vertex>;
export type PaintSelection = {
  editable: PaintPoint[][];
  protected: PaintPoint[][];
};

const output = record({
  format: { enum: ["rgba8", "rgba16le"] },
  mapping: { const: "identity" },
  colorSpace: { const: "srgb" },
  alpha: { const: "straight" },
});
export type PaintOutput = FromSchema<typeof output>;
export function paintOutput(bitDepth: 8 | 16): PaintOutput {
  return {
    format: bitDepth === 8 ? "rgba8" : "rgba16le",
    mapping: "identity",
    colorSpace: "srgb",
    alpha: "straight",
  };
}

const frame = record({
  x: coordinate,
  y: coordinate,
  width: dimension,
  height: dimension,
});
export type PaintFrame = FromSchema<typeof frame>;
const count = { ...index, maximum: 8_000_000 } as const;
const source = { sourceRevision: index, sourceStateHash: hash, drawItemId: id };
const preparation = {
  ...source,
  engine: { const: paintEngine },
  sourceAssetId: id,
  sourcePixels: blobSchema,
  dependencyHash: hash,
  frame,
  output,
  editableMaskRef: blobSchema,
  protectedMaskRef: blobSchema,
  editablePixels: count,
  protectedPixels: count,
  editImageRef: blobSchema,
  selectionPreviewRef: blobSchema,
} as const;
export const paintPreparationSchema = record(preparation);
export type PaintPreparation = FromSchema<typeof paintPreparationSchema>;
export const paintProvenanceSchema = record({
  ...preparation,
  draftId: id,
  returnAssetRef: blobSchema,
  differenceRef: blobSchema,
});
export type PaintProvenance = FromSchema<typeof paintProvenanceSchema>;
export interface PaintDifference {
  changedPixels: number;
  protectedChanges: number;
  outsideChanges: number;
}
export interface PaintResult extends PaintDifference {
  candidateId: string;
  returnAssetRef: BlobRef;
  finalImageRef: BlobRef;
  differenceRef: BlobRef;
  jobId?: string;
}
export type PaintReuse = {
  draftId: string;
  draftVersion: number;
  returnAssetRef?: BlobRef;
};
const reuse = record({
  draftId: id,
  draftVersion: positive,
  returnAssetRef: blobSchema,
});
export interface PaintPrepareArgs {
  editorId: string;
  sourceRevision: number;
  sourceStateHash: StateHash;
  drawItemId: string;
  selection?: PaintSelection;
  reuse?: PaintReuse;
  output?: PaintOutput;
}

const component = { ...index, maximum: 255 } as const;
const provider = record({
  id: { const: "local-solid" },
  version: { const: "1.0.0" },
  color: record({ r: component, g: component, b: component, a: component }),
});
const budget = record({
  maxPixels: { ...positive, maximum: 8_000_000 },
  maxCost: { const: 0 },
  timeoutMs: { ...positive, maximum: 20000 },
});
const run = record({
  draftId: id,
  provider,
  authorizedInputs: record({ editImageRef: blobSchema }),
  budget,
});
export type PaintRunArgs = FromSchema<typeof run>;
export type PaintJobStatus =
  "queued" | "running" | "cancelling" | "cancelled" | "succeeded" | "failed";
export interface PaintJob {
  jobId: string;
  projectId: string;
  rootOperationId: string;
  requestId: string;
  inputHash: StateHash;
  executorVersion: typeof paintEngine;
  jobVersion: number;
  draftVersion: number;
  storageGeneration: string;
  status: PaintJobStatus;
  inputs: PaintRunArgs;
  deadline: number;
  leaseEpoch: number;
  cancelGeneration: number;
  attempts: number;
  result?: PaintResult;
  error?: NonNullable<Receipt["error"]>;
}

const common = { scope: "project", kind: "prepare" } as const;
const register = record({
  draftId: id,
  pngBase64: {
    type: "string",
    minLength: 4,
    maxLength: 4 * Math.ceil(paintPartBytes / 3),
  },
  upload: record({ ref: blobSchema, offset: index }),
});
export const paintCommands = {
  "riloom.authoring.paint.prepare": {
    ...common,
    description:
      "从已应用的绘画新建补画草稿，生成全画框 PNG 和选区预览。可按原准备复用选区与返回素材。",
    schema: {
      ...record({
        ...source,
        editorId: id,
        selection,
        reuse: { ...reuse, required: ["draftId", "draftVersion"] },
        output,
      }),
      required: ["sourceRevision", "sourceStateHash", "drawItemId", "editorId"],
      oneOf: [{ required: ["selection"] }, { required: ["reuse"] }],
    },
  },
  "riloom.authoring.paint.register": {
    ...common,
    description: "固定补画返回文件。大于 4 MiB 时分段提交并核对完整内容。",
    schema: { ...register, required: ["draftId", "pngBase64"] },
  },
  "riloom.authoring.paint.receive": {
    ...common,
    description: "检查已登记的全画框 PNG，保护选区并生成可比较的替换候选。",
    schema: record({ draftId: id, returnAssetRef: blobSchema }),
  },
  "riloom.authoring.paint.run": {
    ...common,
    kind: "external",
    description:
      "向显式选择的本地纯色提供方提交已授权的编辑副本，返回可查询和取消的任务。",
    schema: run,
  },
  "riloom.job.get": {
    ...common,
    kind: "query",
    description: "读取补画或配方任务进度和结果",
    schema: record({ jobId: id }),
  },
  "riloom.job.cancel": {
    ...common,
    kind: "maintenance",
    description: "请求停止指定版本的补画或配方任务",
    schema: record({ jobId: id }),
  },
  "riloom.job.resume": {
    ...common,
    kind: "maintenance",
    description: "在原预算和期限内恢复未完成的补画或配方任务",
    schema: record({ jobId: id }),
  },
} as const;

import {
  geometryCommands,
  geometryChanges,
  geometryFormat,
  type GeometryChange,
  type Mesh,
  type Controller,
} from "./geometry.js";
export * from "./geometry.js";
import { recipeCommands, stationResults, type RecipeOrigin } from "./recipe.js";
export * from "./recipe.js";
import {
  openingCommands,
  openingFormat,
  openingProvenanceSchema,
  type OpeningRecord,
  type OpeningSummary,
} from "./opening.js";
export * from "./opening.js";
import type { FromSchema } from "json-schema-to-ts";
import {
  id,
  maxDraftChanges,
  hash,
  blobSchema,
  type BlobRef,
  type StateHash,
} from "./references.js";
import {
  paintCommands,
  paintProvenanceSchema,
  type PaintPreparation,
  type PaintPrepareArgs,
  type PaintResult,
} from "./paint.js";
export { blobSchema, type BlobRef, type StateHash } from "./references.js";
export * from "./paint.js";
import { maxSourceBytes } from "./artwork-limits.js";
export {
  maxSourceBytes,
  maxImagePixels,
  maxGroupDepth,
} from "./artwork-limits.js";
const maxEncodedArtworkLength = 4 * Math.ceil(maxSourceBytes / 3);

export type Json =
  null | boolean | number | string | Json[] | { [key: string]: Json };
export const version = "1.0.0";
export const assetImportVersion = "1.1.0";
export const psdImportVersion = "1.2.0";
export const layersVersion = "1.1.0";
import { clippingFormat, psdCompositeSchema, psdModes } from "./psd.js";
export * from "./psd.js";
export const parameterSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "name", "unit", "min", "default", "max", "value"],
  properties: {
    id,
    name: { type: "string", minLength: 1, maxLength: 120 },
    unit: { type: "string", maxLength: 32 },
    min: { type: "number" },
    default: { type: "number" },
    max: { type: "number" },
    value: { type: "number" },
  },
} as const;
export type Parameter = FromSchema<typeof parameterSchema>;
export const colorEngine = "riloom.icc/1+lcms-wasm.1.0.5";
const gamutPolicy = { enum: ["reject", "clip-srgb"] } as const;
export type GamutPolicy = FromSchema<typeof gamutPolicy>;
const count = { type: "integer", minimum: 0, maximum: 8_000_000 } as const;
const gamutRange = {
  type: "object",
  additionalProperties: false,
  required: ["pixels", "min", "max", "x", "y", "width", "height"],
  properties: {
    pixels: { ...count, minimum: 1 },
    min: { type: "number" },
    max: { type: "number" },
    x: count,
    y: count,
    width: { ...count, minimum: 1 },
    height: { ...count, minimum: 1 },
  },
} as const;
export type GamutRange = FromSchema<typeof gamutRange>;
const workingSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "profile",
    "pixels",
    "engine",
    "intent",
    "blackPointCompensation",
    "target",
    "alpha",
    "format",
    "rounding",
    "gamutPolicy",
    "mode",
    "changedPixels",
  ],
  properties: {
    profile: blobSchema,
    pixels: blobSchema,
    engine: { const: colorEngine },
    intent: { const: "relative-colorimetric" },
    blackPointCompensation: { const: false },
    target: { const: "srgb" },
    alpha: { const: "straight" },
    format: { enum: ["rgba8", "rgba16le"] },
    rounding: { const: "nearest" },
    gamutPolicy,
    mode: { enum: ["preserve", "convert"] },
    changedPixels: count,
    outOfGamut: gamutRange,
  },
} as const;
export type WorkingImage = FromSchema<typeof workingSchema>;
export const assetSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "name",
    "width",
    "height",
    "bitDepth",
    "source",
    "pixels",
    "colorSpace",
    "colorSource",
  ],
  properties: {
    id,
    name: { type: "string", minLength: 1, maxLength: 120 },
    width: { type: "integer", minimum: 1, maximum: 32768 },
    height: { type: "integer", minimum: 1, maximum: 32768 },
    bitDepth: { enum: [8, 16] },
    source: blobSchema,
    psdLayer: { type: "integer", minimum: 0, maximum: 255 },
    psdComposite: psdCompositeSchema,
    pixels: blobSchema,
    colorSpace: { const: "srgb" },
    colorSource: {
      enum: ["assumed-srgb", "srgb-chunk", "icc", "png-cicp", "png-chrm-gama"],
    },
    working: workingSchema,
    paint: paintProvenanceSchema,
    opening: openingProvenanceSchema,
  },
} as const;
export type Asset = FromSchema<typeof assetSchema>;
const maskCoordinate = {
  type: "integer",
  minimum: -4294967295,
  maximum: 4294967295,
} as const;
const maskExtent = { type: "integer", minimum: 0, maximum: 32768 } as const;
const pixelMaskSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "source",
    "psdLayer",
    "left",
    "top",
    "width",
    "height",
    "defaultColor",
    "linked",
    "disabled",
    "density",
  ],
  properties: {
    source: blobSchema,
    psdLayer: assetSchema.properties.psdLayer,
    coverage: blobSchema,
    left: maskCoordinate,
    top: maskCoordinate,
    width: maskExtent,
    height: maskExtent,
    defaultColor: { enum: [0, 255] },
    linked: { type: "boolean" },
    disabled: { type: "boolean" },
    density: { type: "number", minimum: 0, maximum: 1 },
  },
} as const;
export type PixelMask = FromSchema<typeof pixelMaskSchema>;
// Object references are separate from immutable PSD channel data.
export const objectMaskFormat = "1.8.0";
export const objectMaskSchema = {
  type: "object",
  additionalProperties: false,
  required: ["combineMode", "inputs"],
  properties: {
    disabled: { type: "boolean" },
    combineMode: { enum: ["intersect", "union"] },
    inputs: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["sourceId"],
        properties: {
          sourceId: id,
          alphaScope: { enum: ["local", "global"] },
          invert: { type: "boolean" },
          disabled: { type: "boolean" },
        },
      },
    },
  },
} as const;
export type ObjectMask = FromSchema<typeof objectMaskSchema>;
export type MaskInput = ObjectMask["inputs"][number];
export const drawItemSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "name",
    "assetId",
    "x",
    "y",
    "visible",
    "opacity",
    "drawOrder",
    "orderToken",
  ],
  properties: {
    id,
    name: { type: "string", minLength: 1, maxLength: 120 },
    assetId: id,
    mask: pixelMaskSchema,
    objectMask: objectMaskSchema,
    clipBaseId: id,
    parentId: id,
    x: { type: "number" },
    y: { type: "number" },
    visible: { type: "boolean" },
    opacity: { type: "number", minimum: 0, maximum: 1 },
    drawOrder: { type: "integer", minimum: -2147483648, maximum: 2147483647 },
    orderToken: id,
  },
} as const;
export type DrawItem = FromSchema<typeof drawItemSchema>;
export const groupSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "name",
    "visible",
    "opacity",
    "drawOrder",
    "orderToken",
    "compositeMode",
  ],
  properties: {
    id,
    parentId: id,
    mask: pixelMaskSchema,
    objectMask: objectMaskSchema,
    clipBaseId: id,
    name: drawItemSchema.properties.name,
    visible: drawItemSchema.properties.visible,
    opacity: drawItemSchema.properties.opacity,
    drawOrder: drawItemSchema.properties.drawOrder,
    orderToken: id,
    compositeMode: { enum: ["isolated", "pass-through"] },
    document: {
      type: "object",
      additionalProperties: false,
      required: ["source", "width", "height"],
      properties: {
        source: blobSchema,
        profile: blobSchema,
        width: assetSchema.properties.width,
        height: assetSchema.properties.height,
      },
    },
  },
} as const;
export type LayerGroup = FromSchema<typeof groupSchema>;
const addChange = <T extends string, S>(type: T, schema: S) =>
  ({
    type: "object",
    additionalProperties: false,
    required: ["type", "after"],
    properties: {
      type: { const: type },
      after: schema,
      index: { type: "integer", minimum: 0 },
    },
  }) as const;
const removeChange = <T extends string, S>(type: T, schema: S) =>
  ({
    type: "object",
    additionalProperties: false,
    required: ["type", "before"],
    properties: { type: { const: type }, before: schema },
  }) as const;
const updateChange = <T extends string, S>(type: T, schema: S) =>
  ({
    type: "object",
    additionalProperties: false,
    required: ["type", "before", "after"],
    properties: { type: { const: type }, before: schema, after: schema },
  }) as const;
export const projectFormats = [
  "1.0.0",
  "1.1.0",
  "1.2.0",
  "1.3.0",
  "1.4.0",
  "1.5.0",
  geometryFormat,
  openingFormat,
  objectMaskFormat,
  clippingFormat,
] as const;
const objectChangeSchema = {
  oneOf: [
    addChange("addParameter", parameterSchema),
    removeChange("removeParameter", parameterSchema),
    updateChange("updateParameter", parameterSchema),
    addChange("addAsset", assetSchema),
    removeChange("removeAsset", assetSchema),
    addChange("addDrawItem", drawItemSchema),
    removeChange("removeDrawItem", drawItemSchema),
    updateChange("updateDrawItem", drawItemSchema),
    addChange("addGroup", groupSchema),
    removeChange("removeGroup", groupSchema),
    updateChange("updateGroup", groupSchema),
    updateChange("setFormat", { enum: projectFormats } as const),
  ],
} as const;
export const changeSchema = {
  oneOf: [...objectChangeSchema.oneOf, ...geometryChanges],
} as const;
export const stationOutputSchemas = stationResults({
  oneOf: [
    addChange("addParameter", parameterSchema),
    updateChange("setFormat", { enum: projectFormats } as const),
    ...geometryChanges,
  ],
});
export type Change = FromSchema<typeof objectChangeSchema> | GeometryChange;
export type Canvas = { width: number; height: number };
export interface ProjectModel {
  projectId: string;
  formatVersion: (typeof projectFormats)[number];
  name: string;
  canvas: Canvas;
  parameters: Parameter[];
  assets?: Asset[];
  drawItems?: DrawItem[];
  groups?: LayerGroup[];
  meshes?: Mesh[];
  controllers?: Controller[];
}
export interface ProjectState {
  model: ProjectModel;
  revision: number;
  stateHash: StateHash;
  storageGeneration: string;
  eventCursor: number;
  historyVersion: number;
  undoGroupId: string | null;
  redoGroupId: string | null;
}
export interface Draft {
  kind?: "paint" | "opening";
  opening?: OpeningRecord;
  paintPreparation?: PaintPreparation;
  paintResult?: PaintResult;
  projectId: string;
  draftId: string;
  editorId: string;
  baseRevision: number;
  baseStateHash: StateHash;
  draftVersion: number;
  editGeneration: number;
  draftStatus: "editing" | "applied" | "discarded";
  changes: Change[];
  inverseChanges: Change[];
}
export interface Candidate {
  recipe?: RecipeOrigin;
  opening?: OpeningSummary;
  candidateId: string;
  draftId: string;
  draftVersion: number;
  sourceRevision: number;
  sourceStateHash: StateHash;
  changes: Change[];
  inverseChanges: Change[];
  status: "ready" | "applied";
}
export interface CandidateSummary {
  recipe?: RecipeOrigin;
  candidateId?: string;
  draftId: string;
  draftVersion: number;
  currentDraftVersion: number;
  draftStatus: Draft["draftStatus"];
  kind: "editing" | "paint" | "opening";
  editorId: string;
  sourceRevision: number;
  changeCount: number;
  status: Candidate["status"] | "draft";
}
const comparisonKinds = [
  "parameter",
  "drawing",
  "group",
  "asset",
  "mesh",
  "controller",
  "project",
] as const;
export interface ComparisonKey {
  kind: (typeof comparisonKinds)[number];
  objectId: string;
  field: string;
}
export interface ConflictChoice extends ComparisonKey {
  choice: "current" | "candidate";
}
export interface ComparisonPositions {
  base: number | null;
  current: number | null;
  candidate: number | null;
}
export interface CandidateDifference extends ComparisonKey {
  positions?: ComparisonPositions;
  name: string;
  base: Json;
  current: Json;
  candidate: Json;
  status: "current" | "candidate" | "same" | "conflict";
}
export interface CandidateComparison {
  source: CandidateSummary;
  revision: number;
  stateHash: StateHash;
  storageGeneration: string;
  differences: CandidateDifference[];
  // null means the selection is incomplete or invalid, [] means it already matches.
  preview: Change[] | null;
  issue?: { code: ErrorCode; message: string; details: Record<string, Json> };
  models?: {
    base: ProjectModel;
    current: ProjectModel;
    candidate: ProjectModel;
  };
}
export type ErrorCode =
  | "INVALID_INPUT"
  | "PERMISSION_DENIED"
  | "REVISION_CONFLICT"
  | "CURSOR_INVALIDATED"
  | "REQUEST_ID_REUSED"
  | "UNSUPPORTED_VERSION"
  | "UNSUPPORTED_FEATURE"
  | "RESOURCE_LIMIT"
  | "RESOURCE_BUSY"
  | "CANCELLED"
  | "DATA_CORRUPT"
  | "NOT_FOUND"
  | "EFFECT_UNRESOLVED"
  | "INTERNAL_ERROR";
export class RiloomError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details: Record<string, Json> = {},
  ) {
    super(message);
    this.name = "RiloomError";
  }
}
export interface CommandRequest {
  requestId: string;
  command: string;
  commandVersion: string;
  workspaceId?: string;
  projectId?: string;
  expectedRevision?: number;
  expectedStateHash?: StateHash;
  expectedDraftVersion?: number;
  expectedHistoryVersion?: number;
  expectedJobVersion?: number;
  expectedStorageGeneration?: string;
  arguments: Record<string, unknown>;
}
export interface Scope {
  workspaceId: string;
  projectId?: string;
}
export interface Receipt {
  operationId: string;
  requestId: string;
  command: string;
  commandVersion: string;
  scope: Scope;
  status: "succeeded" | "failed" | "accepted";
  inputHash: StateHash;
  result: Record<string, unknown>;
  artifactRefs: BlobRef[];
  eventCursor: number;
  paintSource?: Pick<PaintPrepareArgs, "sourceRevision" | "sourceStateHash"> &
    Pick<CommandRequest, "expectedStorageGeneration">;
  beforeRevision?: number;
  afterRevision?: number;
  stateHash?: StateHash;
  error?: { code: ErrorCode; message: string; details: Record<string, Json> };
}
export interface RegisteredProject {
  projectId: string;
  name: string;
  directory: string;
  storageGeneration: string;
  recordVersion: number;
}
export interface BackupInfo {
  backupId: string;
  projectId: string;
  projectName: string;
  createdAt: string;
  revision: number;
  stateHash: StateHash;
  bytes: number;
  directory: string;
  recordVersion: number;
}
export interface RestoreExpectation {
  storageGeneration: string;
  revision?: number;
  stateHash?: StateHash;
}
export interface RestorePlan {
  backup: BackupInfo;
  currentStatus: "registered" | "damaged" | "unregistered";
  expectedProject?: RestoreExpectation;
}
export interface ProjectEvent {
  projectId: string;
  sequence: number;
  type: string;
  operationId: string;
  revision: number;
  data: Record<string, unknown>;
}
export interface Session {
  sessionId: string;
  workspaceId: string;
  serviceGeneration: string;
  expiresAt: number;
  allowedCommands: string[];
  projectGenerations: Record<string, string>;
}

const object = <T extends Record<string, unknown>>(
  properties: T,
  required: string[] = Object.keys(properties),
) => ({ type: "object", additionalProperties: false, properties, required });
const integer = {
  type: "integer",
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
};
const listArguments = object(
  {
    limit: { type: "integer", minimum: 1, maximum: 100 },
    cursor: { type: "string", maxLength: 4096 },
  },
  [],
);
export { maxDraftChanges };
const changes = {
  type: "array",
  minItems: 0,
  maxItems: maxDraftChanges,
  items: changeSchema,
};
const comparisonArguments = {
  draftId: id,
  candidateId: id,
  choices: {
    type: "array",
    // A single update can conflict on many mask sources. The comparison
    // validates each unique choice against the actual differences.
    items: object({
      kind: { enum: comparisonKinds },
      objectId: id,
      field: { ...id, maxLength: 128 },
      choice: { enum: ["current", "candidate"] },
    }),
  },
};
const layerParent = { anyOf: [id, { type: "null" }] } as const;
const layerIds = {
  type: "array",
  items: id,
  minItems: 1,
  maxItems: maxDraftChanges,
  uniqueItems: true,
} as const;
const layerEditSchema = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["op", "id", "baseId"],
      properties: { op: { const: "setClipping" }, id, baseId: layerParent },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["op", "id", "name"],
      properties: {
        op: { const: "createGroup" },
        id,
        name: drawItemSchema.properties.name,
        parentId: layerParent,
        members: layerIds,
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["op", "ids", "parentId"],
      properties: {
        op: { const: "move" },
        ids: layerIds,
        parentId: layerParent,
        beforeId: id,
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["op", "id"],
      minProperties: 3,
      properties: {
        op: { const: "setLayer" },
        id,
        name: drawItemSchema.properties.name,
        x: drawItemSchema.properties.x,
        y: drawItemSchema.properties.y,
        visible: drawItemSchema.properties.visible,
        opacity: drawItemSchema.properties.opacity,
        drawOrder: drawItemSchema.properties.drawOrder,
        compositeMode: groupSchema.properties.compositeMode,
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["op", "id"],
      properties: { op: { const: "ungroup" }, id },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["op", "id", "enabled"],
      properties: {
        op: { const: "setPixelMask" },
        id,
        enabled: { type: "boolean" },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["op", "id", "mask"],
      properties: {
        op: { const: "setObjectMask" },
        id,
        mask: { anyOf: [objectMaskSchema, { type: "null" }] },
      },
    },
  ],
} as const;
export type LayerEdit = FromSchema<typeof layerEditSchema>;
export interface LayerPreparation {
  draftId: string;
  editorId: string;
  baseRevision: number;
  baseStateHash: StateHash;
  edits: LayerEdit[];
}
export interface LayerSample {
  x: number;
  y: number;
  targetId?: string;
  pose?: import("./geometry.js").Pose;
}
export const commands = {
  "riloom.authoring.layers.prepare": {
    version: layersVersion,
    scope: "project",
    kind: "prepare",
    description:
      "在固定来源上组织绘画与分组、设置对象遮罩和同级剪贴基底，保存草稿并准备可撤销候选",
    schema: object({
      draftId: id,
      editorId: id,
      baseRevision: integer,
      baseStateHash: hash,
      edits: {
        type: "array",
        items: layerEditSchema,
        minItems: 1,
        maxItems: maxDraftChanges,
      },
    }),
  },
  "riloom.evaluate.layers": {
    version: layersVersion,
    scope: "project",
    kind: "query",
    description:
      "按工程坐标采样当前工程或指定草稿的合成 RGBA、点选对象、目标的对象遮罩及剪贴基底覆盖率",
    schema: object(
      {
        x: { type: "number" },
        y: { type: "number" },
        targetId: id,
        pose: geometryCommands["riloom.evaluate.pose"].schema.properties.pose,
        draftId: id,
        draftVersion: { ...integer, minimum: 1 },
      },
      ["x", "y"],
    ),
  },

  ...paintCommands,
  ...geometryCommands,
  ...openingCommands,
  ...recipeCommands,
  "riloom.asset.import": {
    scope: "project",
    kind: "prepare",
    version: assetImportVersion,
    description:
      "导入 PNG 并准备绘画草稿。超出 sRGB 时默认拒绝，仅在制作者选定裁切时传入 gamutPolicy=clip-srgb。",
    schema: object(
      {
        name: { type: "string", minLength: 1, maxLength: 120 },
        pngBase64: {
          type: "string",
          minLength: 12,
          maxLength: maxEncodedArtworkLength,
        },
        gamutPolicy,
        draftId: id,
        editorId: id,
        baseRevision: integer,
        baseStateHash: hash,
      },
      ["name", "pngBase64"],
    ),
  },
  "riloom.asset.inspectPsd": {
    scope: "project",
    kind: "query",
    description:
      "只读预检分层 PSD，按目标工程或指定草稿核算容量和格式升级，列出图层、剪贴、兼容问题与可用预览。",
    schema: object(
      {
        name: { type: "string", minLength: 1, maxLength: 120 },
        psdBase64: {
          type: "string",
          minLength: 36,
          maxLength: maxEncodedArtworkLength,
        },
        draftId: id,
        editorId: id,
        baseRevision: integer,
        baseStateHash: hash,
      },
      ["name", "psdBase64"],
    ),
  },
  "riloom.asset.importPsd": {
    scope: "project",
    kind: "prepare",
    version: psdImportVersion,
    previousVersions: [assetImportVersion],
    description:
      "导入 PSD 并准备完整草稿。默认保留分层剪贴。仅在明确选择整图烘焙后用 psdMode=bake。超出 sRGB 时可独立选择 gamutPolicy=clip-srgb。",
    schema: object(
      {
        name: { type: "string", minLength: 1, maxLength: 120 },
        psdMode: { enum: psdModes },
        expectedSourceHash: hash,
        psdBase64: {
          type: "string",
          minLength: 36,
          maxLength: maxEncodedArtworkLength,
        },
        gamutPolicy,
        draftId: id,
        editorId: id,
        baseRevision: integer,
        baseStateHash: hash,
      },
      ["name", "psdBase64"],
    ),
  },
  "riloom.asset.read": {
    scope: "project",
    kind: "query",
    description: "读取工程素材内容",
    schema: object(
      {
        blob: blobSchema,
        offset: integer,
        length: { type: "integer", minimum: 1, maximum: 4194304 },
      },
      ["blob"],
    ),
  },
  "riloom.workspace.get": {
    scope: "workspace",
    kind: "query",
    description: "读取工作区与可用命令",
    schema: object({}),
  },
  "riloom.project.list": {
    scope: "workspace",
    kind: "query",
    description: "列出已登记工程",
    schema: listArguments,
  },
  "riloom.project.create": {
    scope: "workspace",
    kind: "prepare",
    description: "创建空工程",
    schema: object({
      name: { type: "string", minLength: 1, maxLength: 120 },
      directory: { type: "string", minLength: 1, maxLength: 120 },
      canvas: object({
        width: { type: "integer", minimum: 1, maximum: 32768 },
        height: { type: "integer", minimum: 1, maximum: 32768 },
      }),
    }),
  },
  "riloom.project.open": {
    scope: "workspace",
    kind: "query",
    description: "打开工程并刷新当前存储授权",
    schema: object({ projectId: id }),
  },
  "riloom.project.backup": {
    scope: "workspace",
    kind: "maintenance",
    description: "保存工程的一致性备份",
    schema: object({
      projectId: id,
      expectedStorageGeneration: id,
      expectedRevision: integer,
      expectedStateHash: hash,
    }),
  },
  "riloom.project.listBackups": {
    scope: "workspace",
    kind: "query",
    description: "列出工作区中的工程备份",
    schema: object({ ...listArguments.properties, projectId: id }, []),
  },
  "riloom.project.importBackup": {
    scope: "workspace",
    kind: "maintenance",
    description: "导入本地备份目录",
    schema: object({
      directory: { type: "string", minLength: 1, maxLength: 4096 },
    }),
  },
  "riloom.project.prepareRestore": {
    scope: "workspace",
    kind: "query",
    description: "读取备份及当前恢复前提",
    schema: object({ backupId: id }),
  },
  "riloom.project.restore": {
    scope: "workspace",
    kind: "maintenance",
    description: "从备份恢复工程并接替登记",
    schema: object(
      {
        backupId: id,
        directory: { type: "string", minLength: 1, maxLength: 120 },
        expectedProject: object(
          { storageGeneration: id, revision: integer, stateHash: hash },
          ["storageGeneration"],
        ),
      },
      ["backupId", "directory"],
    ),
  },
  "riloom.project.get": {
    scope: "project",
    kind: "query",
    description: "读取工程与当前修订",
    schema: object({}),
  },
  "riloom.project.getOperation": {
    scope: "project",
    kind: "query",
    description: "按原请求查询回执",
    schema: object({ requestId: id }),
  },
  "riloom.workspace.getOperation": {
    scope: "workspace",
    kind: "query",
    description: "查询工作区请求回执",
    schema: object({ requestId: id }),
  },
  "riloom.project.listDrafts": {
    scope: "project",
    kind: "query",
    description: "读取保存的草稿",
    schema: listArguments,
  },
  "riloom.project.getDraft": {
    scope: "project",
    kind: "query",
    description: "读取指定草稿",
    schema: object({ draftId: id }),
  },
  "riloom.project.saveDraft": {
    scope: "project",
    kind: "prepare",
    description: "保存完整草稿",
    schema: object({
      draftId: id,
      editorId: id,
      baseRevision: integer,
      baseStateHash: hash,
      editGeneration: { ...integer, minimum: 1 },
      changes,
    }),
  },
  "riloom.project.discardDraft": {
    scope: "project",
    kind: "maintenance",
    description: "丢弃指定版本的草稿",
    schema: object({ draftId: id }),
  },
  "riloom.project.listCandidates": {
    scope: "project",
    kind: "query",
    description: "分页读取候选的来源、草稿版本与应用状态",
    schema: object(
      {
        ...listArguments.properties,
        includeDrafts: { type: "boolean" },
        activeOnly: { type: "boolean" },
      },
      [],
    ),
  },
  "riloom.project.compareCandidate": {
    scope: "project",
    kind: "query",
    description: "对照基线、当前工程与候选或草稿，预览冲突选择的结果",
    schema: object(
      { ...comparisonArguments, includeModels: { type: "boolean" } },
      ["draftId"],
    ),
  },
  "riloom.project.reprepareCandidate": {
    scope: "project",
    kind: "prepare",
    description: "核对逐项选择，在当前修订另存草稿和候选，保留原版本",
    schema: object({ ...comparisonArguments, editorId: id }, [
      "draftId",
      "editorId",
      "choices",
    ]),
  },
  "riloom.project.prepareDraft": {
    scope: "project",
    kind: "prepare",
    description: "准备已保存草稿的应用候选",
    schema: object({ draftId: id }),
  },
  "riloom.project.apply": {
    scope: "project",
    kind: "apply",
    description: "原子应用草稿候选",
    schema: object({ candidateId: id, draftId: id }),
  },
  "riloom.project.undo": {
    scope: "project",
    kind: "apply",
    description: "撤销指定历史组",
    schema: object({ undoGroupId: id }),
  },
  "riloom.project.redo": {
    scope: "project",
    kind: "apply",
    description: "重做指定历史组",
    schema: object({ undoGroupId: id }),
  },
} as const;
export type CommandName = keyof typeof commands;
export const requestSchema = (command: CommandName) => {
  const spec = commands[command];
  const required = [
    "requestId",
    "command",
    "commandVersion",
    "arguments",
    spec.scope === "workspace" ? "workspaceId" : "projectId",
  ];
  if (
    [
      "riloom.project.saveDraft",
      "riloom.asset.import",
      "riloom.asset.importPsd",
      "riloom.project.discardDraft",
      "riloom.project.prepareDraft",
      "riloom.project.reprepareCandidate",
      "riloom.project.apply",
      "riloom.authoring.geometry.prepare",
      "riloom.authoring.layers.prepare",
      "riloom.authoring.opening.review",
      "riloom.authoring.paint.register",
      "riloom.authoring.paint.receive",
      "riloom.authoring.paint.run",
    ].includes(command)
  )
    required.push("expectedDraftVersion");
  if (
    command === "riloom.project.reprepareCandidate" ||
    command === "riloom.authoring.recipe.plan" ||
    command === "riloom.authoring.recipe.run"
  )
    required.push(
      "expectedRevision",
      "expectedStateHash",
      "expectedStorageGeneration",
    );
  if (command === "riloom.authoring.layers.prepare")
    required.push("expectedStorageGeneration");
  if (spec.kind === "apply")
    required.push("expectedRevision", "expectedStateHash");
  if (
    command === "riloom.job.cancel" ||
    command === "riloom.job.resume" ||
    command === "riloom.job.pause"
  )
    required.push("expectedJobVersion");
  if (command === "riloom.project.undo" || command === "riloom.project.redo")
    required.push("expectedHistoryVersion");
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    additionalProperties: false,
    required,
    properties: {
      requestId: id,
      command: { const: command },
      commandVersion: {
        type: "string",
        pattern: "^[0-9]+\\.[0-9]+\\.[0-9]+$",
        default: "version" in spec ? spec.version : version,
      },
      workspaceId: id,
      projectId: id,
      expectedRevision: integer,
      expectedStateHash: hash,
      expectedDraftVersion: integer,
      expectedHistoryVersion: integer,
      expectedJobVersion: { ...integer, minimum: 1 },
      expectedStorageGeneration: id,
      arguments: spec.schema,
    },
  };
};

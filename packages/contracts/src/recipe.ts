import { id, hash, maxDraftChanges, type StateHash } from "./references.js";
import type { Vec2 } from "./geometry.js";
import type { Receipt } from "./schema.js";

export const recipeProtocol = "riloom.recipe/1";
export const stationProtocol = "riloom.station/1";
export const recipeEngine = "riloom.batch/1";
export const stationVersion = "1.0.0";
export const recipeLimits = {
  parts: 32,
  steps: 32,
  operations: 256,
  samples: 4096,
  vertices: 131072,
  timeoutMs: 600000,
} as const;

export interface RecipeBudget {
  maxOperations: number;
  maxVertices: number;
  maxSamples: number;
  timeoutMs: number;
}
export const defaultRecipeBudget: RecipeBudget = {
  maxOperations: 256,
  maxVertices: 65536,
  maxSamples: 1024,
  timeoutMs: 120000,
};
export interface RecipePart {
  id: string;
  label: string;
  pivot: Vec2;
  gain: number;
  outline?: Vec2[];
}
export interface RecipeBinding {
  partId: string;
  drawingId: string;
  parameterId?: string;
  parentId?: string;
}
// Only a saved template can retain a binding from another project. A run
// always supplies project-local bindings explicitly.
export interface RecipeSourceBinding extends RecipeBinding {
  projectId?: string;
}
export type StationOperation =
  | { station: "mesh.grid"; columns: number; rows: number }
  | { station: "mesh.contour"; spacing: number; pinBoundary: boolean }
  | { station: "control.rotate" }
  | { station: "control.warp"; columns: number; rows: number }
  | { station: "control.attach"; preserve: boolean }
  | { station: "key.swing"; degrees: number }
  | { station: "key.bend"; offset: Vec2 }
  | { station: "key.opacity"; low: number; high: number }
  | { station: "check.pose"; samples: number; rejectFold: boolean };
export type StationId = StationOperation["station"];
export type RecipeStep = StationOperation & {
  id: string;
  version: string;
  dependsOn: string[];
  enabled: boolean;
  parts?: string[];
  when?: "always" | "with-mesh" | "without-mesh";
};
export interface StationRecipe {
  protocolVersion: typeof recipeProtocol;
  id: string;
  name: string;
  driverName: string;
  parts: RecipePart[];
  steps: RecipeStep[];
  budget: RecipeBudget;
  source?: { projectId: string; bindings: RecipeSourceBinding[] };
}
export interface SavedRecipe {
  recipe: StationRecipe;
  recordVersion: number;
}
export interface RecipeRunArgs {
  recipeId: string;
  recipeVersion: number;
  editorId: string;
  bindings: RecipeBinding[];
}
export interface RecipeSource {
  saved: SavedRecipe;
  bindings: RecipeBinding[];
  editorId: string;
  revision: number;
  stateHash: StateHash;
}
export interface RecipeOperation {
  stepId: string;
  partId: string;
}
export interface RecipePlan {
  operations: RecipeOperation[];
  disabled: string[];
  skipped: RecipeOperation[];
  maskTargets?: { targetId: string; sourceIds: string[] }[];
  sharedControls: {
    stepId: string;
    partId: string;
    controllerId: string;
    drawingIds: string[];
  }[];
  samples: number;
  minimumVertices: number;
}
export interface RecipeVisit extends RecipeOperation {
  drawingId: string;
  status: "prepared" | "checked" | "skipped";
  meshId: string;
  controllerId?: string;
  parameterId?: string;
  vertices: number;
  check?: {
    samples: number;
    bounds: [number, number, number, number];
    folded: number;
    collapsed: number;
    firstIssue?: { sample: number; face: number; value: number };
  };
}
export interface RecipeProgress {
  stepId: string;
  visits: RecipeVisit[];
  changeCount: number;
}
export interface RecipeOrigin {
  jobId: string;
  recipeId: string;
  recipeVersion: number;
  name: string;
  executorVersion: string;
  inputHash: StateHash;
}
export interface RecipeJob {
  kind: "recipe";
  jobId: string;
  projectId: string;
  rootOperationId: string;
  executorVersion: string;
  storageGeneration: string;
  source: RecipeSource;
  inputHash: StateHash;
  plan: RecipePlan;
  status:
    | "queued"
    | "running"
    | "pausing"
    | "paused"
    | "cancelling"
    | "cancelled"
    | "failed"
    | "succeeded";
  jobVersion: number;
  leaseEpoch: number;
  cancelGeneration: number;
  attempts: number;
  deadline: number;
  createdAt: number;
  steps: RecipeProgress[];
  error?: NonNullable<Receipt["error"]>;
  result?:
    | {
        draftId: string;
        draftVersion: number;
        candidateId: string;
        changesHash: StateHash;
      }
    | { unchanged: true };
}

export interface RecipeRunSummary {
  jobId: string;
  jobVersion: number;
  recordVersion: number;
  status: RecipeJob["status"];
  recipeId: string;
  recipeVersion: number;
  name: string;
  sourceRevision: number;
  createdAt: number;
  completed: number;
  total: number;
  result?: RecipeJob["result"];
}

const obj = (properties: Record<string, unknown>, optional: string[] = []) => ({
  type: "object",
  properties,
  required: Object.keys(properties).filter((k) => !optional.includes(k)),
  additionalProperties: false,
});
const array = (
  items: unknown,
  minItems: number,
  maxItems: number,
  uniqueItems = false,
) => ({
  type: "array",
  items,
  minItems,
  maxItems,
  ...(uniqueItems ? { uniqueItems: true } : {}),
});
const int = (minimum: number, maximum = Number.MAX_SAFE_INTEGER) => ({
  type: "integer",
  minimum,
  maximum,
});
const num = (minimum: number, maximum: number) => ({
  type: "number",
  minimum,
  maximum,
});
const name = { type: "string", minLength: 1, maxLength: 120, pattern: "\\S" };
const version = {
  type: "string",
  maxLength: 40,
  pattern: "^[0-9]+[.][0-9]+[.][0-9]+$",
};
const unit = num(0, 1),
  point = array(unit, 2, 2),
  flag = { type: "boolean" };
const grid = { columns: int(2, 128), rows: int(2, 128) };
const fields: Record<StationId, Record<string, unknown>> = {
  "mesh.grid": grid,
  "mesh.contour": { spacing: num(0.25, 32768), pinBoundary: flag },
  "control.rotate": {},
  "control.warp": { columns: int(2, 32), rows: int(2, 32) },
  "control.attach": { preserve: flag },
  "key.swing": { degrees: num(-3600, 3600) },
  "key.bend": { offset: array(num(-32768, 32768), 2, 2) },
  "key.opacity": { low: unit, high: unit },
  "check.pose": { samples: int(2, 256), rejectFold: flag },
};
export const stationInputs = Object.entries(fields).map(
  ([station, options]) => ({
    station: station as StationId,
    inputSchema: obj(
      {
        id,
        station: { const: station },
        version,
        enabled: flag,
        dependsOn: array(id, 0, recipeLimits.steps, true),
        parts: array(id, 1, recipeLimits.parts, true),
        when: { enum: ["always", "with-mesh", "without-mesh"] },
        ...options,
      },
      ["parts", "when"],
    ),
  }),
);
const bindingFields = {
  partId: id,
  drawingId: id,
  parameterId: id,
  parentId: id,
};
const bindings = array(
  obj(bindingFields, ["parameterId", "parentId"]),
  1,
  recipeLimits.parts,
);
export const recipeSchema = obj(
  {
    protocolVersion: { type: "string", maxLength: 48 },
    id,
    name,
    driverName: name,
    parts: array(
      obj(
        {
          id,
          label: name,
          pivot: point,
          gain: num(-100, 100),
          outline: array(point, 3, 1024),
        },
        ["outline"],
      ),
      1,
      recipeLimits.parts,
    ),
    steps: array(
      { oneOf: stationInputs.map((s) => s.inputSchema) },
      1,
      recipeLimits.steps,
    ),
    budget: obj({
      maxOperations: int(1, recipeLimits.operations),
      maxVertices: int(1, recipeLimits.vertices),
      maxSamples: int(1, recipeLimits.samples),
      timeoutMs: int(1, recipeLimits.timeoutMs),
    }),
    source: obj({
      projectId: id,
      bindings: array(
        obj({ ...bindingFields, projectId: id }, [
          "parameterId",
          "parentId",
          "projectId",
        ]),
        1,
        recipeLimits.parts,
      ),
    }),
  },
  ["source"],
);
// A checker has no write operations. Candidate contributions from all stations
// are combined and published only after the final scheduled step succeeds.
export function stationResults(change: unknown) {
  const finite = { type: "number" };
  const check = obj(
    {
      samples: int(1, 256),
      bounds: array(finite, 4, 4),
      folded: int(0),
      collapsed: int(0),
      firstIssue: obj({ sample: int(0, 255), face: int(0), value: finite }),
    },
    ["firstIssue"],
  );
  const result = (checker: boolean) =>
    obj({
      resultType: { const: checker ? "CheckResult" : "Candidate" },
      inputHash: hash,
      progress: obj({
        stepId: id,
        changeCount: int(0, checker ? 0 : maxDraftChanges),
        visits: array(
          obj(
            {
              stepId: id,
              partId: id,
              drawingId: id,
              meshId: id,
              controllerId: id,
              parameterId: id,
              vertices: int(3, recipeLimits.vertices),
              status: checker
                ? { const: "checked" }
                : { enum: ["prepared", "skipped"] },
              ...(checker ? { check } : {}),
            },
            ["controllerId", "parameterId"],
          ),
          1,
          recipeLimits.parts,
        ),
      }),
      changes: checker
        ? { type: "array", maxItems: 0 }
        : array(change, 0, maxDraftChanges),
    });
  return { Candidate: result(false), CheckResult: result(true) };
}
const pagination = {
  limit: int(1, 100),
  cursor: { type: "string", maxLength: 4096 },
};
const run = obj({
  recipeId: id,
  recipeVersion: int(1),
  editorId: id,
  bindings,
});
export const recipeCommands = {
  "riloom.job.pause": {
    scope: "project",
    kind: "maintenance",
    description: "暂停配方批次，保留已完成步骤和原期限",
    schema: obj({ jobId: id }),
  },
  "riloom.authoring.recipe.stations": {
    scope: "workspace",
    kind: "query",
    description: "查询内建工位、参数契约与可协商的执行版本",
    schema: obj({ protocolVersion: { type: "string", maxLength: 48 } }, [
      "protocolVersion",
    ]),
  },
  "riloom.authoring.recipe.list": {
    scope: "workspace",
    kind: "query",
    description: "分页读取工作区的个人配方",
    schema: obj(pagination, Object.keys(pagination)),
  },
  "riloom.authoring.recipe.get": {
    scope: "workspace",
    kind: "query",
    description: "读取一份已保存的制作配方",
    schema: obj({ recipeId: id }),
  },
  "riloom.authoring.recipe.save": {
    scope: "workspace",
    kind: "prepare",
    description: "验证工位依赖并保存配方，创建时使用版本 0",
    schema: obj({ recipe: recipeSchema, expectedVersion: int(0) }),
  },
  "riloom.authoring.recipe.delete": {
    scope: "workspace",
    kind: "maintenance",
    description: "移除指定版本的个人配方，不影响已有批次和候选",
    schema: obj({ recipeId: id, expectedVersion: int(1) }),
  },
  "riloom.authoring.recipe.plan": {
    scope: "project",
    kind: "query",
    description: "按当前工程和选定对象检查制作步骤、参数及预算",
    schema: run,
  },
  "riloom.authoring.recipe.run": {
    scope: "project",
    kind: "prepare",
    description: "基于指定修订启动多部件制作任务，成功后另存一份完整候选",
    schema: run,
  },
  "riloom.authoring.recipe.preview": {
    scope: "project",
    kind: "query",
    description: "查看已完成批次中指定步骤的模型和部件结果",
    schema: obj({ jobId: id, stepId: id }),
  },
  "riloom.authoring.recipe.runs": {
    scope: "project",
    kind: "query",
    description: "列出工程的配方批次与可恢复的制作进度",
    schema: obj(pagination, Object.keys(pagination)),
  },
} as const;

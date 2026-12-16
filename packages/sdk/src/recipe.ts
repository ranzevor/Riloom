import type {
  CommandRequest,
  RecipeRunArgs,
  StateHash,
  StationRecipe,
} from "@riloom/contracts";

export {
  recipeProtocol,
  stationProtocol,
  stationVersion,
  defaultRecipeBudget,
  recipeLimits,
} from "@riloom/contracts";
export type {
  StationRecipe,
  StationOperation,
  StationId,
  RecipePart,
  RecipeBinding,
  RecipeSourceBinding,
  RecipeStep,
  RecipePlan,
  RecipeRunArgs,
  RecipeSource,
  RecipeOrigin,
  RecipeJob,
  RecipeRunSummary,
  RecipeBudget,
  RecipeProgress,
  RecipeVisit,
  SavedRecipe,
} from "@riloom/contracts";

type Workspace = { workspaceId: string; requestId: string };
type Project = { projectId: string; requestId: string };
type Page = { limit?: number; cursor?: string };
type Batch = RecipeRunArgs &
  Project & {
    expectedRevision: number;
    expectedStateHash: StateHash;
    expectedStorageGeneration: string;
  };

function book<T extends Workspace>(action: string, input: T): CommandRequest {
  const { workspaceId, requestId, ...args } = input;
  return {
    workspaceId,
    requestId,
    command: "riloom.authoring.recipe." + action,
    commandVersion: "1.0.0",
    arguments: args,
  };
}
export const recipeStationsRequest = (
  input: Workspace & { protocolVersion?: string },
) => book("stations", input);
export const recipeListRequest = (input: Workspace & Page) =>
  book("list", input);
export const recipeGetRequest = (input: Workspace & { recipeId: string }) =>
  book("get", input);
export const recipeSaveRequest = (
  input: Workspace & { recipe: StationRecipe; expectedVersion: number },
) => book("save", input);
export const recipeDeleteRequest = (
  input: Workspace & { recipeId: string; expectedVersion: number },
) => book("delete", input);
export function recipePreviewRequest(
  input: Project & {
    jobId: string;
    stepId: string;
    expectedStorageGeneration?: string;
  },
): CommandRequest {
  const { projectId, requestId, jobId, stepId, expectedStorageGeneration } =
    input;
  return {
    projectId,
    requestId,
    command: "riloom.authoring.recipe.preview",
    commandVersion: "1.0.0",
    ...(expectedStorageGeneration !== undefined
      ? { expectedStorageGeneration }
      : {}),
    arguments: { jobId, stepId },
  };
}
export function recipeRunsRequest(input: Project & Page): CommandRequest {
  const { projectId, requestId, ...args } = input;
  return {
    projectId,
    requestId,
    command: "riloom.authoring.recipe.runs",
    commandVersion: "1.0.0",
    arguments: args,
  };
}
function batch(action: "plan" | "run", input: Batch): CommandRequest {
  const {
    projectId,
    requestId,
    expectedRevision,
    expectedStateHash,
    expectedStorageGeneration,
    ...args
  } = input;
  return {
    projectId,
    requestId,
    expectedRevision,
    expectedStateHash,
    expectedStorageGeneration,
    command: "riloom.authoring.recipe." + action,
    commandVersion: "1.0.0",
    arguments: args,
  };
}
export const recipePlanRequest = (input: Batch) => batch("plan", input);
export const recipeRunRequest = (input: Batch) => batch("run", input);

export function jobGetRequest(
  input: Project & { jobId: string },
): CommandRequest {
  const { projectId, requestId, jobId } = input;
  return {
    projectId,
    requestId,
    command: "riloom.job.get",
    commandVersion: "1.0.0",
    arguments: { jobId },
  };
}
export function jobControlRequest(
  action: "pause" | "cancel" | "resume",
  input: Project & {
    jobId: string;
    expectedJobVersion: number;
    expectedStorageGeneration: string;
  },
): CommandRequest {
  const {
    projectId,
    requestId,
    jobId,
    expectedJobVersion,
    expectedStorageGeneration,
  } = input;
  return {
    projectId,
    requestId,
    expectedJobVersion,
    expectedStorageGeneration,
    command: "riloom.job." + action,
    commandVersion: "1.0.0",
    arguments: { jobId },
  };
}

import type {
  CommandRequest,
  OpeningPrepareArgs,
  OpeningVisualReview,
  StateHash,
} from "@riloom/contracts";
export type {
  OpeningPrepareArgs,
  OpeningRecipe,
  OpeningRecord,
  OpeningCheck,
  OpeningSample,
  OpeningRange,
  OpeningSummary,
  OpeningVisualReview,
  OpeningProvenance,
} from "@riloom/contracts";

interface Scope {
  projectId: string;
  requestId: string;
  expectedStorageGeneration: string;
}
interface Target extends Scope {
  draftId: string;
  candidateId: string;
  expectedDraftVersion: number;
}
export function openingPrepareRequest(
  input: Scope & OpeningPrepareArgs,
): CommandRequest {
  const { projectId, requestId, expectedStorageGeneration, ...args } = input;
  return {
    projectId,
    requestId,
    expectedStorageGeneration,
    command: "riloom.authoring.opening.prepare",
    commandVersion: "1.0.0",
    arguments: args,
  };
}
export function openingReviewRequest(
  input: Target & { visualReview: OpeningVisualReview },
): CommandRequest {
  const {
    projectId,
    requestId,
    expectedStorageGeneration,
    expectedDraftVersion,
    ...args
  } = input;
  return {
    projectId,
    requestId,
    expectedStorageGeneration,
    expectedDraftVersion,
    command: "riloom.authoring.opening.review",
    commandVersion: "1.0.0",
    arguments: args,
  };
}
export function openingApplyRequest(
  input: Target & { expectedRevision: number; expectedStateHash: StateHash },
): CommandRequest {
  const {
    projectId,
    requestId,
    expectedStorageGeneration,
    expectedDraftVersion,
    expectedRevision,
    expectedStateHash,
    ...args
  } = input;
  return {
    projectId,
    requestId,
    expectedStorageGeneration,
    expectedDraftVersion,
    expectedRevision,
    expectedStateHash,
    command: "riloom.project.apply",
    commandVersion: "1.0.0",
    arguments: args,
  };
}

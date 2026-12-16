import type {
  CommandRequest,
  ConflictChoice,
  StateHash,
} from "@riloom/contracts";

export type {
  CandidateSummary,
  CandidateComparison,
  CandidateDifference,
  ComparisonKey,
  ComparisonPositions,
  ConflictChoice,
} from "@riloom/contracts";

interface Scope {
  projectId: string;
  requestId: string;
}
interface Source extends Scope {
  draftId: string;
  candidateId?: string;
}
interface Pinned extends Source {
  expectedDraftVersion: number;
  expectedRevision: number;
  expectedStateHash: StateHash;
  expectedStorageGeneration: string;
}

export function candidateListRequest(
  input: Scope & {
    limit?: number;
    cursor?: string;
    includeDrafts?: boolean;
    activeOnly?: boolean;
  },
): CommandRequest {
  const { projectId, requestId, ...args } = input;
  return {
    projectId,
    requestId,
    command: "riloom.project.listCandidates",
    commandVersion: "1.0.0",
    arguments: args,
  };
}

export function candidateCompareRequest(
  input: Source & {
    expectedDraftVersion?: number;
    expectedRevision?: number;
    expectedStateHash?: StateHash;
    expectedStorageGeneration?: string;
    choices?: ConflictChoice[];
    includeModels?: boolean;
  },
): CommandRequest {
  const {
    projectId,
    requestId,
    expectedDraftVersion,
    expectedRevision,
    expectedStateHash,
    expectedStorageGeneration,
    ...args
  } = input;
  return {
    projectId,
    requestId,
    command: "riloom.project.compareCandidate",
    commandVersion: "1.0.0",
    ...(expectedDraftVersion !== undefined ? { expectedDraftVersion } : {}),
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    ...(expectedStateHash !== undefined ? { expectedStateHash } : {}),
    ...(expectedStorageGeneration !== undefined
      ? { expectedStorageGeneration }
      : {}),
    arguments: args,
  };
}

function pinnedRequest(command: string, input: Pinned): CommandRequest {
  const {
    projectId,
    requestId,
    expectedDraftVersion,
    expectedRevision,
    expectedStateHash,
    expectedStorageGeneration,
    ...args
  } = input;
  return {
    command,
    commandVersion: "1.0.0",
    projectId,
    requestId,
    expectedDraftVersion,
    expectedRevision,
    expectedStateHash,
    expectedStorageGeneration,
    arguments: args,
  };
}
export function candidateReprepareRequest(
  input: Pinned & { editorId: string; choices: ConflictChoice[] },
): CommandRequest {
  return pinnedRequest("riloom.project.reprepareCandidate", input);
}
export function candidateApplyRequest(
  input: Pinned & { candidateId: string },
): CommandRequest {
  return pinnedRequest("riloom.project.apply", input);
}

import { randomUUID } from "node:crypto";
import {
  type Candidate,
  type CandidateComparison,
  type CandidateSummary,
  type Change,
  type CommandRequest,
  type ConflictChoice,
  type Draft,
  type ProjectModel,
  type ProjectState,
  RiloomError,
} from "@riloom/contracts";
import { compareChanges } from "@riloom/authoring";
import { canonicalJson, changeBlobs } from "@riloom/core";
import type { ProjectTransaction } from "./ports.js";
import { hashValue, sameHash } from "./preconditions.js";
import { matchesRecipeCandidate } from "./recipe-results.js";

export function publishCandidate(
  tx: ProjectTransaction,
  operationId: string,
  candidate: Candidate,
) {
  tx.saveCandidate(candidate);
  const { candidateId, draftId, draftVersion } = candidate;
  tx.addEvent("candidate.prepared", operationId, {
    candidateId,
    draftId,
    draftVersion,
    recordVersion: draftVersion,
    collectionVersion: tx.candidateSummaries(false).version,
  });
}

export function verifyRecipeCandidate(
  tx: ProjectTransaction,
  candidate: Candidate,
  draft: Draft,
) {
  const job = tx.recipeForCandidate(candidate.candidateId)?.job;
  if (!job && !candidate.recipe) return;
  // The batch owns the published version. Later edits belong to the draft alone.
  if (
    !job ||
    !matchesRecipeCandidate(job, candidate) ||
    candidate.draftId !== draft.draftId ||
    candidate.draftVersion > draft.draftVersion ||
    (candidate.draftVersion === draft.draftVersion &&
      canonicalJson(candidate.changes) !== canonicalJson(draft.changes))
  )
    throw new RiloomError("DATA_CORRUPT", "配方候选与批次或草稿记录不一致");
}

function readSource(tx: ProjectTransaction, request: CommandRequest) {
  const { draftId, candidateId } = request.arguments;
  const draft = tx.draft(draftId as string);
  if (!draft) throw new RiloomError("NOT_FOUND", "草稿不存在");
  const saved = candidateId ? tx.candidate(candidateId as string) : null;
  if (candidateId && (!saved || saved.draftId !== draft.draftId))
    throw new RiloomError("NOT_FOUND", "此草稿没有指定的候选");
  const changes = saved?.changes ?? draft.changes;
  const version = saved?.draftVersion ?? draft.draftVersion;
  if (
    request.expectedDraftVersion !== undefined &&
    request.expectedDraftVersion !== version
  )
    throw new RiloomError(
      "REVISION_CONFLICT",
      "所选草稿版本已更新，请重新比较",
      { draftVersion: draft.draftVersion },
    );
  if (saved) verifyRecipeCandidate(tx, saved, draft);
  const source: CandidateSummary = {
    ...(saved ? { candidateId: saved.candidateId } : {}),
    ...(saved?.recipe ? { recipe: saved.recipe } : {}),
    draftId: draft.draftId,
    draftVersion: version,
    currentDraftVersion: draft.draftVersion,
    draftStatus: draft.draftStatus,
    editorId: draft.editorId,
    kind: draft.kind ?? "editing",
    sourceRevision: saved?.sourceRevision ?? draft.baseRevision,
    changeCount: changes.length,
    status: saved?.status ?? "draft",
  };
  const base = tx.modelAt(source.sourceRevision);
  if (
    !sameHash(hashValue(base), draft.baseStateHash) ||
    (saved &&
      (saved.sourceRevision !== draft.baseRevision ||
        !sameHash(saved.sourceStateHash, draft.baseStateHash) ||
        (!draft.kind &&
          !saved.recipe &&
          version === draft.draftVersion &&
          canonicalJson(changes) !== canonicalJson(draft.changes))))
  )
    throw new RiloomError("DATA_CORRUPT", "候选来源与草稿记录不一致");
  return { base, source, changes };
}

function requireEditable(source: CandidateSummary) {
  if (
    source.draftStatus !== "editing" ||
    source.draftVersion !== source.currentDraftVersion ||
    source.status === "applied"
  )
    throw new RiloomError(
      "REVISION_CONFLICT",
      "此版本仅供对照，请选择最新的编辑中草稿",
      {
        draftId: source.draftId,
        draftVersion: source.currentDraftVersion,
        draftStatus: source.draftStatus,
      },
    );
  if (source.kind !== "editing")
    throw new RiloomError(
      "UNSUPPORTED_FEATURE",
      source.kind === "paint"
        ? "请在补画工位复用来源和返回图重新准备"
        : "请在衣口分层工位复验轨迹并重新准备",
      { draftId: source.draftId, kind: source.kind },
    );
}

export function compareCandidate(
  tx: ProjectTransaction,
  request: CommandRequest,
): CandidateComparison {
  const { revision, stateHash, storageGeneration, model: current } = tx.state();
  if (
    request.expectedStorageGeneration !== undefined &&
    request.expectedStorageGeneration !== storageGeneration
  )
    throw new RiloomError(
      "PERMISSION_DENIED",
      "工程存储已变化，请重新打开工程",
    );
  if (
    (request.expectedRevision !== undefined &&
      request.expectedRevision !== revision) ||
    (request.expectedStateHash &&
      !sameHash(request.expectedStateHash, stateHash))
  )
    throw new RiloomError(
      "REVISION_CONFLICT",
      "比较期间工程已变化，请重新比较",
      { revision },
    );
  const { base, source, changes } = readSource(tx, request);
  const review = compareChanges(
    base,
    current,
    changes,
    request.arguments.choices as ConflictChoice[] | undefined,
  );
  const result: CandidateComparison = {
    source,
    revision,
    stateHash,
    storageGeneration,
    differences: review.differences,
    preview: null,
    ...(request.arguments.includeModels
      ? { models: { base, current, candidate: review.candidate } }
      : {}),
  };
  try {
    requireEditable(source);
    result.preview = review.resolve().changes;
  } catch (error) {
    if (!(error instanceof RiloomError)) throw error;
    const { code, message, details } = error;
    result.issue = { code, message, details };
  }
  return result;
}

// Every emitted descriptor comes from the confirmed source, its base or
// the latest model. Choices carry no object values or unchecked blob refs.
function confirmedArtwork(base: ProjectModel, changes: Change[]): Change[] {
  return [
    ...changes,
    ...(base.assets ?? []).map((after) => ({
      type: "addAsset" as const,
      after,
    })),
    ...(base.groups ?? []).map((after) => ({
      type: "addGroup" as const,
      after,
    })),
    ...(base.drawItems ?? []).map((after) => ({
      type: "addDrawItem" as const,
      after,
    })),
  ];
}

export function reprepareCandidate(
  tx: ProjectTransaction,
  request: CommandRequest,
  state: ProjectState,
) {
  const { base, source, changes } = readSource(tx, request);
  requireEditable(source);
  const selected = compareChanges(
    base,
    state.model,
    changes,
    request.arguments.choices as ConflictChoice[],
  ).resolve();
  if (!selected.changes.length) return { source, fields: null };
  tx.requireBlobs(changeBlobs(selected.changes));
  return {
    source,
    fields: {
      draftId: randomUUID(),
      editorId: request.arguments.editorId as string,
      baseRevision: state.revision,
      baseStateHash: state.stateHash,
      editGeneration: 1,
      changes: selected.changes,
    },
    confirmed: confirmedArtwork(base, changes),
  };
}

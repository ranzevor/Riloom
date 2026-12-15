import {
  maxDraftChanges,
  geometryFormat,
  type CommandRequest,
  type GeometryPreparation,
  type Pose,
  type Draft,
  type ProjectModel,
  RiloomError,
} from "@riloom/contracts";
import { applyChanges } from "@riloom/core";
import { prepareGeometry } from "@riloom/authoring";
import { evaluatePose } from "@riloom/evaluation";
import type { ProjectTransaction } from "./ports.js";
import { hashValue, requireDraft, sameHash } from "./preconditions.js";

export function geometryDraft(tx: ProjectTransaction, request: CommandRequest) {
  const { baseRevision, baseStateHash, editorId, draftId, edits } =
    request.arguments as unknown as GeometryPreparation;
  const previous = tx.draft(draftId);
  if (previous) {
    requireDraft(tx, draftId, request.expectedDraftVersion);
    if (
      previous.kind !== undefined ||
      previous.editorId !== editorId ||
      previous.baseRevision !== baseRevision ||
      !sameHash(previous.baseStateHash, baseStateHash)
    )
      throw new RiloomError("REVISION_CONFLICT", "几何草稿和来源不一致", {
        draftId,
      });
  } else if (request.expectedDraftVersion !== 0)
    throw new RiloomError("REVISION_CONFLICT", "新几何草稿必须从版本零开始", {
      draftId,
    });
  const base = tx.modelAt(baseRevision);
  if (!sameHash(hashValue(base), baseStateHash))
    throw new RiloomError("REVISION_CONFLICT", "几何来源与修订不一致", {
      draftId,
    });
  const current = previous?.changes.length
    ? applyChanges(base, previous.changes).model
    : base;
  if (
    (previous?.changes.length ?? 0) +
      edits.length +
      Number(current.formatVersion < geometryFormat) >
    maxDraftChanges
  )
    throw new RiloomError(
      "INVALID_INPUT",
      "几何编辑超过草稿容量，请先应用当前草稿",
      { draftId, changes: [] },
    );
  const { changes, preview } = prepareGeometry(current, edits);
  return {
    preview,
    fields: {
      editorId,
      draftId,
      baseRevision,
      baseStateHash,
      changes: [...(previous?.changes ?? []), ...changes],
      editGeneration: (previous?.editGeneration ?? 0) + 1,
    },
  };
}

export function queryPose(tx: ProjectTransaction, request: CommandRequest) {
  const { pose, draftId, draftVersion } = request.arguments as {
    pose?: Pose;
    draftId?: string;
    draftVersion?: number;
  };
  if ((draftId === undefined) !== (draftVersion === undefined))
    throw new RiloomError("INVALID_INPUT", "预览草稿时请同时指定草稿和版本");
  const state = tx.state();
  let model: ProjectModel = state.model;
  let draft: Draft | undefined;
  if (draftId !== undefined) {
    draft = requireDraft(tx, draftId, draftVersion);
    const base = tx.modelAt(draft.baseRevision);
    if (!sameHash(hashValue(base), draft.baseStateHash))
      throw new RiloomError("DATA_CORRUPT", "姿态草稿基线不一致");
    model = draft.changes.length
      ? applyChanges(base, draft.changes).model
      : base;
  }
  return {
    revision: draft?.baseRevision ?? state.revision,
    stateHash: draft?.baseStateHash ?? state.stateHash,
    ...(draft
      ? { draftId: draft.draftId, draftVersion: draft.draftVersion }
      : {}),
    geometry: evaluatePose(model, pose),
  };
}

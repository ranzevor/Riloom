import {
  maxDraftChanges,
  geometryFormat,
  type CommandRequest,
  type GeometryPreparation,
  type LayerPreparation,
  type LayerSample,
  type BlobRef,
  type Pose,
  type Draft,
  type ProjectModel,
  RiloomError,
} from "@riloom/contracts";
import { applyChanges, workingPixels } from "@riloom/core";
import { prepareGeometry, prepareLayers } from "@riloom/authoring";
import {
  evaluatePose,
  evaluateScene,
  sampleComposite,
  sampleObjectMask,
  hitTest,
  activeMask,
  type PixelSource,
} from "@riloom/evaluation";
import type { ProjectTransaction } from "./ports.js";
import { hashValue, requireDraft, sameHash } from "./preconditions.js";

export function authoringDraft(
  tx: ProjectTransaction,
  request: CommandRequest,
) {
  const layerEdit = request.command === "riloom.authoring.layers.prepare";
  const args = request.arguments as unknown as
    GeometryPreparation | LayerPreparation;
  const { baseRevision, baseStateHash, editorId, draftId, edits } = args;
  const previous = tx.draft(draftId);
  if (previous) {
    requireDraft(tx, draftId, request.expectedDraftVersion);
    if (
      previous.kind !== undefined ||
      previous.editorId !== editorId ||
      previous.baseRevision !== baseRevision ||
      !sameHash(previous.baseStateHash, baseStateHash)
    )
      throw new RiloomError(
        "REVISION_CONFLICT",
        layerEdit ? "图层草稿和来源不一致" : "几何草稿和来源不一致",
        {
          draftId,
        },
      );
  } else if (request.expectedDraftVersion !== 0)
    throw new RiloomError(
      "REVISION_CONFLICT",
      layerEdit ? "新图层草稿必须从版本零开始" : "新几何草稿必须从版本零开始",
      {
        draftId,
      },
    );
  const base = tx.modelAt(baseRevision);
  if (!sameHash(hashValue(base), baseStateHash))
    throw new RiloomError(
      "REVISION_CONFLICT",
      layerEdit ? "图层来源与修订不一致" : "几何来源与修订不一致",
      {
        draftId,
      },
    );
  const current = previous?.changes.length
    ? applyChanges(base, previous.changes).model
    : base;
  if (
    !layerEdit &&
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
  const { changes, preview } = layerEdit
    ? prepareLayers(current, (args as LayerPreparation).edits)
    : prepareGeometry(current, (args as GeometryPreparation).edits);
  if ((previous?.changes.length ?? 0) + changes.length > maxDraftChanges)
    throw new RiloomError(
      "RESOURCE_LIMIT",
      "编辑超过草稿容量，请先应用现有草稿",
      { draftId, changes: [] },
    );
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

function previewSource(tx: ProjectTransaction, request: CommandRequest) {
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
    model,
    pose,
    source: {
      revision: draft?.baseRevision ?? state.revision,
      stateHash: draft?.baseStateHash ?? state.stateHash,
      ...(draft
        ? { draftId: draft.draftId, draftVersion: draft.draftVersion }
        : {}),
    },
  };
}
export function queryPose(tx: ProjectTransaction, request: CommandRequest) {
  const { model, pose, source } = previewSource(tx, request);
  return { ...source, geometry: evaluatePose(model, pose) };
}

export function queryLayers(tx: ProjectTransaction, request: CommandRequest) {
  const { model, source, pose } = previewSource(tx, request);
  const { x, y, targetId } = request.arguments as unknown as LayerSample;
  const scene = evaluateScene(model, pose);
  const groups = model.groups ?? [];
  const assets = new Map(model.assets?.map((a) => [a.id, a]));
  const sources = new Map<string, PixelSource>(),
    planes = new Map<string, Uint8Array>();
  const read = (ref: BlobRef) => {
    const key = ref.hash.digest;
    if (!planes.has(key)) planes.set(key, tx.readBlob(ref));
    return planes.get(key)!;
  };
  for (const node of [...scene.items, ...groups]) {
    const plane = activeMask(node)?.coverage;
    if (plane) read(plane);
    if ("assetId" in node && !sources.has(node.assetId)) {
      const asset = assets.get(node.assetId)!;
      sources.set(asset.id, { asset, data: read(workingPixels(asset)) });
    }
  }
  const clipBaseId =
    targetId &&
    (
      scene.items.find((n) => n.id === targetId) ??
      groups.find((n) => n.id === targetId)
    )?.clipBaseId;
  return {
    ...source,
    x,
    y,
    ...(clipBaseId && targetId
      ? {
          clipBaseId,
          clipCoverage: sampleObjectMask(
            scene,
            groups,
            sources,
            planes,
            x,
            y,
            targetId,
            "clip",
          ),
        }
      : {}),
    pose: scene.pose,
    rgba: sampleComposite(
      scene.items,
      sources,
      x,
      y,
      groups,
      planes,
      undefined,
      scene,
    ),
    drawingId: hitTest(
      scene.items,
      sources,
      x,
      y,
      groups,
      planes,
      undefined,
      scene,
    ),
    ...(targetId
      ? {
          targetId,
          coverage: sampleObjectMask(
            scene,
            groups,
            sources,
            planes,
            x,
            y,
            targetId,
          ),
        }
      : {}),
  };
}

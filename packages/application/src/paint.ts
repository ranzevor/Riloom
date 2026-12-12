import { createHash, randomUUID } from "node:crypto";
import {
  paintEngine,
  paintOutput,
  paintPartBytes,
  RiloomError,
  type PaintPreparation,
  type PaintPrepareArgs,
  type PaintJob,
  type Draft,
  type PaintResult,
  type Asset,
  type BlobRef,
  type ProjectState,
  type ProjectModel,
  type CommandRequest,
  type Change,
  type Candidate,
} from "@riloom/contracts";
import {
  applyChanges,
  canonicalJson,
  workingPixels,
  paintBlobs,
  changeBlobs,
} from "@riloom/core";
import {
  paintDependencies,
  paintSource,
  paintSourceChanges,
} from "@riloom/authoring";
import { hashValue, sameHash, requireDraft } from "./preconditions.js";
import type { ProjectTransaction } from "./ports.js";
import type {
  PaintWork,
  PaintWorkResult,
  PaintAssembly,
} from "./paint-work.js";

export type PaintDraft = Draft & {
  kind: "paint";
  paintPreparation: PaintPreparation;
};
export function requirePaintDraft(
  tx: ProjectTransaction,
  id: string,
  version: number,
) {
  const draft = requireDraft(tx, id, version);
  if (draft.kind !== "paint" || !draft.paintPreparation)
    throw new RiloomError("INVALID_INPUT", "请指定已准备的补画草稿", {
      draftId: id,
    });
  return draft as PaintDraft;
}
export function paintInfo(
  tx: ProjectTransaction,
  draft: Draft,
  base: ProjectModel,
) {
  if (!draft.paintPreparation) return {};
  const current = tx.state();
  return {
    sourceChanges: paintSourceChanges(
      base,
      current.model,
      draft.paintPreparation.drawItemId,
    ),
    returnAssetRefs: tx.paintReturns(draft.draftId),
    jobs: tx.paintJobs(draft.draftId),
    ...(draft.paintResult
      ? { candidate: tx.candidate(draft.paintResult.candidateId) }
      : {}),
  };
}
function requireRevision(
  state: ProjectState,
  revision: number,
  hash: ProjectState["stateHash"],
  changes: string[] = [],
) {
  if (state.revision !== revision || !sameHash(state.stateHash, hash))
    throw new RiloomError(
      "REVISION_CONFLICT",
      "工程已变化，请核对补画来源后重新准备",
      {
        revision: state.revision,
        stateHash: state.stateHash,
        sourceChanges: changes,
      },
    );
}
function prepareSource(tx: ProjectTransaction, args: PaintPrepareArgs) {
  const state = tx.state();
  requireRevision(state, args.sourceRevision, args.sourceStateHash);
  const source = paintSource(state.model, args.drawItemId);
  const output = paintOutput(source.asset.bitDepth);
  if (args.output && canonicalJson(args.output) !== canonicalJson(output))
    throw new RiloomError("INVALID_INPUT", "编辑副本应沿用当前工作像素格式", {
      expected: output.format,
      actual: args.output.format,
    });
  return { source, output };
}

function requireReturn(tx: ProjectTransaction, draftId: string, ref: BlobRef) {
  if (
    !tx
      .paintReturns(draftId)
      .some((item) => sameHash(item.hash, ref.hash) && item.bytes === ref.bytes)
  )
    throw new RiloomError("INVALID_INPUT", "请先为本次补画登记返回文件", {
      draftId,
    });
}

export function checkPaintSource(tx: ProjectTransaction, draft: PaintDraft) {
  const state = tx.state();
  const prep = draft.paintPreparation;
  if (
    state.revision !== draft.baseRevision ||
    !sameHash(state.stateHash, draft.baseStateHash)
  )
    requireRevision(
      state,
      draft.baseRevision,
      draft.baseStateHash,
      paintSourceChanges(
        tx.modelAt(draft.baseRevision),
        state.model,
        prep.drawItemId,
      ),
    );
  const source = paintSource(state.model, prep.drawItemId);
  validatePreparation(draft, state.model);
  return { state, source };
}
export function validatePreparation(draft: Draft, model: ProjectModel) {
  const prep = draft.paintPreparation;
  if (
    !prep ||
    draft.kind !== "paint" ||
    draft.baseRevision !== prep.sourceRevision ||
    !sameHash(draft.baseStateHash, prep.sourceStateHash) ||
    prep.engine !== paintEngine
  )
    throw new RiloomError("DATA_CORRUPT", "补画准备与草稿来源不符");
  const source = paintSource(model, prep.drawItemId);
  const size = source.frame.width * source.frame.height;
  if (
    source.asset.id !== prep.sourceAssetId ||
    !sameHash(hashValue(paintDependencies(source)), prep.dependencyHash) ||
    canonicalJson(prep.sourcePixels) !==
      canonicalJson(workingPixels(source.asset)) ||
    canonicalJson(prep.frame) !== canonicalJson(source.frame) ||
    canonicalJson(prep.output) !==
      canonicalJson(paintOutput(source.asset.bitDepth)) ||
    prep.editableMaskRef.bytes !== size ||
    prep.protectedMaskRef.bytes !== size ||
    !Number.isSafeInteger(prep.editablePixels) ||
    !Number.isSafeInteger(prep.protectedPixels) ||
    prep.editablePixels < 1 ||
    prep.protectedPixels < 0 ||
    prep.editablePixels + prep.protectedPixels > size
  )
    throw new RiloomError("DATA_CORRUPT", "补画准备的素材、画框或选区无效");
  return prep;
}

// Read pixels before dispatch. The worker owns no database connection.
export function paintWork(
  tx: ProjectTransaction,
  request: CommandRequest,
): PaintWork {
  if (request.command === "riloom.authoring.paint.prepare") {
    const args = request.arguments as unknown as PaintPrepareArgs;
    const { source } = prepareSource(tx, args);
    if (!args.selection)
      throw new RiloomError("INVALID_INPUT", "请选择补画范围");
    return {
      format: "paint",
      action: "prepare",
      source: tx.readBlob(workingPixels(source.asset)),
      name: source.drawing.name,
      frame: source.frame,
      bitDepth: source.asset.bitDepth,
      selection: args.selection,
    };
  }
  const draft = requirePaintDraft(
    tx,
    request.arguments.draftId as string,
    request.expectedDraftVersion!,
  );
  const ref = request.arguments.returnAssetRef as BlobRef;
  requireReturn(tx, draft.draftId, ref);
  return loadReturn(tx, draft, { ref });
}

export function loadReturn(
  tx: ProjectTransaction,
  draft: PaintDraft,
  from: { ref: BlobRef } | { job: PaintJob },
): PaintWork {
  const { source } = checkPaintSource(tx, draft);
  const prep = draft.paintPreparation;
  const common = {
    format: "paint" as const,
    name: source.drawing.name,
    frame: source.frame,
    bitDepth: source.asset.bitDepth,
    source: tx.readBlob(prep.sourcePixels),
    masks: {
      editable: tx.readBlob(prep.editableMaskRef),
      protected: tx.readBlob(prep.protectedMaskRef),
    },
  };
  if ("job" in from) {
    const { provider, budget, authorizedInputs } = from.job.inputs;
    if (
      canonicalJson(authorizedInputs.editImageRef) !==
      canonicalJson(prep.editImageRef)
    )
      throw new RiloomError("PERMISSION_DENIED", "编辑副本与授权输入不符");
    return {
      ...common,
      action: "provide",
      provider,
      budget,
      editImage: tx.readBlob(prep.editImageRef),
    };
  }
  return { ...common, action: "receive", returned: tx.readBlob(from.ref) };
}
export interface PaintPublication {
  storageGeneration: string;
  paint: PaintWorkResult;
}
export function preparePaint(
  tx: ProjectTransaction,
  request: CommandRequest,
  operationId: string,
  result?: PaintWorkResult,
) {
  const args = request.arguments as unknown as PaintPrepareArgs;
  const { source, output } = prepareSource(tx, args);
  const { drawItemId, sourceRevision, sourceStateHash, editorId, reuse } = args;
  const draftId = randomUUID();
  let prep: PaintPreparation;
  if (reuse) {
    const prior = requirePaintDraft(tx, reuse.draftId, reuse.draftVersion);
    const original = prior.paintPreparation;
    const base = tx.modelAt(prior.baseRevision);
    validatePreparation(prior, base);
    const changes = paintSourceChanges(
      base,
      tx.state().model,
      original.drawItemId,
    );
    if (original.drawItemId !== drawItemId) changes.push("所选绘画");
    if (changes.length)
      throw new RiloomError(
        "REVISION_CONFLICT",
        "补画来源已变化，请重新选择范围",
        { sourceChanges: changes },
      );
    tx.requireBlobs(paintBlobs(original));
    if (reuse.returnAssetRef) {
      requireReturn(tx, prior.draftId, reuse.returnAssetRef);
      tx.requireBlobs([reuse.returnAssetRef]);
    }
    prep = { ...original, sourceRevision, sourceStateHash };
  } else {
    if (result?.kind !== "paint-export")
      throw new RiloomError("INTERNAL_ERROR", "缺少补画准备结果");
    prep = {
      engine: paintEngine,
      sourceRevision,
      sourceStateHash,
      drawItemId,
      frame: source.frame,
      output,
      sourceAssetId: source.asset.id,
      sourcePixels: workingPixels(source.asset),
      dependencyHash: hashValue(paintDependencies(source)),
      editablePixels: result.editablePixels,
      protectedPixels: result.protectedPixels,
      editableMaskRef: tx.putBlob(result.masks.editable),
      protectedMaskRef: tx.putBlob(result.masks.protected),
      editImageRef: tx.putBlob(result.editImage),
      selectionPreviewRef: tx.putBlob(result.selectionPreview),
    };
  }
  const draft: PaintDraft = {
    projectId: request.projectId!,
    draftId,
    editorId,
    kind: "paint",
    paintPreparation: prep,
    baseRevision: sourceRevision,
    baseStateHash: sourceStateHash,
    draftVersion: 1,
    editGeneration: 1,
    draftStatus: "editing",
    changes: [],
    inverseChanges: [],
  };
  tx.saveDraft(draft);
  if (reuse?.returnAssetRef)
    tx.registerPaintReturn(draftId, reuse.returnAssetRef);
  tx.addEvent("draft.saved", operationId, {
    draftId,
    draftVersion: 1,
    kind: "paint",
  });
  return {
    draft,
    draftId,
    draftVersion: 1,
    paintPreparation: prep,
    editImageRef: prep.editImageRef,
    selectionPreviewRef: prep.selectionPreviewRef,
    ...(reuse?.returnAssetRef ? { returnAssetRef: reuse.returnAssetRef } : {}),
  };
}
export function registerPaintReturn(
  tx: ProjectTransaction,
  request: CommandRequest,
  operationId: string,
) {
  const { draftId, pngBase64, upload } = request.arguments as {
    draftId: string;
    pngBase64: string;
    upload?: { ref: BlobRef; offset: number };
  };
  const draft = requirePaintDraft(tx, draftId, request.expectedDraftVersion!);
  const part = Buffer.from(pngBase64, "base64");
  if (
    part.toString("base64") !== pngBase64 ||
    !part.length ||
    part.length > paintPartBytes
  )
    throw new RiloomError("INVALID_INPUT", "补画文件分段编码或大小无效");
  let data: Uint8Array = part;
  if (upload) {
    const { ref, offset } = upload;
    const nextOffset = offset + part.length;
    if (
      offset % paintPartBytes !== 0 ||
      nextOffset !== Math.min(offset + paintPartBytes, ref.bytes)
    )
      throw new RiloomError("INVALID_INPUT", "补画文件分段位置或长度不符");
    const assembled = tx.stagePaintPart(
      draftId,
      draft.draftVersion,
      ref,
      offset,
      part,
    );
    if (!assembled)
      return { draftId, draftVersion: draft.draftVersion, nextOffset };
    if (
      assembled.length !== ref.bytes ||
      createHash("sha256").update(assembled).digest("hex") !== ref.hash.digest
    )
      throw new RiloomError("INVALID_INPUT", "补画文件分段与完整内容不一致");
    data = assembled;
  }
  const returnAssetRef = tx.putBlob(data);
  tx.registerPaintReturn(draftId, returnAssetRef);
  tx.addEvent("paint.return.registered", operationId, {
    draftId,
    returnAssetRef,
  });
  return {
    draftId,
    draftVersion: draft.draftVersion,
    returnAssetRef,
    nextOffset: data.length,
  };
}

export function receivePaint(
  tx: ProjectTransaction,
  request: CommandRequest,
  operationId: string,
  result?: PaintWorkResult,
) {
  const draft = requirePaintDraft(
    tx,
    request.arguments.draftId as string,
    request.expectedDraftVersion!,
  );
  const ref = request.arguments.returnAssetRef as BlobRef;
  requireReturn(tx, draft.draftId, ref);
  if (result?.kind !== "paint-assembly" || result.generated)
    throw new RiloomError("INTERNAL_ERROR", "缺少返回图处理结果");
  return publishPaint(tx, draft, operationId, ref, result);
}
function replacement(model: ProjectModel, id: string, asset: Asset): Change[] {
  const { drawing } = paintSource(model, id);
  const changes: Change[] = [];
  if (model.formatVersion < "1.5.0")
    changes.push({
      type: "setFormat",
      before: model.formatVersion,
      after: "1.5.0",
    });
  changes.push(
    { type: "addAsset", after: asset },
    {
      type: "updateDrawItem",
      before: drawing,
      after: { ...drawing, assetId: asset.id },
    },
  );
  return changes;
}
export function publishPaint(
  tx: ProjectTransaction,
  draft: PaintDraft,
  operationId: string,
  returnAssetRef: BlobRef,
  result: PaintAssembly,
  jobId?: string,
) {
  const { state, source } = checkPaintSource(tx, draft);
  const { draftId, paintPreparation: prep } = draft;
  const candidateId = randomUUID(),
    draftVersion = draft.draftVersion + 1;
  const differenceRef = tx.putBlob(result.difference),
    finalImageRef = tx.putBlob(result.finalImage);
  const asset: Asset = {
    id: randomUUID(),
    name: source.asset.name,
    width: source.asset.width,
    height: source.asset.height,
    bitDepth: source.asset.bitDepth,
    colorSpace: "srgb",
    colorSource: "srgb-chunk",
    source: finalImageRef,
    pixels: tx.putBlob(result.pixels),
    paint: { ...prep, draftId, returnAssetRef, differenceRef },
  };
  const changes = replacement(state.model, prep.drawItemId, asset);
  const { inverse } = applyChanges(state.model, changes);
  const paintResult: PaintResult = {
    candidateId,
    ...result.stats,
    finalImageRef,
    differenceRef,
    returnAssetRef,
    ...(jobId ? { jobId } : {}),
  };
  const saved: PaintDraft = {
    ...draft,
    draftVersion,
    editGeneration: draft.editGeneration + 1,
    changes,
    inverseChanges: inverse,
    paintResult,
  };
  const candidate: Candidate = {
    candidateId,
    draftId,
    draftVersion,
    sourceRevision: state.revision,
    sourceStateHash: state.stateHash,
    changes,
    inverseChanges: inverse,
    status: "ready",
  };
  tx.saveDraft(saved);
  tx.saveCandidate(candidate);
  tx.addEvent("draft.saved", operationId, {
    draftId,
    draftVersion,
    kind: "paint",
  });
  tx.addEvent("candidate.prepared", operationId, {
    candidateId,
    draftId,
    draftVersion,
  });
  return {
    draft: saved,
    draftId,
    draftVersion,
    candidate,
    asset,
    paintResult,
    finalImageRef,
    differenceRef,
    returnAssetRef,
  };
}

// A stored candidate may predate a later return to the same preparation.
export function validatePaintCandidate(
  tx: ProjectTransaction,
  draft: Draft,
  candidate: Candidate,
  model: ProjectModel,
) {
  const prep = validatePreparation(draft, model);
  const add = candidate.changes.find((c) => c.type === "addAsset");
  const asset = add?.after;
  if (
    !asset?.paint ||
    draft.draftId !== candidate.draftId ||
    draft.baseRevision !== candidate.sourceRevision ||
    !sameHash(candidate.sourceStateHash, draft.baseStateHash) ||
    candidate.draftVersion < 2 ||
    asset.paint.draftId !== draft.draftId ||
    canonicalJson(candidate.changes) !==
      canonicalJson(replacement(model, prep.drawItemId, asset)) ||
    canonicalJson(asset.paint) !==
      canonicalJson({
        ...prep,
        draftId: draft.draftId,
        returnAssetRef: asset.paint.returnAssetRef,
        differenceRef: asset.paint.differenceRef,
      })
  )
    throw new RiloomError("DATA_CORRUPT", "补画候选与原准备不一致");
  requireReturn(tx, draft.draftId, asset.paint.returnAssetRef);
  if (
    candidate.draftVersion ===
    draft.draftVersion - (draft.draftStatus === "editing" ? 0 : 1)
  ) {
    const result = draft.paintResult;
    if (
      result?.candidateId !== candidate.candidateId ||
      canonicalJson(candidate.changes) !== canonicalJson(draft.changes) ||
      canonicalJson(asset.source) !== canonicalJson(result.finalImageRef) ||
      canonicalJson(asset.paint.returnAssetRef) !==
        canonicalJson(result.returnAssetRef) ||
      canonicalJson(asset.paint.differenceRef) !==
        canonicalJson(result.differenceRef)
    )
      throw new RiloomError("DATA_CORRUPT", "补画草稿与最终差异不一致");
  }
}
export function currentPaintCandidate(tx: ProjectTransaction, draft: Draft) {
  const candidate =
    draft.paintResult && tx.candidate(draft.paintResult.candidateId);
  if (!candidate) throw new RiloomError("INVALID_INPUT", "请先导入补画结果");
  if (
    candidate.draftVersion !== draft.draftVersion ||
    candidate.status !== "ready"
  )
    throw new RiloomError("REVISION_CONFLICT", "补画候选版本已变化");
  validatePaintCandidate(tx, draft, candidate, tx.modelAt(draft.baseRevision));
  tx.requireBlobs(changeBlobs(candidate.changes));
  return candidate;
}

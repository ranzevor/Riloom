import { publishCandidate } from "./comparison.js";
import { createHash, randomUUID } from "node:crypto";
import {
  openingEngine,
  RiloomError,
  validateRequest,
  type Asset,
  type BlobRef,
  type Candidate,
  type CommandRequest,
  type Draft,
  type OpeningPrepareArgs,
  type OpeningRecipe,
  type OpeningRecord,
  type OpeningSummary,
  type OpeningCheck,
  type OpeningVisualReview,
  type ProjectModel,
  type StateHash,
} from "@riloom/contracts";
import {
  applyChanges,
  canonicalJson,
  workingPixels,
  maskScope,
} from "@riloom/core";
import {
  openingSources,
  replayAxes,
  replayParameters,
  openingSourceChanges,
  openingChanges,
  splitOpening,
  checkOpening,
  inspectOpeningSurface,
} from "@riloom/authoring";
import { encodeRgbaPng, decodePaintPng } from "@riloom/image";
import { hashValue, sameHash, requireDraft } from "./preconditions.js";
import type { ProjectTransaction } from "./ports.js";

function priorCheck(
  tx: ProjectTransaction,
  recipe: OpeningRecipe,
): OpeningCheck | null {
  if (!recipe.repair) return null;
  const { draftId, backId } = recipe.repair;
  const prior = tx.draft(draftId);
  const record = prior?.opening;
  if (
    !prior ||
    prior.kind !== "opening" ||
    prior.draftStatus !== "applied" ||
    !record ||
    record.frontId !== recipe.fabricId ||
    record.bodyId !== recipe.bodyId ||
    record.backId !== backId
  )
    throw new RiloomError(
      "REVISION_CONFLICT",
      "请从同一组已应用的前后沿和中间绘画调整衣口",
      { objectId: recipe.fabricId, bodyId: recipe.bodyId, backId, changes: [] },
    );
  return record.check;
}
interface Source {
  replay: OpeningCheck | null;
  base: ProjectModel;
  recipe: OpeningRecipe;
  sourceRevision: number;
  sourceStateHash: StateHash;
}
export interface OpeningWork extends Source {
  format: "opening";
  draftId: string;
  name: string;
  masks: Map<string, Uint8Array>;
  source: Uint8Array;
}
type Part = { pixels: Uint8Array; png: Uint8Array };
type Stats = ReturnType<typeof splitOpening>["stats"];
export interface OpeningProduct {
  kind: "opening-result";
  draftId: string;
  back: Part;
  front: Part;
  stats: Stats;
  check: OpeningCheck;
}
export interface OpeningPublication {
  storageGeneration: string;
  opening: OpeningProduct;
}
function sourceFor(tx: ProjectTransaction, args: OpeningPrepareArgs): Source {
  const { sourceRevision, sourceStateHash, reuse } = args;
  const base = tx.modelAt(sourceRevision);
  if (!sameHash(hashValue(base), sourceStateHash))
    throw new RiloomError("REVISION_CONFLICT", "衣口来源修订与工程记录不一致", {
      sourceRevision,
      changes: [],
    });
  let recipe = args.recipe;
  if (reuse) {
    const old = requireDraft(tx, reuse.draftId, reuse.draftVersion);
    if (old.kind !== "opening" || !old.opening)
      throw new RiloomError("INVALID_INPUT", "请指定原衣口草稿");
    recipe = old.opening.recipe;
    const sourceChanges = openingSourceChanges(
      tx.modelAt(old.baseRevision),
      base,
      recipe,
      old.opening.check.replayAxes,
    );
    if (sourceChanges.length)
      throw new RiloomError(
        "REVISION_CONFLICT",
        "衣口来源已变化，请核对差异后重新选择分层范围",
        { draftId: old.draftId, sourceChanges, changes: [] },
      );
  }
  if (!recipe) throw new RiloomError("INVALID_INPUT", "缺少衣口分层配置");
  return {
    base,
    recipe,
    sourceRevision,
    sourceStateHash,
    replay: priorCheck(tx, recipe),
  };
}
function coverage(
  tx: ProjectTransaction,
  base: ProjectModel,
  recipe: OpeningRecipe,
) {
  const { fabric, rear } = openingSources(base, recipe);
  const masks = new Map<string, Uint8Array>();
  if (!fabric.geometry && !rear?.geometry) return masks;
  const scope = maskScope(base, [
    recipe.fabricId,
    ...(recipe.repair ? [recipe.repair.backId] : []),
  ]);
  const assets = new Map(base.assets?.map((a) => [a.id, a]));
  const read = (ref: BlobRef) => {
    if (!masks.has(ref.hash.digest))
      masks.set(ref.hash.digest, tx.readBlob(ref));
  };
  for (const id of scope.gates) {
    const node = scope.nodes.get(id)!;
    const mask = node.mask;
    if (mask?.coverage && !mask.disabled && mask.density > 0)
      read(mask.coverage);
    if (scope.local.has(id) && "assetId" in node)
      read(workingPixels(assets.get(node.assetId)!));
  }
  return masks;
}
export function openingWork(
  tx: ProjectTransaction,
  request: CommandRequest,
): OpeningWork {
  const input = sourceFor(
    tx,
    request.arguments as unknown as OpeningPrepareArgs,
  );
  const { material } = openingSources(input.base, input.recipe);
  return {
    ...input,
    format: "opening",
    name: material.name,
    draftId: randomUUID(),
    masks: coverage(tx, input.base, input.recipe),
    source: tx.readBlob(workingPixels(material)),
  };
}

function reference(bytes: Uint8Array): BlobRef {
  return {
    bytes: bytes.byteLength,
    hash: {
      algorithm: "sha256",
      digest: createHash("sha256").update(bytes).digest("hex"),
    },
  };
}
type PartRefs = { source: BlobRef; pixels: BlobRef };
function plan(input: Source, draftId: string, back: PartRefs, front: PartRefs) {
  const { base, recipe, sourceRevision, sourceStateHash } = input;
  const sources = openingSources(base, recipe);
  const { material: asset } = sources;
  const backId = recipe.repair?.backId ?? draftId + "-drawing";
  const recipeHash = hashValue(recipe),
    dependencyHash = hashValue(
      input.replay
        ? {
            sources,
            priorRanges: input.replay.ranges,
            priorParameters: replayParameters(base, replayAxes(input.replay)),
          }
        : sources,
    );
  const part = (side: "back" | "front", refs: PartRefs): Asset => ({
    ...refs,
    id: draftId + "-" + side,
    name:
      Array.from(asset.name).slice(0, 114).join("") +
      (side === "front" ? " · 前沿" : " · 后沿"),
    width: asset.width,
    height: asset.height,
    bitDepth: asset.bitDepth,
    colorSpace: "srgb",
    colorSource: "srgb-chunk",
    opening: {
      engine: openingEngine,
      side,
      draftId,
      sourceRevision,
      sourceStateHash,
      sourceAssetId: asset.id,
      sourcePixels: workingPixels(asset),
      sourceFile: asset.source,
      dependencyHash,
      recipeHash,
      fabricId: recipe.fabricId,
      bodyId: recipe.bodyId,
      backId,
    },
  });
  const changes = openingChanges(
    base,
    recipe,
    backId,
    part("back", back),
    part("front", front),
  );
  const { model, inverse } = applyChanges(base, changes);
  return { model, changes, inverse, backId, dependencyHash, recipeHash };
}
export function computeOpening(input: OpeningWork): OpeningProduct {
  const { material: asset } = openingSources(input.base, input.recipe);
  const split = splitOpening(input.source, asset, asset.bitDepth, input.recipe);
  const encode = (pixels: Uint8Array): Part => ({
    pixels,
    png: encodeRgbaPng(asset, asset.bitDepth, pixels),
  });
  const back = encode(split.back),
    front = encode(split.front);
  const refs = (part: Part) => ({
    source: reference(part.png),
    pixels: reference(part.pixels),
  });
  const { model, backId } = plan(input, input.draftId, refs(back), refs(front));
  const inspect = inspectOpeningSurface(
    model,
    input.recipe,
    backId,
    asset,
    input.source,
    split,
    input.masks,
  );
  const check = checkOpening(
    model,
    input.recipe,
    backId,
    input.replay,
    inspect,
  );
  return {
    kind: "opening-result",
    draftId: input.draftId,
    back,
    front,
    check,
    stats: split.stats,
  };
}
function summary(
  result: Pick<
    ReturnType<typeof plan>,
    "backId" | "dependencyHash" | "recipeHash"
  >,
  recipe: OpeningRecipe,
  stats: Stats,
  visualReview: OpeningVisualReview,
): OpeningSummary {
  return {
    engine: openingEngine,
    dependencyHash: result.dependencyHash,
    recipeHash: result.recipeHash,
    visualReview,
    backId: result.backId,
    frontId: recipe.fabricId,
    bodyId: recipe.bodyId,
    ...stats,
  };
}

export function publishOpening(
  tx: ProjectTransaction,
  request: CommandRequest,
  operationId: string,
  output?: OpeningProduct,
) {
  if (!output) throw new RiloomError("INTERNAL_ERROR", "缺少衣口计算结果");
  const args = request.arguments as unknown as OpeningPrepareArgs;
  const input = sourceFor(tx, args);
  const { draftId, stats, check } = output;
  const put = ({ pixels, png }: Part) => ({
    source: tx.putBlob(png),
    pixels: tx.putBlob(pixels),
  });
  const back = put(output.back),
    front = put(output.front);
  const result = plan(input, draftId, back, front);
  const info = summary(result, input.recipe, stats, "unreviewed");
  const candidateId = randomUUID();
  const shared = {
    draftId,
    draftVersion: 1,
    changes: result.changes,
    inverseChanges: result.inverse,
  };
  const draft: Draft = {
    ...shared,
    projectId: input.base.projectId,
    editorId: args.editorId,
    baseRevision: args.sourceRevision,
    baseStateHash: args.sourceStateHash,
    editGeneration: 1,
    draftStatus: "editing",
    kind: "opening",
    opening: { ...info, recipe: input.recipe, candidateId, check },
  };
  const candidate: Candidate = {
    ...shared,
    candidateId,
    sourceRevision: args.sourceRevision,
    sourceStateHash: args.sourceStateHash,
    status: "ready",
    opening: info,
  };
  tx.saveDraft(draft);
  tx.addEvent("draft.saved", operationId, { draftId, draftVersion: 1 });
  publishCandidate(tx, operationId, candidate);
  return {
    draft,
    candidate,
    backImageRef: back.source,
    frontImageRef: front.source,
    sourceChanges: openingSourceChanges(
      input.base,
      tx.state().model,
      input.recipe,
      check.replayAxes,
    ),
  };
}

function corrupt(id: string): never {
  throw new RiloomError("DATA_CORRUPT", "衣口候选、分层来源或采样记录不一致", {
    draftId: id,
    changes: [],
  });
}
export function openingCandidate(
  tx: ProjectTransaction,
  draft: Draft,
): Candidate {
  const candidate = draft.opening && tx.candidate(draft.opening.candidateId);
  if (
    draft.kind !== "opening" ||
    !candidate ||
    !candidate.opening ||
    candidate.draftId !== draft.draftId ||
    candidate.draftVersion !==
      draft.draftVersion - Number(draft.draftStatus !== "editing") ||
    candidate.status !==
      (draft.draftStatus === "applied" ? "applied" : "ready") ||
    candidate.sourceRevision !== draft.baseRevision ||
    !sameHash(candidate.sourceStateHash, draft.baseStateHash)
  )
    corrupt(draft.draftId);
  return candidate;
}

export function openingInfo(
  tx: ProjectTransaction,
  draft: Draft,
  base: ProjectModel,
) {
  if (draft.kind !== "opening" || !draft.opening) return {};
  return {
    candidate: openingCandidate(tx, draft),
    sourceChanges: openingSourceChanges(
      base,
      tx.state().model,
      draft.opening.recipe,
      draft.opening.check.replayAxes,
    ),
  };
}

export function reviewOpening(
  tx: ProjectTransaction,
  request: CommandRequest,
  operationId: string,
) {
  const { draftId, candidateId, visualReview } = request.arguments as {
    draftId: string;
    candidateId: string;
    visualReview: OpeningVisualReview;
  };
  const draft = requireDraft(tx, draftId, request.expectedDraftVersion);
  if (
    draft.kind !== "opening" ||
    !draft.opening ||
    draft.opening.candidateId !== candidateId
  )
    throw new RiloomError("REVISION_CONFLICT", "请核对要评审的衣口候选", {
      draftId,
      candidateId,
    });
  const candidate = openingCandidate(tx, draft);
  draft.opening.visualReview = visualReview;
  candidate.opening!.visualReview = visualReview;
  draft.draftVersion++;
  candidate.draftVersion = draft.draftVersion;
  tx.saveCandidate(candidate);
  tx.saveDraft(draft);
  tx.addEvent("opening.reviewed", operationId, {
    draftId,
    candidateId,
    visualReview,
    draftVersion: draft.draftVersion,
  });
  return { draft, candidate };
}

// Reconstruct the split from its actual base on apply and backup validation.
// Check decoded samples, not the byte layout of a particular zlib build.
export function validateOpeningCandidate(
  tx: ProjectTransaction,
  draft: Draft,
  candidate: Candidate,
  base: ProjectModel,
) {
  const { draftId, opening } = draft;
  if (
    !base ||
    !opening ||
    draft.kind !== "opening" ||
    draft.paintPreparation ||
    draft.paintResult ||
    opening.candidateId !== candidate.candidateId ||
    !sameHash(hashValue(base), draft.baseStateHash) ||
    !["unreviewed", "accepted", "needs-revision"].includes(
      opening.visualReview,
    ) ||
    canonicalJson(openingCandidate(tx, draft)) !== canonicalJson(candidate)
  )
    corrupt(draftId);
  const { recipe } = opening;
  const sourceRevision = draft.baseRevision,
    sourceStateHash = draft.baseStateHash;
  validateRequest({
    requestId: "opening-validation",
    projectId: base.projectId,
    command: "riloom.authoring.opening.prepare",
    commandVersion: "1.0.0",
    arguments: {
      editorId: draft.editorId,
      sourceRevision,
      sourceStateHash,
      recipe,
    },
  });
  const { material: asset } = openingSources(base, recipe);
  const sourcePixels = tx.readBlob(workingPixels(asset));
  const split = splitOpening(sourcePixels, asset, asset.bitDepth, recipe);
  function verify(side: "back" | "front"): PartRefs {
    const change = candidate.changes.find(
      (c) => c.type === "addAsset" && c.after.opening?.side === side,
    );
    if (change?.type !== "addAsset") corrupt(draftId);
    const { source, pixels } = change.after;
    const image = decodePaintPng(tx.readBlob(source));
    if (
      image.width !== asset.width ||
      image.height !== asset.height ||
      image.bitDepth !== asset.bitDepth ||
      !sameHash(reference(split[side]).hash, pixels.hash) ||
      !sameHash(reference(image.pixels).hash, pixels.hash)
    )
      corrupt(draftId);
    tx.requireBlobs([source, pixels]);
    return { source, pixels };
  }
  const replay = priorCheck(tx, recipe);
  const result = plan(
    { base, recipe, sourceRevision, sourceStateHash, replay },
    draftId,
    verify("back"),
    verify("front"),
  );
  const info = summary(result, recipe, split.stats, opening.visualReview);
  const expected: OpeningRecord = {
    ...info,
    recipe,
    candidateId: candidate.candidateId,
    check: checkOpening(
      result.model,
      recipe,
      result.backId,
      replay,
      inspectOpeningSurface(
        result.model,
        recipe,
        result.backId,
        asset,
        sourcePixels,
        split,
        coverage(tx, base, recipe),
      ),
    ),
  };
  if (
    canonicalJson(expected) !== canonicalJson(opening) ||
    canonicalJson(info) !== canonicalJson(candidate.opening) ||
    [draft, candidate].some(
      (o) =>
        canonicalJson(o.changes) !== canonicalJson(result.changes) ||
        canonicalJson(o.inverseChanges) !== canonicalJson(result.inverse),
    )
  )
    corrupt(draftId);
}

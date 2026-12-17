import { randomUUID } from "node:crypto";
import {
  maxDraftChanges,
  recipeEngine,
  RiloomError,
  validateRequest,
  type Candidate,
  type Change,
  type CommandRequest,
  type Draft,
  type ProjectModel,
  type ProjectState,
  type RecipeJob,
  type RecipeRunArgs,
  type RecipeSource,
} from "@riloom/contracts";
import {
  canonicalJson,
  changeBlobs,
  replayChanges,
  enabledInputs,
  maskScope,
} from "@riloom/core";
import { planRecipe } from "@riloom/plugin-api";
import {
  type RecipeOutput,
  type RecipeWork,
  verifyGeometryChanges,
} from "@riloom/authoring";
import type {
  ProjectTransaction,
  RecipeRecord,
  WorkspacePersistence,
} from "./ports.js";
import { hashValue, sameHash } from "./preconditions.js";
import {
  matchesRecipeCandidate,
  recordedRecipeChanges,
  recipeOrigin,
  recipeVerifier,
  verifyRecipeMeasurements,
} from "./recipe-results.js";
import { publishCandidate } from "./comparison.js";

function planWithMasks(...args: Parameters<typeof planRecipe>) {
  const plan = planRecipe(...args);
  const [recipe, bindings, model] = args;
  const changes = new Set(
    plan.operations.flatMap((op) => {
      if (
        recipe.steps.find((s) => s.id === op.stepId)?.station === "check.pose"
      )
        return [];
      return [bindings.find((b) => b.partId === op.partId)!.drawingId];
    }),
  );
  for (const { drawingIds } of plan.sharedControls)
    for (const id of drawingIds) changes.add(id);
  if (changes.size)
    for (const n of [...(model.groups ?? []), ...(model.drawItems ?? [])]) {
      if (!n.clipBaseId && !enabledInputs(n.objectMask).length) continue;
      const scope = maskScope(model, [n.id]);
      const sourceIds = [...changes].filter((id) => scope.local.has(id));
      if (sourceIds.length)
        (plan.maskTargets ??= []).push({ targetId: n.id, sourceIds });
    }
  return plan;
}

export function recipePlan(
  workspace: WorkspacePersistence,
  state: ProjectState,
  request: CommandRequest,
) {
  const { recipeId, recipeVersion, bindings, editorId } =
    request.arguments as unknown as RecipeRunArgs;
  if (request.expectedStorageGeneration !== state.storageGeneration)
    throw new RiloomError("PERMISSION_DENIED", "请重新打开当前工程");
  if (
    request.expectedRevision !== state.revision ||
    !request.expectedStateHash ||
    !sameHash(request.expectedStateHash, state.stateHash)
  )
    throw new RiloomError("REVISION_CONFLICT", "工程已更新，请重新核对部件", {
      revision: state.revision,
    });
  const saved = workspace.recipe(recipeId);
  if (!saved) throw new RiloomError("NOT_FOUND", "配方已移除", { recipeId });
  if (saved.recordVersion !== recipeVersion)
    throw new RiloomError(
      "REVISION_CONFLICT",
      "配方版本已变化，请重新读取或另存",
      { recipeId, recordVersion: saved.recordVersion },
    );
  const source: RecipeSource = {
    saved,
    bindings,
    editorId,
    revision: state.revision,
    stateHash: state.stateHash,
  };
  return { source, plan: planWithMasks(saved.recipe, bindings, state.model) };
}

function persist(
  tx: ProjectTransaction,
  job: RecipeJob,
  changes: Change[],
  operationId = job.rootOperationId,
) {
  job.jobVersion++;
  tx.saveRecipeRecord({
    job,
    changes,
    checkpointHash: hashValue({ job, changes }),
  });
  const { jobId, jobVersion, status } = job;
  tx.addEvent("job." + status, operationId, {
    kind: "recipe",
    jobId,
    jobVersion,
    status,
    completed: job.steps.length,
    recordVersion: jobVersion,
    collectionVersion: tx.recipeCount(),
    ...(job.result ?? {}),
  });
  return { jobId, jobVersion, job };
}

export function acceptRecipe(
  workspace: WorkspacePersistence,
  tx: ProjectTransaction,
  request: CommandRequest,
  operationId: string,
) {
  const state = tx.state(),
    { source, plan } = recipePlan(workspace, state, request);
  const now = Date.now();
  const job: RecipeJob = {
    kind: "recipe",
    jobId: randomUUID(),
    projectId: state.model.projectId,
    rootOperationId: operationId,
    executorVersion: recipeEngine,
    storageGeneration: state.storageGeneration,
    source,
    inputHash: hashValue(source),
    plan,
    steps: [],
    status: "queued",
    jobVersion: 0,
    leaseEpoch: 0,
    cancelGeneration: 0,
    attempts: 0,
    createdAt: now,
    deadline: now + source.saved.recipe.budget.timeoutMs,
  };
  return persist(tx, job, []);
}

// Reconstruct a step from the pinned source and the published candidate.
// Intermediate views never have a candidate id of their own.
export function recipePreview(tx: ProjectTransaction, request: CommandRequest) {
  const { jobId, stepId } = request.arguments as {
    jobId: string;
    stepId: string;
  };
  if (
    request.expectedStorageGeneration !== undefined &&
    request.expectedStorageGeneration !== tx.state().storageGeneration
  )
    throw new RiloomError(
      "PERMISSION_DENIED",
      "工程存储已变化，请重新打开工程",
    );
  const record = tx.recipeRecord(jobId);
  if (!record) throw new RiloomError("NOT_FOUND", "找不到配方批次", { jobId });
  const { job } = record;
  if (job.status !== "succeeded" || !job.result)
    throw new RiloomError("REVISION_CONFLICT", "只能预览已成功完成的批次", {
      jobId,
      status: job.status,
    });
  const index = job.steps.findIndex((step) => step.stepId === stepId);
  if (index < 0)
    throw new RiloomError("NOT_FOUND", "批次中没有这个已执行步骤", {
      jobId,
      stepId,
    });
  const base = tx.modelAt(job.source.revision);
  const model = checkRecipeRecord(tx, record, base, index);
  return {
    jobId,
    stepId,
    sourceRevision: job.source.revision,
    progress: job.steps[index]!,
    model,
  };
}

export function recipeRunItems(tx: ProjectTransaction) {
  const items = tx.recipeSummaries();
  return { items, version: items.length };
}
function stepIds(job: RecipeJob) {
  return [...new Set(job.plan.operations.map((o) => o.stepId))];
}
function remaining(job: RecipeJob) {
  const left = job.deadline - Date.now();
  if (left <= 0)
    throw new RiloomError(
      "RESOURCE_LIMIT",
      "配方执行时限已用尽，请调整预算后重新运行",
    );
  return left;
}
function canStart(job: RecipeJob) {
  if (job.executorVersion !== recipeEngine)
    throw new RiloomError(
      "UNSUPPORTED_VERSION",
      "原执行器版本不可用，请重新准备",
    );
  if (job.attempts >= 3)
    throw new RiloomError(
      "RESOURCE_LIMIT",
      "本批次已达到尝试次数上限，请重新运行",
    );
  remaining(job);
}
export function controlRecipe(
  tx: ProjectTransaction,
  record: RecipeRecord,
  request: CommandRequest,
  operationId: string,
) {
  const { job, changes } = record;
  if (job.jobVersion !== request.expectedJobVersion)
    throw new RiloomError("REVISION_CONFLICT", "任务进度已更新，请刷新", {
      jobId: job.jobId,
      jobVersion: job.jobVersion,
    });
  if (request.command === "riloom.job.pause") {
    if (job.status === "queued" || job.status === "running") {
      if (job.attempts >= 3)
        throw new RiloomError(
          "RESOURCE_LIMIT",
          "本次是最后一次尝试，请等待制作完成或取消批次",
        );
      job.status = job.status === "queued" ? "paused" : "pausing";
      return persist(tx, job, changes, operationId);
    }
  } else if (request.command === "riloom.job.cancel") {
    if (["queued", "paused", "running", "pausing"].includes(job.status)) {
      job.status =
        job.status === "queued" || job.status === "paused"
          ? "cancelled"
          : "cancelling";
      job.cancelGeneration++;
      return persist(tx, job, changes, operationId);
    }
  } else if (
    (job.status === "failed" || job.status === "paused") &&
    !job.cancelGeneration
  ) {
    canStart(job);
    checkRecipeRecord(tx, record);
    job.storageGeneration = tx.state().storageGeneration;
    job.status = "queued";
    delete job.error;
    return persist(tx, job, changes, operationId);
  }
  return { jobId: job.jobId, jobVersion: job.jobVersion, job };
}

function invalid(): never {
  throw new RiloomError(
    "DATA_CORRUPT",
    "批次来源、步骤或候选与已保存的配方不一致",
  );
}

function replay(job: RecipeJob, base: ProjectModel, changes: Change[]) {
  if (changes.length > maxDraftChanges)
    throw new RiloomError("RESOURCE_LIMIT", "批次超过草稿容量");
  if (
    changes.some(
      (c) =>
        ![
          "replaceMesh",
          "replaceController",
          "addParameter",
          "setFormat",
        ].includes(c.type),
    )
  )
    invalid();
  validateRequest({
    requestId: "batch-check",
    command: "riloom.project.saveDraft",
    commandVersion: "1.0.0",
    projectId: job.projectId,
    expectedDraftVersion: 0,
    arguments: {
      draftId: job.jobId,
      editorId: job.source.editorId,
      baseRevision: job.source.revision,
      baseStateHash: job.source.stateHash,
      editGeneration: 1,
      changes,
    },
  });
  const result = replayChanges(base, changes);
  verifyGeometryChanges(base, changes, result.model);
  return result;
}

export function checkRecipeRecord(
  tx: ProjectTransaction,
  record: RecipeRecord,
  fixed?: ProjectModel,
  through?: number,
) {
  const { job } = record,
    { source } = job,
    { recipe, recordVersion } = source.saved;
  const base = fixed ?? tx.modelAt(source.revision);
  const receipt = tx.receiptById(job.rootOperationId);
  if (
    !receipt ||
    receipt.status !== "accepted" ||
    receipt.command !== "riloom.authoring.recipe.run" ||
    receipt.result.jobId !== job.jobId ||
    job.projectId !== base.projectId ||
    job.executorVersion !== recipeEngine ||
    !sameHash(job.inputHash, hashValue(source)) ||
    !sameHash(source.stateHash, hashValue(base)) ||
    !sameHash(
      record.checkpointHash,
      hashValue({ job, changes: record.changes }),
    ) ||
    !Number.isSafeInteger(recordVersion) ||
    recordVersion < 1 ||
    job.deadline !== job.createdAt + recipe.budget.timeoutMs ||
    !Number.isSafeInteger(job.attempts) ||
    job.attempts < 0 ||
    job.attempts > 3 ||
    job.leaseEpoch !== job.attempts ||
    canonicalJson(planWithMasks(recipe, source.bindings, base)) !==
      canonicalJson(job.plan)
  )
    invalid();
  const accepted = receipt.result.job as RecipeJob;
  if (
    accepted.jobId !== job.jobId ||
    accepted.deadline !== job.deadline ||
    !sameHash(accepted.inputHash, job.inputHash)
  )
    invalid();
  validateRequest({
    requestId: "batch-check",
    command: "riloom.authoring.recipe.run",
    commandVersion: "1.0.0",
    projectId: job.projectId,
    expectedStorageGeneration: job.storageGeneration,
    expectedRevision: source.revision,
    expectedStateHash: source.stateHash,
    arguments: {
      recipeId: recipe.id,
      recipeVersion: recordVersion,
      bindings: source.bindings,
      editorId: source.editorId,
    },
  });
  let changes = record.changes;
  if (job.status === "succeeded") {
    if (
      !job.result ||
      changes.length ||
      job.steps.length !== stepIds(job).length
    )
      invalid();
    if ("candidateId" in job.result) {
      const c = tx.candidate(job.result.candidateId);
      if (!c || !matchesRecipeCandidate(job, c)) invalid();
      changes = c.changes;
    } else if (job.result.unchanged !== true) invalid();
  } else if (job.result || job.steps.length >= stepIds(job).length) invalid();
  if (
    changes.length !==
    job.steps.reduce((count, step) => count + step.changeCount, 0)
  )
    invalid();
  changes = recordedRecipeChanges(changes);
  const verify = recipeVerifier(job, base);
  let consumed = 0,
    previewCount = changes.length;
  for (const [index, progress] of job.steps.entries()) {
    const step = recipe.steps.find((s) => s.id === progress.stepId);
    verify(index, {
      resultType: step?.station === "check.pose" ? "CheckResult" : "Candidate",
      inputHash: job.inputHash,
      progress,
      changes: changes.slice(consumed, consumed + progress.changeCount),
    });
    consumed += progress.changeCount;
    if (index === through) previewCount = consumed;
  }
  return replay(job, base, changes.slice(0, previewCount)).model;
}

function fail(tx: ProjectTransaction, record: RecipeRecord, error: unknown) {
  const { job, changes } = record;
  const failure =
    error instanceof RiloomError
      ? error
      : new RiloomError("INTERNAL_ERROR", "工位执行失败");
  job.error = {
    code: failure.code,
    message: failure.message,
    details: {
      stepId: stepIds(job)[job.steps.length] ?? "",
      ...failure.details,
      changes: [],
    },
  };
  job.status = "failed";
  persist(tx, job, changes);
}
function stop(tx: ProjectTransaction, record: RecipeRecord) {
  record.job.status = record.job.status === "pausing" ? "paused" : "cancelled";
  persist(tx, record.job, record.changes);
}
function publish(
  tx: ProjectTransaction,
  job: RecipeJob,
  base: ProjectModel,
  changes: Change[],
) {
  const { revision, stateHash, editorId } = job.source;
  if (!changes.length) {
    job.result = { unchanged: true };
    return;
  }
  const { model, inverse } = replay(job, base, changes);
  if (sameHash(hashValue(model), stateHash))
    throw new RiloomError("INVALID_INPUT", "配方步骤没有产生有效修改");
  tx.requireBlobs(changeBlobs(changes));
  const draftId = randomUUID(),
    candidateId = randomUUID(),
    draftVersion = 1;
  const draft: Draft = {
    draftId,
    projectId: job.projectId,
    editorId,
    draftVersion,
    baseRevision: revision,
    baseStateHash: stateHash,
    editGeneration: 1,
    draftStatus: "editing",
    changes,
    inverseChanges: inverse,
  };
  tx.saveDraft(draft);
  tx.addEvent("draft.saved", job.rootOperationId, {
    draftId,
    draftVersion,
    jobId: job.jobId,
  });
  const candidate: Candidate = {
    candidateId,
    draftId,
    draftVersion,
    sourceRevision: revision,
    sourceStateHash: stateHash,
    changes,
    inverseChanges: inverse,
    status: "ready",
    recipe: recipeOrigin(job),
  };
  publishCandidate(tx, job.rootOperationId, candidate);
  job.result = {
    draftId,
    draftVersion,
    candidateId,
    changesHash: hashValue(changes),
  };
}

// Only pure, versioned steps are resumed. A new lease fences all results of
// the previous worker; the source can be older than the current project.
export async function dispatchRecipeJob(
  workspace: WorkspacePersistence,
  projectId: string,
  jobId: string,
  run: (work: RecipeWork, remainingMs: number) => Promise<RecipeOutput>,
  recover = false,
  stopping = () => false,
  verifyMeasurements: (
    work: RecipeWork,
    output: RecipeOutput,
    remainingMs: number,
  ) => void | Promise<void> = verifyRecipeMeasurements,
) {
  const lease = workspace.openProject(projectId).write((tx) => {
    const record = tx.recipeRecord(jobId);
    if (!record) return;
    const { job, changes } = record;
    if (job.status === "cancelling" || job.status === "pausing") {
      stop(tx, record);
      return;
    }
    if (job.status !== "queued" && !(recover && job.status === "running"))
      return;
    try {
      canStart(job);
      if (tx.state().storageGeneration !== job.storageGeneration)
        throw new RiloomError(
          "REVISION_CONFLICT",
          "工程存储已更换，请确认来源后恢复批次",
        );
      const base = tx.modelAt(job.source.revision);
      const model = checkRecipeRecord(tx, record, base);
      job.leaseEpoch++;
      job.attempts++;
      job.status = "running";
      persist(tx, job, changes);
      return { job, base, model };
    } catch (error) {
      fail(tx, record, error);
      return;
    }
  });
  if (!lease) return;
  let { job, model } = lease;
  const ids = stepIds(job);
  const verify = recipeVerifier(job, model);
  while (job.steps.length < ids.length && !stopping()) {
    const stepId = ids[job.steps.length]!;
    let output: RecipeOutput | undefined, failure: unknown;
    try {
      const work = { model, job, stepId };
      const produced = await run(work, remaining(job));
      if (stopping()) return;
      remaining(job);
      verify(job.steps.length, produced);
      const step = job.source.saved.recipe.steps.find((s) => s.id === stepId)!;
      if (step.station === "mesh.contour" || step.station === "check.pose")
        await verifyMeasurements(work, produced, remaining(job));
      output = produced;
    } catch (error) {
      failure = error;
    }
    // Service shutdown leaves a durable prefix for the next service. A user
    // cancellation instead reaches a terminal state after the worker stops.
    if (stopping()) return;
    const next = workspace.openProject(projectId).write((tx) => {
      const record = tx.recipeRecord(jobId);
      if (
        !record ||
        record.job.leaseEpoch !== job.leaseEpoch ||
        record.job.storageGeneration !== job.storageGeneration ||
        tx.state().storageGeneration !== job.storageGeneration
      )
        return;
      const saved = record.job;
      if (saved.status === "cancelling" || saved.status === "pausing") {
        stop(tx, record);
        return;
      }
      if (
        saved.status !== "running" ||
        saved.jobVersion !== job.jobVersion ||
        saved.cancelGeneration !== job.cancelGeneration
      )
        return;
      try {
        return tx.atomic(() => {
          if (!output)
            throw (
              failure ?? new RiloomError("INTERNAL_ERROR", "工位没有返回结果")
            );
          remaining(saved);
          if (!sameHash(saved.inputHash, job.inputHash)) invalid();
          const result = replay(saved, model, output.changes);
          const changes = [...record.changes, ...output.changes];
          const updated = {
            ...saved,
            steps: [...saved.steps, output.progress],
          };
          if (updated.steps.length === ids.length) {
            publish(tx, updated, lease.base, recordedRecipeChanges(changes));
            updated.status = "succeeded";
            remaining(updated);
            persist(tx, updated, []);
            return;
          }
          remaining(updated);
          persist(tx, updated, changes);
          return { job: updated, model: result.model };
        });
      } catch (error) {
        fail(tx, record, error);
        return;
      }
    });
    if (!next) return;
    job = next.job;
    model = next.model;
  }
}

import { randomUUID } from "node:crypto";
import {
  paintEngine,
  RiloomError,
  type CommandRequest,
  type PaintJob,
  type PaintRunArgs,
  type StateHash,
} from "@riloom/contracts";
import { canonicalJson, asJson } from "@riloom/core";
import { sameHash } from "./preconditions.js";
import type { ProjectTransaction, WorkspacePersistence } from "./ports.js";
import type { PaintWork, PaintAssembly } from "./paint-work.js";
import {
  checkPaintSource,
  loadReturn,
  publishPaint,
  requirePaintDraft,
} from "./paint.js";

export function readJob(tx: ProjectTransaction, jobId: string) {
  const job = tx.paintJob(jobId);
  if (!job) throw new RiloomError("NOT_FOUND", "补画任务不存在", { jobId });
  return job;
}
export const pendingJob = (job: PaintJob) =>
  job.status === "queued" ||
  job.status === "running" ||
  job.status === "cancelling";
function storeJob(
  tx: ProjectTransaction,
  job: PaintJob,
  operationId = job.rootOperationId,
) {
  job.jobVersion++;
  tx.savePaintJob(job);
  const { jobId, jobVersion, status } = job;
  tx.addEvent("job." + status, operationId, {
    jobId,
    jobVersion,
    draftId: job.inputs.draftId,
  });
  return { jobId, jobVersion, job };
}
function authorize(
  tx: ProjectTransaction,
  inputs: PaintRunArgs,
  version: number,
) {
  const draft = requirePaintDraft(tx, inputs.draftId, version);
  const { state, source } = checkPaintSource(tx, draft);
  if (
    canonicalJson(inputs.authorizedInputs.editImageRef) !==
    canonicalJson(draft.paintPreparation.editImageRef)
  )
    throw new RiloomError(
      "PERMISSION_DENIED",
      "授权输入与本次准备的编辑副本不一致",
    );
  const pixels = source.frame.width * source.frame.height;
  if (inputs.budget.maxPixels < pixels)
    throw new RiloomError("RESOURCE_LIMIT", "提供方像素预算不足", {
      requiredPixels: pixels,
    });
  return { draft, state };
}
export function acceptPaintJob(
  tx: ProjectTransaction,
  request: CommandRequest,
  operationId: string,
  inputHash: StateHash,
) {
  const inputs = request.arguments as unknown as PaintRunArgs;
  const draftVersion = request.expectedDraftVersion!;
  const { state } = authorize(tx, inputs, draftVersion);
  if (tx.paintJobs(inputs.draftId).some(pendingJob))
    throw new RiloomError("RESOURCE_BUSY", "这份补画草稿已有任务在处理");
  return storeJob(tx, {
    jobId: randomUUID(),
    projectId: request.projectId!,
    rootOperationId: operationId,
    requestId: request.requestId,
    inputHash,
    executorVersion: paintEngine,
    jobVersion: 0,
    draftVersion,
    storageGeneration: state.storageGeneration,
    status: "queued",
    inputs,
    deadline: Date.now() + inputs.budget.timeoutMs,
    attempts: 0,
    leaseEpoch: 0,
    cancelGeneration: 0,
  });
}
function markCancelling(
  tx: ProjectTransaction,
  job: PaintJob,
  operationId: string,
) {
  job.cancelGeneration++;
  job.status = "cancelling";
  return storeJob(tx, job, operationId);
}
export function cancelDraftJobs(
  tx: ProjectTransaction,
  draftId: string,
  operationId: string,
) {
  for (const job of tx.paintJobs(draftId))
    if (job.status === "queued" || job.status === "running")
      markCancelling(tx, job, operationId);
}
function remaining(job: PaintJob) {
  const ms = job.deadline - Date.now();
  if (ms <= 0 || job.attempts >= 3)
    throw new RiloomError("RESOURCE_LIMIT", "已用尽原任务期限或重试次数");
  return ms;
}
export function controlPaintJob(
  tx: ProjectTransaction,
  request: CommandRequest,
  operationId: string,
) {
  const job = readJob(tx, request.arguments.jobId as string);
  const { jobId, jobVersion } = job;
  if (jobVersion !== request.expectedJobVersion)
    throw new RiloomError("REVISION_CONFLICT", "任务版本已变化", {
      jobId,
      jobVersion,
      status: job.status,
    });
  if (request.command === "riloom.job.cancel") {
    if (job.status === "queued" || job.status === "running")
      return markCancelling(tx, job, operationId);
  } else if (job.status === "failed" && !job.cancelGeneration) {
    remaining(job);
    const { state } = authorize(tx, job.inputs, job.draftVersion);
    if (tx.paintJobs(job.inputs.draftId).some(pendingJob))
      throw new RiloomError("RESOURCE_BUSY", "这份补画草稿已有任务在处理");
    job.storageGeneration = state.storageGeneration;
    job.status = "queued";
    delete job.error;
    return storeJob(tx, job, operationId);
  }
  return { jobId, jobVersion, job };
}
type RunProvider = (
  input: PaintWork,
  remainingMs: number,
) => Promise<PaintAssembly>;
function fail(tx: ProjectTransaction, job: PaintJob, error: unknown) {
  const reason =
    error instanceof RiloomError
      ? error
      : new RiloomError("INTERNAL_ERROR", "补画任务未能完成");
  job.status = "failed";
  job.error = {
    code: reason.code,
    message: reason.message,
    details: reason.details,
  };
  storeJob(tx, job);
}
function stopped(tx: ProjectTransaction, job: PaintJob) {
  job.status = "cancelled";
  storeJob(tx, job);
}

// A single local, side-effect-free step. Reclaiming work on service restart
// advances the lease before dispatch. The same lease fences publication.
export async function dispatchPaintJob(
  workspace: WorkspacePersistence,
  projectId: string,
  jobId: string,
  run: RunProvider,
  recover = false,
) {
  const project = workspace.openProject(projectId);
  const lease = project.write((tx) => {
    const job = readJob(tx, jobId);
    if (job.status === "cancelling") {
      stopped(tx, job);
      return;
    }
    if (job.status !== "queued" && !(recover && job.status === "running"))
      return;
    try {
      if (job.executorVersion !== paintEngine)
        throw new RiloomError("UNSUPPORTED_VERSION", "补画执行器版本不符");
      if (tx.state().storageGeneration !== job.storageGeneration)
        throw new RiloomError(
          "REVISION_CONFLICT",
          "工程存储已变化，请核对后恢复任务",
        );
      remaining(job);
      authorize(tx, job.inputs, job.draftVersion);
    } catch (e) {
      fail(tx, job, e);
      return;
    }
    job.status = "running";
    job.attempts++;
    job.leaseEpoch++;
    storeJob(tx, job);
    return job;
  });
  if (!lease) return;
  let computed: PaintAssembly | undefined, failure: unknown;
  try {
    const input = project.read((tx) =>
      loadReturn(
        tx,
        requirePaintDraft(tx, lease.inputs.draftId, lease.draftVersion),
        { job: lease },
      ),
    );
    const ms = lease.deadline - Date.now();
    if (ms <= 0) throw new RiloomError("RESOURCE_LIMIT", "补画任务已超时");
    computed = await run(input, ms);
  } catch (error) {
    failure = error;
  }
  // A restore can replace the project handle while the worker is running.
  workspace.openProject(projectId).write((tx) => {
    const job = tx.paintJob(jobId);
    if (
      !job ||
      tx.state().storageGeneration !== lease.storageGeneration ||
      job.leaseEpoch !== lease.leaseEpoch ||
      job.storageGeneration !== lease.storageGeneration
    )
      return;
    if (job.status === "cancelling") {
      stopped(tx, job);
      return;
    }
    if (
      job.status !== "running" ||
      job.cancelGeneration !== lease.cancelGeneration
    )
      return;
    try {
      tx.atomic(() => {
        if (!computed?.generated)
          throw (
            failure ?? new RiloomError("INTERNAL_ERROR", "提供方未返回图像")
          );
        if (Date.now() >= job.deadline)
          throw new RiloomError("RESOURCE_LIMIT", "补画任务已超时");
        const draft = requirePaintDraft(
          tx,
          job.inputs.draftId,
          job.draftVersion,
        );
        if (
          canonicalJson(job.inputs) !== canonicalJson(lease.inputs) ||
          canonicalJson(job.inputs.authorizedInputs.editImageRef) !==
            canonicalJson(draft.paintPreparation.editImageRef)
        )
          throw new RiloomError("PERMISSION_DENIED", "任务输入已变化");
        const ref = tx.putBlob(computed.generated);
        tx.registerPaintReturn(draft.draftId, ref);
        tx.addEvent("paint.return.registered", job.rootOperationId, {
          draftId: draft.draftId,
          returnAssetRef: ref,
        });
        // A live draft can retain the completed return across a model edit.
        // Only a new preparation may publish a candidate for the new revision.
        const current = tx.state();
        if (
          current.revision !== draft.baseRevision ||
          !sameHash(current.stateHash, draft.baseStateHash)
        ) {
          fail(
            tx,
            job,
            new RiloomError(
              "REVISION_CONFLICT",
              "工程已变化，补画返回图已保留，请重新准备",
              {
                revision: current.revision,
                returnAssetRef: asJson(ref),
              },
            ),
          );
          return;
        }
        const saved = publishPaint(
          tx,
          draft,
          job.rootOperationId,
          ref,
          computed,
          jobId,
        );
        job.status = "succeeded";
        job.result = saved.paintResult;
        storeJob(tx, job);
      });
    } catch (e) {
      fail(tx, readJob(tx, jobId), e);
    }
  });
}

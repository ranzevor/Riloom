import { createHash, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import {
  RiloomError,
  maxPaintBytes,
  paintPartBytes,
  type BlobRef,
  type CommandRequest,
  type PaintJob,
  type PaintPrepareArgs,
  type PaintRunArgs,
  type Receipt,
} from "@riloom/contracts";
import type { RiloomClient } from "./index.js";

export type {
  PaintPreparation,
  PaintPrepareArgs,
  PaintSelection,
  PaintResult,
  PaintJob,
  PaintRunArgs,
  PaintFrame,
} from "@riloom/contracts";

type Execute = Pick<RiloomClient, "execute">;
interface Scope {
  projectId: string;
  expectedStorageGeneration: string;
  requestId: string;
}
interface DraftScope extends Scope {
  draftId: string;
  expectedDraftVersion: number;
}

export function paintPrepareRequest(
  input: Scope & PaintPrepareArgs,
): CommandRequest {
  const { projectId, requestId, expectedStorageGeneration, ...args } = input;
  return {
    command: "riloom.authoring.paint.prepare",
    commandVersion: "1.0.0",
    projectId,
    requestId,
    expectedStorageGeneration,
    arguments: args,
  };
}
export function paintReceiveRequest(
  input: DraftScope & { returnAssetRef: BlobRef },
): CommandRequest {
  const { returnAssetRef, draftId, ...scope } = input;
  return {
    ...scope,
    command: "riloom.authoring.paint.receive",
    commandVersion: "1.0.0",
    arguments: { draftId, returnAssetRef },
  };
}
export function paintRunRequest(
  input: DraftScope & PaintRunArgs,
): CommandRequest {
  const {
    projectId,
    requestId,
    expectedStorageGeneration,
    expectedDraftVersion,
    ...args
  } = input;
  return {
    command: "riloom.authoring.paint.run",
    commandVersion: "1.0.0",
    projectId,
    requestId,
    expectedStorageGeneration,
    expectedDraftVersion,
    arguments: args,
  };
}

export async function registerPaintReturn(
  client: Execute,
  input: DraftScope & { source: Uint8Array },
  signal?: AbortSignal,
): Promise<Receipt> {
  const { draftId, requestId, source, ...scope } = input;
  if (!source.length || source.length > maxPaintBytes)
    throw new RiloomError("INVALID_INPUT", "请选择 64 MiB 以内的补画 PNG");
  const bytes = Buffer.from(source);
  const ref: BlobRef = {
    bytes: bytes.length,
    hash: {
      algorithm: "sha256",
      digest: createHash("sha256").update(bytes).digest("hex"),
    },
  };
  for (let offset = 0; offset < bytes.length; offset += paintPartBytes) {
    signal?.throwIfAborted();
    const end = Math.min(offset + paintPartBytes, bytes.length);
    const last = end === bytes.length;
    const partId = last
      ? requestId
      : createHash("sha256")
          .update(JSON.stringify(["paint", requestId, offset]))
          .digest("hex");
    const result = await client.execute({
      ...scope,
      requestId: partId,
      command: "riloom.authoring.paint.register",
      commandVersion: "1.0.0",
      arguments: {
        draftId,
        pngBase64: bytes.toString("base64", offset, end),
        ...(bytes.length > paintPartBytes ? { upload: { ref, offset } } : {}),
      },
    });
    if (result.status === "failed") return result;
    if (result.result.nextOffset !== end)
      throw new RiloomError("EFFECT_UNRESOLVED", "返回文件分段未确认", {
        requestId: partId,
      });
    if (last) {
      const actual = result.result.returnAssetRef as BlobRef | undefined;
      if (actual?.bytes !== ref.bytes || actual.hash.digest !== ref.hash.digest)
        throw new RiloomError("DATA_CORRUPT", "补画返回文件的内容身份不符");
      return result;
    }
  }
  throw new RiloomError("INVALID_INPUT", "返回文件为空");
}

export async function readArtifact(
  client: Execute,
  projectId: string,
  blob: BlobRef,
  signal?: AbortSignal,
) {
  if (
    !Number.isSafeInteger(blob.bytes) ||
    blob.bytes < 1 ||
    blob.bytes > maxPaintBytes
  )
    throw new RiloomError("INVALID_INPUT", "素材字节数无效");
  const bytes = Buffer.alloc(blob.bytes);
  for (let offset = 0; offset < blob.bytes;) {
    signal?.throwIfAborted();
    const result = await client.execute({
      requestId: randomUUID(),
      command: "riloom.asset.read",
      commandVersion: "1.0.0",
      projectId,
      arguments: { blob, offset },
    });
    if (result.error)
      throw new RiloomError(
        result.error.code,
        result.error.message,
        result.error.details,
      );
    const data = Buffer.from(result.result.data as string, "base64");
    if (
      !data.length ||
      result.result.offset !== offset ||
      result.result.bytes !== blob.bytes ||
      result.result.nextOffset !== offset + data.length ||
      offset + data.length > blob.bytes
    )
      throw new RiloomError("DATA_CORRUPT", "素材分段不连续");
    bytes.set(data, offset);
    offset += data.length;
  }
  if (createHash("sha256").update(bytes).digest("hex") !== blob.hash.digest)
    throw new RiloomError("DATA_CORRUPT", "素材完整性校验失败");
  return bytes;
}

export async function waitForPaintJob(
  client: Execute,
  projectId: string,
  jobId: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<PaintJob> {
  const until = Date.now() + (options.timeoutMs ?? 30000);
  for (;;) {
    options.signal?.throwIfAborted();
    const response = await client.execute({
      command: "riloom.job.get",
      commandVersion: "1.0.0",
      requestId: randomUUID(),
      projectId,
      arguments: { jobId },
    });
    if (response.error)
      throw new RiloomError(
        response.error.code,
        response.error.message,
        response.error.details,
      );
    const job = response.result.job as PaintJob;
    if (
      job.status === "succeeded" ||
      job.status === "failed" ||
      job.status === "cancelled"
    )
      return job;
    const left = until - Date.now();
    if (left <= 0)
      throw new RiloomError("EFFECT_UNRESOLVED", "等待超时，请按任务标识查询", {
        jobId,
      });
    await pause(Math.min(150, left), undefined, { signal: options.signal });
  }
}

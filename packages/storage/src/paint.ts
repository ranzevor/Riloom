import type { DatabaseSync } from "node:sqlite";
import {
  RiloomError,
  paintEngine,
  validateRequest,
  type BlobRef,
  type Draft,
  type PaintJob,
  type ProjectModel,
} from "@riloom/contracts";
import { canonicalJson, paintBlobs } from "@riloom/core";
import {
  sameHash,
  validatePreparation,
  validatePaintCandidate,
  type ProjectTransaction,
} from "@riloom/application";

export const paintTables = ["paint_returns", "paint_parts", "paint_jobs"];
const schema = `
CREATE TABLE paint_returns (draft_id TEXT NOT NULL REFERENCES drafts(id),digest TEXT NOT NULL REFERENCES blobs(digest),bytes INTEGER NOT NULL, PRIMARY KEY(draft_id,digest));
CREATE TABLE paint_parts (draft_id TEXT NOT NULL REFERENCES drafts(id),version INTEGER NOT NULL,digest TEXT NOT NULL,bytes INTEGER NOT NULL,position INTEGER NOT NULL,data BLOB NOT NULL,PRIMARY KEY(draft_id,digest,position));
CREATE TABLE paint_jobs (id TEXT PRIMARY KEY,draft_id TEXT NOT NULL REFERENCES drafts(id),data TEXT NOT NULL);
PRAGMA user_version=3;
`;
export function hasPaintTables(db: DatabaseSync) {
  return db.prepare("PRAGMA user_version").get()!.user_version === 3;
}
function parseJob(data: unknown) {
  const job = JSON.parse(data as string) as PaintJob;
  if (
    !job ||
    job.executorVersion !== paintEngine ||
    !Number.isSafeInteger(job.jobVersion) ||
    job.jobVersion < 1 ||
    ![
      "queued",
      "running",
      "cancelling",
      "cancelled",
      "failed",
      "succeeded",
    ].includes(job.status)
  )
    throw new RiloomError("DATA_CORRUPT", "补画任务记录无效");
  return job;
}

// The first successful preparation installs the tables inside the draft
// transaction. Opening an older project alone does not migrate it.
export class PaintRecords {
  constructor(protected readonly db: DatabaseSync) {}
  protected preparePaintTables(draft: Draft) {
    if (!hasPaintTables(this.db)) this.db.exec(schema);
    if (draft.draftVersion > 1)
      this.db
        .prepare("DELETE FROM paint_parts WHERE draft_id=? AND version<>?")
        .run(draft.draftId, draft.draftVersion);
  }
  paintReturns(draftId: string): BlobRef[] {
    if (!hasPaintTables(this.db)) return [];
    return this.db
      .prepare(
        "SELECT digest,bytes FROM paint_returns WHERE draft_id=? ORDER BY rowid",
      )
      .all(draftId)
      .map((row) => ({
        hash: { algorithm: "sha256", digest: row.digest as string },
        bytes: row.bytes as number,
      }));
  }
  registerPaintReturn(draftId: string, ref: BlobRef) {
    this.db
      .prepare(
        "INSERT INTO paint_returns VALUES (?,?,?) ON CONFLICT(draft_id,digest) DO NOTHING",
      )
      .run(draftId, ref.hash.digest, ref.bytes);
  }
  stagePaintPart(
    draftId: string,
    version: number,
    ref: BlobRef,
    offset: number,
    part: Uint8Array,
  ) {
    const args = [draftId, ref.hash.digest] as const;
    const received = this.db
      .prepare(
        "SELECT COALESCE(SUM(length(data)),0) AS n FROM paint_parts WHERE draft_id=? AND digest=? AND version=? AND bytes=? AND position<?",
      )
      .get(...args, version, ref.bytes, offset)!;
    if (received.n !== offset)
      throw new RiloomError(
        "REVISION_CONFLICT",
        "返回文件前段尚未登记，请从已确认的位置继续",
        { nextOffset: Number(received.n) },
      );
    this.db
      .prepare(
        "INSERT INTO paint_parts VALUES (?,?,?,?,?,?) ON CONFLICT(draft_id,digest,position) DO UPDATE SET data=excluded.data,bytes=excluded.bytes,version=excluded.version",
      )
      .run(draftId, version, ref.hash.digest, ref.bytes, offset, part);
    if (offset + part.length < ref.bytes) return null;
    const data = Buffer.alloc(ref.bytes);
    let index = 0;
    for (const row of this.db
      .prepare(
        "SELECT position,data FROM paint_parts WHERE draft_id=? AND digest=? ORDER BY position",
      )
      .iterate(...args)) {
      const bytes = row.data as Uint8Array;
      if (row.position !== index || bytes.length > data.length - index)
        throw new RiloomError("INVALID_INPUT", "返回文件分段不连续");
      data.set(bytes, index);
      index += bytes.length;
    }
    this.db
      .prepare("DELETE FROM paint_parts WHERE draft_id=? AND digest=?")
      .run(...args);
    return data;
  }
  paintJobs(draftId?: string): PaintJob[] {
    if (!hasPaintTables(this.db)) return [];
    const rows =
      draftId === undefined
        ? this.db.prepare("SELECT data FROM paint_jobs ORDER BY rowid").all()
        : this.db
            .prepare(
              "SELECT data FROM paint_jobs WHERE draft_id=? ORDER BY rowid",
            )
            .all(draftId);
    return rows.map((row) => parseJob(row.data));
  }
  paintJob(id: string) {
    if (!hasPaintTables(this.db)) return null;
    const row = this.db
      .prepare("SELECT data FROM paint_jobs WHERE id=?")
      .get(id);
    return row ? parseJob(row.data) : null;
  }
  savePaintJob(job: PaintJob) {
    this.db
      .prepare(
        "INSERT INTO paint_jobs VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(job.jobId, job.inputs.draftId, canonicalJson(job));
  }
}

export function checkStoredPaint(
  tx: ProjectTransaction,
  draft: Draft,
  model: ProjectModel,
) {
  const prep = validatePreparation(draft, model);
  tx.requireBlobs([...paintBlobs(prep), ...tx.paintReturns(draft.draftId)]);
  const editable = tx.readBlob(prep.editableMaskRef),
    protect = tx.readBlob(prep.protectedMaskRef);
  let e = 0,
    p = 0;
  for (let i = 0; i < editable.length; i++) {
    if (editable[i]! > 1 || protect[i]! > 1)
      throw new RiloomError("DATA_CORRUPT", "补画选区数据无效");
    if (protect[i]) p++;
    else if (editable[i]) e++;
  }
  const last = draft.draftVersion - (draft.draftStatus === "editing" ? 0 : 1);
  if (
    p !== prep.protectedPixels ||
    e !== prep.editablePixels ||
    last < 1 ||
    last !== draft.editGeneration ||
    (last === 1
      ? draft.paintResult !== undefined ||
        draft.changes.length !== 0 ||
        draft.draftStatus === "applied"
      : !draft.paintResult)
  )
    throw new RiloomError("DATA_CORRUPT", "补画草稿记录不完整");
  if (draft.paintResult) {
    const candidate = tx.candidate(draft.paintResult.candidateId);
    if (
      !candidate ||
      candidate.draftVersion !== last ||
      (candidate.status === "applied") !== (draft.draftStatus === "applied")
    )
      throw new RiloomError("DATA_CORRUPT", "补画草稿缺少对应候选");
    validatePaintCandidate(tx, draft, candidate, model);
  }
}
export function checkStoredJobs(tx: ProjectTransaction, projectId: string) {
  for (const job of tx.paintJobs()) {
    const op = tx.receipt(job.requestId),
      draft = tx.draft(job.inputs.draftId);
    validateRequest({
      projectId,
      command: "riloom.authoring.paint.run",
      commandVersion: "1.0.0",
      requestId: job.requestId,
      expectedDraftVersion: job.draftVersion,
      arguments: job.inputs,
    });
    if (
      job.projectId !== projectId ||
      !draft?.paintPreparation ||
      job.draftVersion > draft.draftVersion ||
      !op ||
      op.operationId !== job.rootOperationId ||
      op.status !== "accepted" ||
      op.result.jobId !== job.jobId ||
      !sameHash(op.inputHash, job.inputHash) ||
      canonicalJson(job.inputs) !==
        canonicalJson((op.result.job as PaintJob).inputs) ||
      canonicalJson(job.inputs.authorizedInputs.editImageRef) !==
        canonicalJson(draft.paintPreparation.editImageRef) ||
      !Number.isSafeInteger(job.deadline) ||
      !Number.isSafeInteger(job.leaseEpoch) ||
      !Number.isSafeInteger(job.cancelGeneration) ||
      (job.status === "succeeded" &&
        (!job.result ||
          tx.candidate(job.result.candidateId)?.draftId !== draft.draftId))
    )
      throw new RiloomError("DATA_CORRUPT", "补画任务与操作或草稿不符");
  }
}

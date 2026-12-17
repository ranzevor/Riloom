import {
  compareCandidate,
  editingDraft,
  reprepareCandidate,
  publishCandidate,
  verifyRecipeCandidate,
} from "./comparison.js";
import { authoringDraft, queryPose, queryLayers } from "./geometry.js";
import { orderSteps, stationCatalog } from "@riloom/plugin-api";
import {
  acceptRecipe,
  recipeRunItems,
  recipePreview,
  recipePlan,
  controlRecipe,
} from "./recipe-jobs.js";
export { verifyRecipeMeasurements } from "./recipe-results.js";
export { dispatchRecipeJob, checkRecipeRecord } from "./recipe-jobs.js";
export {
  executeRecipeStep,
  type RecipeWork,
  type RecipeOutput,
} from "@riloom/authoring";
import { verifyGeometryChanges } from "@riloom/authoring";
export { verifyGeometryChanges };
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  commands,
  RiloomError,
  validateRequest,
  maxDraftChanges,
  version,
  type Candidate,
  type Change,
  type CommandRequest,
  type Draft,
  type Receipt,
  type StateHash,
  type BlobRef,
  type StationRecipe,
} from "@riloom/contracts";
import { blobFor } from "./artwork-planes.js";
import { applyChanges, asJson, validateModel } from "@riloom/core";
import type {
  ProjectTransaction,
  WorkspacePersistence,
  PsdDecoder,
} from "./ports.js";
import {
  importArtwork,
  prepareArtwork,
  artworkChecks,
  requireSavedLegacy,
  type ArtworkJob,
  type ArtworkResult,
  type PreparedArtwork,
} from "./artwork.js";
export {
  prepareArtwork,
  type ArtworkInput,
  type ArtworkJob,
  type ArtworkResult,
  type PreparedArtwork,
} from "./artwork.js";
export * from "./ports.js";
export { validatePsdProfile } from "./psd-artwork.js";
export { hashValue, sameHash } from "./preconditions.js";
import { hashValue, sameHash, requireDraft } from "./preconditions.js";
import {
  currentPaintCandidate,
  paintInfo,
  paintWork,
  preparePaint,
  receivePaint,
  registerPaintReturn,
  type PaintPublication,
} from "./paint.js";
import {
  acceptPaintJob,
  cancelDraftJobs,
  controlPaintJob,
  readJob,
} from "./paint-jobs.js";
export { dispatchPaintJob, pendingJob } from "./paint-jobs.js";
export { validatePreparation, validatePaintCandidate } from "./paint.js";
export type { PaintWork, PaintAssembly } from "./paint-work.js";

import {
  openingWork,
  openingInfo,
  openingCandidate,
  publishOpening,
  reviewOpening,
  validateOpeningCandidate,
  type OpeningPublication,
} from "./opening.js";
export { validateOpeningCandidate, openingCandidate } from "./opening.js";
interface ArtworkPlan {
  key: string;
  inputHash: StateHash;
  jobs: (() => ArtworkJob)[];
  finish(result: ArtworkResult | RiloomError): Receipt;
}
interface VerifiedDraft {
  storageGeneration: string;
  batchHash: StateHash;
  legacyKeys: string[];
}
function accumulate(
  previous: ArtworkResult,
  result: ArtworkResult,
): ArtworkResult {
  if ("legacyKeys" in result && "legacyKeys" in previous) {
    previous.legacyKeys.push(...result.legacyKeys);
    return previous;
  }
  return result;
}
interface ImportBase {
  revision: number;
  stateHash: StateHash;
  storageGeneration: string;
}
interface ImportResult extends ImportBase {
  source: Buffer;
  result: PreparedArtwork;
}

type Publication =
  | ImportResult
  | VerifiedDraft
  | PaintPublication
  | OpeningPublication
  | RiloomError;
type CheckDelivery = (receipt: Receipt) => void;

function rejectReuse(receipt: Receipt, inputHash: StateHash): Receipt {
  if (!sameHash(receipt.inputHash, inputHash))
    throw new RiloomError("REQUEST_ID_REUSED", "请求标识已用于另一组输入");
  return receipt;
}
function requireStorage(
  tx: ProjectTransaction,
  request: CommandRequest,
  generation: string,
) {
  if (
    request.expectedStorageGeneration !== undefined &&
    request.expectedStorageGeneration !== generation
  )
    throw new RiloomError(
      "PERMISSION_DENIED",
      "工程存储已变化，请重新打开工程",
    );
  if (
    tx.requiresStorageGeneration() &&
    request.expectedStorageGeneration === undefined
  )
    throw new RiloomError(
      "EFFECT_UNRESOLVED",
      "请读取恢复后的工程，并以当前存储世代重新准备编辑",
    );
}
function importBase(
  tx: ProjectTransaction,
  request: CommandRequest,
  pinned: ImportBase,
) {
  const args = request.arguments;
  const previous = args.draftId ? tx.draft(args.draftId as string) : null;
  if (previous?.kind === "opening")
    throw new RiloomError("INVALID_INPUT", "请在普通编辑草稿中导入素材");
  if (previous?.kind === "paint")
    throw new RiloomError("INVALID_INPUT", "请使用补画回导命令更新补画草稿");
  if (previous)
    requireDraft(tx, previous.draftId, request.expectedDraftVersion);
  else if (request.expectedDraftVersion !== 0)
    throw new RiloomError("REVISION_CONFLICT", "新草稿必须从版本零创建");
  const baseRevision =
    (args.baseRevision as number | undefined) ??
    previous?.baseRevision ??
    pinned.revision;
  const baseStateHash =
    (args.baseStateHash as StateHash | undefined) ??
    previous?.baseStateHash ??
    pinned.stateHash;
  if (
    previous &&
    (previous.baseRevision !== baseRevision ||
      !sameHash(previous.baseStateHash, baseStateHash) ||
      (args.editorId !== undefined && args.editorId !== previous.editorId))
  )
    throw new RiloomError("INVALID_INPUT", "草稿身份和基线在创建后保持固定");
  const base = tx.modelAt(baseRevision);
  if (!sameHash(hashValue(base), baseStateHash))
    throw new RiloomError("REVISION_CONFLICT", "导入来源与工程记录不符");
  return { base, baseRevision, baseStateHash, previous };
}
function importTarget(
  tx: ProjectTransaction,
  request: CommandRequest,
  pinned: ImportBase,
) {
  const { base, previous, baseRevision, baseStateHash } = importBase(
    tx,
    request,
    pinned,
  );
  const current = previous?.changes.length
    ? applyChanges(base, previous.changes).model
    : base;
  return {
    current,
    previous,
    baseRevision,
    baseStateHash,
    capacity: maxDraftChanges - (previous?.changes.length ?? 0),
  };
}
function draftBase(tx: ProjectTransaction, request: CommandRequest) {
  const fields = request.arguments as unknown as Pick<
    Draft,
    | "draftId"
    | "editorId"
    | "baseRevision"
    | "baseStateHash"
    | "editGeneration"
    | "changes"
  >;
  const old = tx.draft(fields.draftId);
  if (old) {
    requireDraft(tx, fields.draftId, request.expectedDraftVersion);
    if (old.kind === "opening")
      throw new RiloomError(
        "INVALID_INPUT",
        "衣口候选只能通过分层操作重新准备",
      );
    if (old.kind === "paint")
      throw new RiloomError("INVALID_INPUT", "补画准备与草稿种类在创建后固定");
    if (
      old.editorId !== fields.editorId ||
      old.baseRevision !== fields.baseRevision ||
      !sameHash(old.baseStateHash, fields.baseStateHash)
    )
      throw new RiloomError("INVALID_INPUT", "草稿身份和基线在创建后保持固定");
    if (fields.editGeneration <= old.editGeneration)
      throw new RiloomError("REVISION_CONFLICT", "编辑代次必须递增");
  } else if (request.expectedDraftVersion !== 0)
    throw new RiloomError("REVISION_CONFLICT", "新草稿必须从版本零创建");
  const base = tx.modelAt(fields.baseRevision);
  if (!sameHash(hashValue(base), fields.baseStateHash))
    throw new RiloomError("REVISION_CONFLICT", "草稿基线与工程记录不符");
  return { fields, base, old };
}
export class Application {
  private readonly activeArtwork = new Map<
    string,
    {
      inputHash: StateHash;
      result: Promise<ArtworkResult | RiloomError>;
    }
  >();
  constructor(
    readonly workspace: WorkspacePersistence,
    private readonly generation: string,
    private readonly cursorSecret: string,
    private readonly decodePsd: PsdDecoder = () => {
      throw new RiloomError(
        "UNSUPPORTED_FEATURE",
        "此应用实例未配置 PSD 导入器",
      );
    },
  ) {}
  execute(value: unknown): Receipt {
    const plan = this.plan(value);
    if (!("jobs" in plan)) return plan;
    let result: ArtworkResult = { legacyKeys: [] };
    try {
      for (const job of plan.jobs)
        result = accumulate(result, prepareArtwork(job(), this.decodePsd));
    } catch (e) {
      if (e instanceof RiloomError) return plan.finish(e);
      throw e;
    }
    return plan.finish(result);
  }
  async executeWithWorker(
    value: unknown,
    run: (input: ArtworkJob) => Promise<ArtworkResult>,
    reauthorize: () => void,
    checkDelivery?: CheckDelivery,
  ): Promise<Receipt> {
    const plan = this.plan(value, checkDelivery);
    if (!("jobs" in plan)) return plan;
    // Share only the pure computation. Each caller needs its own live grant
    // and rechecks the transaction ledger before publishing or replaying.
    const pending = this.activeArtwork.get(plan.key) ?? {
      inputHash: plan.inputHash,
      result: Promise.resolve()
        .then(async () => {
          let result: ArtworkResult = { legacyKeys: [] };
          for (const job of plan.jobs)
            result = accumulate(result, await run(job()));
          return result;
        })
        .catch((e: unknown) => {
          if (e instanceof RiloomError) return e;
          throw e;
        }),
    };
    this.activeArtwork.set(plan.key, pending);
    try {
      const result = await pending.result;
      reauthorize();
      return plan.finish(result);
    } finally {
      if (this.activeArtwork.get(plan.key) === pending)
        this.activeArtwork.delete(plan.key);
    }
  }
  private plan(
    value: unknown,
    checkDelivery?: CheckDelivery,
  ): Receipt | ArtworkPlan {
    const input = validateRequest(value);
    const request =
      input.command === "riloom.project.saveDraft" ||
      input.command.startsWith("riloom.authoring.") ||
      input.command.startsWith("riloom.asset.import") ||
      input.command === "riloom.asset.inspectPsd"
        ? structuredClone(input)
        : input;
    const spec = commands[request.command as keyof typeof commands];
    if (
      request.workspaceId !== undefined &&
      request.workspaceId !== this.workspace.workspaceId
    )
      throw new RiloomError("PERMISSION_DENIED", "请求不属于当前工作区");
    const inputHash = hashValue(request);
    if (spec.scope === "workspace") {
      if (spec.kind !== "query") {
        const previous = this.workspace.receipt(request.requestId);
        if (previous) return rejectReuse(previous, inputHash);
      }
      this.requireVersion(request);
      if (request.command === "riloom.authoring.recipe.stations")
        return this.receipt(
          request,
          inputHash,
          stationCatalog(
            request.arguments.protocolVersion as string | undefined,
          ),
          0,
        );
      if (request.command === "riloom.authoring.recipe.list") {
        const book = this.workspace.recipes();
        return this.receipt(
          request,
          inputHash,
          this.page(
            book.items,
            book.version,
            request,
            "recipes",
            (item) => item.recipeId,
          ),
          0,
        );
      }
      if (request.command === "riloom.authoring.recipe.get") {
        const entry = this.workspace.recipe(
          request.arguments.recipeId as string,
        );
        if (!entry) throw new RiloomError("NOT_FOUND", "配方不存在");
        return this.receipt(request, inputHash, { ...entry }, 0);
      }
      if (
        request.command === "riloom.authoring.recipe.save" ||
        request.command === "riloom.authoring.recipe.delete"
      ) {
        const recipe =
          request.command === "riloom.authoring.recipe.save"
            ? (request.arguments.recipe as StationRecipe)
            : null;
        let failure: RiloomError | undefined;
        if (recipe)
          try {
            orderSteps(recipe);
          } catch (e) {
            if (!(e instanceof RiloomError)) throw e;
            failure = e;
          }
        return this.workspace.changeRecipe(
          { request, inputHash, operationId: randomUUID() },
          recipe,
          failure,
        );
      }
      if (request.command === "riloom.project.create") {
        const args = request.arguments as {
          name: string;
          directory: string;
          canvas: { width: number; height: number };
        };
        const model = {
          projectId: randomUUID(),
          formatVersion: "1.1.0" as const,
          name: args.name,
          canvas: args.canvas,
          parameters: [],
          assets: [],
          drawItems: [],
        };
        validateModel(model);
        return this.workspace.createProject({
          request,
          inputHash,
          operationId: randomUUID(),
          model,
          directory: args.directory,
        });
      }
      if (spec.kind === "maintenance") {
        return this.workspace.manageBackup({
          request,
          inputHash,
          operationId: randomUUID(),
        });
      }
      if (request.command === "riloom.project.prepareRestore") {
        return this.receipt(
          request,
          inputHash,
          {
            plan: this.workspace.prepareRestore(
              request.arguments.backupId as string,
            ),
          },
          0,
        );
      }
      if (request.command === "riloom.project.open") {
        const project = this.workspace
          .openProject(request.arguments.projectId as string)
          .read((tx) => tx.state());
        return this.receipt(
          request,
          inputHash,
          { project },
          project.eventCursor,
        );
      }
      if (request.command === "riloom.project.listBackups") {
        const collection = this.workspace.listBackups(
          request.arguments.projectId as string | undefined,
        );
        return this.receipt(
          request,
          inputHash,
          this.page(
            collection.items,
            collection.version,
            request,
            "backups:" + (request.arguments.projectId ?? ""),
            (item) => item.backupId,
          ),
          0,
        );
      }
      const result =
        request.command === "riloom.workspace.get"
          ? {
              workspaceId: this.workspace.workspaceId,
              commands: Object.keys(commands),
              serviceGeneration: this.generation,
            }
          : request.command === "riloom.workspace.getOperation"
            ? {
                operation: this.requireReceipt(
                  this.workspace.receipt(request.arguments.requestId as string),
                ),
              }
            : this.listProjects(request);
      return this.receipt(request, inputHash, result, 0);
    }
    const store = this.workspace.openProject(request.projectId!);
    if (request.command === "riloom.asset.inspectPsd") {
      this.requireVersion(request);
      const { generation, target } = store.read((tx) => {
        const state = tx.state();
        const generation = state.storageGeneration;
        if (
          request.expectedStorageGeneration !== undefined &&
          request.expectedStorageGeneration !== generation
        )
          throw new RiloomError(
            "PERMISSION_DENIED",
            "工程存储已变化，请重新打开工程",
          );
        const { current, capacity } = importTarget(
          tx,
          {
            ...request,
            expectedDraftVersion: request.expectedDraftVersion ?? 0,
          },
          state,
        );
        return {
          generation,
          target: { formatVersion: current.formatVersion, capacity },
        };
      });
      const encoded = request.arguments.psdBase64 as string;
      const source = Buffer.from(encoded, "base64");
      if (source.toString("base64") !== encoded)
        throw new RiloomError("INVALID_INPUT", "PSD 编码无效");
      return {
        key: JSON.stringify([
          "inspectPsd",
          inputHash.digest,
          generation,
          target,
        ]),
        inputHash,
        jobs: [
          () => ({
            format: "psd-inspect",
            target,
            name: request.arguments.name as string,
            source,
          }),
        ],
        finish: (result) => {
          if (result instanceof RiloomError) throw result;
          if (!("inspection" in result))
            throw new RiloomError("INTERNAL_ERROR", "缺少 PSD 预检结果");
          return this.workspace.openProject(request.projectId!).read((tx) => {
            const state = tx.state();
            if (state.storageGeneration !== generation)
              throw new RiloomError(
                "PERMISSION_DENIED",
                "工程存储已变化，请重新打开工程",
              );
            if (request.expectedDraftVersion)
              requireDraft(
                tx,
                request.arguments.draftId as string,
                request.expectedDraftVersion,
              );
            else if (
              request.arguments.baseRevision === undefined &&
              state.model.formatVersion !== target.formatVersion
            )
              throw new RiloomError(
                "REVISION_CONFLICT",
                "工程格式已变化，请重新预检",
              );
            return this.receipt(
              request,
              inputHash,
              { inspection: result.inspection },
              state.eventCursor,
            );
          });
        },
      };
    }
    if (spec.kind === "query") {
      this.requireVersion(request);
      return store.read((tx) => {
        let result: Record<string, unknown>;
        switch (request.command) {
          case "riloom.authoring.recipe.plan":
            result = recipePlan(this.workspace, tx.state(), request);
            break;
          case "riloom.authoring.recipe.preview":
            result = recipePreview(tx, request);
            break;
          case "riloom.authoring.recipe.runs": {
            const runs = recipeRunItems(tx);
            result = this.page(
              runs.items,
              runs.version,
              request,
              "recipeRuns",
              (item) => item.jobId,
              tx.state().storageGeneration,
            );
            break;
          }
          case "riloom.evaluate.layers":
            result = queryLayers(tx, request);
            break;
          case "riloom.evaluate.pose":
            result = queryPose(tx, request);
            break;
          case "riloom.job.get":
            result = {
              job:
                tx.recipeRecord(request.arguments.jobId as string)?.job ??
                readJob(tx, request.arguments.jobId as string),
            };
            break;
          case "riloom.asset.read": {
            const data = tx.readBlob(request.arguments.blob as BlobRef);
            const offset =
              (request.arguments.offset as number | undefined) ?? 0;
            const length =
              (request.arguments.length as number | undefined) ?? 4194304;
            if (offset > data.byteLength)
              throw new RiloomError("INVALID_INPUT", "素材读取位置超出范围");
            const chunk = data.subarray(offset, offset + length);
            result = {
              data: Buffer.from(chunk).toString("base64"),
              offset,
              bytes: data.byteLength,
              nextOffset: offset + chunk.length,
            };
            break;
          }
          case "riloom.project.get":
            result = { project: tx.state() };
            break;
          case "riloom.project.getOperation":
            result = {
              operation: this.requireReceipt(
                tx.receipt(request.arguments.requestId as string),
              ),
            };
            break;
          case "riloom.project.listCandidates": {
            const includeDrafts = !!request.arguments.includeDrafts,
              activeOnly = !!request.arguments.activeOnly;
            const collection = tx.candidateSummaries(includeDrafts);
            const sources = collection.items.filter(
              (s) =>
                !activeOnly ||
                (s.draftStatus === "editing" &&
                  s.draftVersion === s.currentDraftVersion &&
                  s.status !== "applied"),
            );
            result = {
              ...this.page(
                sources.map((source) => ({
                  ...source,
                  recordVersion: source.currentDraftVersion,
                })),
                collection.version,
                request,
                "candidates",
                (source) => source.candidateId ?? "draft/" + source.draftId,
                JSON.stringify([
                  tx.state().storageGeneration,
                  includeDrafts,
                  activeOnly,
                ]),
              ),
              total: sources.length,
            };
            break;
          }
          case "riloom.project.compareCandidate":
            result = { comparison: compareCandidate(tx, request) };
            break;
          case "riloom.project.getDraft": {
            const draft = tx.draft(request.arguments.draftId as string);
            if (!draft) throw new RiloomError("NOT_FOUND", "草稿不存在");
            const base = tx.modelAt(draft.baseRevision);
            result = {
              draft: editingDraft(tx, draft),
              base,
              ...paintInfo(tx, draft, base),
              ...openingInfo(tx, draft, base),
            };
            break;
          }
          case "riloom.project.listDrafts":
            result = this.page(
              tx.drafts().map((draft) => ({
                ...draft,
                recordVersion: draft.draftVersion,
              })),
              tx.draftsVersion(),
              request,
              "drafts",
              (draft) => draft.draftId,
            );
            break;
          default:
            throw new RiloomError("UNSUPPORTED_FEATURE", "该查询当前不可用");
        }
        return this.receipt(request, inputHash, result, tx.state().eventCursor);
      });
    }
    const write = (prepared?: Publication) =>
      this.writeProject(request, inputHash, prepared, checkDelivery);
    const key = JSON.stringify([request.projectId, request.requestId]);
    const active = this.activeArtwork.get(key);
    if (active && !sameHash(active.inputHash, inputHash))
      throw new RiloomError("REQUEST_ID_REUSED", "请求标识已用于另一组输入");
    if (
      request.command === "riloom.authoring.opening.prepare" ||
      (request.command === "riloom.authoring.paint.prepare" &&
        !request.arguments.reuse) ||
      request.command === "riloom.authoring.paint.receive"
    ) {
      const initial = store.read(
        (tx) => tx.receipt(request.requestId) ?? tx.state().storageGeneration,
      );
      if (typeof initial !== "string") return rejectReuse(initial, inputHash);
      this.requireVersion(request);
      return {
        key,
        inputHash,
        jobs: [
          () =>
            this.workspace.openProject(request.projectId!).read((tx) => {
              const { storageGeneration } = tx.state();
              if (storageGeneration !== initial)
                throw new RiloomError(
                  "PERMISSION_DENIED",
                  "制作期间工程存储已变化",
                );
              requireStorage(tx, request, storageGeneration);
              if (request.command === "riloom.authoring.opening.prepare")
                return openingWork(tx, request);
              return paintWork(tx, request);
            }),
        ],
        finish: (result) => {
          if (result instanceof RiloomError) return write(result);
          if (!("kind" in result))
            throw new RiloomError("INTERNAL_ERROR", "缺少制作结果");
          if (result.kind === "opening-result")
            return write({
              storageGeneration: initial,
              opening: result,
            });
          return write({
            storageGeneration: initial,
            paint: result,
          });
        },
      };
    }
    const saving = request.command === "riloom.project.saveDraft";
    if (
      saving ||
      request.command === "riloom.asset.import" ||
      request.command === "riloom.asset.importPsd"
    ) {
      // Pin the source before decoding. All write preconditions (including
      // request replay) are checked again in the publication transaction.
      const initial = store.read((tx) => {
        const previous = tx.receipt(request.requestId);
        if (previous) return previous;
        this.requireVersion(request);
        const { revision, stateHash, storageGeneration } = tx.state();
        const pinned = { revision, stateHash, storageGeneration };
        try {
          requireStorage(tx, request, storageGeneration);
          if (saving) {
            const { base, old, fields } = draftBase(tx, request);
            const { batches } = artworkChecks(
              base,
              fields.changes,
              old?.changes ?? [],
            );
            return { ...pinned, batches };
          }
          importBase(tx, request, pinned);
        } catch (error) {
          if (error instanceof RiloomError) return error;
          throw error;
        }
        return pinned;
      });
      if (initial instanceof RiloomError) return write(initial);
      if ("requestId" in initial) return rejectReuse(initial, inputHash);
      if ("batches" in initial) {
        if (!initial.batches.length) return write();
        const { storageGeneration, batches } = initial;
        const batchHash = hashValue(batches);
        return {
          key,
          inputHash,
          // Read one registered source at a time. Never hold a transaction
          // while a worker is decoding a file or recomputing color descriptors.
          jobs: batches.map(
            (batch) => () =>
              this.workspace.openProject(request.projectId!).read((tx) => {
                if (tx.state().storageGeneration !== storageGeneration)
                  throw new RiloomError(
                    "PERMISSION_DENIED",
                    "校验期间工程存储已变化",
                  );
                return { ...batch, source: tx.readBlob(batch.source) };
              }),
          ),
          finish: (result) => {
            if (result instanceof RiloomError) return write(result);
            if (!("legacyKeys" in result))
              throw new RiloomError("INTERNAL_ERROR", "缺少素材校验结果");
            return write({
              storageGeneration,
              batchHash,
              legacyKeys: result.legacyKeys,
            });
          },
        };
      }
      const args = request.arguments;
      const psd = request.command === "riloom.asset.importPsd";
      const encoded = (psd ? args.psdBase64 : args.pngBase64) as string;
      const source = Buffer.from(encoded, "base64");
      const finish = (result: ArtworkResult | RiloomError) => {
        if (
          "legacyKeys" in result ||
          "kind" in result ||
          "inspection" in result
        )
          throw new RiloomError("INTERNAL_ERROR", "缺少素材导入结果");
        return write(
          result instanceof RiloomError
            ? result
            : { ...initial, source, result },
        );
      };
      if (source.toString("base64") !== encoded)
        return finish(
          new RiloomError(
            "INVALID_INPUT",
            psd ? "PSD 编码无效" : "PNG 编码无效",
          ),
        );
      if (
        psd &&
        args.expectedSourceHash &&
        !sameHash(args.expectedSourceHash as StateHash, blobFor(source).hash)
      )
        return finish(
          new RiloomError(
            "REVISION_CONFLICT",
            "PSD 与预检文件不一致，请重新预检",
            { changes: [] },
          ),
        );
      return {
        key,
        inputHash,
        jobs: [
          () => ({
            source,
            ...(psd
              ? {
                  psdMode:
                    args.psdMode === "bake"
                      ? ("bake" as const)
                      : ("editable" as const),
                }
              : {}),
            name: args.name as string,
            format: psd ? "psd" : "png",
            gamutPolicy:
              args.gamutPolicy === "clip-srgb" ? "clip-srgb" : "reject",
          }),
        ],
        finish,
      };
    }
    return write();
  }
  private writeProject(
    request: CommandRequest,
    inputHash: StateHash,
    artwork?: Publication,
    checkDelivery?: CheckDelivery,
  ): Receipt {
    const spec = commands[request.command as keyof typeof commands];
    const store = this.workspace.openProject(request.projectId!);
    return store.write((tx) => {
      const previous = tx.receipt(request.requestId);
      if (previous) return rejectReuse(previous, inputHash);
      this.requireVersion(request);
      const operationId = randomUUID(),
        before = tx.state();
      let receipt: Receipt;
      try {
        receipt = tx.atomic(() => {
          requireStorage(tx, request, before.storageGeneration);
          if (artwork instanceof RiloomError) throw artwork;
          if (artwork && artwork.storageGeneration !== before.storageGeneration)
            throw new RiloomError(
              "PERMISSION_DENIED",
              "导入期间工程存储已变化，请重新打开工程",
            );
          const result = this.edit(tx, request, operationId, [], artwork);
          const after = tx.state();
          const output = this.receipt(
            request,
            inputHash,
            result,
            after.eventCursor,
            operationId,
          );
          if (spec.kind === "apply") {
            output.beforeRevision = before.revision;
            output.afterRevision = after.revision;
            output.stateHash = after.stateHash;
          }
          if (
            request.command === "riloom.authoring.paint.run" ||
            request.command === "riloom.authoring.recipe.run"
          )
            output.status = "accepted";
          if (request.command === "riloom.authoring.opening.prepare") {
            output.artifactRefs.push(
              result.backImageRef as BlobRef,
              result.frontImageRef as BlobRef,
            );
          }
          if (request.command.startsWith("riloom.authoring.paint.")) {
            for (const field of [
              "editImageRef",
              "selectionPreviewRef",
              "returnAssetRef",
              "finalImageRef",
              "differenceRef",
            ]) {
              if (result[field])
                output.artifactRefs.push(result[field] as BlobRef);
            }
          }
          // If the caller requires an inline receipt, fail inside the
          // savepoint while both the model and its events can still roll back.
          checkDelivery?.(output);
          return output;
        });
      } catch (error) {
        if (!(error instanceof RiloomError)) throw error;
        receipt = this.receipt(
          request,
          inputHash,
          {},
          tx.state().eventCursor,
          operationId,
        );
        receipt.status = "failed";
        if (
          request.command === "riloom.authoring.geometry.prepare" ||
          request.command === "riloom.authoring.layers.prepare" ||
          request.command.startsWith("riloom.authoring.opening.") ||
          request.command === "riloom.authoring.recipe.run"
        )
          receipt.result = { changes: [] };
        receipt.error = {
          code: error.code,
          message: error.message,
          details: error.details,
        };
      }
      // A CLI retry must recover the original implicit preconditions, even
      // when preparation failed before a draft could be created.
      if (request.command === "riloom.authoring.paint.prepare") {
        const { sourceRevision, sourceStateHash } = request.arguments;
        receipt.paintSource = {
          sourceRevision: sourceRevision as number,
          sourceStateHash: sourceStateHash as StateHash,
          ...(request.expectedStorageGeneration !== undefined
            ? { expectedStorageGeneration: request.expectedStorageGeneration }
            : {}),
        };
      }
      tx.saveReceipt(receipt);
      return receipt;
    });
  }
  private edit(
    tx: ProjectTransaction,
    request: CommandRequest,
    operationId: string,
    imported: Change[] = [],
    preparation?:
      ImportResult | VerifiedDraft | PaintPublication | OpeningPublication,
  ): Record<string, unknown> {
    const args = request.arguments;
    const paint =
      preparation && "paint" in preparation ? preparation.paint : undefined;
    switch (request.command) {
      case "riloom.authoring.recipe.run":
        return acceptRecipe(this.workspace, tx, request, operationId);
      case "riloom.authoring.opening.prepare":
        return publishOpening(
          tx,
          request,
          operationId,
          preparation && "opening" in preparation
            ? preparation.opening
            : undefined,
        );
      case "riloom.authoring.opening.review":
        return reviewOpening(tx, request, operationId);
      case "riloom.authoring.layers.prepare":
      case "riloom.authoring.geometry.prepare": {
        const { preview, fields } = authoringDraft(tx, request);
        const saved = this.edit(
          tx,
          validateRequest({
            ...request,
            command: "riloom.project.saveDraft",
            commandVersion: version,
            arguments: fields,
          }),
          operationId,
        );
        const draft = saved.draft as Draft;
        const prepared = this.edit(
          tx,
          {
            ...request,
            command: "riloom.project.prepareDraft",
            commandVersion: version,
            expectedDraftVersion: draft.draftVersion,
            arguments: { draftId: draft.draftId },
          },
          operationId,
        );
        return { draft, preview, ...prepared };
      }
      case "riloom.authoring.paint.prepare":
        return preparePaint(tx, request, operationId, paint);
      case "riloom.authoring.paint.register":
        return registerPaintReturn(tx, request, operationId);
      case "riloom.authoring.paint.receive":
        return receivePaint(tx, request, operationId, paint);
      case "riloom.authoring.paint.run":
        return acceptPaintJob(tx, request, operationId, hashValue(request));
      case "riloom.job.pause":
      case "riloom.job.cancel":
      case "riloom.job.resume": {
        const record = tx.recipeRecord(request.arguments.jobId as string);
        if (record) return controlRecipe(tx, record, request, operationId);
        if (request.command === "riloom.job.pause")
          throw new RiloomError("UNSUPPORTED_FEATURE", "暂停仅适用于配方批次");
        return controlPaintJob(tx, request, operationId);
      }
    }
    if (
      request.command === "riloom.asset.import" ||
      request.command === "riloom.asset.importPsd"
    ) {
      if (!preparation || !("source" in preparation))
        throw new RiloomError("INTERNAL_ERROR", "导入未准备");
      const draftId = (args.draftId as string | undefined) ?? randomUUID();
      const { current, previous, baseRevision, baseStateHash, capacity } =
        importTarget(tx, request, preparation);
      const artwork = importArtwork(
        tx,
        current,
        args.name as string,
        preparation.source,
        capacity,
        preparation.result,
      );
      const changes = [...(previous?.changes ?? []), ...artwork.changes];
      const saved = this.edit(
        tx,
        validateRequest({
          ...request,
          command: "riloom.project.saveDraft",
          commandVersion: version,
          arguments: {
            draftId,
            editorId:
              (args.editorId as string | undefined) ??
              previous?.editorId ??
              "asset-import",
            baseRevision,
            baseStateHash,
            editGeneration: (previous?.editGeneration ?? 0) + 1,
            changes,
          },
        }),
        operationId,
        artwork.changes,
      );
      const draft = saved.draft as Draft;
      const prepared = this.edit(
        tx,
        {
          ...request,
          command: "riloom.project.prepareDraft",
          commandVersion: version,
          expectedDraftVersion: draft.draftVersion,
          arguments: { draftId },
        },
        operationId,
      );
      return { ...prepared, ...artwork.result, draft };
    }
    if (request.command === "riloom.project.saveDraft") {
      const { base, old, fields } = draftBase(tx, request);
      const { batches, references } = artworkChecks(
        base,
        fields.changes,
        old?.changes ?? [],
        imported,
      );
      if (batches.length) {
        if (
          !preparation ||
          !("batchHash" in preparation) ||
          !sameHash(hashValue(batches), preparation.batchHash)
        )
          throw new RiloomError(
            "REVISION_CONFLICT",
            "草稿素材在校验期间已变化",
          );
        requireSavedLegacy(tx, preparation.legacyKeys);
      }
      tx.requireBlobs(references);
      const calculated = fields.changes.length
        ? applyChanges(base, fields.changes)
        : { model: base, inverse: [] };
      verifyGeometryChanges(base, fields.changes, calculated.model);
      // Direct saves, geometry edits and artwork imports share this boundary.
      const draft = editingDraft(tx, {
        projectId: request.projectId!,
        ...fields,
        draftVersion: (old?.draftVersion ?? 0) + 1,
        draftStatus: "editing",
        inverseChanges: calculated.inverse,
      });
      tx.saveDraft(draft);
      tx.addEvent("draft.saved", operationId, {
        draftId: draft.draftId,
        draftVersion: draft.draftVersion,
      });
      return { draft };
    }
    if (request.command === "riloom.project.discardDraft") {
      const draft = requireDraft(
        tx,
        args.draftId as string,
        request.expectedDraftVersion,
      );
      if (draft.kind === "paint")
        cancelDraftJobs(tx, draft.draftId, operationId);
      draft.draftStatus = "discarded";
      draft.draftVersion++;
      tx.saveDraft(draft);
      tx.addEvent("draft.discarded", operationId, { draftId: draft.draftId });
      return { draft };
    }
    if (request.command === "riloom.project.prepareDraft") {
      const draft = editingDraft(
        tx,
        requireDraft(tx, args.draftId as string, request.expectedDraftVersion),
      );
      if (draft.kind === "opening")
        return { candidate: openingCandidate(tx, draft) };
      if (draft.kind === "paint")
        return { candidate: currentPaintCandidate(tx, draft) };
      const base = tx.modelAt(draft.baseRevision);
      if (!sameHash(hashValue(base), draft.baseStateHash))
        throw new RiloomError("DATA_CORRUPT", "草稿基线记录损坏");
      const draftModel = applyChanges(base, draft.changes).model;
      verifyGeometryChanges(base, draft.changes, draftModel);
      const candidate: Candidate = {
        candidateId: randomUUID(),
        draftId: draft.draftId,
        draftVersion: draft.draftVersion,
        sourceRevision: draft.baseRevision,
        sourceStateHash: draft.baseStateHash,
        changes: draft.changes,
        inverseChanges: draft.inverseChanges,
        status: "ready",
      };
      publishCandidate(tx, operationId, candidate);
      return { candidate };
    }
    const state = tx.state();
    if (
      state.revision !== request.expectedRevision ||
      !request.expectedStateHash ||
      !sameHash(state.stateHash, request.expectedStateHash)
    )
      throw new RiloomError("REVISION_CONFLICT", "工程已变化，请读取当前工程", {
        revision: state.revision,
        stateHash: asJson(state.stateHash),
      });
    if (request.command === "riloom.project.reprepareCandidate") {
      const plan = reprepareCandidate(tx, request, state);
      if (!plan.fields)
        return {
          source: plan.source,
          unchanged: true,
          draft: null,
          candidate: null,
        };
      const saved = this.edit(
        tx,
        validateRequest({
          ...request,
          command: "riloom.project.saveDraft",
          expectedDraftVersion: 0,
          arguments: plan.fields,
        }),
        operationId,
        plan.confirmed,
      );
      const draft = saved.draft as Draft;
      const prepared = this.edit(
        tx,
        {
          ...request,
          command: "riloom.project.prepareDraft",
          expectedDraftVersion: draft.draftVersion,
          arguments: { draftId: draft.draftId },
        },
        operationId,
      );
      return { source: plan.source, unchanged: false, draft, ...prepared };
    }
    if (request.command === "riloom.project.apply") {
      const draft = requireDraft(
        tx,
        args.draftId as string,
        request.expectedDraftVersion,
      );
      const candidate = tx.candidate(args.candidateId as string);
      if (
        !candidate ||
        candidate.status !== "ready" ||
        candidate.draftId !== draft.draftId ||
        candidate.draftVersion !== draft.draftVersion ||
        candidate.sourceRevision !== state.revision ||
        !sameHash(candidate.sourceStateHash, state.stateHash)
      )
        throw new RiloomError(
          "REVISION_CONFLICT",
          "候选与当前工程或草稿版本不符",
        );
      if (draft.kind === "paint") {
        if (
          currentPaintCandidate(tx, draft).candidateId !== candidate.candidateId
        )
          throw new RiloomError("REVISION_CONFLICT", "补画候选已更新");
        cancelDraftJobs(tx, draft.draftId, operationId);
      }
      if (draft.kind === "opening")
        validateOpeningCandidate(tx, draft, candidate, state.model);
      verifyRecipeCandidate(tx, candidate, draft);
      const calculated = applyChanges(state.model, candidate.changes);
      verifyGeometryChanges(state.model, candidate.changes, calculated.model);
      const project = tx.apply(
        calculated.model,
        candidate.changes,
        calculated.inverse,
        operationId,
      );
      draft.draftVersion++;
      draft.draftStatus = "applied";
      tx.saveDraft(draft);
      candidate.status = "applied";
      tx.saveCandidate(candidate);
      return {
        project,
        draft,
        undoGroupId: project.undoGroupId,
        historyVersion: project.historyVersion,
      };
    }
    if (
      request.command === "riloom.project.undo" ||
      request.command === "riloom.project.redo"
    ) {
      const direction =
        request.command === "riloom.project.undo" ? "undo" : "redo";
      const group = tx.historyGroup(direction);
      if (
        state.historyVersion !== request.expectedHistoryVersion ||
        !group ||
        group.id !== args.undoGroupId
      )
        throw new RiloomError("REVISION_CONFLICT", "历史位置已变化");
      const changes = direction === "undo" ? group.inverse : group.changes;
      const calculated = applyChanges(state.model, changes);
      return {
        project: tx.apply(
          calculated.model,
          changes,
          calculated.inverse,
          operationId,
          { direction, group },
        ),
      };
    }
    throw new RiloomError("UNSUPPORTED_FEATURE", "该编辑当前不可用");
  }
  private requireReceipt(receipt: Receipt | null): Receipt {
    if (!receipt) throw new RiloomError("NOT_FOUND", "请求回执不存在");
    return receipt;
  }
  private requireVersion(request: CommandRequest): void {
    const spec = commands[request.command as keyof typeof commands];
    if (
      request.commandVersion !== version &&
      (!("version" in spec) || request.commandVersion !== spec.version) &&
      (!("previousVersions" in spec) ||
        !spec.previousVersions.some((v) => v === request.commandVersion))
    )
      throw new RiloomError("UNSUPPORTED_VERSION", "命令版本不受支持");
  }
  private receipt(
    request: CommandRequest,
    inputHash: StateHash,
    result: Record<string, unknown>,
    eventCursor: number,
    operationId = randomUUID(),
  ): Receipt {
    return {
      operationId,
      requestId: request.requestId,
      command: request.command,
      commandVersion: request.commandVersion,
      scope: request.projectId
        ? {
            workspaceId: this.workspace.workspaceId,
            projectId: request.projectId,
          }
        : { workspaceId: this.workspace.workspaceId },
      status: "succeeded",
      inputHash,
      result,
      artifactRefs: [],
      eventCursor,
    };
  }
  private listProjects(request: CommandRequest): Record<string, unknown> {
    const collection = this.workspace.listProjects();
    return this.page(
      collection.items,
      collection.version,
      request,
      "projects",
      (item) => item.projectId,
    );
  }
  private page<T>(
    items: T[],
    collectionVersion: number,
    request: CommandRequest,
    collection: string,
    idOf: (item: T) => string,
    filters?: string,
  ): Record<string, unknown> {
    const limit = (request.arguments.limit as number | undefined) ?? 50;
    const scope = request.projectId ?? this.workspace.workspaceId;
    let after = "";
    if (request.arguments.cursor) {
      const [encoded, signature] = (request.arguments.cursor as string).split(
        ".",
      );
      if (!encoded || !signature)
        throw new RiloomError("INVALID_INPUT", "分页游标格式错误");
      const wanted = createHmac("sha256", this.cursorSecret)
        .update(encoded)
        .digest("base64url");
      const actualBytes = Buffer.from(signature),
        expectedBytes = Buffer.from(wanted);
      if (
        actualBytes.length !== expectedBytes.length ||
        !timingSafeEqual(actualBytes, expectedBytes)
      )
        throw new RiloomError("INVALID_INPUT", "分页游标校验失败");
      let cursor: {
        generation: string;
        scope: string;
        collection: string;
        filters?: string;
        version: number;
        limit: number;
        after: string;
      };
      try {
        cursor = JSON.parse(Buffer.from(encoded, "base64url").toString());
      } catch {
        throw new RiloomError("INVALID_INPUT", "分页游标格式错误");
      }
      if (
        cursor.generation !== this.generation ||
        cursor.scope !== scope ||
        cursor.collection !== collection ||
        cursor.filters !== filters ||
        cursor.version !== collectionVersion ||
        cursor.limit !== limit
      )
        throw new RiloomError(
          "CURSOR_INVALIDATED",
          "列表已经变化，请重新读取",
          { collectionVersion },
        );
      after = cursor.after;
    }
    const ordered = [...items].sort((a, b) =>
      idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0,
    );
    const remaining = ordered.filter((item) => idOf(item) > after),
      page = remaining.slice(0, limit);
    let nextCursor: string | null = null;
    if (remaining.length > limit) {
      const encoded = Buffer.from(
        JSON.stringify({
          generation: this.generation,
          scope,
          collection,
          filters,
          version: collectionVersion,
          limit,
          after: idOf(page.at(-1)!),
        }),
      ).toString("base64url");
      nextCursor =
        encoded +
        "." +
        createHmac("sha256", this.cursorSecret)
          .update(encoded)
          .digest("base64url");
    }
    return { scope, collection, collectionVersion, items: page, nextCursor };
  }
}

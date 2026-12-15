import {
  RiloomError,
  paintOutput,
  paintPartBytes,
  maxPaintBytes,
  type BlobRef,
  type Draft,
  type Candidate,
  type PaintJob,
  type PaintSelection,
  type PaintRunArgs,
  type ProjectModel,
  type ProjectState,
  type CommandRequest,
  type Receipt,
} from "@riloom/contracts";
import { paintSource, paintSourceChanges } from "@riloom/authoring";
import type { Editor, Execute } from "./editor.js";

interface Detail {
  draft: Draft;
  base: ProjectModel;
  candidate?: Candidate;
  sourceChanges: string[];
  returnAssetRefs: BlobRef[];
  jobs: PaintJob[];
  activeJob: PaintJob | undefined;
}
export interface PaintView {
  current: ProjectState;
  drawingId: string;
  drafts: Draft[];
  detail: Detail | null;
  busy: string | null;
  error: string | null;
  retry: boolean;
  notice: string | null;
  ready: boolean;
  retainedCandidateId: string | null;
  applied?: boolean;
}
function encode(data: Uint8Array) {
  let binary = "";
  for (let at = 0; at < data.length; at += 16384)
    binary += String.fromCharCode(...data.subarray(at, at + 16384));
  return btoa(binary);
}
async function digest(data: ArrayBuffer) {
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}
const active = (job: PaintJob) =>
  ["queued", "running", "cancelling"].includes(job.status);

export class PaintSession {
  private state: PaintView;
  private readonly listeners = new Set<() => void>();
  private readonly projectId: string;
  private readonly storageGeneration: string;
  private readonly pointer: string;
  private epoch = 0;
  private pending: (() => Promise<void>) | null = null;
  private disposed = false;
  constructor(
    private readonly editor: Editor,
    private readonly execute: Execute,
    private readonly editorId: string,
    private readonly storage: Pick<
      Storage,
      "getItem" | "setItem" | "removeItem"
    >,
    project: ProjectState,
  ) {
    this.projectId = project.model.projectId;
    this.storageGeneration = project.storageGeneration;
    this.pointer =
      "riloom.paint." + this.projectId + "." + this.storageGeneration;
    this.state = {
      current: project,
      drawingId:
        editor.getSnapshot().selectedDrawing ??
        project.model.drawItems?.[0]?.id ??
        "",
      drafts: [],
      detail: null,
      busy: null,
      error: null,
      retry: false,
      notice: null,
      ready: false,
      retainedCandidateId: null,
    };
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = () => this.state;
  private publish(values: Partial<PaintView>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...values };
    this.listeners.forEach((fn) => fn());
  }
  private checkProject() {
    const project = this.editor.getSnapshot().project;
    if (
      this.disposed ||
      project?.model.projectId !== this.projectId ||
      project.storageGeneration !== this.storageGeneration
    )
      throw new RiloomError(
        "PERMISSION_DENIED",
        "工程存储已切换，请重新打开补画",
      );
  }
  private request(
    command: string,
    args: Record<string, unknown>,
    fields: Partial<CommandRequest> = {},
  ): CommandRequest {
    return {
      requestId: crypto.randomUUID(),
      projectId: this.projectId,
      command: "riloom." + command,
      commandVersion: "1.0.0",
      expectedStorageGeneration: this.storageGeneration,
      arguments: args,
      ...fields,
    };
  }
  private async read(command: string, args: Record<string, unknown> = {}) {
    this.checkProject();
    const r = await this.execute(this.request(command, args));
    this.checkProject();
    if (r.error)
      throw new RiloomError(r.error.code, r.error.message, r.error.details);
    return r.result;
  }
  private async sync(
    id: string | null,
    drawingId = this.state.drawingId,
    initial = false,
  ) {
    const epoch = ++this.epoch;
    const drafts: Draft[] = [];
    let cursor: string | null = null;
    do {
      const result = await this.read("project.listDrafts", {
        limit: 40,
        ...(cursor ? { cursor } : {}),
      });
      if (epoch !== this.epoch) return;
      for (const draft of result.items as Draft[])
        if (draft.kind === "paint" && draft.draftStatus === "editing")
          drafts.push(draft);
      cursor = result.nextCursor as string | null;
    } while (cursor);
    const found = drafts.find((d) => d.draftId === id);
    const restore =
      found &&
      (!initial ||
        !this.editor.getSnapshot().selectedDrawing ||
        found.paintPreparation?.drawItemId === drawingId);
    const detail = restore
      ? ((await this.read("project.getDraft", {
          draftId: id,
        })) as unknown as Detail)
      : null;
    const current = (await this.read("project.get")).project as ProjectState;
    if (epoch !== this.epoch) return;
    if (current.storageGeneration !== this.storageGeneration)
      throw new RiloomError("PERMISSION_DENIED", "工程已恢复，请重新打开");
    if (
      detail &&
      detail.draft.draftStatus === "editing" &&
      detail.draft.paintPreparation
    ) {
      drawingId = detail.draft.paintPreparation.drawItemId;
      // Resuming a job updates its existing record, not its insertion order.
      detail.activeJob = detail.jobs.find(active);
      detail.sourceChanges = paintSourceChanges(
        detail.base,
        current.model,
        drawingId,
      );
      this.storage.setItem(this.pointer, detail.draft.draftId);
      this.publish({ current, drafts, drawingId, detail, ready: true });
    } else {
      this.storage.removeItem(this.pointer);
      if (
        !this.editor.getSnapshot().drawItems.some((d) => d.id === drawingId) &&
        !current.model.drawItems?.some((d) => d.id === drawingId)
      )
        drawingId = current.model.drawItems?.[0]?.id ?? "";
      this.publish({ current, drafts, drawingId, detail: null, ready: true });
    }
  }
  private async perform(
    label: string,
    work: () => Promise<void>,
    retry = false,
  ) {
    if (this.state.busy || this.disposed || (this.pending && !retry)) return;
    this.epoch++;
    this.publish({ busy: label, error: null, notice: null });
    try {
      this.checkProject();
      await work();
    } catch (error) {
      if (
        !this.pending &&
        error instanceof RiloomError &&
        error.code === "REVISION_CONFLICT"
      ) {
        try {
          await this.sync(this.state.detail?.draft.draftId ?? null);
        } catch {
          this.publish({ notice: "暂时无法刷新，请重新读取补画草稿。" });
        }
      }
      this.publish({
        error: this.pending
          ? "响应中断，请核对上次操作。"
          : error instanceof Error
            ? error.message
            : "补画操作未完成",
      });
    } finally {
      this.publish({ busy: null, retry: !!this.pending });
    }
  }
  private async submit(
    request: CommandRequest,
    accept: (result: Receipt["result"]) => Promise<void>,
  ) {
    this.checkProject();
    let receipt: Receipt;
    try {
      receipt = await this.execute(request);
    } catch (error) {
      if (!(error instanceof RiloomError) || error.code === "EFFECT_UNRESOLVED")
        this.pending = () => this.submit(request, accept);
      throw error;
    }
    this.checkProject();
    if (receipt.error) {
      if (request.command === "riloom.authoring.paint.receive") {
        const draft = this.state.detail?.draft;
        if (
          draft?.draftId === request.arguments.draftId &&
          draft?.draftVersion === request.expectedDraftVersion &&
          draft?.paintResult
        )
          this.publish({ retainedCandidateId: draft.paintResult.candidateId });
      }
      throw new RiloomError(
        receipt.error.code,
        receipt.error.message,
        receipt.error.details,
      );
    }
    await accept(receipt.result);
  }
  retry() {
    const pending = this.pending;
    if (pending)
      return this.perform(
        "核对上次操作",
        async () => {
          this.pending = null;
          await pending();
        },
        true,
      );
  }
  open() {
    return this.perform("读取补画草稿", () =>
      this.sync(this.storage.getItem(this.pointer), this.state.drawingId, true),
    );
  }
  refresh() {
    return this.perform("刷新补画草稿", () =>
      this.sync(this.state.detail?.draft.draftId ?? null),
    );
  }
  choose(draftId: string | null, drawingId = this.state.drawingId) {
    return this.perform("读取来源", () => this.sync(draftId, drawingId));
  }
  async poll() {
    const detail = this.state.detail,
      job = detail?.activeJob;
    if (!detail || !job || this.state.busy || this.pending || this.disposed)
      return;
    const epoch = this.epoch;
    try {
      const latest = (await this.read("job.get", { jobId: job.jobId }))
        .job as PaintJob;
      if (this.epoch !== epoch || latest.jobVersion <= job.jobVersion) return;
      await this.sync(detail.draft.draftId);
    } catch (error) {
      if (epoch === this.epoch)
        this.publish({
          error: error instanceof Error ? error.message : "请重新读取任务",
        });
    }
  }
  readBytes = async (ref: BlobRef) => {
    this.checkProject();
    const bytes = await this.editor.readPixels(ref, this.projectId);
    this.checkProject();
    const data =
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer
        : Uint8Array.from(bytes).buffer;
    if ((await digest(data)) !== ref.hash.digest)
      throw new RiloomError("DATA_CORRUPT", "补画素材内容校验失败");
    return data;
  };
  download(ref: BlobRef, name: string) {
    return this.perform("正在下载", async () => {
      const data = await this.readBytes(ref);
      const url = URL.createObjectURL(new Blob([data], { type: "image/png" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = name + ".png";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }
  applyDirect() {
    return this.perform("应用编辑草稿", async () => {
      const id = this.state.drawingId;
      await this.editor.apply();
      if (this.editor.getSnapshot().error)
        throw new Error(this.editor.getSnapshot().error!);
      this.editor.selectDrawing(id);
      await this.sync(null, id);
    });
  }
  prepare(selection: PaintSelection) {
    return this.perform("生成编辑副本", async () => {
      const { current, drawingId } = this.state;
      const { asset } = paintSource(current.model, drawingId);
      if (this.editor.pendingPaintSource(drawingId))
        throw new Error("请先应用这幅绘画的编辑草稿");
      const request = this.request("authoring.paint.prepare", {
        sourceRevision: current.revision,
        sourceStateHash: current.stateHash,
        editorId: this.editorId,
        drawItemId: drawingId,
        selection,
        output: paintOutput(asset.bitDepth),
      });
      await this.submit(request, async (result) => {
        this.storage.setItem(this.pointer, result.draftId as string);
        await this.sync(result.draftId as string);
      });
    });
  }
  private async receive(draft: Draft, ref: BlobRef) {
    const request = this.request(
      "authoring.paint.receive",
      { draftId: draft.draftId, returnAssetRef: ref },
      { expectedDraftVersion: draft.draftVersion },
    );
    await this.submit(request, async () => this.sync(draft.draftId));
  }
  useReturn(ref: BlobRef) {
    return this.perform("检查返回图", () =>
      this.receive(this.state.detail!.draft, ref),
    );
  }
  importFile(file: File) {
    return this.perform("读取返回图", async () => {
      const draft = this.state.detail!.draft;
      if (!file.size || file.size > maxPaintBytes)
        throw new Error("请选择 64 MiB 以内的 PNG 文件");
      const buffer = await file.arrayBuffer();
      const ref: BlobRef = {
        bytes: file.size,
        hash: { algorithm: "sha256", digest: await digest(buffer) },
      };
      const send = async (offset: number): Promise<void> => {
        const end = Math.min(file.size, offset + paintPartBytes);
        const piece = new Uint8Array(buffer, offset, end - offset);
        this.publish({
          busy:
            "登记返回图 · " +
            Math.ceil(end / paintPartBytes) +
            " / " +
            Math.ceil(file.size / paintPartBytes),
        });
        const request = this.request(
          "authoring.paint.register",
          {
            draftId: draft.draftId,
            pngBase64: encode(piece),
            ...(file.size > paintPartBytes ? { upload: { ref, offset } } : {}),
          },
          { expectedDraftVersion: draft.draftVersion },
        );
        await this.submit(request, async (result) => {
          if (result.nextOffset !== end)
            throw new Error("登记位置不符，请重新选择返回图");
          if (end < file.size) return send(end);
          const registered = result.returnAssetRef as BlobRef;
          if (
            registered?.bytes !== ref.bytes ||
            registered.hash.digest !== ref.hash.digest
          )
            throw new Error("返回文件与登记内容不符");
          this.publish({ busy: "核对画框与保护区" });
          await this.sync(draft.draftId);
          await this.receive(draft, ref);
        });
      };
      await send(0);
    });
  }
  reuse(ref?: BlobRef) {
    return this.perform("核对来源并重新准备", async () => {
      const { current, detail, drawingId } = this.state;
      const { draft } = detail!;
      const request = this.request("authoring.paint.prepare", {
        sourceRevision: current.revision,
        sourceStateHash: current.stateHash,
        editorId: this.editorId,
        drawItemId: drawingId,
        reuse: {
          draftId: draft.draftId,
          draftVersion: draft.draftVersion,
          ...(ref ? { returnAssetRef: ref } : {}),
        },
      });
      await this.submit(request, async (result) => {
        const fresh = result.draft as Draft;
        this.storage.setItem(this.pointer, fresh.draftId);
        await this.sync(fresh.draftId);
        if (ref) await this.receive(fresh, ref);
      });
    });
  }
  run(color: PaintRunArgs["provider"]["color"], timeoutMs: number) {
    return this.perform("提交本地任务", async () => {
      const draft = this.state.detail!.draft,
        prep = draft.paintPreparation!;
      const request = this.request(
        "authoring.paint.run",
        {
          draftId: draft.draftId,
          provider: { id: "local-solid", version: "1.0.0", color },
          authorizedInputs: { editImageRef: prep.editImageRef },
          budget: {
            maxPixels: prep.frame.width * prep.frame.height,
            maxCost: 0,
            timeoutMs,
          },
        },
        { expectedDraftVersion: draft.draftVersion },
      );
      await this.submit(request, async () => this.sync(draft.draftId));
    });
  }
  control(job: PaintJob, action: "cancel" | "resume") {
    return this.perform(
      action === "cancel" ? "提交取消请求" : "恢复补画任务",
      async () => {
        const request = this.request(
          "job." + action,
          { jobId: job.jobId },
          { expectedJobVersion: job.jobVersion },
        );
        await this.submit(request, async () => this.sync(job.inputs.draftId));
      },
    );
  }
  discard() {
    return this.perform("丢弃补画草稿", async () => {
      const { draft } = this.state.detail!;
      await this.submit(
        this.request(
          "project.discardDraft",
          { draftId: draft.draftId },
          { expectedDraftVersion: draft.draftVersion },
        ),
        async () => {
          await this.sync(null);
          this.publish({ notice: "已丢弃该补画草稿" });
        },
      );
    });
  }
  apply() {
    return this.perform("应用补画候选", async () => {
      const { draft, candidate } = this.state.detail!;
      if (
        !candidate ||
        candidate.candidateId !== draft.paintResult?.candidateId
      )
        throw new Error("请重新读取补画候选");
      await this.editor.save();
      const editor = this.editor.getSnapshot();
      if (editor.savedGeneration !== editor.generation)
        throw new Error("请先保存当前编辑草稿");
      const request = this.request(
        "project.apply",
        { draftId: draft.draftId, candidateId: candidate.candidateId },
        {
          expectedDraftVersion: draft.draftVersion,
          expectedRevision: draft.baseRevision,
          expectedStateHash: draft.baseStateHash,
        },
      );
      await this.submit(request, async (result) => {
        this.storage.removeItem(this.pointer);
        this.editor.acceptPainting(
          result.project as ProjectState,
          draft.paintPreparation!.drawItemId,
        );
        this.publish({ applied: true });
      });
    });
  }
  dispose() {
    this.disposed = true;
    this.epoch++;
    this.listeners.clear();
  }
}

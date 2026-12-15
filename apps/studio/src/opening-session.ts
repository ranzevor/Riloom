import {
  RiloomError,
  type BlobRef,
  type Candidate,
  type Draft,
  type OpeningRecord,
  type OpeningRecipe,
  type OpeningVisualReview,
  type ProjectModel,
  type ProjectState,
  type CommandRequest,
  type Receipt,
} from "@riloom/contracts";
import { applyChanges } from "@riloom/core";
import { openingSources, replayAxes } from "@riloom/authoring";
import type { Editor, Execute } from "./editor.js";

export type OpeningDraft = Draft & { kind: "opening"; opening: OpeningRecord };
interface Detail {
  draft: OpeningDraft;
  candidate: Candidate;
  base: ProjectModel;
  result: ProjectModel;
}
interface View {
  drafts: OpeningDraft[];
  detail: Detail | null;
  source: ProjectState;
  ready: boolean;
  busy: boolean;
  retry: boolean;
  error: string;
  diagnostic?: RiloomError["details"] | undefined;
  applied?: boolean;
}
type StoragePort = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Job = { request: CommandRequest; accept: (receipt: Receipt) => void };

export class OpeningSession {
  private readonly key: string;
  private readonly projectId: string;
  private readonly generation: string;
  private readonly listeners = new Set<() => void>();
  private view: View;
  private pending: Job | undefined;
  private closed = false;
  private lastRead?: { digest: string; data: ArrayBuffer };
  constructor(
    private readonly editor: Editor,
    private readonly execute: Execute,
    private readonly editorId: string,
    private readonly storage: StoragePort,
    source: ProjectState,
  ) {
    this.projectId = source.model.projectId;
    this.generation = source.storageGeneration;
    this.key = "riloom.opening." + this.projectId + "." + this.generation;
    this.view = {
      drafts: [],
      source,
      detail: null,
      ready: false,
      busy: false,
      retry: false,
      error: "",
    };
  }
  getSnapshot = () => this.view;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  dispose() {
    this.closed = true;
    this.listeners.clear();
  }
  private update(patch: Partial<View>) {
    if (this.closed) return;
    this.view = { ...this.view, ...patch };
    for (const fn of this.listeners) fn();
  }
  private current() {
    const p = this.editor.getSnapshot().project;
    if (
      this.closed ||
      p?.model.projectId !== this.projectId ||
      p.storageGeneration !== this.generation
    )
      throw new RiloomError(
        "REVISION_CONFLICT",
        "工程已切换或恢复，请重新打开衣口分层",
      );
    return p;
  }
  readBytes = async (ref: BlobRef) => {
    this.current();
    if (
      this.lastRead?.digest === ref.hash.digest &&
      this.lastRead.data.byteLength === ref.bytes
    )
      return this.lastRead.data;
    const data = await this.editor.readPixels(ref, this.projectId);
    this.current();
    const copy = Uint8Array.from(data).buffer;
    const digest = await crypto.subtle.digest("SHA-256", copy);
    if (
      Array.from(new Uint8Array(digest), (n) =>
        n.toString(16).padStart(2, "0"),
      ).join("") !== ref.hash.digest
    )
      throw new RiloomError("DATA_CORRUPT", "衣料像素校验失败");
    this.current();
    this.lastRead = { digest: ref.hash.digest, data: copy };
    return copy;
  };
  private request(
    command: string,
    args: Record<string, unknown>,
    fields: Partial<CommandRequest> = {},
  ): CommandRequest {
    return {
      command: "riloom." + command,
      commandVersion: "1.0.0",
      requestId: crypto.randomUUID(),
      projectId: this.projectId,
      expectedStorageGeneration: this.generation,
      arguments: args,
      ...fields,
    };
  }
  private async read(command: string, args: Record<string, unknown> = {}) {
    this.current();
    const receipt = await this.execute(this.request(command, args));
    this.current();
    if (receipt.error)
      throw new RiloomError(
        receipt.error.code,
        receipt.error.message,
        receipt.error.details,
      );
    return receipt.result;
  }
  private async action(work: () => Promise<void>, retry = false) {
    if (this.closed || this.view.busy || (this.pending && !retry)) return;
    this.update({ busy: true, error: "", diagnostic: undefined });
    try {
      this.current();
      await work();
    } catch (e) {
      if (e instanceof RiloomError && e.code === "REVISION_CONFLICT")
        await this.editor.refreshCurrent();
      this.update({
        error: this.pending
          ? "响应中断，请核对上次操作。"
          : e instanceof Error
            ? e.message
            : "操作失败",
        diagnostic: e instanceof RiloomError ? e.details : undefined,
      });
    } finally {
      this.update({ busy: false, retry: !!this.pending });
    }
  }
  private async send(job: Job) {
    let receipt: Receipt;
    try {
      receipt = await this.execute(job.request);
    } catch (e) {
      this.pending =
        !(e instanceof RiloomError) || e.code === "EFFECT_UNRESOLVED"
          ? job
          : undefined;
      throw e;
    }
    this.current();
    this.pending = undefined;
    if (receipt.error)
      throw new RiloomError(
        receipt.error.code,
        receipt.error.message,
        receipt.error.details,
      );
    job.accept(receipt);
  }
  retry() {
    const job = this.pending;
    if (job) return this.action(() => this.send(job), true);
  }
  private show(draft: OpeningDraft, candidate: Candidate, base: ProjectModel) {
    const result = applyChanges(base, draft.changes).model;
    const drafts = [
      draft,
      ...this.view.drafts.filter((d) => d.draftId !== draft.draftId),
    ];
    this.storage.setItem(this.key, draft.draftId);
    this.update({
      drafts,
      detail: { draft, candidate, base, result },
      ready: true,
    });
  }
  load(id?: string) {
    return this.action(async () => {
      const drafts: OpeningDraft[] = [];
      let cursor: string | null = null;
      do {
        const page = await this.read("project.listDrafts", {
          limit: 40,
          ...(cursor ? { cursor } : {}),
        });
        for (const d of page.items as Draft[])
          if (d.kind === "opening" && d.opening && d.draftStatus === "editing")
            drafts.push(d as OpeningDraft);
        cursor = page.nextCursor as string | null;
      } while (cursor);
      const remembered = id ?? this.storage.getItem(this.key);
      this.update({ drafts });
      if (remembered && drafts.some((d) => d.draftId === remembered)) {
        const detail = await this.read("project.getDraft", {
          draftId: remembered,
        });
        const draft = detail.draft as OpeningDraft;
        if (draft.kind === "opening" && draft.draftStatus === "editing") {
          this.show(
            draft,
            detail.candidate as Candidate,
            detail.base as ProjectModel,
          );
          return;
        }
      }
      if (!this.view.detail) this.update({ ready: true });
      else this.start();
    });
  }
  clearDiagnostic() {
    if (!this.view.busy && !this.pending)
      this.update({ error: "", diagnostic: undefined });
  }
  start() {
    this.storage.removeItem(this.key);
    this.update({
      source: this.current(),
      ready: true,
      detail: null,
      error: "",
      diagnostic: undefined,
    });
  }
  adjust(
    draftId: string,
    onReady: (recipe: OpeningRecipe, axes: string[]) => void,
  ) {
    return this.action(async () => {
      const result = await this.read("project.getDraft", { draftId });
      const draft = result.draft as Draft;
      if (
        draft.kind !== "opening" ||
        !draft.opening ||
        draft.draftStatus !== "applied"
      )
        throw new RiloomError(
          "REVISION_CONFLICT",
          "原分层来源不可用，请刷新草稿",
        );
      const { recipe, backId } = draft.opening;
      const adjusted = { ...recipe, repair: { draftId, backId } };
      const { fabric, rear } = openingSources(this.current().model, adjusted);
      onReady(
        {
          ...adjusted,
          frontOrder: fabric.drawing.drawOrder,
          backOrder: rear!.drawing.drawOrder,
        },
        replayAxes(draft.opening.check),
      );
    });
  }
  prepare(recipe?: OpeningRecipe) {
    return this.action(async () => {
      const old = this.view.detail?.draft;
      const state = recipe ? this.view.source : this.current();
      if (!recipe && !old) return;
      const request = this.request("authoring.opening.prepare", {
        editorId: this.editorId,
        sourceRevision: state.revision,
        sourceStateHash: state.stateHash,
        ...(recipe
          ? { recipe: structuredClone(recipe) }
          : {
              reuse: { draftId: old!.draftId, draftVersion: old!.draftVersion },
            }),
      });
      await this.send({
        request,
        accept: ({ result }) =>
          this.show(
            result.draft as OpeningDraft,
            result.candidate as Candidate,
            state.model,
          ),
      });
    });
  }
  review(visualReview: OpeningVisualReview) {
    return this.action(async () => {
      const { draft, candidate, base } = this.view.detail!;
      const request = this.request(
        "authoring.opening.review",
        {
          draftId: draft.draftId,
          candidateId: candidate.candidateId,
          visualReview,
        },
        { expectedDraftVersion: draft.draftVersion },
      );
      await this.send({
        request,
        accept: ({ result }) =>
          this.show(
            result.draft as OpeningDraft,
            result.candidate as Candidate,
            base,
          ),
      });
    });
  }
  apply() {
    return this.action(async () => {
      const { draft, candidate } = this.view.detail!;
      const request = this.request(
        "project.apply",
        { draftId: draft.draftId, candidateId: candidate.candidateId },
        {
          expectedDraftVersion: draft.draftVersion,
          expectedRevision: draft.baseRevision,
          expectedStateHash: draft.baseStateHash,
        },
      );
      await this.send({
        request,
        accept: ({ result }) => {
          this.storage.removeItem(this.key);
          this.editor.acceptPainting(
            result.project as ProjectState,
            draft.opening.frontId,
            "衣口分层",
          );
          this.update({ applied: true });
        },
      });
    });
  }
  discard() {
    return this.action(async () => {
      const { draft } = this.view.detail!;
      const request = this.request(
        "project.discardDraft",
        { draftId: draft.draftId },
        { expectedDraftVersion: draft.draftVersion },
      );
      await this.send({
        request,
        accept: () => {
          this.update({
            drafts: this.view.drafts.filter((d) => d.draftId !== draft.draftId),
          });
          this.start();
        },
      });
    });
  }
}

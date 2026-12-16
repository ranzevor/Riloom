import {
  type Candidate,
  type CandidateSummary,
  type CandidateComparison,
  type ConflictChoice,
  type CommandRequest,
  type Draft,
  type ProjectState,
  type Receipt,
  RiloomError,
} from "@riloom/contracts";
import { differenceKey } from "@riloom/authoring";
import type { Editor, Execute } from "./editor.js";

export function sourceKey(s: CandidateSummary) {
  return s.candidateId ?? "draft/" + s.draftId;
}
export function editable(s: CandidateSummary) {
  return (
    s.draftStatus === "editing" &&
    s.draftVersion === s.currentDraftVersion &&
    s.status !== "applied"
  );
}

interface View {
  sources: CandidateSummary[];
  detail: CandidateComparison | null;
  choices: ConflictChoice[];
  prepared: { draft: Draft; candidate: Candidate } | null;
  busy: string;
  retry: boolean;
  error: string;
  stale: boolean;
  finished: boolean;
}

export class CandidateSession {
  private view: View = {
    sources: [],
    detail: null,
    choices: [],
    prepared: null,
    busy: "",
    retry: false,
    error: "",
    stale: false,
    finished: false,
  };
  private readonly listeners = new Set<() => void>();
  private pending: CommandRequest | null = null;
  private closed = false;
  private origin: CandidateSummary | null = null;
  get originalDraftId() {
    return this.origin?.draftId;
  }
  private readonly projectId: string;
  private readonly storageGeneration: string;
  constructor(
    private readonly editor: Editor,
    private readonly execute: Execute,
    private readonly editorId: string,
    project: ProjectState,
    private readonly initialCandidateId?: string,
  ) {
    this.projectId = project.model.projectId;
    this.storageGeneration = project.storageGeneration;
  }
  getSnapshot = () => this.view;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };
  dispose() {
    this.closed = true;
    this.listeners.clear();
  }
  private update(patch: Partial<View>) {
    if (this.closed) return;
    this.view = { ...this.view, ...patch };
    for (const notify of this.listeners) notify();
  }
  private current() {
    const project = this.editor.getSnapshot().project;
    if (
      this.closed ||
      !project ||
      project.model.projectId !== this.projectId ||
      project.storageGeneration !== this.storageGeneration
    )
      throw new RiloomError(
        "PERMISSION_DENIED",
        "工程已切换或恢复，请重新打开候选",
      );
    return project;
  }
  private request(
    command: string,
    args: Record<string, unknown>,
    fields: Partial<CommandRequest> = {},
  ): CommandRequest {
    return {
      projectId: this.projectId,
      requestId: crypto.randomUUID(),
      command: "riloom.project." + command,
      commandVersion: "1.0.0",
      arguments: args,
      expectedStorageGeneration: this.storageGeneration,
      ...fields,
    };
  }
  private async run(label: string, work: () => Promise<void>, retry = false) {
    if (this.closed || this.view.busy || (this.pending && !retry)) return;
    this.update({ busy: label, error: "" });
    try {
      this.current();
      await work();
    } catch (error) {
      const stale =
        error instanceof RiloomError &&
        ["REVISION_CONFLICT", "CURSOR_INVALIDATED"].includes(error.code);
      this.update({
        error: this.pending
          ? "连接中断，请用原请求核对操作结果。"
          : error instanceof Error
            ? error.message
            : "操作失败",
        stale: stale || this.view.stale,
      });
      if (stale) await this.editor.refreshCurrent();
    } finally {
      this.update({ busy: "", retry: !!this.pending });
    }
  }
  private async send(request: CommandRequest, write = false) {
    this.current();
    if (write) this.pending = request;
    let receipt: Receipt;
    try {
      receipt = await this.execute(request);
    } catch (error) {
      if (error instanceof RiloomError && error.code !== "EFFECT_UNRESOLVED")
        this.pending = null;
      throw error;
    }
    this.current();
    this.pending = null;
    if (receipt.error)
      throw new RiloomError(
        receipt.error.code,
        receipt.error.message,
        receipt.error.details,
      );
    return receipt.result;
  }
  private async inspect(
    source: CandidateSummary,
    choices: ConflictChoice[] = [],
    previous?: CandidateComparison,
    continuePrepared = false,
  ) {
    const result = await this.send(
      this.request(
        "compareCandidate",
        {
          draftId: source.draftId,
          ...(source.candidateId ? { candidateId: source.candidateId } : {}),
          choices,
          includeModels: !previous,
        },
        {
          expectedDraftVersion: source.draftVersion,
          ...(previous
            ? {
                expectedRevision: previous.revision,
                expectedStateHash: previous.stateHash,
              }
            : {}),
        },
      ),
    );
    const detail = result.comparison as CandidateComparison;
    if (previous?.models) detail.models = previous.models;
    if (!previous && !continuePrepared) this.origin = detail.source;
    this.update({ detail, choices, prepared: null, stale: false });
    if (detail.revision > this.current().revision)
      await this.editor.refreshCurrent();
  }

  load(preferLocal = false, fork = false) {
    return this.run("读取候选", async () => {
      if (fork) await this.editor.saveCopy();
      else await this.editor.save();
      const state = this.editor.getSnapshot();
      if (state.generation !== state.savedGeneration)
        throw new RiloomError(
          "INVALID_INPUT",
          state.error ?? "请先保存当前编辑",
        );
      const items: CandidateSummary[] = [];
      let cursor: string | null = null;
      do {
        const result = await this.send(
          this.request("listCandidates", {
            includeDrafts: true,
            limit: 100,
            ...(cursor ? { cursor } : {}),
          }),
        );
        for (const item of result.items as CandidateSummary[])
          if (
            item.kind !== "editing" ||
            item.status !== "draft" ||
            item.changeCount
          )
            items.push(item);
        cursor = result.nextCursor as string | null;
      } while (cursor);
      this.editor.checkActiveDraft(items);
      const old = this.view.detail?.source;
      const prepared = this.view.prepared?.candidate;
      const continued =
        prepared &&
        items.find(
          (s) => s.candidateId === prepared.candidateId && editable(s),
        );
      const own = this.editor.activeDraftId;
      const priority = (s: CandidateSummary) =>
        Number(s.draftId === own) * (preferLocal ? 10 : -1) +
        Number(s.kind === "editing") * 4 +
        Number(!!s.candidateId) * 2;
      items.sort(
        (a, b) =>
          Number(editable(b)) - Number(editable(a)) ||
          priority(b) - priority(a) ||
          b.sourceRevision - a.sourceRevision,
      );
      const requested =
        !old && this.initialCandidateId
          ? items.find((item) => item.candidateId === this.initialCandidateId)
          : undefined;
      if (!old && this.initialCandidateId && !requested)
        throw new RiloomError(
          "NOT_FOUND",
          "此批次的候选已不可用，请返回批次列表",
        );
      const target =
        requested ??
        continued ??
        (old &&
          (items.find(
            (s) =>
              s.draftId === old.draftId &&
              editable(s) &&
              editable(old) &&
              (s.draftVersion > old.draftVersion ||
                (old.status === "draft" && !!s.candidateId)),
          ) ??
            items.find((s) => sourceKey(s) === sourceKey(old)))) ??
        items.find(editable);
      this.update({
        sources: items,
        detail: null,
        choices: [],
        prepared: null,
        stale: false,
      });
      if (target) await this.inspect(target, [], undefined, !!continued);
    });
  }
  select(key: string) {
    return this.run("读取差异", async () => {
      const source = this.view.sources.find((s) => sourceKey(s) === key);
      if (source) await this.inspect(source);
    });
  }
  choose(choice: ConflictChoice) {
    return this.run("更新预览", async () => {
      const detail = this.view.detail;
      if (!detail || this.view.prepared || this.view.stale) return;
      const key = differenceKey(choice);
      const choices = this.view.choices.filter(
        (item) => differenceKey(item) !== key,
      );
      if (
        choice.choice === "current" ||
        detail.differences.some(
          (d) => differenceKey(d) === key && d.status === "conflict",
        )
      )
        choices.push(choice);
      await this.inspect(detail.source, choices, detail);
    });
  }
  prepare() {
    return this.run("重新准备中", async () => {
      const detail = this.view.detail;
      if (!detail?.preview?.length || this.view.prepared || this.view.stale)
        return;
      const { source, revision, stateHash } = detail;
      await this.finish(
        this.request(
          "reprepareCandidate",
          {
            draftId: source.draftId,
            ...(source.candidateId ? { candidateId: source.candidateId } : {}),
            editorId: this.editorId,
            choices: this.view.choices,
          },
          {
            expectedDraftVersion: source.draftVersion,
            expectedRevision: revision,
            expectedStateHash: stateHash,
          },
        ),
      );
    });
  }
  openPrepared() {
    return this.run("打开新草稿", async () => {
      const draft = this.view.prepared?.draft;
      if (!draft) return;
      await this.editor.open(
        draft.projectId,
        draft.draftId,
        draft.draftVersion,
      );
      if (this.editor.activeDraftId !== draft.draftId)
        throw new RiloomError(
          "REVISION_CONFLICT",
          this.editor.getSnapshot().error ?? "请重新比较草稿版本",
        );
      this.update({ finished: true });
    });
  }
  apply() {
    return this.run("应用候选", async () => {
      const detail = this.view.detail;
      if (!detail?.preview?.length || this.view.stale) return;
      const candidate = this.view.prepared?.candidate ?? detail.source;
      if (
        !candidate.candidateId ||
        candidate.sourceRevision !== detail.revision ||
        (!this.view.prepared && this.view.choices.length)
      )
        return;
      await this.finish(
        this.request(
          "apply",
          { draftId: candidate.draftId, candidateId: candidate.candidateId },
          {
            expectedRevision: detail.revision,
            expectedStateHash: detail.stateHash,
            expectedDraftVersion: candidate.draftVersion,
          },
        ),
      );
    });
  }
  retry() {
    const request = this.pending;
    if (request)
      return this.run("核对上次操作", () => this.finish(request), true);
  }
  private async finish(request: CommandRequest) {
    const result = await this.send(request, true);
    if (
      request.command === "riloom.project.reprepareCandidate" &&
      !result.unchanged
    ) {
      this.update({
        prepared: {
          draft: result.draft as Draft,
          candidate: result.candidate as Candidate,
        },
      });
      return;
    }
    await this.editor.acceptCandidate(
      (result.project as ProjectState | undefined) ?? this.current(),
      this.origin ?? this.view.detail!.source,
      result.draft as Draft | undefined,
    );
    this.update({ finished: true });
  }
  keepCurrent() {
    return this.run("保留当前工程", async () => {
      const detail = this.view.detail;
      if (!detail || detail.preview?.length !== 0 || this.view.stale) return;
      const project = (await this.send(this.request("get", {})))
        .project as ProjectState;
      if (
        project.revision !== detail.revision ||
        project.storageGeneration !== detail.storageGeneration
      )
        throw new RiloomError("REVISION_CONFLICT", "工程已变化，请重新比较");
      await this.editor.acceptCandidate(project, this.origin ?? detail.source);
      this.update({ finished: true });
    });
  }
}
